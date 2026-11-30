/**
 * Unified Edital Filtering, Date Normalization, URL Resolution, CNPJ Validation
 * and Non-OSC Organization Blacklist — Single Source of Truth across ALL modules:
 * - /api/match
 * - /api/diagnostico
 * - /outbound/+page.server.ts
 * - /api/outbound/discover
 * - scripts/outbound-match.ts
 */

export const DEFAULT_MIN_DEADLINE_DAYS = 21;

export const PORTUGUESE_STOPWORDS = new Set([
  'associacao', 'associacoes', 'direitos', 'sociais', 'social', 'atividades',
  'organizacoes', 'organizacao', 'defesa', 'desenvolvimento', 'projeto', 'projetos',
  'apoio', 'brasil', 'nacional', 'estadual', 'municipal', 'publico', 'publica',
  'selecao', 'chamamento', 'edital', 'fomento', 'recursos', 'execucao', 'acoes',
  'atraves', 'meio', 'forma', 'valor', 'instituicoes', 'entidades', 'civil',
  'sociedade', 'servicos', 'outros', 'outras', 'especificados', 'anteriormente',
  'ligadas', 'privada', 'fundacao', 'instituto', 'comunitario', 'comunitaria',
  'comunidade', 'para', 'pelo', 'pela', 'pelos', 'pelas', 'como', 'mais', 'menos',
  'sobre', 'entre', 'cada', 'todo', 'toda', 'todos', 'todas', 'este', 'esta',
  'esse', 'essa', 'aquele', 'aquela', 'seus', 'suas', 'nosso', 'nossa', 'programa',
  'iniciativa', 'iniciativas', 'estado', 'municipio', 'municipios', 'regiao', 'area',
  'areas', 'foco', 'visando', 'destinado', 'destinados', 'objeto', 'proposta',
  'propostas', 'inscricao', 'inscricoes', 'prazo', 'edicao', 'ciclo', 'ano', 'anos'
]);

export function normalizeText(text: string | null | undefined): string {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Validates a 14-digit Brazilian CNPJ including official mod-11 check digits.
 */
export function isValidCnpj(raw: string | null | undefined): boolean {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length !== 14) return false;
  if (/^(\d)\1{13}$/.test(digits)) return false;

  const calcDigit = (base: string, weights: number[]) => {
    let sum = 0;
    for (let i = 0; i < weights.length; i++) {
      sum += parseInt(base[i], 10) * weights[i];
    }
    const rem = sum % 11;
    return rem < 2 ? 0 : 11 - rem;
  };

  const d1 = calcDigit(digits.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = calcDigit(digits.slice(0, 13), [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return parseInt(digits[12], 10) === d1 && parseInt(digits[13], 10) === d2;
}

/**
 * Returns YYYY-MM-DD in America/Sao_Paulo (BRT), shifted by `offsetDays`.
 */
export function getBrasiliaIsoDate(offsetDays = 0, now = new Date()): string {
  const shifted = new Date(now.getTime() + offsetDays * 86_400_000);
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(shifted);
  const y = parts.find((p) => p.type === 'year')?.value || '2026';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

/**
 * Normalizes any supported date string (YYYY-MM-DD, YYYY-MM-DDTHH:mm:ssZ, DD/MM/YYYY, DD/MM/YY)
 * into a strict YYYY-MM-DD string, or returns null if unparseable.
 */
export function normalizeToIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s || /^n[aã]o\s+informado$/i.test(s) || /fluxo\s+cont[ií]nuo/i.test(s)) return null;

  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    const yr = parseInt(y, 10);
    const mo = parseInt(m, 10);
    const dy = parseInt(d, 10);
    if (yr >= 2020 && yr <= 2035 && mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
      return `${y}-${m}-${d}`;
    }
  }

  const brMatch = s.match(/^(\d{2})\/(\d{2})\/(\d{2,4})/);
  if (brMatch) {
    const [, dd, mm, rawYear] = brMatch;
    const yyyy = rawYear.length === 2 ? `20${rawYear}` : rawYear;
    const yr = parseInt(yyyy, 10);
    const mo = parseInt(mm, 10);
    const dy = parseInt(dd, 10);
    if (yr >= 2020 && yr <= 2035 && mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
      return `${yyyy}-${mm}-${dd}`;
    }
  }

  return null;
}

/**
 * Extracts Prosas header deadline & value from full_text when deep_metadata lacks them.
 * Handles both DD/MM/YY and DD/MM/YYYY formats.
 */
export function extractHeaderInfoFromFullText(fullText: string | null | undefined): {
  data_inicio?: string;
  data_fim?: string;
  valor_maximo?: number;
  valor_total?: number;
} {
  const result: { data_inicio?: string; data_fim?: string; valor_maximo?: number; valor_total?: number } = {};
  if (!fullText) return result;

  // Pattern 1: "DD/MM/YY até DD/MM/YY" or "DD/MM/YYYY até DD/MM/YYYY"
  const rangeMatch = fullText.match(/(\d{2})\/(\d{2})\/(\d{2,4})\s+at[eé]\s+(\d{2})\/(\d{2})\/(\d{2,4})/i);
  if (rangeMatch) {
    const startIso = normalizeToIsoDate(`${rangeMatch[1]}/${rangeMatch[2]}/${rangeMatch[3]}`);
    const endIso = normalizeToIsoDate(`${rangeMatch[4]}/${rangeMatch[5]}/${rangeMatch[6]}`);
    if (startIso) result.data_inicio = startIso;
    if (endIso) result.data_fim = endIso;
  } else {
    // Pattern 2: "Inscrições a partir de: DD/MM/YYYY ... DD/MM/YYYY" or "até DD/MM/YYYY"
    const inscMatch = fullText.match(
      /Inscri[cç][oõ]es[^\n]{0,80}?(\d{2}\/\d{2}\/\d{2,4})[^\n]{0,40}?(\d{2}\/\d{2}\/\d{2,4})/i
    );
    if (inscMatch) {
      const startIso = normalizeToIsoDate(inscMatch[1]);
      const endIso = normalizeToIsoDate(inscMatch[2]);
      if (startIso) result.data_inicio = startIso;
      if (endIso) result.data_fim = endIso;
    } else {
      const ateMatch = fullText.match(/(?:at[eé]|encerramento|prazo)[^\n\d]{0,25}(\d{2}\/\d{2}\/\d{4})/i);
      if (ateMatch) {
        const iso = normalizeToIsoDate(ateMatch[1]);
        if (iso) result.data_fim = iso;
      }
    }
  }

  const valMatch =
    fullText.match(/Total\s+Dispon[ií]vel[\s\S]{0,60}?R\$\s*([\d.,]+)/i) ||
    fullText.match(/Valor\s+Total\s+disponibilizado[\s\S]{0,120}?R\$\s*([\d.,]+)/i);
  if (valMatch) {
    const parsed = parseFloat(valMatch[1].replace(/\./g, '').replace(',', '.'));
    if (Number.isFinite(parsed) && parsed >= 100) {
      result.valor_maximo = parsed;
      result.valor_total = parsed;
    }
  }

  return result;
}

/**
 * Resolves the authoritative ISO deadline (YYYY-MM-DD) for an edital,
 * taking the latest valid deadline between deep_metadata, attributes.data_fim, and full_text.
 */
export function resolveEditalDeadlineIso(edital: any): string | null {
  const candidates = [
    normalizeToIsoDate(edital?.deep_metadata?.prazo_de_inscricao),
    normalizeToIsoDate(edital?.attributes?.data_fim),
    extractHeaderInfoFromFullText(edital?.full_text).data_fim || null
  ].filter((d): d is string => Boolean(d));

  if (candidates.length === 0) return null;
  // Pick the latest authoritative date (respects retificações / prorrogações)
  candidates.sort();
  return candidates[candidates.length - 1];
}

/**
 * Computes integer days remaining until an ISO deadline relative to today in BRT.
 */
export function daysUntilDeadlineBrt(deadlineIso: string | null, now = new Date()): number | null {
  if (!deadlineIso) return null;
  const todayBrt = getBrasiliaIsoDate(0, now);
  const dTarget = Date.parse(`${deadlineIso}T12:00:00Z`);
  const dToday = Date.parse(`${todayBrt}T12:00:00Z`);
  if (Number.isNaN(dTarget) || Number.isNaN(dToday)) return null;
  return Math.round((dTarget - dToday) / 86_400_000);
}

/**
 * Checks if an edital meets the minimum BRT deadline buffer (default 21 days).
 * Undated editais are only treated as open if they are NOT stale past-year calls.
 */
export function isEditalWithinDeadlineBuffer(
  edital: any,
  minDays = DEFAULT_MIN_DEADLINE_DAYS,
  now = new Date()
): { valid: boolean; deadlineIso: string | null; daysRemaining: number | null; reason?: string } {
  const deadlineIso = resolveEditalDeadlineIso(edital);
  if (deadlineIso) {
    const daysRemaining = daysUntilDeadlineBrt(deadlineIso, now);
    if (daysRemaining !== null && daysRemaining < 0) {
      return { valid: false, deadlineIso, daysRemaining, reason: 'Edital encerrado' };
    }
    if (daysRemaining !== null && daysRemaining < minDays) {
      return { valid: false, deadlineIso, daysRemaining, reason: `Prazo curto (${daysRemaining}d < ${minDays}d)` };
    }
    return { valid: true, deadlineIso, daysRemaining };
  }

  // Undated edital: reject if explicitly marked closed/past year (2022–2025) or known closed IDs
  const title = String(edital?.attributes?.nome || '');
  const idStr = String(edital?.id || '');
  const currentYear = parseInt(getBrasiliaIsoDate(0, now).slice(0, 4), 10);

  // Known closed undated calls (e.g., Fundo iFood Chega Junto closed Aug 2026)
  if (idStr === '16087') {
    return { valid: false, deadlineIso: null, daysRemaining: null, reason: 'Chamada encerrada (histórico)' };
  }

  const yearsInTitle = [...title.matchAll(/\b(202\d)\b/g)].map((m) => parseInt(m[1], 10));
  if (yearsInTitle.length > 0 && Math.max(...yearsInTitle) < currentYear) {
    return { valid: false, deadlineIso: null, daysRemaining: null, reason: 'Edital de ano anterior sem prazo' };
  }

  // If new extractor explicitly marked e_fluxo_continuo === false and deadline is missing, reject
  if (edital?.deep_metadata?.e_fluxo_continuo === false) {
    return { valid: false, deadlineIso: null, daysRemaining: null, reason: 'Sem prazo válido confirmado' };
  }

  return { valid: true, deadlineIso: null, daysRemaining: null };
}

/**
 * Resolves the best clickable URL for an edital across Prosas, PNCP, Mapas Culturais, and Fundações.
 */
export function resolveEditalUrl(edital: any): string | null {
  return (
    edital?.deep_metadata?.drive_pdf_link ||
    edital?.deep_metadata?.drive_link ||
    edital?.pdf_link ||
    edital?.public_url ||
    edital?.external_link ||
    edital?.attributes?.link_edital ||
    edital?.attributes?.url ||
    null
  );
}

/**
 * Resolves numeric BRL value for an edital (ignoring unconverted foreign currencies or corrupted tiny values).
 */
export function resolveEditalValorBrl(edital: any): number | null {
  const moeda = String(edital?.deep_metadata?.financeiro?.moeda || 'BRL').toUpperCase();
  if (moeda !== 'BRL' && moeda !== 'R$' && moeda !== '') return null;

  const rawValor =
    edital?.deep_metadata?.financeiro?.valor_maximo_ou_global_reais ??
    edital?.deep_metadata?.financeiro?.valor_maximo_reais;
  if (typeof rawValor === 'number' && Number.isFinite(rawValor) && rawValor >= 100 && rawValor <= 5_000_000_000) {
    return rawValor;
  }

  const attrVal = edital?.attributes?.valor_total;
  if (typeof attrVal === 'number' && Number.isFinite(attrVal) && attrVal >= 100 && attrVal <= 5_000_000_000) {
    return attrVal;
  }

  const headerVal = extractHeaderInfoFromFullText(edital?.full_text).valor_maximo;
  if (headerVal && headerVal >= 100) return headerVal;

  return null;
}

const NON_NGO_TITLE_PATTERNS = [
  // Bolsas / pesquisa acadêmica / ensino superior
  'bolsa ', 'bolsas ', 'bolsa atleta', 'pos-graduacao', 'mestrado', 'doutorado',
  'iniciacao cientifica', 'pibex', 'pibic', 'produtividade em pesquisa', 'catedra',
  'bepe ', 'extensao tecnologica', 'uems', 'incubadora ', 'inovajr',
  'programa pipe', 'pipe jornada', 'profix', 'fica-sp', 'unesco-twas',
  'chamada sprint', 'biota sintese', 'comunicar ciencia',
  // Empresas / startups / subvenção econômica / indústria / energia ANEEL
  'subvencao economica', 'finep cooperamais brasil tecnologias', 'inovacao para a industria',
  'eficiencia energetica', 'pee/aneel', 'cpp 001/', 'cpp 002/', 'empresas juniores',
  'empresa junior', 'investimento em startups', 'selecao de startups',
  'credenciamento de empresas', 'operadoras de turismo',
  // Formulários corporativos genéricos de patrocínio (não são editais estruturados)
  'selecao da havan', 'patrocinios, projetos e doacoes', 'patrocinios claro',
  'patrocinios caixa', 'patrocinio esportivo', 'solicitacao de patrocinio',
  'pedido de patrocinio', 'chamamento publico de patrocinios', 'transbrasa',
  // Prestação de contas / pareceristas / cadastros sem repasse / sem ônus
  'prestacao de contas', 'relatorios/eventos', 'credenciamento de pareceristas',
  'pareceristas de projetos', 'sem onus para a universidade', 'sem onus para a uems',
  'sem onus', 'selo da cultura local', 'cadastro municipal de artista',
  'solicitacao de pauta do teatro',
  // PNCP compras públicas / merenda / credenciamento profissional
  'aquisicao de alimentos', 'aquisicao de generos alimenticios', 'generos alimenticios',
  'alimentacao escolar', 'credenciamento de prestadores', 'credenciamento de profissionais',
  'credenciamento de pessoas juridicas classificadas como microempreendedor',
  'microempreendedor individual', 'prospeccao do mercado imobiliario',
  // Fundos internacionais sem confirmação de elegibilidade no Brasil / páginas institucionais Prosas
  'girls opportunity alliance', 'the awesome foundation', 'premio xprize',
  'national geographic society esta financiando individuos', 'bip:',
  'anuncia filmes e festivais selecionados'
];

const CORRUPTED_RESUMO_PATTERNS = [
  'politica de privacidade',
  'lei geral de protecao de dados',
  'manual do cliente',
  'manual de instrucoes para realizacao do cadastro',
  'tutorial de cadastro',
  'carta de servicos',
  'constituicao do estado',
  'documento constitucional',
  'documento sem conteudo fornecido',
  'exclusivamente para pessoas fisicas',
  'empresas juniores',
  'empresa junior',
  'toledo community foundation',
  'nao ha repasse financeiro',
  'sem repasse financeiro',
  'sem onus financeiro'
];

const BLOCKED_OPPORTUNITY_TYPES = new Set([
  'patrocinio_corporativo_formulario',
  'bolsa_pesquisa_individual',
  'bolsa_academica',
  'subvencao_empresas_startups',
  'subvencao_empresarial',
  'licitacao_compra',
  'credenciamento_servicos_pareceristas',
  'credenciamento_servico',
  'sem_repasse_financeiro',
  'noticia_ou_resultado',
  'noticia_resultado',
  'documento_invalido'
]);

const CORRUPTED_PDF_LINK_RE =
  /(privacidade|privacy[-_]?policy|manual_cliente|tutorial_cadastro|constituicao_estadual|csc\.pdf|lista\+dos\+.*selecionados|require_login|budget_guidelines)/i;

/**
 * Lightweight pre-extraction suitability filter safe for raw records (before deep_metadata exists).
 */
export function isRawEditalTitleSuitableForNgos(edital: any): boolean {
  if (!edital) return false;
  const nomeNorm = normalizeText(edital.attributes?.nome || '');
  const pdfLinkNorm = normalizeText(edital.pdf_link || '');

  if (NON_NGO_TITLE_PATTERNS.some((p) => nomeNorm.includes(p))) {
    return false;
  }

  if (pdfLinkNorm && CORRUPTED_PDF_LINK_RE.test(pdfLinkNorm)) {
    return false;
  }

  if (
    String(edital.id || '').startsWith('pncp_') &&
    /\b(credenciamento|licitacao|pregao|fornecimento de|prestacao de servicos|contratacao de|merenda|pnae|aquisicao de)\b/.test(
      nomeNorm
    )
  ) {
    return false;
  }

  return true;
}

/**
 * Single authoritative suitability filter for Brazilian OSCs (non-profits).
 * Requires deep_metadata.criterios_eliminatorios to be present.
 */
export function isEditalSuitableForNgos(edital: any): boolean {
  if (!edital) return false;
  const meta = edital.deep_metadata;
  if (!meta?.criterios_eliminatorios) return false;

  // 1. Respect structured classification fields produced by upgraded extractor
  if (meta.tipo_oportunidade && BLOCKED_OPPORTUNITY_TYPES.has(String(meta.tipo_oportunidade))) {
    return false;
  }
  if (meta.aceita_osc_sem_fins_lucrativos === false) return false;
  if (meta.elegivel_brasil === false) return false;
  if (meta.possui_repasse_financeiro === false) return false;

  // 2. Title, PDF link & PNCP checks
  if (!isRawEditalTitleSuitableForNgos(edital)) {
    return false;
  }

  // 3. Reject corrupted PDF summaries (privacy policies, manuals, constitutions, empty docs)
  const resumoNorm = normalizeText(meta.resumo_objetivo || '');
  if (CORRUPTED_RESUMO_PATTERNS.some((p) => resumoNorm.includes(p))) {
    return false;
  }

  // 4. Reject grants explicitly excluding all legal entities or all non-profits
  const exclList: string[] = Array.isArray(meta.criterios_eliminatorios.natureza_juridica_excluida)
    ? meta.criterios_eliminatorios.natureza_juridica_excluida
    : [];
  const excludesAllOscs = exclList.some((ex) => {
    const n = normalizeText(ex);
    return (
      n.includes('sem fins lucrativos') ||
      n.includes('exclusivo para pessoa fisica') ||
      n === 'pessoa juridica' ||
      n === 'pessoas juridicas' ||
      n.includes('pessoas juridicas de direito publico ou privado') ||
      n.includes('que nao sejam cooperativas') ||
      n.includes('que nao sejam mei') ||
      n.includes('que nao sejam me ou epp') ||
      n.includes('exceto mei')
    );
  });
  if (excludesAllOscs) return false;

  return true;
}

/**
 * Prevents recommending strictly audiovisual/cinema editais to OSCs outside Culture/Arts.
 */
export function isAudiovisualMismatch(
  edital: any,
  oscAreas: string[],
  oscExtraText = ''
): boolean {
  const nomeNorm = normalizeText(edital?.attributes?.nome || '');
  const temasNorm = normalizeText((edital?.deep_metadata?.temas_principais || []).join(' '));
  const isAudiovisualOnly = /\b(audiovisual|cinema|curta-metragem|longa-metragem|documentario|cinematografic[oa])\b/.test(
    `${nomeNorm} ${temasNorm}`
  );
  if (!isAudiovisualOnly) return false;

  const oscCombined = normalizeText(`${oscAreas.join(' ')} ${oscExtraText}`);
  const hasCulture = /\b(cultura|cultural|esporte|audiovisual|cinema|arte|teatro|musica|patrimonio)\b/.test(oscCombined);
  return !hasCulture;
}

/**
 * Normalized word-boundary blacklist for non-OSC entities in outbound prospecting
 * (fixes 71 unaccented bypasses without falsely blocking cities like Camaragibe).
 */
const NON_OSC_REGEX =
  /\b(igreja|paroquia|mitra|diocese|arquidiocese|templo|convencao batista|assembleia de deus|loja maconica|loja simbolica|maconaria|partido politico|diretorio municipal|diretorio estadual|condominio|sindicato|federacao sindical|colegio municipal|colegio estadual|escola municipal|escola estadual|prefeitura|secretaria municipal|secretaria estadual|camara municipal|camara dos vereadores|camara de comercio|camara de dirigentes|cdl|ministerio publico|policia militar|policia civil|policia penal|bombeiros|cartorio|tabelionato|escritorio contabil|contabilidade|advocacia|conselho regional|crea|crm|oab|crc|coren|cooperativa de credito|sicoob|sicredi|banco|financeira|clube de tiro|clube de campo|country club|yacht club|iate clube)\b/i;

const NON_OSC_NATUREZA_REGEX =
  /\b(entidade sindical|organizacao religiosa|partido politico|condominio|sociedade empresaria|sociedade anonima|empresario individual|eireli|sociedade limitada|orgao publico|autarquia|empresa publica|sociedade de economia mista)\b/i;

export function isNonOscOrgName(
  rawName: string | null | undefined,
  rawNatureza?: string | null | undefined
): boolean {
  const norm = normalizeText(rawName);
  if (!norm) return true;
  if (NON_OSC_REGEX.test(norm)) return true;
  if (rawNatureza) {
    const natNorm = normalizeText(rawNatureza);
    if (NON_OSC_NATUREZA_REGEX.test(natNorm)) return true;
  }
  return false;
}
