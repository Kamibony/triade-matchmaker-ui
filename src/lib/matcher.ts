/**
 * Core deterministic eligibility engine for Brazilian OSCs.
 * Fixes all audited logic flaws:
 * - Null-safe criterios_eliminatorios
 * - Canonical 2-letter UF state matching (zero substring collisions like "pa" in "paraiba")
 * - Hyphen-preserving city + UF parsing (preserves "Grão-Pará - SC", exact city equality)
 * - Explicit regional lists enforced EVEN if abrangencia_nacional is erroneously true
 * - Empty geography with abrangencia_nacional=false rejected (blocks unverified foreign/broken grants)
 * - Canonical legal-nature classification (OSC vs Entidade Sindical / Colônia de Pescadores vs Religiosa vs Cooperativa vs For-Profit LTDA/MEI)
 * - Null-safe CNPJ age checking
 */

function normalizeText(text: string | null | undefined): string {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const STATE_NAME_TO_UF: Record<string, string> = {
  ac: 'ac', acre: 'ac',
  al: 'al', alagoas: 'al',
  ap: 'ap', amapa: 'ap',
  am: 'am', amazonas: 'am',
  ba: 'ba', bahia: 'ba',
  ce: 'ce', ceara: 'ce',
  df: 'df', 'distrito federal': 'df', brasilia: 'df',
  es: 'es', 'espirito santo': 'es',
  go: 'go', goias: 'go',
  ma: 'ma', maranhao: 'ma',
  mt: 'mt', 'mato grosso': 'mt',
  ms: 'ms', 'mato grosso do sul': 'ms',
  mg: 'mg', 'minas gerais': 'mg',
  pa: 'pa', para: 'pa',
  pb: 'pb', paraiba: 'pb',
  pr: 'pr', parana: 'pr',
  pe: 'pe', pernambuco: 'pe',
  pi: 'pi', piaui: 'pi',
  rj: 'rj', 'rio de janeiro': 'rj',
  rn: 'rn', 'rio grande do norte': 'rn',
  rs: 'rs', 'rio grande do sul': 'rs',
  ro: 'ro', rondonia: 'ro',
  rr: 'rr', roraima: 'rr',
  sc: 'sc', 'santa catarina': 'sc',
  sp: 'sp', 'sao paulo': 'sp',
  se: 'se', sergipe: 'se',
  to: 'to', tocantins: 'to'
};

function toCanonicalUf(raw: string | null | undefined): string | null {
  const norm = normalizeText(raw).replace(/^estado\s+d[eoa]\s+/, '').trim();
  if (!norm) return null;
  if (STATE_NAME_TO_UF[norm]) return STATE_NAME_TO_UF[norm];
  // Extract trailing 2-letter UF if formatted like "Manaus - AM" or "Estado (AM)"
  const tailMatch = norm.match(/(?:[-/(,\s])([a-z]{2})\)?$/);
  if (tailMatch && STATE_NAME_TO_UF[tailMatch[1]]) {
    return STATE_NAME_TO_UF[tailMatch[1]];
  }
  return null;
}

function parseMunicipioEntry(raw: string): { city: string; uf: string | null } {
  const clean = normalizeText(raw);
  // Match trailing "- UF" or "/ UF" without truncating hyphenated cities like "Grão-Pará - SC"
  const m = clean.match(/^(.*?)\s*(?:-|\/)\s*([a-z]{2})$/);
  if (m && STATE_NAME_TO_UF[m[2]]) {
    return { city: m[1].trim(), uf: STATE_NAME_TO_UF[m[2]] };
  }
  return { city: clean, uf: null };
}

export type CanonicalLegalNature =
  | 'osc_associacao'
  | 'osc_fundacao'
  | 'os_oscip'
  | 'religiosa'
  | 'sindical_classista'
  | 'cooperativa'
  | 'empresa_lucrativa'
  | 'mei'
  | 'orgao_publico'
  | 'unknown';

export function classifyLegalNature(ngo: {
  natureza_juridica?: string;
  nome?: string;
  cnae_principal?: string;
}): CanonicalLegalNature {
  const nat = normalizeText(ngo?.natureza_juridica);
  const nome = normalizeText(ngo?.nome);
  const cnae = normalizeText(ngo?.cnae_principal);

  if (/\b(municipio|prefeitura|estado|uniao|autarquia|orgao publico|fundo publico|empresa publica|sociedade de economia mista)\b/.test(nat)) {
    return 'orgao_publico';
  }
  if (/\b(mei|microempreendedor individual)\b/.test(nat)) {
    return 'mei';
  }
  if (/\b(sociedade empresaria|empresario|limitada|ltda|sociedade anonima|eireli|sociedade simples|sociedade unipessoal)\b/.test(nat)) {
    return 'empresa_lucrativa';
  }
  if (/\bcooperativa\b/.test(nat)) {
    return 'cooperativa';
  }
  if (/\b(organizacao religiosa|religiosa)\b/.test(nat)) {
    return 'religiosa';
  }
  // Colônia de Pescadores (Lei 11.699/2008) & Entidades Sindicais / Classistas
  if (
    /\b(entidade sindical|sindical|sindicato)\b/.test(nat) ||
    /\borganizacoes sindicais\b/.test(cnae) ||
    /\b(colonia de pescadores|sindicato d[eoa]s?|conselho regional|associacao.*classista)\b/.test(nome)
  ) {
    return 'sindical_classista';
  }
  if (/\b(organizacao social|oscip)\b/.test(nat)) {
    return 'os_oscip';
  }
  if (/\bfundacao privada\b/.test(nat) || (nat.includes('fundacao') && !nat.includes('publica'))) {
    return 'osc_fundacao';
  }
  if (/\b(associacao privada|associacao|organizacao da sociedade civil)\b/.test(nat)) {
    return 'osc_associacao';
  }
  return 'unknown';
}

export function isNonProfitLegalNature(cat: CanonicalLegalNature): boolean {
  return (
    cat === 'osc_associacao' ||
    cat === 'osc_fundacao' ||
    cat === 'os_oscip' ||
    cat === 'religiosa' ||
    cat === 'sindical_classista'
  );
}

export function calculateMatches(editalDeepMetadata: any, ngosArray: any[]) {
  const criterios = editalDeepMetadata?.criterios_eliminatorios;
  if (!criterios || typeof criterios !== 'object') {
    return ngosArray.map((ngo) => ({
      ...ngo,
      eligibility: {
        isEligible: false,
        failedReason: 'Critérios eliminatórios não extraídos para este edital'
      }
    }));
  }

  const {
    abrangencia_nacional,
    estados_permitidos,
    municipios_permitidos,
    idade_minima_cnpj_anos,
    natureza_juridica_excluida
  } = criterios;

  const allowedStates = Array.isArray(estados_permitidos)
    ? estados_permitidos.map((s: string) => toCanonicalUf(s)).filter((s): s is string => Boolean(s))
    : [];
  const allowedCities = Array.isArray(municipios_permitidos)
    ? municipios_permitidos.map((m: string) => parseMunicipioEntry(m)).filter((c) => Boolean(c.city))
    : [];
  const hasExplicitGeo = allowedStates.length > 0 || allowedCities.length > 0;

  return ngosArray.map((ngo) => {
    let isEligible = true;
    let failedReason = '';

    // Rule 0: Structured positive eligibility flags (when populated by upgraded extractor)
    if (editalDeepMetadata?.elegivel_brasil === false) {
      isEligible = false;
      failedReason = 'Chamada internacional sem elegibilidade confirmada no Brasil';
    } else if (editalDeepMetadata?.possui_repasse_financeiro === false) {
      isEligible = false;
      failedReason = 'Chamada sem repasse financeiro';
    }

    // Rule 1 & 2: Geography Matching
    // If abrangencia_nacional is false AND both geo arrays are empty, reject (prevents foreign/unparsed grants from matching everywhere)
    if (isEligible && !abrangencia_nacional && !hasExplicitGeo) {
      isEligible = false;
      failedReason = 'Abrangência geográfica não definida ou restrita fora do Brasil';
    }

    // Always enforce explicit estados_permitidos / municipios_permitidos when present,
    // even if abrangencia_nacional was mistakenly extracted as true!
    if (isEligible && allowedStates.length > 0) {
      const ngoUf = toCanonicalUf(ngo.uf);
      if (!ngoUf) {
        isEligible = false;
        failedReason = 'Não atende restrição estadual (UF não informada)';
      } else if (!allowedStates.includes(ngoUf)) {
        isEligible = false;
        failedReason = 'Não atende restrição estadual';
      }
    }

    if (isEligible && allowedCities.length > 0) {
      const ngoMuni = normalizeText(ngo.municipio);
      const ngoUf = toCanonicalUf(ngo.uf);
      if (!ngoMuni) {
        isEligible = false;
        failedReason = 'Não atende restrição municipal (Município não informado)';
      } else {
        const hasCityMatch = allowedCities.some((entry) => {
          if (entry.city !== ngoMuni) return false;
          if (entry.uf && ngoUf && entry.uf !== ngoUf) return false;
          return true;
        });
        if (!hasCityMatch) {
          isEligible = false;
          failedReason = 'Não atende restrição municipal';
        }
      }
    }

    // Rule 3: Minimum CNPJ Age (null-safe — unknown age is NOT coerced to 0)
    if (
      isEligible &&
      typeof idade_minima_cnpj_anos === 'number' &&
      Number.isFinite(idade_minima_cnpj_anos) &&
      idade_minima_cnpj_anos > 0
    ) {
      if (typeof ngo.idade_anos === 'number' && Number.isFinite(ngo.idade_anos) && ngo.idade_anos < idade_minima_cnpj_anos) {
        isEligible = false;
        failedReason = `Não atende idade mínima do CNPJ (${idade_minima_cnpj_anos} anos)`;
      }
    }

    // Rule 4: Legal Nature Classification & Exclusions
    const legalCat = classifyLegalNature({
      natureza_juridica: ngo.natureza_juridica,
      nome: ngo.nome,
      cnae_principal: ngo.cnae_principal
    });
    const isNonProfit = isNonProfitLegalNature(legalCat);

    if (
      isEligible &&
      editalDeepMetadata?.aceita_osc_sem_fins_lucrativos === false &&
      (legalCat === 'osc_associacao' || legalCat === 'osc_fundacao' || legalCat === 'os_oscip')
    ) {
      isEligible = false;
      failedReason = 'Edital não aceita OSCs sem fins lucrativos';
    }

    if (isEligible && Array.isArray(natureza_juridica_excluida) && natureza_juridica_excluida.length > 0) {
      const ngoNatNorm = normalizeText(ngo.natureza_juridica);

      const isExcluded = natureza_juridica_excluida.some((excluded: string) => {
        const exclNorm = normalizeText(excluded);
        if (!exclNorm) return false;

        // 4a. Grants excluding ALL legal entities (PF-only)
        if (
          /\bexclusiv[oa]\s+para\s+pessoas?\s+fisicas?\b/.test(exclNorm) ||
          /\bpessoas?\s+juridicas?\s+(nao\s+prevista|de\s+direito\s+publico\s+ou\s+privado|para\s+execucao)\b/.test(exclNorm) ||
          /^pessoas?\s+juridicas?$/.test(exclNorm)
        ) {
          return true;
        }

        // 4b. Inverted allowlist exclusions ("que não sejam MEI", "que não sejam cooperativas", "exceto ME/EPP")
        if (/\b(nao\s+sejam?|exceto)\s+.*?\b(mei|microempreendedor)\b/.test(exclNorm)) {
          return legalCat !== 'mei';
        }
        if (/\b(nao\s+sejam?|exceto)\s+.*?\bcooperativas?\b/.test(exclNorm)) {
          return legalCat !== 'cooperativa';
        }
        if (/\b(nao\s+sejam?|exceto)\s+.*?\b(me\s+ou\s+epp|microempresas?|empresas?)\b/.test(exclNorm)) {
          return legalCat !== 'empresa_lucrativa' && legalCat !== 'mei';
        }

        // 4c. "Com fins lucrativos" exclusions apply ONLY to for-profit entities (LTDA, MEI, etc.)
        if (exclNorm.includes('fins lucrativos') && !exclNorm.includes('sem fins lucrativos')) {
          return legalCat === 'empresa_lucrativa' || legalCat === 'mei';
        }

        // 4d. "Sem fins lucrativos" exclusions apply to non-profit entities
        if (exclNorm.includes('sem fins lucrativos')) {
          return isNonProfit;
        }

        // 4e. Category-specific exclusions (handling singular/plural properly!)
        if (legalCat === 'sindical_classista') {
          if (/\b(sindicat\w*|sindical|classista\w*|entidade\s+de\s+classe|conselho\w*\s+de\s+classe|colonia\s+de\s+pescadores)\b/.test(exclNorm)) {
            return true;
          }
        }
        if (legalCat === 'religiosa') {
          if (/\b(religios[oa]s?|igrejas?|templos?|cultos?|confessiona\w*)\b/.test(exclNorm)) {
            return true;
          }
        }
        if (legalCat === 'cooperativa') {
          if (/\bcooperativas?\b/.test(exclNorm) && !exclNorm.includes('cooperativas sociais')) {
            return true;
          }
        }
        if (legalCat === 'orgao_publico') {
          if (/\b(orgaos?\s+publicos?|poder\s+publico|administracao\s+publica|entidades?\s+publicas?|governmental)\b/.test(exclNorm)) {
            return true;
          }
        }
        if (legalCat === 'empresa_lucrativa' || legalCat === 'mei') {
          if (/\b(empresas?\s+privadas?|sociedades?\s+empresarias?|pessoas?\s+juridicas?\s+com\s+fins\s+lucrativos)\b/.test(exclNorm)) {
            return true;
          }
        }

        // 4f. Exact normalized fallback when legal nature string is known
        if (ngoNatNorm && (exclNorm === ngoNatNorm || (exclNorm.length >= 10 && ngoNatNorm.includes(exclNorm)))) {
          return true;
        }

        return false;
      });

      if (isExcluded) {
        isEligible = false;
        failedReason = 'Natureza jurídica excluída pelo edital';
      }
    }

    return {
      ...ngo,
      legal_category: legalCat,
      eligibility: {
        isEligible,
        failedReason: failedReason || undefined
      }
    };
  });
}
