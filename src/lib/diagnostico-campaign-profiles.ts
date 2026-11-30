/**
 * Perfis modulares de perguntas adicionais para o /diagnostico em campanhas
 * "Edital-First Blind Sniper" (Playbook A).
 *
 * O formulário base (/diagnostico) continua 100% universal e padronizado.
 * Apenas leads vindos de uma campanha registrada abaixo visualizam 1–2 perguntas
 * extras rápidas (sem nunca revelar o nome do edital na tela), permitindo pré-filtrar
 * requisitos específicos (ex.: faixa de receita de 3 anos, conselhos, contrapartida)
 * diretamente para a planilha OSCs_Qualificadas e para o alerta da consultora.
 */

export interface CampaignQuestionOption {
  value: string;
  label: string;
}

export interface CampaignExtraQuestion {
  id: string;
  label: string;
  helper?: string;
  options: CampaignQuestionOption[];
}

export interface CampaignDiagnosticoProfile {
  id: string;
  tagPrefixes: string[];
  badge: string;
  title: string;
  subtitle: string;
  questions: CampaignExtraQuestion[];
}

export interface CampaignEvaluationResult {
  profileId: string;
  status: 'eligible' | 'check_needed' | 'alternative';
  sheetSummary: string;
  alertBadge: string;
}

export const CAMPAIGN_DIAGNOSTICO_PROFILES: CampaignDiagnosticoProfile[] = [
  {
    id: 'sniper_iki_sul',
    tagPrefixes: ['sniper_iki'],
    badge: 'Verificação Adicional (15 seg)',
    title: 'Enquadramento em Chamadas Internacionais de Médio Porte *',
    subtitle:
      'Responda 2 perguntas rápidas para conferirmos se a instituição já se encaixa na faixa de uma chamada internacional aberta (e, se estiver em outra faixa, já separamos oportunidades alternativas no Sul).',
    questions: [
      {
        id: 'receita_media_3anos',
        label: 'Nos últimos 3 anos, a receita média anual da organização ficou entre R$ 370 mil e R$ 3 milhões?',
        options: [
          { value: 'na_faixa', label: 'Sim, entre R$ 370 mil e R$ 3 milhões/ano' },
          { value: 'abaixo', label: 'Abaixo de R$ 370 mil/ano' },
          { value: 'acima', label: 'Acima de R$ 3 milhões/ano' },
          { value: 'conferir', label: 'Preciso conferir com a contabilidade' }
        ]
      },
      {
        id: 'contabilidade_3anos',
        label: 'A organização possui balanços contábeis dos últimos 3 anos e contabilidade / sistema contábil próprio?',
        options: [
          { value: 'sim_completo', label: 'Sim, balanços dos últimos 3 anos + contador' },
          { value: 'parcial', label: 'Parcial / em fechamento contábil' },
          { value: 'nao', label: 'Ainda não possui' }
        ]
      }
    ]
  }
];

export function resolveCampaignProfile(campanhaTag: string | null | undefined): CampaignDiagnosticoProfile | null {
  const norm = String(campanhaTag || '')
    .trim()
    .toLowerCase();
  if (!norm) return null;

  for (const profile of CAMPAIGN_DIAGNOSTICO_PROFILES) {
    if (profile.tagPrefixes.some((prefix) => norm.includes(prefix.toLowerCase()))) {
      return profile;
    }
  }
  return null;
}

export function evaluateCampaignProfileChecks(
  profile: CampaignDiagnosticoProfile | null,
  rawAnswers: Record<string, unknown> | null | undefined
): CampaignEvaluationResult | null {
  if (!profile || !rawAnswers || typeof rawAnswers !== 'object') return null;

  const cleanAnswers: Record<string, string> = {};
  for (const q of profile.questions) {
    const val = String(rawAnswers[q.id] ?? '').trim();
    if (q.options.some((o) => o.value === val)) {
      cleanAnswers[q.id] = val;
    }
  }

  if (Object.keys(cleanAnswers).length === 0) return null;

  if (profile.id === 'sniper_iki_sul') {
    const rev = cleanAnswers.receita_media_3anos || '';
    const acc = cleanAnswers.contabilidade_3anos || '';

    const revLabel =
      profile.questions[0].options.find((o) => o.value === rev)?.label || 'Não informado';
    const accLabel =
      profile.questions[1].options.find((o) => o.value === acc)?.label || 'Não informado';

    if (rev === 'na_faixa' && acc === 'sim_completo') {
      return {
        profileId: profile.id,
        status: 'eligible',
        sheetSummary: `Campanha IKI Sul: APTO (Receita 3a: ${revLabel} | Contabilidade: ${accLabel})`,
        alertBadge: 'APTO faixa IKI (3a OK)'
      };
    }

    if (rev === 'abaixo' || rev === 'acima' || acc === 'nao') {
      return {
        profileId: profile.id,
        status: 'alternative',
        sheetSummary: `Campanha IKI Sul: FORA DA FAIXA IKI — oferecer alternativas Sul (Receita 3a: ${revLabel} | Contabilidade: ${accLabel})`,
        alertBadge: 'Fora faixa IKI -> oferecer alternativas Sul'
      };
    }

    return {
      profileId: profile.id,
      status: 'check_needed',
      sheetSummary: `Campanha IKI Sul: CONFERIR NA REUNIÃO (Receita 3a: ${revLabel} | Contabilidade: ${accLabel})`,
      alertBadge: 'Conferir faixa 3a IKI na reunião'
    };
  }

  return null;
}
