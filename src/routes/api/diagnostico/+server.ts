import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { google } from 'googleapis';
import type { RequestHandler } from './$types';
import { calculateMatches } from '../../../lib/matcher';
import editaisData from '../../../data/editais_prosas.json';
import { normalizeBrazilPhone, sendWhatsAppText } from '$lib/server/whatsapp-gateway';
import { checkPartnerBlocklist } from '$lib/server/outbound-blocklist';
import {
  DEFAULT_MIN_DEADLINE_DAYS,
  PORTUGUESE_STOPWORDS,
  isAudiovisualMismatch,
  isEditalSuitableForNgos,
  isEditalWithinDeadlineBuffer,
  isValidCnpj,
  normalizeText,
  resolveEditalUrl,
  resolveEditalValorBrl
} from '$lib/edital-filters';
import {
  AREAS_ATUACAO_OPTIONS,
  LGPD_CONSENT_VERSION,
  evaluateDiagnostico,
  type AtaStatus,
  type BalancoStatus,
  type CaucCepimStatus,
  type CndStatus,
  type EstatutoStatus,
  type ExperienciaStatus,
  type PorteOrcamento
} from '../../../lib/diagnostico-scoring';
import {
  evaluateCampaignProfileChecks,
  resolveCampaignProfile
} from '../../../lib/diagnostico-campaign-profiles';

const DEFAULT_OSC_DIAGNOSTICO_SHEET_ID = '1pmzsT6MIkiLfoHCRyosWNs6PH5dKEV3ibMgJMod7ZOg';

const VALID_ESTATUTO = new Set<EstatutoStatus>(['sim', 'atualizar', 'nao']);
const VALID_ATA = new Set<AtaStatus>(['vigente_6m', 'vence_breve', 'vencida']);
const VALID_CND = new Set<CndStatus>(['em_dia', 'regularizando', 'nao_sei']);
const VALID_CAUC = new Set<CaucCepimStatus>(['em_dia', 'regularizando', 'pendencia_ou_nao_sei']);
const VALID_BALANCO = new Set<BalancoStatus>(['sim_2anos', 'parcial_1ano', 'nao']);
const VALID_PORTE = new Set<PorteOrcamento>(['ate_100k', '100k_500k', '500k_2m', 'acima_2m']);
const VALID_EXPERIENCIA = new Set<ExperienciaStatus>(['executou', 'submeteu', 'primeira_vez']);

function formatBrasiliaTimestamp(now = new Date()): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(now);
}

function formatBrasiliaDate(now = new Date()): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
}

function sanitizeMetaTemplateParam(raw: string, maxLen = 180): string {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen) || '-';
}

function getGoogleAuth() {
  const credsEnv = (env.GCP_DRIVE_CREDENTIALS || process.env.GCP_DRIVE_CREDENTIALS || '').trim();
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
      scopes: ['https://www.googleapis.com/auth/spreadsheets']
    });
  }

  return null;
}

function computeExactAgeYears(isoDate: string | null | undefined): number | null {
  if (!isoDate) return null;
  const m = String(isoDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10) - 1;
  const d = parseInt(m[3], 10);
  const now = new Date();
  const brtParts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const curY = parseInt(brtParts.find((p) => p.type === 'year')?.value || '2026', 10);
  const curM = parseInt(brtParts.find((p) => p.type === 'month')?.value || '1', 10) - 1;
  const curD = parseInt(brtParts.find((p) => p.type === 'day')?.value || '1', 10);

  let age = curY - y;
  if (curM < mo || (curM === mo && curD < d)) age -= 1;
  return Math.max(0, age);
}

/**
 * Server-side Receita Federal lookup via BrasilAPI so client browsers cannot forge
 * BAIXADA/INAPTA CNPJs, fake age, or fake legal natures.
 */
async function verifyCnpjServerSide(cnpjClean: string): Promise<{
  verified: boolean;
  razao_social?: string;
  uf?: string;
  municipio?: string;
  natureza_juridica?: string;
  cnae_principal?: string;
  idade_anos?: number;
  situacao_cadastral?: string;
}> {
  try {
    const res = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpjClean}`, {
      headers: { 'User-Agent': 'TriadeMatchmaker/1.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) return { verified: false };
    const data: any = await res.json().catch(() => null);
    if (!data) return { verified: false };
    const idade = computeExactAgeYears(data.data_inicio_atividade);
    return {
      verified: true,
      razao_social: data.razao_social || data.nome_fantasia || undefined,
      uf: data.uf ? String(data.uf).toUpperCase() : undefined,
      municipio: data.municipio || undefined,
      natureza_juridica: data.natureza_juridica || undefined,
      cnae_principal: data.cnae_fiscal_descricao || undefined,
      idade_anos: idade !== null ? idade : undefined,
      situacao_cadastral: data.descricao_situacao_cadastral
        ? String(data.descricao_situacao_cadastral).toUpperCase()
        : undefined
    };
  } catch {
    return { verified: false };
  }
}

function findTop3OpenEditais(params: {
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
}) {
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

  const ranked: Array<{ edital: any; score: number; prazo: string; valor: number | null; nacional: boolean }> = [];

  for (const edital of editaisData as any[]) {
    if (!isEditalSuitableForNgos(edital)) continue;

    // Unified 21-day BRT deadline check (including full_text header parsing!)
    const deadlineCheck = isEditalWithinDeadlineBuffer(edital, DEFAULT_MIN_DEADLINE_DAYS);
    if (!deadlineCheck.valid) continue;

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

    // Factor porte_orcamento gently into ranking (smaller orgs prefer smaller/accessible tickets)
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
      edital,
      score,
      prazo: deadlineCheck.deadlineIso || 'Fluxo contínuo / verificar edital',
      valor,
      nacional
    });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.valor || 0) - (a.valor || 0);
  });

  return ranked.slice(0, 3).map((item) => ({
    edital_id: String(item.edital.id),
    titulo: item.edital.attributes?.nome || String(item.edital.id),
    resumo: String(item.edital.deep_metadata?.resumo_objetivo || '').slice(0, 220),
    prazo: item.prazo,
    valor_maximo_reais: item.valor,
    abrangencia: item.nacional ? 'Nacional' : `Regional (${params.uf || 'UF específica'})`,
    url: resolveEditalUrl(item.edital)
  }));
}

const LABELS = {
  estatuto: {
    sim: 'Sim, registrado e atualizado',
    atualizar: 'Registrado, precisa atualizar',
    nao: 'Não possui / em formação'
  },
  ata: {
    vigente_6m: 'Vigente (> 6 meses)',
    vence_breve: 'Vigente (vence em <= 6 meses)',
    vencida: 'Vencida / sem ata'
  },
  cnd: {
    em_dia: 'Todas em dia',
    regularizando: 'Pendência em regularização',
    nao_sei: 'Vencidas / não sei'
  },
  cauc_cepim: {
    em_dia: 'Em dia / Adimplente',
    regularizando: 'Pendência em regularização',
    pendencia_ou_nao_sei: 'Com pendência / não sei'
  },
  balanco: {
    sim_2anos: 'Sim (últimos 2 anos)',
    parcial_1ano: 'Parcial / 1 ano',
    nao: 'Não possui'
  },
  porte: {
    ate_100k: 'Até R$ 100 mil/ano',
    '100k_500k': 'R$ 100 mil a R$ 500 mil/ano',
    '500k_2m': 'R$ 500 mil a R$ 2 milhões/ano',
    acima_2m: 'Acima de R$ 2 milhões/ano'
  },
  experiencia: {
    executou: 'Já executou e prestou contas',
    submeteu: 'Já submeteu, sem aprovação',
    primeira_vez: 'Primeira vez em editais'
  }
} as const;

export const POST: RequestHandler = async ({ request }) => {
  try {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Corpo JSON inválido.' }, { status: 400 });
    }

    const cnpjClean = String(body.cnpj || '').replace(/\D/g, '');
    if (!isValidCnpj(cnpjClean)) {
      return json({ error: 'CNPJ inválido. Verifique os 14 dígitos informados.' }, { status: 400 });
    }
    if (!body.opt_in_lgpd) {
      return json({ error: 'É necessário concordar com o termo LGPD para gerar o diagnóstico.' }, { status: 400 });
    }

    const contatoNome = String(body.contato_nome || '').trim().slice(0, 120);
    const contatoWhatsapp = String(body.contato_whatsapp || '').trim().slice(0, 40);
    const contatoEmail = String(body.contato_email || '').trim().slice(0, 120);
    if (!contatoNome || (!contatoWhatsapp && !contatoEmail)) {
      return json({ error: 'Informe nome do contato e WhatsApp ou e-mail.' }, { status: 400 });
    }

    // Validate diagnostic enums strictly at runtime
    const estatuto = body.estatuto as EstatutoStatus;
    const ata = body.ata as AtaStatus;
    const cnd = body.cnd as CndStatus;
    const caucCepim = body.cauc_cepim as CaucCepimStatus;
    const balanco = body.balanco as BalancoStatus;
    const porteOrcamento = body.porte_orcamento as PorteOrcamento;
    const experiencia = body.experiencia as ExperienciaStatus;

    if (
      !VALID_ESTATUTO.has(estatuto) ||
      !VALID_ATA.has(ata) ||
      !VALID_CND.has(cnd) ||
      !VALID_CAUC.has(caucCepim) ||
      !VALID_BALANCO.has(balanco) ||
      !VALID_PORTE.has(porteOrcamento) ||
      !VALID_EXPERIENCIA.has(experiencia)
    ) {
      return json({ error: 'Uma ou mais respostas do formulário são inválidas.' }, { status: 400 });
    }

    // Server-side Receita Federal verification + partner blocklist check in parallel
    const [rfInfo, partnerConflict] = await Promise.all([
      verifyCnpjServerSide(cnpjClean),
      checkPartnerBlocklist({
        cnpj: cnpjClean,
        phone: contatoWhatsapp,
        nome: String(body.razao_social || '')
      })
    ]);

    const razaoSocial = String(rfInfo.razao_social || body.razao_social || '').trim().slice(0, 200);
    const uf = String(rfInfo.uf || body.uf || '').trim().toUpperCase().slice(0, 2);
    const municipio = String(rfInfo.municipio || body.municipio || '').trim().slice(0, 120);
    const naturezaJuridica = String(rfInfo.natureza_juridica || body.natureza_juridica || '').trim().slice(0, 120);
    const cnaePrincipal = String(rfInfo.cnae_principal || body.cnae_principal || '').trim().slice(0, 200);
    const parsedClientAge = Number(body.idade_cnpj_anos);
    const idadeAnos =
      rfInfo.idade_anos !== undefined
        ? rfInfo.idade_anos
        : Number.isFinite(parsedClientAge) && parsedClientAge >= 0
          ? Math.floor(parsedClientAge)
          : 0;

    if (!razaoSocial) {
      return json({ error: 'Informe a Razão Social ou consulte o CNPJ.' }, { status: 400 });
    }

    const contaPjAtiva = Boolean(body.conta_pj_ativa);
    const rawAreas = Array.isArray(body.areas_atuacao)
      ? body.areas_atuacao
      : Array.isArray(body.areas)
        ? body.areas
        : [];
    const areas: string[] = rawAreas.map(String).slice(0, 15);
    const selos: string[] = Array.isArray(body.selos) ? body.selos.map(String).slice(0, 10) : [];
    const necessidadePrincipal = String(body.necessidade_principal || '').trim().slice(0, 500);

    const rawInstagram = String(body.contato_instagram || '').trim().slice(0, 120);
    const contatoInstagram = rawInstagram
      ? rawInstagram.startsWith('http') || rawInstagram.startsWith('@')
        ? rawInstagram
        : `@${rawInstagram.replace(/^@+/, '')}`
      : '';
    const contatoSite = String(body.contato_site || '').trim().slice(0, 200);

    const origemRaw = String(body.origem_contato || 'Organico').trim();
    const origemValid = ['Lista', 'Indicacao', 'Organico'].includes(origemRaw) ? origemRaw : 'Organico';
    const campanhaTag = String(body.campanha_tag || '').trim().slice(0, 80);

    const campaignProfile = resolveCampaignProfile(campanhaTag);
    const campaignEval = evaluateCampaignProfileChecks(campaignProfile, body.campaign_checks);

    const evaluation = evaluateDiagnostico({
      idade_cnpj_anos: idadeAnos,
      estatuto,
      ata,
      cnd,
      cauc_cepim: caucCepim,
      balanco,
      porte_orcamento: porteOrcamento,
      experiencia,
      conta_pj_ativa: contaPjAtiva,
      selos,
      situacao_cadastral: rfInfo.situacao_cadastral,
      natureza_juridica: naturezaJuridica,
      razao_social: razaoSocial
    });

    const topEditais = findTop3OpenEditais({
      cnpj: cnpjClean,
      nome: razaoSocial,
      uf,
      municipio,
      natureza_juridica: naturezaJuridica,
      idade_anos: idadeAnos,
      cnae_principal: cnaePrincipal,
      areas,
      necessidade_principal: necessidadePrincipal,
      porte_orcamento: porteOrcamento
    });

    const formattedCnpj = cnpjClean.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
    const timestampBrt = formatBrasiliaTimestamp();
    const dateBrt = formatBrasiliaDate();

    const areaLabels = areas
      .map((id) => AREAS_ATUACAO_OPTIONS.find((a) => a.id === id)?.label || id)
      .join(' | ');

    const editaisSummary = topEditais.map((e) => `${e.titulo} (prazo: ${e.prazo})`).join(' ; ');

    const rfAuditNote = rfInfo.verified
      ? `RF: ${rfInfo.situacao_cadastral || 'Verificado'}`
      : 'RF: não verificado automaticamente (conferir cartão CNPJ)';

    const notasEquipeParts = [
      contatoInstagram ? `Instagram: ${contatoInstagram}` : null,
      contatoSite ? `Site: ${contatoSite}` : null,
      evaluation.travasPendentes.length > 0
        ? `Travas: ${evaluation.travasPendentes.join('; ')}`
        : 'Sem travas documentais pendentes',
      campaignEval ? campaignEval.sheetSummary : null,
      rfAuditNote
    ].filter(Boolean);

    const conflictTag = partnerConflict.blocked ? partnerConflict.parceiro || 'Conflito detectado' : '';

    const rowValues = [
      timestampBrt, // A: Data_Hora_BRT
      formattedCnpj, // B: CNPJ
      razaoSocial, // C: Razao_Social
      uf, // D: UF
      municipio, // E: Municipio
      Math.floor(idadeAnos), // F: Idade_CNPJ_Anos
      naturezaJuridica || 'Não informada', // G: Natureza_Juridica
      cnaePrincipal, // H: CNAE_Principal
      contatoNome, // I: Contato_Nome
      String(body.contato_cargo || '').trim().slice(0, 80), // J: Contato_Cargo
      contatoWhatsapp, // K: Contato_WhatsApp
      contatoEmail, // L: Contato_Email
      areaLabels, // M: Areas_Atuacao_Tags
      LABELS.estatuto[estatuto], // N: Estatuto_Registrado
      LABELS.ata[ata], // O: Ata_Diretoria_Vigencia
      LABELS.cnd[cnd], // P: CND_Status
      LABELS.cauc_cepim[caucCepim], // Q: Situacao_CAUC_CEPIM
      LABELS.balanco[balanco], // R: Balanco_DRE_2Anos
      LABELS.porte[porteOrcamento], // S: Porte_Orcamento_Anual
      selos.join(', ') || 'Nenhum informado', // T: Certificacoes_Conselhos
      LABELS.experiencia[experiencia], // U: Experiencia_Editais
      contaPjAtiva ? 'Sim' : 'Não', // V: Conta_PJ_Ativa
      necessidadePrincipal, // W: Necessidade_Principal
      evaluation.score, // X: Score_Prontidao_0_100
      evaluation.tier, // Y: Tier
      editaisSummary || 'Nenhum edital aberto elegível no momento', // Z: Top3_Editais_Sugeridos
      dateBrt, // AA: Edital_Sugerido_Data
      'Sim', // AB: OptIn_LGPD
      `${timestampBrt} | ${LGPD_CONSENT_VERSION}`, // AC: LGPD_Data_Texto_Versao
      origemValid, // AD: Origem_Contato
      campanhaTag, // AE: Campanha_Tag
      '', // AF: Captador_Responsavel
      conflictTag, // AG: Conflito_Parceiros_Lusmar_Somax
      '', // AH: ID_CaptaHub
      'Novo', // AI: Status_Consultor
      notasEquipeParts.join(' | ') // AJ: Notas_Claude_Equipe
    ];

    let savedToSheet = false;
    let isUpdate = false;
    let sheetNote: string | undefined;

    console.log(
      JSON.stringify({
        source: 'osc-autodiagnostico',
        timestampBrt,
        cnpj: formattedCnpj,
        uf,
        rfVerified: rfInfo.verified,
        rfStatus: rfInfo.situacao_cadastral || null,
        score: evaluation.score,
        tier: evaluation.tier,
        editaisCount: topEditais.length,
        partnerConflict: conflictTag || null
      })
    );

    try {
      const auth = getGoogleAuth();
      if (auth) {
        const spreadsheetId =
          (env.OSC_DIAGNOSTICO_SHEET_ID || process.env.OSC_DIAGNOSTICO_SHEET_ID || '').trim() ||
          DEFAULT_OSC_DIAGNOSTICO_SHEET_ID;
        const sheets = google.sheets({ version: 'v4', auth });

        // Upsert by CNPJ: avoid duplicate rows when an OSC submits twice (e.g., ISMA)
        const existingRes = await sheets.spreadsheets.values
          .get({ spreadsheetId, range: 'OSCs_Qualificadas!A2:AJ' })
          .catch(() => ({ data: { values: [] } }));
        const existingRows = existingRes.data.values || [];
        let matchedRowIndex = -1;
        for (let idx = 0; idx < existingRows.length; idx++) {
          const rowCnpj = String(existingRows[idx]?.[1] || '').replace(/\D/g, '');
          if (rowCnpj === cnpjClean) {
            matchedRowIndex = idx;
          }
        }

        if (matchedRowIndex >= 0) {
          const sheetRowNumber = matchedRowIndex + 2;
          const prevRow = existingRows[matchedRowIndex] || [];
          // Preserve manual consultant columns AF (31), AG (32 if set), AH (33), AI (34)
          rowValues[31] = prevRow[31] || '';
          rowValues[32] = prevRow[32] || conflictTag;
          rowValues[33] = prevRow[33] || '';
          rowValues[34] = prevRow[34] || 'Novo';
          rowValues[35] = `[Atualizado em ${timestampBrt}] ${rowValues[35]}`;

          await sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `OSCs_Qualificadas!A${sheetRowNumber}:AJ${sheetRowNumber}`,
            valueInputOption: 'RAW',
            requestBody: { values: [rowValues] }
          });
          isUpdate = true;
          savedToSheet = true;
        } else {
          await sheets.spreadsheets.values.append({
            spreadsheetId,
            range: 'OSCs_Qualificadas!A:AJ',
            valueInputOption: 'RAW',
            requestBody: { values: [rowValues] }
          });
          savedToSheet = true;
        }
      } else {
        sheetNote = 'Modo preview (GCP_DRIVE_CREDENTIALS não configurada localmente).';
      }
    } catch (sheetErr: any) {
      console.error('Erro ao gravar autodiagnostico no Google Sheets:', sheetErr?.message || sheetErr);
      sheetNote = 'Diagnóstico gerado com sucesso; gravação em nuvem será sincronizada posteriormente.';
    }

    // Notificação automática para o WhatsApp comercial da Tríade / Maria Angela (+55 83 99146-2510)
    const angelaPhone = (
      env.ANGELA_ALERT_WHATSAPP ||
      process.env.ANGELA_ALERT_WHATSAPP ||
      env.ANGELA_NOTIFY_PHONE ||
      process.env.ANGELA_NOTIFY_PHONE ||
      '5583991462510'
    ).trim();
    const disableAlert = (env.DISABLE_ANGELA_DIAGNOSTICO_ALERT || '').toLowerCase() === 'true';
    let angelaAlertSent = false;

    if (angelaPhone && !disableAlert) {
      try {
        const oscWaDigits = normalizeBrazilPhone(contatoWhatsapp) || contatoWhatsapp.replace(/\D/g, '');
        const waLink = oscWaDigits ? `https://wa.me/${oscWaDigits}` : contatoWhatsapp || 'Telefone não informado';
        const oppText =
          topEditais.length > 0
            ? `${topEditais.length} ${topEditais.length === 1 ? 'edital compatível' : 'editais compatíveis'} no radar`
            : 'em monitoramento prioritário';

        const alertHeader = isUpdate
          ? '🔄 *Autodiagnóstico Atualizado!*'
          : '🔔 *Novo Autodiagnóstico Concluído!*';

        const alertLines = [
          alertHeader,
          '',
          `*OSC:* ${razaoSocial} (${municipio ? `${municipio}/` : ''}${uf})`,
          `*Prontidão Documental:* ${evaluation.score}/100 (${evaluation.tier}) • ${oppText}`,
          campaignEval ? `*Filtro Campanha:* ${campaignEval.alertBadge}` : null,
          `*Contato:* ${contatoNome}${contatoEmail ? ` (${contatoEmail})` : ''}`,
          contatoInstagram ? `*Instagram:* ${contatoInstagram}` : null,
          contatoSite ? `*Site:* ${contatoSite}` : null,
          conflictTag ? `⚠️ *ATENÇÃO — Conflito de carteira:* ${conflictTag}` : null,
          necessidadePrincipal ? `*Necessidade:* ${necessidadePrincipal}` : null,
          '',
          '👉 *Entrar em contato para agendar reunião virtual (20 min):*',
          waLink,
          '',
          '📋 Todos os detalhes (documentação e editais sugeridos) já estão salvos na planilha *OSCs_Qualificadas* no Google Drive — para conferir os detalhes e preparar a abordagem, pergunte ao *Claude*!'
        ].filter((l) => l !== null);

        const alertText = alertLines.join('\n');
        const alertTemplateName = (
          env.WHATSAPP_ALERT_TEMPLATE_NAME ||
          process.env.WHATSAPP_ALERT_TEMPLATE_NAME ||
          ''
        ).trim();

        const param4Parts = [
          conflictTag ? `CONFLITO: ${conflictTag}` : null,
          contatoInstagram ? `IG: ${contatoInstagram}` : null,
          contatoSite ? `Site: ${contatoSite}` : null,
          campaignEval ? campaignEval.alertBadge : null,
          'Planilha OSCs_Qualificadas (pergunte ao Claude)'
        ].filter(Boolean);

        // CRITICAL FIX: On Meta Cloud API, free-form text returns synchronous 200 OK even outside 24h window
        // and silently fails asynchronously (#131047). Therefore try the UTILITY template FIRST!
        // If the template is still pending approval (#132001), Meta fails synchronously -> fall back to free-form text.
        if (alertTemplateName) {
          const tplSend = await sendWhatsAppText(angelaPhone, alertText, {
            simulateTypingMs: 0,
            bypassOptOutCheck: true,
            validateBeforeSend: false,
            metaTemplate: {
              name: alertTemplateName,
              languageCode: 'pt_BR',
              bodyParameters: [
                sanitizeMetaTemplateParam(`${razaoSocial} (${municipio ? `${municipio}/` : ''}${uf})`, 120),
                sanitizeMetaTemplateParam(`${evaluation.score}/100 (${evaluation.tier}) — ${oppText}`, 120),
                sanitizeMetaTemplateParam(`${contatoNome} (${waLink})`, 140),
                sanitizeMetaTemplateParam(param4Parts.join(' | '), 160)
              ]
            }
          });
          if (tplSend.ok && !tplSend.simulated) {
            angelaAlertSent = true;
          }
        }

        if (!angelaAlertSent) {
          const freeSend = await sendWhatsAppText(angelaPhone, alertText, {
            simulateTypingMs: 0,
            bypassOptOutCheck: true,
            validateBeforeSend: false
          });
          angelaAlertSent = Boolean(freeSend.ok && !freeSend.simulated);
        }
      } catch (alertErr: any) {
        console.warn('[diagnostico] Falha ao enviar alerta WhatsApp para Angela:', alertErr?.message || alertErr);
      }
    }

    return json({
      ok: true,
      savedToSheet,
      isUpdate,
      sheetNote,
      angelaAlertSent,
      cnpj: formattedCnpj,
      razaoSocial,
      uf,
      municipio,
      instagram: contatoInstagram || undefined,
      site: contatoSite || undefined,
      evaluation,
      opportunitiesSummary: {
        count: topEditais.length,
        abrangencias: [...new Set(topEditais.map((e) => e.abrangencia))]
      }
    });
  } catch (err: any) {
    console.error('Erro em /api/diagnostico:', err);
    return json({ error: err?.message || 'Erro interno ao processar o autodiagnóstico.' }, { status: 500 });
  }
};
