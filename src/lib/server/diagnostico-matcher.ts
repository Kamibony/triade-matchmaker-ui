import { calculateMatches } from '../matcher';
import editaisData from '../../data/editais_prosas.json';
import {
  DEFAULT_MIN_DEADLINE_DAYS,
  PORTUGUESE_STOPWORDS,
  isAudiovisualMismatch,
  isEditalSuitableForNgos,
  isEditalWithinDeadlineBuffer,
  normalizeText,
  resolveEditalUrl,
  resolveEditalValorBrl
} from '../edital-filters';
import { AREAS_ATUACAO_OPTIONS, type PorteOrcamento } from '../diagnostico-scoring';

export interface MatchedEditalItem {
  id: string;
  titulo: string;
  patrocinador: string;
  prazo: string;
  valor: number | null;
  abrangencia: string;
  nacional: boolean;
  url: string;
  resumo: string;
  score: number;
}

const UF_SPECIFIC_CUES: Record<string, string[]> = {
  AC: ['acre', 'rio branco'],
  AL: ['alagoas', 'maceio'],
  AM: ['amazonas', 'manaus'],
  AP: ['amapa', 'macapa'],
  BA: ['bahia', 'salvador', 'camacari', 'feira de santana', 'muba', 'ufba', 'museu de arte da barra'],
  CE: ['ceara', 'fortaleza', 'secult ce', 'ufc'],
  DF: ['distrito federal', 'brasilia', 'unb'],
  ES: ['espirito santo', 'vitoria', 'ufes'],
  GO: ['goias', 'goiania', 'ufg', 'seacult'],
  MA: ['maranhao', 'sao luis'],
  MG: ['minas gerais', 'belo horizonte', 'ufmg', 'uberlandia'],
  MS: ['mato grosso do sul', 'campo grande'],
  MT: ['mato grosso', 'cuiaba'],
  PA: ['para ', 'belem', 'santarem', 'ufpa'],
  PB: ['paraiba', 'joao pessoa', 'campina grande', 'ufpb'],
  PE: ['pernambuco', 'recife', 'olinda', 'ufpe'],
  PI: ['piaui', 'teresina'],
  PR: ['parana', 'curitiba', 'londrina', 'maringa', 'ufpr'],
  RJ: ['rio de janeiro', 'niteroi', 'ufrj'],
  RN: ['rio grande do norte', 'natal', 'ufrn'],
  RO: ['rondonia', 'porto velho'],
  RR: ['roraima', 'boa vista'],
  RS: ['rio grande do sul', 'porto alegre', 'ufrgs'],
  SC: ['santa catarina', 'florianopolis', 'chapeco', 'ufsc'],
  SE: ['sergipe', 'aracaju', 'ufs'],
  SP: ['sao paulo', 'campinas', 'sao jose dos campos', 'proac', 'fapesp'],
  TO: ['tocantins', 'palmas']
};

const ALL_UFS = Object.keys(UF_SPECIFIC_CUES);

/**
 * Guards against editais whose Gemini metadata mistakenly marked `abrangencia_nacional = true`
 * even though the title or Prosas `locais` clearly restricts them to a specific foreign state/city
 * (e.g. "Salvador/BA", "Centro Cultural UFG", "MUBA").
 */
export function hasForeignGeographicConflict(edital: any, oscUf: string): boolean {
  const targetUf = String(oscUf || '').trim().toUpperCase();
  if (!targetUf || targetUf.length !== 2) return false;

  const titleRaw = String(edital?.attributes?.nome || '');
  const titleNorm = ` ${normalizeText(titleRaw)} `;
  const locaisRaw = Array.isArray(edital?.attributes?.locais)
    ? edital.attributes.locais.join(' ')
    : String(edital?.attributes?.locais || '');
  const locaisNorm = ` ${normalizeText(locaisRaw)} `;

  // 1. Explicit "/UF" or "- UF" in the title (e.g. "Salvador/BA", "Curitiba - PR")
  const slashUfMatches = [...titleRaw.matchAll(/(?:\/|\s-\s|\()([A-Z]{2})(?:\)|\b)/g)].map((m) => m[1]);
  const validSlashUfs = slashUfMatches.filter((u) => ALL_UFS.includes(u));
  if (validSlashUfs.length > 0 && !validSlashUfs.includes(targetUf)) {
    return true;
  }

  // 2. Explicit foreign city/university/state cues in title (when targetUf is NOT mentioned)
  const targetCues = UF_SPECIFIC_CUES[targetUf] || [];
  const mentionsTargetInTitle =
    targetCues.some((cue) => titleNorm.includes(` ${cue}`) || titleNorm.includes(cue)) ||
    titleNorm.includes(` ${targetUf.toLowerCase()} `);

  if (!mentionsTargetInTitle) {
    for (const [uf, cues] of Object.entries(UF_SPECIFIC_CUES)) {
      if (uf === targetUf) continue;
      for (const cue of cues) {
        const pattern = new RegExp(`(^|[^a-z])${cue.trim()}([^a-z]|$)`);
        if (pattern.test(titleNorm)) {
          return true;
        }
      }
    }
  }

  // 3. Prosas `attributes.locais` check: if locais lists specific Brazilian states/cities and NOT Brasil/Nacional/targetUf
  if (locaisNorm.trim().length > 2 && !locaisNorm.includes('brasil') && !locaisNorm.includes('nacional') && !locaisNorm.includes('todos')) {
    const mentionsTargetInLocais =
      targetCues.some((cue) => locaisNorm.includes(cue.trim())) ||
      new RegExp(`(^|[^a-z])${targetUf.toLowerCase()}([^a-z]|$)`).test(locaisNorm);

    if (!mentionsTargetInLocais) {
      const mentionsSomeOtherUf = ALL_UFS.some((uf) => {
        if (uf === targetUf) return false;
        const cues = UF_SPECIFIC_CUES[uf] || [];
        return (
          cues.some((cue) => new RegExp(`(^|[^a-z])${cue.trim()}([^a-z]|$)`).test(locaisNorm)) ||
          new RegExp(`(?:\\/|-|\\s)${uf.toLowerCase()}(?:\\s|,|$)`).test(locaisNorm)
        );
      });
      if (mentionsSomeOtherUf) return true;
    }
  }

  return false;
}

export function normalizePorteFromLabel(raw: string | null | undefined): PorteOrcamento {
  const s = normalizeText(raw || '');
  if (s.includes('acima') || s.includes('2 milh')) return 'acima_2m';
  if (s.includes('500 mil') && s.includes('2 milh')) return '500k_2m';
  if (s.includes('100 mil') && s.includes('500 mil')) return '100k_500k';
  if (s === 'ate_100k' || s === '100k_500k' || s === '500k_2m' || s === 'acima_2m') {
    return s as PorteOrcamento;
  }
  return 'ate_100k';
}

export function mapAreaLabelsToIds(areasRaw: string[] | string): string[] {
  const list = Array.isArray(areasRaw)
    ? areasRaw
    : String(areasRaw || '')
        .split(/[|;,]/)
        .map((s) => s.trim())
        .filter(Boolean);

  const ids = new Set<string>();
  for (const item of list) {
    const norm = normalizeText(item);
    if (!norm) continue;
    const byId = AREAS_ATUACAO_OPTIONS.find((opt) => opt.id === item || normalizeText(opt.id) === norm);
    if (byId) {
      ids.add(byId.id);
      continue;
    }
    const byLabel = AREAS_ATUACAO_OPTIONS.find(
      (opt) => normalizeText(opt.label).includes(norm) || norm.includes(normalizeText(opt.label))
    );
    if (byLabel) {
      ids.add(byLabel.id);
      continue;
    }
    // Partial keyword match
    for (const opt of AREAS_ATUACAO_OPTIONS) {
      if (opt.keywords.some((kw) => norm.includes(normalizeText(kw)))) {
        ids.add(opt.id);
      }
    }
  }
  return [...ids];
}

export function findTopOpenEditaisForOsc(
  params: {
    cnpj: string;
    nome: string;
    uf: string;
    municipio: string;
    natureza_juridica: string;
    idade_anos: number;
    cnae_principal: string;
    areas: string[];
    necessidade_principal: string;
    porte_orcamento: PorteOrcamento;
  },
  limit = 3
): MatchedEditalItem[] {
  const areaKeywords = params.areas.flatMap((id) => {
    const found = AREAS_ATUACAO_OPTIONS.find((a) => a.id === id);
    return found ? [...found.keywords, normalizeText(found.label)] : [normalizeText(id)];
  });

  const oscProfile: any = {
    cnpj: params.cnpj,
    nome: params.nome,
    uf: params.uf,
    municipio: params.municipio,
    natureza_juridica: params.natureza_juridica,
    cnae_principal: params.cnae_principal,
    idade_anos: params.idade_anos,
    foco_atividades: `${areaKeywords.join(' ')} ${params.necessidade_principal} ${params.cnae_principal}`
  };

  const contextTokens = [
    ...new Set(
      normalizeText(`${areaKeywords.join(' ')} ${params.necessidade_principal} ${params.cnae_principal}`)
        .split(/[\s,.;:()/-]+/)
        .filter((w) => w.length > 3 && !PORTUGUESE_STOPWORDS.has(w))
    )
  ];

  const ranked: MatchedEditalItem[] = [];

  for (const edital of editaisData as any[]) {
    if (!isEditalSuitableForNgos(edital)) continue;

    // Unified 21-day BRT deadline check (including full_text header parsing)
    const deadlineCheck = isEditalWithinDeadlineBuffer(edital, DEFAULT_MIN_DEADLINE_DAYS);
    if (!deadlineCheck.valid) continue;

    // Geographic sanity filter (blocks foreign city/state editais mistakenly flagged national)
    if (hasForeignGeographicConflict(edital, params.uf)) continue;

    const matchResult = calculateMatches(edital.deep_metadata, [oscProfile]);
    if (!matchResult.length || !matchResult[0].eligibility.isEligible) continue;

    if (isAudiovisualMismatch(edital, params.areas, `${params.necessidade_principal} ${params.cnae_principal}`)) {
      continue;
    }

    const temasNorm = normalizeText((edital.deep_metadata.temas_principais || []).join(' '));
    const resumoNorm = normalizeText(`${edital.attributes?.nome || ''} ${edital.deep_metadata.resumo_objetivo || ''}`);

    let themeScore = 0;
    let themeHits = 0;
    for (const token of contextTokens) {
      if (temasNorm.includes(token)) {
        themeScore += 30;
        themeHits++;
      } else if (resumoNorm.includes(token)) {
        themeScore += 12;
        themeHits++;
      }
    }

    if (contextTokens.length > 0 && themeHits === 0) continue;

    const crit = edital.deep_metadata.criterios_eliminatorios;
    const hasExplicitGeo =
      (Array.isArray(crit?.estados_permitidos) && crit.estados_permitidos.length > 0) ||
      (Array.isArray(crit?.municipios_permitidos) && crit.municipios_permitidos.length > 0);
    const nacional = Boolean(crit?.abrangencia_nacional) && !hasExplicitGeo;

    const regionalBonus = nacional ? 10 : 30;
    const deadlineBonus = deadlineCheck.deadlineIso ? 15 : 0;

    const valor = resolveEditalValorBrl(edital);
    let porteBonus = 0;
    if (valor !== null) {
      if (params.porte_orcamento === 'ate_100k' && valor <= 300_000) porteBonus = 10;
      else if (params.porte_orcamento === '100k_500k' && valor >= 50_000 && valor <= 1_500_000) porteBonus = 10;
      else if ((params.porte_orcamento === '500k_2m' || params.porte_orcamento === 'acima_2m') && valor >= 200_000) {
        porteBonus = 10;
      }
    }

    const score = regionalBonus + deadlineBonus + porteBonus + themeScore;

    ranked.push({
      id: String(edital.id),
      titulo: edital.attributes?.nome || edital.deep_metadata?.edital_id || 'Edital sem título',
      patrocinador: edital.attributes?.patrocinador || edital.source_portal || 'Prosas',
      prazo: deadlineCheck.deadlineIso || 'Fluxo contínuo / verificar edital',
      valor,
      abrangencia: nacional
        ? 'Nacional'
        : (crit?.estados_permitidos || []).join(', ') || params.uf,
      nacional,
      url: resolveEditalUrl(edital),
      resumo: String(edital.deep_metadata?.resumo_objetivo || '').slice(0, 260),
      score
    });
  }

  return ranked.sort((a, b) => b.score - a.score).slice(0, limit);
}
