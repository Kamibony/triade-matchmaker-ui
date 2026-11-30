import { google } from 'googleapis';
import { getBrazilPhoneVariants } from '../phone-utils';

const DEFAULT_MONITOR_SHEET_ID = '1okK96biPmEpSwxFYFakvjfdfaFJ6tM5DKE9A_64DMAU';

export interface PartnerBlockEntry {
  cnpj: string;
  phoneVariants: string[];
  nomeNorm: string;
  parceiro: string;
  observacao: string;
}

const HARD_PARTNER_BLOCKLIST: PartnerBlockEntry[] = [
  {
    cnpj: '01203327000980',
    phoneVariants: getBrazilPhoneVariants('558134196700'),
    nomeNorm: 'cesar centro de estudos e sistemas avancados do recife',
    parceiro: 'Exclusão Permanente (CESAR)',
    observacao: 'Bot institucional / bloqueio definitivo'
  }
];

let cachedEntries: PartnerBlockEntry[] = [...HARD_PARTNER_BLOCKLIST];
let lastSyncAt = 0;
const CACHE_TTL_MS = 60_000;

function normalizeText(raw: string | null | undefined): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

function normalizeCnpj(raw: string | null | undefined): string {
  return String(raw || '').replace(/\D/g, '');
}

function getGoogleSheetsAuth() {
  const credsEnv = (process.env.GCP_DRIVE_CREDENTIALS || '').trim();
  if (!credsEnv) return null;

  const credentials = JSON.parse(credsEnv);
  if (credentials.refreshToken && credentials.clientId && credentials.clientSecret) {
    const auth = new google.auth.OAuth2(credentials.clientId, credentials.clientSecret);
    auth.setCredentials({ refresh_token: credentials.refreshToken });
    return auth;
  }

  if (credentials.private_key && credentials.client_email) {
    return new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly']
    });
  }

  return null;
}

/**
 * Syncs optional Google Sheet tab `Blocklist_Parceiros!A2:E`
 * Columns: CNPJ | Telefone | Nome_OSC | Parceiro_Origem (Tríade/Somax/Pulsar/Lusmar) | Observacao
 */
export async function syncPartnerBlocklist(force = false): Promise<PartnerBlockEntry[]> {
  const now = Date.now();
  if (!force && lastSyncAt > 0 && now - lastSyncAt < CACHE_TTL_MS) {
    return cachedEntries;
  }

  const fresh: PartnerBlockEntry[] = [...HARD_PARTNER_BLOCKLIST];

  try {
    const auth = getGoogleSheetsAuth();
    if (auth) {
      const spreadsheetId =
        (process.env.WHATSAPP_MONITOR_SHEET_ID || '').trim() ||
        DEFAULT_MONITOR_SHEET_ID;
      const sheets = google.sheets({ version: 'v4', auth });
      const res = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: 'Blocklist_Parceiros!A2:E'
      });

      for (const row of res.data.values || []) {
        const cnpj = normalizeCnpj(row[0]);
        const phoneVariants = getBrazilPhoneVariants(row[1]);
        const nomeNorm = normalizeText(row[2]);
        const parceiro = String(row[3] || 'Parceiro / Cliente').trim();
        const observacao = String(row[4] || '').trim();
        if (!cnpj && phoneVariants.length === 0 && !nomeNorm) continue;
        fresh.push({ cnpj, phoneVariants, nomeNorm, parceiro, observacao });
      }
      lastSyncAt = now;
    }
  } catch (err: any) {
    // Tab Blocklist_Parceiros may not exist yet — non-fatal, keep hardcoded entries
    const msg = String(err?.message || err);
    if (!msg.includes('Unable to parse range')) {
      console.warn('[outbound-blocklist] Aviso ao ler Blocklist_Parceiros:', msg);
    }
    lastSyncAt = now;
  }

  cachedEntries = fresh;
  return cachedEntries;
}

export async function checkPartnerBlocklist(params: {
  cnpj?: string | null;
  phone?: string | null;
  nome?: string | null;
  name?: string | null;
}): Promise<{ blocked: boolean; parceiro?: string; reason?: string }> {
  const entries = await syncPartnerBlocklist();
  const targetCnpj = normalizeCnpj(params.cnpj);
  const targetPhones = new Set(getBrazilPhoneVariants(params.phone));
  const targetNome = normalizeText(params.nome || params.name);

  for (const entry of entries) {
    if (targetCnpj.length === 14 && entry.cnpj && entry.cnpj === targetCnpj) {
      return {
        blocked: true,
        parceiro: entry.parceiro,
        reason: `Conflito de carteira (${entry.parceiro}) — CNPJ ${targetCnpj}`
      };
    }
    if (targetPhones.size > 0 && entry.phoneVariants.some((p) => targetPhones.has(p))) {
      return {
        blocked: true,
        parceiro: entry.parceiro,
        reason: `Conflito de carteira (${entry.parceiro}) — telefone bloqueado`
      };
    }
    if (targetNome && targetNome.length >= 6 && entry.nomeNorm && entry.nomeNorm.length >= 6) {
      if (targetNome === entry.nomeNorm || targetNome.includes(entry.nomeNorm) || entry.nomeNorm.includes(targetNome)) {
        return {
          blocked: true,
          parceiro: entry.parceiro,
          reason: `Conflito de carteira (${entry.parceiro}) — organização listada`
        };
      }
    }
  }

  return { blocked: false };
}
