import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 3-Layer Pre-Flight Contact Verifier (Smart Hybrid: DIRECT_RF + WEB_FALLBACK)
 *
 * Usage:
 *   npx tsx scripts/preflight-verify-leads.ts --audit-queue [--lote 14]
 *   npx tsx scripts/preflight-verify-leads.ts --input /tmp/candidates.json [--out /tmp/verified.json] [--limit 50]
 */

const LEADS_PATH = path.join(process.cwd(), 'src', 'data', 'diagnostico_campaign_leads.json');
const SENT_LOG_PATH = path.join(process.cwd(), 'src', 'data', 'diagnostico_sent_log.json');
const CONTADOR_BLOCKLIST_PATH = path.join(process.cwd(), 'src', 'data', 'contador_blocklist.json');

const CONTADOR_KEYWORDS = [
  'contab',
  'contabil',
  'contador',
  'contadora',
  'escritorio',
  'crc',
  'assessoria contabil',
  'servicos contabeis'
];

const PUBLIC_AGENCY_KEYWORDS = [
  'EMATER',
  'EPAGRI',
  'PREFEITURA',
  'SECRETARIA',
  'ESTADO DO ',
  'ESTADO DE ',
  'MUNICIPIO',
  'IDAM',
  'RURALTINS',
  'INCAPER',
  'AGRAER',
  'EMPAER',
  'SEBRAE',
  'SENAR',
  'EMPRESA PARAIBANA',
  'INSTITUTO AGRONOMICO DE PERNAMBUCO'
];

const NON_ATER_KEYWORDS = [
  'CONSTRUTORA',
  'LOCACAO',
  'LOCAÇÃO',
  'TERRAPLAN',
  'IMOBILIAR',
  'TRANSPORTADORA'
];

export interface RawCandidate {
  cnpj: string;
  nome?: string;
  razao_social?: string;
  uf?: string;
  municipio?: string;
  phone?: string;
  e164?: string;
  email?: string;
  origem?: string;
  lote?: number;
}

export interface VerifiedResult {
  cnpj: string;
  nome: string;
  uf: string;
  municipio: string;
  phone: string;
  status: 'DIRECT_RF' | 'WEB_FALLBACK' | 'BLOCKED_CONTADOR' | 'SKIPPED';
  reason: string;
  source: 'rf' | 'input' | 'none';
}

export function onlyDigits(v: string | undefined | null): string {
  return String(v || '').replace(/\D/g, '');
}

export function canonicalPhoneKey(raw: string | undefined | null): string {
  const d = onlyDigits(raw);
  if (d.length < 10) return d;
  const nat = d.startsWith('55') && d.length >= 12 ? d.slice(2) : d;
  return `55${nat.slice(0, 2)}${nat.slice(-8)}`;
}

export function normalizeBrMobile(raw: string | undefined | null): string {
  let d = onlyDigits(raw);
  if (d.startsWith('55') && (d.length === 12 || d.length === 13)) {
    d = d.slice(2);
  }
  if (d.length === 10 && ['6', '7', '8', '9'].includes(d[2])) {
    d = `${d.slice(0, 2)}9${d.slice(2)}`;
  }
  if (d.length !== 11) return '';
  const ddd = parseInt(d.slice(0, 2), 10);
  if (ddd < 11 || ddd > 99 || d[2] !== '9') return '';
  // Reject repeated dummy numbers like 99999999 or 00000000
  const tailUnique = new Set(d.slice(3).split('')).size;
  if (tailUnique <= 2) return '';
  return `55${d}`;
}

function hasContadorSignal(text: string | undefined | null): boolean {
  const low = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (!low) return false;
  return CONTADOR_KEYWORDS.some((kw) => low.includes(kw));
}

function isPublicOrNonAter(name: string): string | null {
  const up = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  for (const pub of PUBLIC_AGENCY_KEYWORDS) {
    if (up.includes(pub)) return `órgão público (${pub})`;
  }
  for (const bad of NON_ATER_KEYWORDS) {
    if (up.includes(bad)) return `empresa não-ATER (${bad})`;
  }
  return null;
}

async function fetchBrasilApi(cnpj: string): Promise<Record<string, any> | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, {
      headers: { 'User-Agent': 'TriadeMatchmaker-Preflight/1.0' },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    return (await res.json()) as Record<string, any>;
  } catch {
    return null;
  }
}

async function loadJsonSafe<T>(filePath: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const auditQueue = Boolean(args['audit-queue']);
  const inputPath = typeof args.input === 'string' ? args.input : '';
  const outPath = typeof args.out === 'string' ? args.out : '';
  const targetLote = typeof args.lote === 'string' ? args.lote.trim() : '';
  const limit = typeof args.limit === 'string' ? Math.max(1, parseInt(args.limit, 10)) : 200;

  if (!auditQueue && !inputPath) {
    console.error('Uso: npx tsx scripts/preflight-verify-leads.ts --audit-queue [--lote N] | --input <file.json> [--out <out.json>] [--limit N]');
    process.exit(1);
  }

  const existingLeads = await loadJsonSafe<RawCandidate[]>(LEADS_PATH, []);
  const sentLog = await loadJsonSafe<Array<{ cnpj?: string; phone?: string; status?: string }>>(SENT_LOG_PATH, []);
  const contadorBlocklist = await loadJsonSafe<Array<{ phone: string; reason?: string }>>(CONTADOR_BLOCKLIST_PATH, []);

  const blockedPhones = new Set(contadorBlocklist.map((b) => canonicalPhoneKey(b.phone)));
  const sentCnpjs = new Set(sentLog.map((e) => onlyDigits(e.cnpj)));
  const sentPhones = new Set(sentLog.map((e) => canonicalPhoneKey(e.phone)));

  // Map every known phone across existing leads to its distinct CNPJs (catches accountants!)
  const globalPhoneToCnpjs = new Map<string, Set<string>>();
  for (const l of existingLeads) {
    const c = onlyDigits(l.cnpj);
    const pk = canonicalPhoneKey(l.phone);
    if (pk && c) {
      if (!globalPhoneToCnpjs.has(pk)) globalPhoneToCnpjs.set(pk, new Set());
      globalPhoneToCnpjs.get(pk)!.add(c);
    }
  }

  let candidates: RawCandidate[] = [];
  if (auditQueue) {
    candidates = existingLeads.filter((l) => {
      if (targetLote && String(l.lote || '') !== targetLote) return false;
      return !sentCnpjs.has(onlyDigits(l.cnpj));
    });
  } else {
    candidates = await loadJsonSafe<RawCandidate[]>(inputPath, []);
  }
  candidates = candidates.slice(0, limit);

  console.log(`\n🔍 Pre-Flight 3-Layer Verifier | Candidates: ${candidates.length} | Blocklist contadores: ${blockedPhones.size}`);

  // Layer 1 & 3: Enrich via BrasilAPI if phone or status missing
  const enriched: Array<{
    cnpj: string;
    nome: string;
    uf: string;
    municipio: string;
    phone: string;
    email: string;
    ativa: boolean;
    source: 'rf' | 'input' | 'none';
    skipReason: string | null;
  }> = [];

  for (const raw of candidates) {
    const cnpj = onlyDigits(raw.cnpj);
    if (cnpj.length !== 14) continue;

    if (!auditQueue && sentCnpjs.has(cnpj)) {
      enriched.push({
        cnpj,
        nome: (raw.nome || raw.razao_social || cnpj).trim(),
        uf: (raw.uf || '').toUpperCase(),
        municipio: raw.municipio || '',
        phone: '',
        email: raw.email || '',
        ativa: true,
        source: 'none',
        skipReason: 'já enviado (sent_log)'
      });
      continue;
    }

    let nome = (raw.nome || raw.razao_social || '').trim();
    let uf = (raw.uf || '').toUpperCase();
    let municipio = raw.municipio || '';
    let email = raw.email || '';
    let phone = normalizeBrMobile(raw.phone || raw.e164);
    let source: 'rf' | 'input' | 'none' = phone ? 'input' : 'none';
    let ativa = true;

    if (!auditQueue && !phone) {
      const api = await fetchBrasilApi(cnpj);
      if (api) {
        nome = (api.razao_social || nome).trim();
        uf = (api.uf || uf).toUpperCase();
        municipio = (api.municipio || municipio).trim();
        email = String(api.email || email || '').trim();
        ativa =
          api.situacao_cadastral === 2 ||
          String(api.descricao_situacao_cadastral || '').toUpperCase() === 'ATIVA';
        const rfMob = normalizeBrMobile(api.ddd_telefone_1) || normalizeBrMobile(api.ddd_telefone_2);
        if (rfMob) {
          phone = rfMob;
          source = 'rf';
        }
      }
    }

    if (phone) {
      const pk = canonicalPhoneKey(phone);
      if (!globalPhoneToCnpjs.has(pk)) globalPhoneToCnpjs.set(pk, new Set());
      globalPhoneToCnpjs.get(pk)!.add(cnpj);
    }

    enriched.push({
      cnpj,
      nome: nome || cnpj,
      uf,
      municipio,
      phone,
      email,
      ativa,
      source,
      skipReason: null
    });
  }

  // Layer 2: Classify every candidate cleanly
  const results: VerifiedResult[] = [];
  const counts = { DIRECT_RF: 0, WEB_FALLBACK: 0, BLOCKED_CONTADOR: 0, SKIPPED: 0 };

  for (const e of enriched) {
    if (e.skipReason) {
      counts.SKIPPED++;
      results.push({ cnpj: e.cnpj, nome: e.nome, uf: e.uf, municipio: e.municipio, phone: '', status: 'SKIPPED', reason: e.skipReason, source: 'none' });
      continue;
    }
    if (!e.ativa) {
      counts.SKIPPED++;
      results.push({ cnpj: e.cnpj, nome: e.nome, uf: e.uf, municipio: e.municipio, phone: '', status: 'SKIPPED', reason: 'CNPJ inativo na RF', source: 'none' });
      continue;
    }
    const badType = isPublicOrNonAter(e.nome);
    if (badType) {
      counts.SKIPPED++;
      results.push({ cnpj: e.cnpj, nome: e.nome, uf: e.uf, municipio: e.municipio, phone: '', status: 'SKIPPED', reason: badType, source: 'none' });
      continue;
    }
    if (hasContadorSignal(e.email)) {
      counts.BLOCKED_CONTADOR++;
      results.push({ cnpj: e.cnpj, nome: e.nome, uf: e.uf, municipio: e.municipio, phone: '', status: 'BLOCKED_CONTADOR', reason: `e-mail contábil (${e.email}) → usar WEB_FALLBACK`, source: 'none' });
      continue;
    }
    if (!e.phone) {
      counts.WEB_FALLBACK++;
      results.push({ cnpj: e.cnpj, nome: e.nome, uf: e.uf, municipio: e.municipio, phone: '', status: 'WEB_FALLBACK', reason: 'sem celular válido na RF (apenas fixo/vazio)', source: 'none' });
      continue;
    }

    const pk = canonicalPhoneKey(e.phone);
    if (blockedPhones.has(pk)) {
      counts.BLOCKED_CONTADOR++;
      results.push({ cnpj: e.cnpj, nome: e.nome, uf: e.uf, municipio: e.municipio, phone: e.phone, status: 'BLOCKED_CONTADOR', reason: 'número na contador_blocklist.json', source: e.source });
      continue;
    }
    const sharedSet = globalPhoneToCnpjs.get(pk);
    if (sharedSet && sharedSet.size > 1) {
      counts.BLOCKED_CONTADOR++;
      results.push({ cnpj: e.cnpj, nome: e.nome, uf: e.uf, municipio: e.municipio, phone: e.phone, status: 'BLOCKED_CONTADOR', reason: `telefone compartilhado por ${sharedSet.size} CNPJs (provável contador)`, source: e.source });
      continue;
    }
    if (!auditQueue && sentPhones.has(pk)) {
      counts.SKIPPED++;
      results.push({ cnpj: e.cnpj, nome: e.nome, uf: e.uf, municipio: e.municipio, phone: e.phone, status: 'SKIPPED', reason: 'telefone já enviado em sent_log', source: e.source });
      continue;
    }

    counts.DIRECT_RF++;
    results.push({ cnpj: e.cnpj, nome: e.nome, uf: e.uf, municipio: e.municipio, phone: e.phone, status: 'DIRECT_RF', reason: 'celular único ativo e limpo', source: e.source });
  }

  console.log('\n=== RESUMO PRE-FLIGHT ===');
  console.log(`✅ DIRECT_RF (pronto p/ envio): ${counts.DIRECT_RF}`);
  console.log(`🌐 WEB_FALLBACK (buscar site/WA): ${counts.WEB_FALLBACK}`);
  console.log(`🚫 BLOCKED_CONTADOR (bloqueado):  ${counts.BLOCKED_CONTADOR}`);
  console.log(`⏭️  SKIPPED (duplicado/inativo):  ${counts.SKIPPED}`);

  const blockedSample = results.filter((r) => r.status === 'BLOCKED_CONTADOR');
  if (blockedSample.length > 0) {
    console.log('\n🚫 Bloqueados como possível contador:');
    for (const b of blockedSample.slice(0, 10)) {
      console.log(`  - [${b.uf}] ${b.nome} (${b.cnpj}) | ${b.phone} | ${b.reason}`);
    }
  }

  if (outPath) {
    await fs.writeFile(outPath, JSON.stringify({ summary: counts, results }, null, 2), 'utf-8');
    console.log(`\n💾 Relatório salvo em ${outPath}`);
  }
}

main().catch((err) => {
  console.error('Erro no preflight-verify-leads:', err);
  process.exit(1);
});
