import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import editaisData from '../../../../data/editais_prosas.json';
import cnpjCacheData from '../../../../data/cnpj_cache.json';
import {
  DEFAULT_MIN_DEADLINE_DAYS,
  isEditalSuitableForNgos,
  isEditalWithinDeadlineBuffer,
  isNonOscOrgName,
  normalizeText,
  resolveEditalUrl,
  resolveEditalValorBrl
} from '$lib/edital-filters';
import { checkPartnerBlocklist } from '$lib/server/outbound-blocklist';
import { generateBlindTeaserForEdital } from '$lib/server/disparo-helpers';

const UF_IBGE_PREFIX: Record<string, string> = {
  AC: '12', AL: '27', AP: '16', AM: '13', BA: '29', CE: '23', DF: '53', ES: '32', GO: '52',
  MA: '21', MT: '51', MS: '50', MG: '31', PA: '15', PB: '25', PR: '41', PE: '26', PI: '22',
  RJ: '33', RN: '24', RS: '43', RO: '11', RR: '14', SC: '42', SP: '35', SE: '28', TO: '17'
};

const PREFIX_TO_UF: Record<string, string> = Object.fromEntries(
  Object.entries(UF_IBGE_PREFIX).map(([uf, code]) => [code, uf])
);

const UF_FULL_NAME: Record<string, string> = {
  AC: 'acre', AL: 'alagoas', AP: 'amapa', AM: 'amazonas', BA: 'bahia', CE: 'ceara', DF: 'distrito federal',
  ES: 'espirito santo', GO: 'goias', MA: 'maranhao', MT: 'mato grosso', MS: 'mato grosso do sul',
  MG: 'minas gerais', PA: 'para', PB: 'paraiba', PR: 'parana', PE: 'pernambuco', PI: 'piaui',
  RJ: 'rio de janeiro', RN: 'rio grande do norte', RS: 'rio grande do sul', RO: 'rondonia',
  RR: 'roraima', SC: 'santa catarina', SP: 'sao paulo', SE: 'sergipe', TO: 'tocantins'
};

const EXCLUDE_ORG_KEYWORDS = [
  'igreja', 'paroquia', 'diocese', 'mitra', 'evangelic', 'batista', 'assembleia de deus',
  'sindicato', 'partido', 'diretorio', 'clube', 'atletic', 'futebol', 'pesca esportiva',
  'condominio', 'pais e mestres', 'apm', 'caixa escolar', 'ctg ', 'piquete', 'rodeio',
  'motoclube', 'rotary', 'lions', 'maconica', 'camara de comercio', 'cdl', 'advogados',
  'engenharia', 'pos-graduandos', 'estudantes', 'gremio', 'caminhoneiros', 'taxistas'
];

const THEME_KEYWORDS: Record<string, string[]> = {
  agro: ['agroecologia', 'agricultura familiar', 'agricultura ecologica', 'produtores rurais', 'desenvolvimento rural', 'sementes'],
  meio_ambiente: ['meio ambiente', 'conservacao ambiental', 'biodiversidade', 'mata atlantica', 'pampa', 'reflorestamento', 'socioambiental'],
  mulheres: ['mulheres', 'equidade de genero', 'defesa da mulher', 'amparo a mulher', 'empreendedorismo feminino'],
  educacao_esporte: ['educacao', 'juventude', 'esporte', 'cultura', 'crianca e adolescente'],
  saude: ['saude', 'hospital', 'filantropico', 'apoio a pacientes', 'prevencao'],
  assistencia_social: ['assistencia social', 'idosos', 'pessoa com deficiencia', 'inclusao social', 'desenvolvimento comunitario']
};

function extractMobilePhone(rawCandidates: Array<string | null | undefined>): string | null {
  for (const raw of rawCandidates) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!digits) continue;
    let nat = digits;
    if (nat.startsWith('55') && (nat.length === 12 || nat.length === 13)) {
      nat = nat.slice(2);
    }
    if (nat.length === 11 && nat[2] === '9' && ['6', '7', '8', '9'].includes(nat[3])) {
      return `55${nat}`;
    }
    if (nat.length === 10 && ['6', '7', '8', '9'].includes(nat[2])) {
      return `55${nat.slice(0, 2)}9${nat.slice(2)}`;
    }
  }
  return null;
}

function computeExactAge(iso: string | null | undefined, fallbackYear?: number): number {
  if (iso && /^\d{4}-\d{2}-\d{2}/.test(iso)) {
    const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
    const now = new Date();
    let age = now.getFullYear() - y;
    if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) age--;
    return Math.max(0, age);
  }
  if (typeof fallbackYear === 'number' && fallbackYear > 1900) {
    return Math.max(0, new Date().getFullYear() - fallbackYear);
  }
  return 0;
}

async function fetchJson(url: string, timeoutMs = 7000): Promise<any | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'TriadeMatchmaker/1.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function verifyCnpjLive(cnpj: string): Promise<any | null> {
  const fromBrasilApi = await fetchJson(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, 6500);
  if (fromBrasilApi) return fromBrasilApi;
  return await fetchJson(`https://minhareceita.org/${cnpj}`, 6500);
}

export const POST: RequestHandler = async ({ request }) => {
  try {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: 'Corpo JSON inválido.' }, { status: 400 });
    }

    const mode = String(body?.mode || 'edital_sniper').trim();

    // =========================================================================
    // PLAYBOOK B: SMART RADAR — filter audited open editais by criteria
    // =========================================================================
    if (mode === 'smart_radar') {
      const temaQuery = normalizeText(body?.tema || '');
      const minValor = Number(body?.minValorBrl || 0);
      const minDays = Math.max(DEFAULT_MIN_DEADLINE_DAYS, Number(body?.minDays || DEFAULT_MIN_DEADLINE_DAYS));
      const ufs: string[] = Array.isArray(body?.ufs)
        ? body.ufs.map((u: string) => String(u).trim().toUpperCase()).filter(Boolean)
        : [];
      const includeNational = body?.includeNational !== false;
      const includeRolling = body?.includeRolling !== false;

      const themeTokens = temaQuery
        ? [
            ...new Set([
              ...temaQuery.split(/[\s,;/]+/).filter((w) => w.length >= 3),
              ...(THEME_KEYWORDS[temaQuery] || []).flatMap((p) => normalizeText(p).split(/\s+/))
            ])
          ]
        : [];

      const matchedEditais: any[] = [];

      for (const e of editaisData as any[]) {
        if (!isEditalSuitableForNgos(e)) continue;
        const dl = isEditalWithinDeadlineBuffer(e, minDays);
        if (!dl.valid) continue;
        if (!includeRolling && !dl.deadlineIso) continue;

        const dm = e.deep_metadata || {};
        const crit = dm.criterios_eliminatorios || {};
        const est: string[] = Array.isArray(crit.estados_permitidos)
          ? crit.estados_permitidos.map((s: string) => String(s).trim().toUpperCase())
          : [];
        const mun: string[] = Array.isArray(crit.municipios_permitidos) ? crit.municipios_permitidos : [];
        const isNacional = Boolean(crit.abrangencia_nacional) && est.length === 0 && mun.length === 0;

        if (ufs.length > 0) {
          const explicitMatch = est.some((s) => ufs.includes(s));
          if (!explicitMatch && !(includeNational && isNacional)) continue;
        }

        const valor = resolveEditalValorBrl(e);
        if (minValor > 0 && (!valor || valor < minValor)) continue;

        const blob = normalizeText(
          `${e.attributes?.nome || ''} ${(dm.temas_principais || []).join(' ')} ${dm.resumo_objetivo || ''}`
        );
        let themeHits = 0;
        if (themeTokens.length > 0) {
          for (const tk of themeTokens) {
            if (blob.includes(tk)) themeHits++;
          }
          if (themeHits === 0) continue;
        }

        matchedEditais.push({
          id: String(e.id),
          titulo: e.attributes?.nome || String(e.id),
          resumo: String(dm.resumo_objetivo || '').slice(0, 240),
          temas: (dm.temas_principais || []).slice(0, 6),
          prazo: dl.deadlineIso || 'Fluxo contínuo',
          diasRestantes: dl.daysRemaining,
          valorBrl: valor,
          abrangencia: isNacional ? 'Nacional' : est.length ? est.join(', ') : 'Regional',
          estadosPermitidos: est,
          idadeMinimaAnos: crit.idade_minima_cnpj_anos || 2,
          url: resolveEditalUrl(e),
          blindTeaser: generateBlindTeaserForEdital(e, dl.deadlineIso),
          themeHits,
          isExplicitGeo: ufs.length > 0 && est.some((s) => ufs.includes(s))
        });
      }

      matchedEditais.sort((a, b) => {
        if (a.isExplicitGeo !== b.isExplicitGeo) return a.isExplicitGeo ? -1 : 1;
        if (b.themeHits !== a.themeHits) return b.themeHits - a.themeHits;
        return (b.valorBrl || 0) - (a.valorBrl || 0);
      });

      return json({
        ok: true,
        mode: 'smart_radar',
        total: matchedEditais.length,
        editais: matchedEditais.slice(0, 30)
      });
    }

    // =========================================================================
    // PLAYBOOK A (edital_sniper) & PLAYBOOK C (territorio): discover real OSCs
    // =========================================================================
    const editalId = String(body?.editalId || '').trim();
    const selectedEdital = editalId
      ? (editaisData as any[]).find((e) => String(e.id) === editalId)
      : null;

    const crit = selectedEdital?.deep_metadata?.criterios_eliminatorios || {};
    const requestedUfs: string[] = Array.isArray(body?.ufs)
      ? body.ufs.map((u: string) => String(u).trim().toUpperCase()).filter((u: string) => Boolean(UF_IBGE_PREFIX[u]))
      : [];
    const editalUfs: string[] = Array.isArray(crit.estados_permitidos)
      ? crit.estados_permitidos.map((u: string) => String(u).trim().toUpperCase()).filter((u: string) => Boolean(UF_IBGE_PREFIX[u]))
      : [];

    const targetUfs = requestedUfs.length > 0 ? requestedUfs : editalUfs.length > 0 ? editalUfs : ['RS', 'SC', 'PR'];
    const targetUfSet = new Set(targetUfs);
    const minAge = Math.max(
      Number(body?.minAge || 0),
      Number(crit.idade_minima_cnpj_anos || 2)
    );
    const maxLeads = Math.min(40, Math.max(5, Number(body?.limit || 20)));
    const temaInput = String(body?.tema || '').trim();

    // Build focused keywords for IPEA search & scoring
    const rawKeywords: string[] = [];
    if (temaInput && THEME_KEYWORDS[temaInput]) {
      rawKeywords.push(...THEME_KEYWORDS[temaInput]);
    } else if (temaInput) {
      rawKeywords.push(...temaInput.split(/[,;]+/).map((s) => s.trim()).filter(Boolean));
    }
    if (selectedEdital?.deep_metadata?.temas_principais) {
      rawKeywords.push(...selectedEdital.deep_metadata.temas_principais.slice(0, 5));
    }
    const keywords = [...new Set(rawKeywords.map((k) => normalizeText(k)).filter((k) => k.length >= 3))];
    const effectiveKeywords = keywords.length > 0 ? keywords : ['desenvolvimento social', 'meio ambiente', 'agroecologia'];

    const candidatesMap = new Map<string, { cnpj: string; id_osc?: number; nome: string; uf: string; temaHint: string; source: string; score: number }>();

    // 1. Check local cnpj_cache.json first (instant!)
    const cache = (cnpjCacheData || {}) as Record<string, any>;
    for (const entry of Object.values(cache)) {
      const osc = entry?.osc;
      if (!osc || !osc.cnpj) continue;
      const uf = String(osc.uf || '').toUpperCase();
      if (!targetUfSet.has(uf)) continue;
      if (osc.situacao_cadastral && osc.situacao_cadastral !== 'ATIVA') continue;
      const age = computeExactAge(osc.data_inicio_atividade, osc.ano_fundacao);
      if (age < minAge) continue;

      const nome = String(osc.nome || '').trim();
      const norm = normalizeText(`${nome} ${osc.cnae_primario_descricao || ''}`);
      if (isNonOscOrgName(`${nome} ${osc.natureza_juridica || ''}`)) continue;
      if (EXCLUDE_ORG_KEYWORDS.some((w) => norm.includes(w))) continue;

      let hits = 0;
      for (const kw of effectiveKeywords) {
        for (const tok of kw.split(/\s+/).filter((t) => t.length > 3)) {
          if (norm.includes(tok)) hits++;
        }
      }
      if (hits === 0) continue;

      const cleanCnpj = String(osc.cnpj).replace(/\D/g, '').padStart(14, '0');
      if (cleanCnpj.length === 14) {
        candidatesMap.set(cleanCnpj, {
          cnpj: cleanCnpj,
          nome,
          uf,
          temaHint: temaInput || (selectedEdital?.deep_metadata?.temas_principais || []).slice(0, 2).join(', ') || 'Impacto Social',
          source: 'CACHE',
          score: 60 + hits * 10
        });
      }
    }

    // 2. Live IPEA Mapa das OSCs keyword + UF queries (bounded & fast!)
    const ipeaQueries: string[] = [];
    for (const uf of targetUfs.slice(0, 3)) {
      const ufName = UF_FULL_NAME[uf] || uf.toLowerCase();
      for (const kw of effectiveKeywords.slice(0, 3)) {
        ipeaQueries.push(`${kw} ${ufName}`);
      }
    }

    await Promise.all(
      ipeaQueries.slice(0, 9).map(async (q) => {
        const arr = await fetchJson(`https://mapaosc.ipea.gov.br/api/api/busca/osc/${encodeURIComponent(q)}`, 8000);
        if (!Array.isArray(arr)) return;
        for (const item of arr) {
          const muniCode = String(item.cd_municipio || '');
          const uf = PREFIX_TO_UF[muniCode.slice(0, 2)] || '';
          if (!uf || !targetUfSet.has(uf)) continue;
          if (Number(item.cd_situacao_cadastral) !== 2) continue;
          const age = computeExactAge(item.dt_fundacao_osc);
          if (age < minAge) continue;

          const nat = normalizeText(item.tx_nome_natureza_juridica_osc || '');
          if (!nat.includes('associacao privada') && !nat.includes('fundacao privada') && !nat.includes('organizacao social')) {
            continue;
          }

          const nome = String(item.tx_razao_social_osc || item.tx_nome_osc || '').trim();
          const norm = normalizeText(nome);
          if (isNonOscOrgName(`${nome} ${item.tx_nome_natureza_juridica_osc || ''}`)) continue;
          if (EXCLUDE_ORG_KEYWORDS.some((w) => norm.includes(w))) continue;

          const cleanCnpj = String(item.cd_identificador_osc || '').replace(/\D/g, '').padStart(14, '0');
          if (cleanCnpj.length !== 14 || candidatesMap.has(cleanCnpj)) continue;

          candidatesMap.set(cleanCnpj, {
            cnpj: cleanCnpj,
            id_osc: item.id_osc,
            nome,
            uf,
            temaHint: temaInput || (selectedEdital?.deep_metadata?.temas_principais || []).slice(0, 2).join(', ') || 'Impacto Social',
            source: 'IPEA',
            score: 85
          });
        }
      })
    );

    // 3. Verify top candidates via Receita Federal live (bounded to max 30 lookups in batches of 5)
    const rankedCandidates = [...candidatesMap.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(35, maxLeads * 2));

    const verifiedLeads: any[] = [];
    const seenPhones = new Set<string>();

    for (let i = 0; i < rankedCandidates.length && verifiedLeads.length < maxLeads; i += 5) {
      const chunk = rankedCandidates.slice(i, i + 5);
      const chunkRes = await Promise.all(
        chunk.map(async (c) => {
          const rf = await verifyCnpjLive(c.cnpj);
          if (!rf) return null;

          const sit = String(rf.descricao_situacao_cadastral || '').toUpperCase();
          const uf = String(rf.uf || '').toUpperCase();
          if (sit !== 'ATIVA' || !targetUfSet.has(uf)) return null;

          const age = computeExactAge(rf.data_inicio_atividade);
          if (age < minAge) return null;

          const nome = String(rf.razao_social || c.nome || '').trim();
          if (isNonOscOrgName(`${nome} ${rf.natureza_juridica || ''}`)) return null;

          let mobile = extractMobilePhone([rf.ddd_telefone_1, rf.ddd_telefone_2]);
          if (!mobile && c.id_osc) {
            const contato = await fetchJson(`https://mapaosc.ipea.gov.br/api/api/osc/contato/${c.id_osc}`, 5000);
            if (contato) {
              mobile = extractMobilePhone([contato.tx_telefone, contato.tx_telefone_2, contato.tx_celular]);
            }
          }
          if (!mobile) return null;

          const partnerCheck = await checkPartnerBlocklist({ cnpj: c.cnpj, phone: mobile, nome });
          if (partnerCheck.blocked) return null;

          return {
            cnpj: c.cnpj,
            nome,
            uf,
            municipio: String(rf.municipio || '').trim(),
            idade_anos: age,
            natureza_juridica: rf.natureza_juridica || 'Associação Privada',
            cnae: rf.cnae_fiscal_descricao || '',
            phone: mobile,
            email: String(rf.email || '').toLowerCase(),
            tema: c.temaHint,
            source: c.source,
            score: c.score
          };
        })
      );

      for (const item of chunkRes) {
        if (!item) continue;
        const pKey = `${item.phone.slice(0, 4)}${item.phone.slice(-8)}`;
        if (seenPhones.has(pKey)) continue;
        seenPhones.add(pKey);
        verifiedLeads.push(item);
        if (verifiedLeads.length >= maxLeads) break;
      }
    }

    const dl = selectedEdital ? isEditalWithinDeadlineBuffer(selectedEdital, DEFAULT_MIN_DEADLINE_DAYS) : null;
    const blindTeaser = selectedEdital ? generateBlindTeaserForEdital(selectedEdital, dl?.deadlineIso || null) : '';

    return json({
      ok: true,
      mode,
      totalChecked: rankedCandidates.length,
      leads: verifiedLeads,
      editalContext: selectedEdital
        ? {
            id: String(selectedEdital.id),
            titulo: selectedEdital.attributes?.nome || String(selectedEdital.id),
            prazo: dl?.deadlineIso || 'Fluxo contínuo',
            valorBrl: resolveEditalValorBrl(selectedEdital),
            blindTeaser,
            temas: (selectedEdital.deep_metadata?.temas_principais || []).slice(0, 5)
          }
        : null
    });
  } catch (err: any) {
    return json({ ok: false, error: err?.message || 'Erro ao descobrir OSCs para Disparo.' }, { status: 500 });
  }
};
