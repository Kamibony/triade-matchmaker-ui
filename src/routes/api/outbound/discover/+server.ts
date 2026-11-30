import { json } from '@sveltejs/kit';
import editaisData from '../../../../data/editais_prosas.json';
import cnpjCacheData from '../../../../data/cnpj_cache.json';
import { calculateMatches } from '../../../../lib/matcher';
import {
  DEFAULT_MIN_DEADLINE_DAYS,
  PORTUGUESE_STOPWORDS,
  isEditalSuitableForNgos,
  isEditalWithinDeadlineBuffer,
  isNonOscOrgName,
  normalizeText,
  resolveEditalDeadlineIso,
  resolveEditalUrl,
  resolveEditalValorBrl
} from '$lib/edital-filters';
import { checkPartnerBlocklist } from '$lib/server/outbound-blocklist';

async function fetchJsonWithTimeout(url: string, timeoutMs = 5000) {
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'TriadeMatchmaker/1.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function fisherYatesShuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function exactAgeFromIso(iso: string | null | undefined, fallbackYear?: number): number | undefined {
  if (iso && /^\d{4}-\d{2}-\d{2}/.test(iso)) {
    const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
    const now = new Date();
    let age = now.getFullYear() - y;
    if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) age -= 1;
    return Math.max(0, age);
  }
  if (typeof fallbackYear === 'number' && fallbackYear >= 1900 && fallbackYear <= new Date().getFullYear()) {
    return Math.max(0, new Date().getFullYear() - fallbackYear);
  }
  return undefined;
}

export async function POST({ request }) {
  try {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Corpo JSON inválido.' }, { status: 400 });
    }

    const { editalId, edital: providedEdital, customKeywords, targetUf, targetMunicipio } = body || {};

    let edital = providedEdital;

    if (!edital && editalId) {
      const rawEdital = (editaisData as any[]).find(
        (e: any) => e.id === editalId || String(e.id) === String(editalId)
      );
      if (rawEdital) {
        if (!isEditalSuitableForNgos(rawEdital)) {
          return json(
            { error: 'Este edital não é elegível para OSCs (ex.: bolsa, patrocínio corporativo ou licitação).' },
            { status: 422 }
          );
        }
        const deadlineCheck = isEditalWithinDeadlineBuffer(rawEdital, DEFAULT_MIN_DEADLINE_DAYS);
        if (!deadlineCheck.valid) {
          return json(
            { error: `Edital fora da janela mínima de ${DEFAULT_MIN_DEADLINE_DAYS} dias (${deadlineCheck.reason}).` },
            { status: 422 }
          );
        }
        edital = {
          id: rawEdital.id,
          titulo: rawEdital.titulo || rawEdital.attributes?.nome || 'Edital Sem Título',
          pdf_link: resolveEditalUrl(rawEdital),
          resumo_objetivo:
            rawEdital.resumo_objetivo || rawEdital.deep_metadata?.resumo_objetivo || rawEdital.attributes?.resumo || '',
          temas_principais: rawEdital.temas_principais || rawEdital.deep_metadata?.temas_principais || [],
          prazo_de_inscricao: resolveEditalDeadlineIso(rawEdital),
          valor_maximo_ou_global_reais: resolveEditalValorBrl(rawEdital),
          deep_metadata: rawEdital.deep_metadata
        };
      }
    }

    if (!edital) {
      return json({ error: 'Edital não encontrado' }, { status: 404 });
    }

    if (!edital.temas_principais && edital.deep_metadata?.temas_principais) {
      edital.temas_principais = edital.deep_metadata.temas_principais;
    }
    if (!edital.resumo_objetivo && edital.deep_metadata?.resumo_objetivo) {
      edital.resumo_objetivo = edital.deep_metadata.resumo_objetivo;
    }

    const criterios = edital.deep_metadata?.criterios_eliminatorios || {};
    const cache = (cnpjCacheData || {}) as Record<string, any>;
    const candidateOscs: any[] = [];
    const seenCnpjs = new Set<string>();

    // 1. Pull eligible cached OSCs FIRST (instant, respects ALL estados_permitidos & municipios_permitidos!)
    const allCached: any[] = [];
    for (const entry of Object.values(cache)) {
      const osc = entry?.osc;
      if (!osc || !osc.cnpj) continue;
      if (osc.situacao_cadastral && osc.situacao_cadastral !== 'ATIVA') continue;
      if (isNonOscOrgName(`${osc.nome || ''} ${osc.natureza_juridica || ''}`)) continue;
      if (targetUf && String(osc.uf || '').toUpperCase() !== String(targetUf).trim().toUpperCase()) continue;
      if (targetMunicipio && normalizeText(osc.municipio) !== normalizeText(targetMunicipio)) continue;
      allCached.push({
        ...osc,
        cnae_principal: osc.cnae_primario_descricao || '',
        idade_anos: exactAgeFromIso(osc.data_inicio_atividade, osc.ano_fundacao)
      });
    }

    // Run core calculateMatches() on cached pool!
    const eligibleCached = edital.deep_metadata?.criterios_eliminatorios
      ? calculateMatches(edital.deep_metadata, allCached).filter((m: any) => m.eligibility?.isEligible)
      : allCached;

    for (const osc of fisherYatesShuffle(eligibleCached).slice(0, 140)) {
      const cnpj = String(osc.cnpj).replace(/\D/g, '');
      if (cnpj && !seenCnpjs.has(cnpj)) {
        seenCnpjs.add(cnpj);
        candidateOscs.push(osc);
      }
    }

    // 2. Supplement with bounded live IPEA + BrasilAPI lookups (max 15 lookups in parallel batches of 5 -> never times out!)
    if (candidateOscs.length < 25) {
      const UF_IBGE_CODE: Record<string, string> = {
        AC: '12', AL: '27', AP: '16', AM: '13', BA: '29', CE: '23', DF: '53', ES: '32', GO: '52',
        MA: '21', MT: '51', MS: '50', MG: '31', PA: '15', PB: '25', PR: '41', PE: '26', PI: '22',
        RJ: '33', RN: '24', RS: '43', RO: '11', RR: '14', SC: '42', SP: '35', SE: '28', TO: '17'
      };

      const rawMuniInput = targetMunicipio || (criterios.municipios_permitidos?.length > 0 ? criterios.municipios_permitidos[0] : '');
      const muniMatch = String(rawMuniInput).trim().match(/^(.*?)\s*(?:-|\/)\s*([A-Za-z]{2})$/);
      const effectiveMunicipio = muniMatch ? muniMatch[1].trim() : String(rawMuniInput).trim();
      const muniUfHint = muniMatch ? muniMatch[2].toUpperCase() : '';
      const effectiveUf = String(
        targetUf || (criterios.estados_permitidos?.length > 0 ? criterios.estados_permitidos[0] : '') || muniUfHint
      )
        .trim()
        .toUpperCase();

      let ipeaResults: any[] = [];
      if (effectiveMunicipio) {
        const muniData = await fetchJsonWithTimeout(
          `https://mapaosc.ipea.gov.br/api/api/busca/municipio/${encodeURIComponent(effectiveMunicipio)}`
        );
        if (Array.isArray(muniData) && muniData.length > 0) {
          const normCity = normalizeText(effectiveMunicipio);
          const bestMuni =
            (effectiveUf &&
              muniData.find(
                (m: any) =>
                  normalizeText(m.edmu_nm_municipio) === normCity && String(m.eduf_sg_uf || '').toUpperCase() === effectiveUf
              )) ||
            muniData.find((m: any) => normalizeText(m.edmu_nm_municipio) === normCity) ||
            muniData[0];
          if (bestMuni?.edmu_cd_municipio) {
            ipeaResults =
              (await fetchJsonWithTimeout(
                `https://mapaosc.ipea.gov.br/api/api/geo/oscs/municipio/${bestMuni.edmu_cd_municipio}`
              )) || [];
          }
        }
      } else if (effectiveUf && UF_IBGE_CODE[effectiveUf]) {
        ipeaResults =
          (await fetchJsonWithTimeout(
            `https://mapaosc.ipea.gov.br/api/api/geo/oscs/estado/${UF_IBGE_CODE[effectiveUf]}`
          )) || [];
      }

      const liveSample = Array.isArray(ipeaResults) ? fisherYatesShuffle(ipeaResults).slice(0, 15) : [];
      const liveEnriched: any[] = [];

      for (let i = 0; i < liveSample.length; i += 5) {
        const chunk = liveSample.slice(i, i + 5);
        const results = await Promise.allSettled(
          chunk.map(async (osc: any) => {
            const oscId = osc.id_osc || osc.cd_identificador_osc;
            const header = await fetchJsonWithTimeout(`https://mapaosc.ipea.gov.br/api/api/osc/cabecalho/${oscId}`);
            const realCnpj = header?.cd_identificador_osc
              ? String(header.cd_identificador_osc).replace(/\D/g, '').padStart(14, '0')
              : '';
            if (!realCnpj || seenCnpjs.has(realCnpj)) return null;

            const cachedEntry = cache[realCnpj]?.osc;
            if (cachedEntry) return cachedEntry;

            const res = await fetchJsonWithTimeout(`https://brasilapi.com.br/api/cnpj/v1/${realCnpj}`);
            if (!res || res.descricao_situacao_cadastral !== 'ATIVA') return null;

            return {
              cnpj: realCnpj,
              nome: res.razao_social,
              uf: res.uf,
              municipio: res.municipio,
              natureza_juridica: res.natureza_juridica,
              data_inicio_atividade: res.data_inicio_atividade,
              ano_fundacao: res.data_inicio_atividade
                ? parseInt(String(res.data_inicio_atividade).split('-')[0], 10)
                : undefined,
              idade_anos: exactAgeFromIso(res.data_inicio_atividade),
              cnae_principal: res.cnae_fiscal_descricao || '',
              cnae_primario_descricao: res.cnae_fiscal_descricao || '',
              cnae_secundario_descricao: Array.isArray(res.cnaes_secundarios)
                ? res.cnaes_secundarios.map((c: any) => c.descricao).join(', ')
                : '',
              situacao_cadastral: res.descricao_situacao_cadastral,
              official_contacts: {
                ddd_telefone_1: res.ddd_telefone_1,
                ddd_telefone_2: res.ddd_telefone_2,
                email: res.email
              }
            };
          })
        );

        for (const r of results) {
          if (r.status === 'fulfilled' && r.value && !isNonOscOrgName(`${r.value.nome} ${r.value.natureza_juridica}`)) {
            liveEnriched.push(r.value);
          }
        }
      }

      const eligibleLive = edital.deep_metadata?.criterios_eliminatorios
        ? calculateMatches(edital.deep_metadata, liveEnriched).filter((m: any) => m.eligibility?.isEligible)
        : liveEnriched;

      for (const osc of eligibleLive) {
        const cnpj = String(osc.cnpj).replace(/\D/g, '');
        if (cnpj && !seenCnpjs.has(cnpj)) {
          seenCnpjs.add(cnpj);
          candidateOscs.push(osc);
        }
      }
    }

    // 3. Deduplicated word-boundary keyword scoring
    const editalKeywordsText = `${(edital.temas_principais || []).join(' ')} ${edital.resumo_objetivo || ''} ${edital.titulo || ''}`;
    const baseTokens = new Set(
      normalizeText(editalKeywordsText)
        .split(/[\s,.;:/()-]+/)
        .filter((t) => t.length > 3 && !PORTUGUESE_STOPWORDS.has(t))
    );
    const customTokenSet = new Set(
      normalizeText(customKeywords)
        .split(/[\s,.;:/()-]+/)
        .filter((t) => t.length > 3 && !PORTUGUESE_STOPWORDS.has(t))
    );

    const baseMatchers = [...baseTokens].map((t) => new RegExp(`\\b${escapeRegExp(t)}`, 'i'));
    const customMatchers = [...customTokenSet].map((t) => new RegExp(`\\b${escapeRegExp(t)}`, 'i'));

    const scoredOscs = candidateOscs
      .map((osc) => {
        const oscText = normalizeText(
          `${osc.nome || ''} ${osc.cnae_primario_descricao || ''} ${osc.cnae_secundario_descricao || ''}`
        );
        let keywordScore = 0;
        for (const rx of baseMatchers) {
          if (rx.test(oscText)) keywordScore += 50;
        }
        for (const rx of customMatchers) {
          if (rx.test(oscText)) keywordScore += 80;
        }
        if (keywordScore === 0) return { osc, heuristicScore: 0 };

        const age = typeof osc.idade_anos === 'number' ? osc.idade_anos : 0;
        const hasPhone = Boolean(osc.official_contacts?.ddd_telefone_1 || osc.official_contacts?.ddd_telefone_2);
        return { osc, heuristicScore: keywordScore + Math.min(age, 20) + (hasPhone ? 25 : 0) };
      })
      .filter((item) => item.heuristicScore > 0);

    scoredOscs.sort((a, b) => b.heuristicScore - a.heuristicScore);

    // 4. Filter out Partner/Client Blocklist & CESAR before returning top 8
    const topOscs: any[] = [];
    for (const item of scoredOscs) {
      const phone = item.osc.official_contacts?.ddd_telefone_1 || item.osc.official_contacts?.ddd_telefone_2;
      const blocked = await checkPartnerBlocklist({
        cnpj: item.osc.cnpj,
        phone,
        nome: item.osc.nome
      });
      if (blocked.blocked) continue;
      topOscs.push(item.osc);
      if (topOscs.length >= 8) break;
    }

    return json({ topOscs, edital });
  } catch (error: any) {
    console.error('Discover API Error:', error);
    return json({ error: 'Erro interno ao descobrir OSCs para este edital.' }, { status: 500 });
  }
}
