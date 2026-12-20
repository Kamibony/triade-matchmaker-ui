import { env } from '$env/dynamic/private';
import { google } from 'googleapis';

const DEFAULT_OSC_DIAGNOSTICO_SHEET_ID = '1pmzsT6MIkiLfoHCRyosWNs6PH5dKEV3ibMgJMod7ZOg';

export interface QualifiedOscRecord {
  dataHoraBrt: string;
  cnpj: string;
  cnpjClean: string;
  razaoSocial: string;
  uf: string;
  municipio: string;
  idadeAnos: number;
  naturezaJuridica: string;
  cnaePrincipal: string;
  contatoNome: string;
  contatoCargo: string;
  contatoWhatsapp: string;
  contatoEmail: string;
  areasAtuacaoTags: string;
  estatutoRegistrado: string;
  ataDiretoriaVigencia: string;
  cndStatus: string;
  situacaoCaucCepim: string;
  balancoDre2Anos: string;
  porteOrcamentoAnual: string;
  certificacoesConselhos: string;
  experienciaEditais: string;
  contaPjAtiva: string;
  necessidadePrincipal: string;
  scoreProntidao: number;
  tier: string;
  top3EditaisSalvos: string;
  editalSugeridoData: string;
  origemContato: string;
  campanhaTag: string;
  statusConsultor: string;
  notasEquipe: string;
}

function getGoogleSheetsReadAuth() {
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
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly']
    });
  }

  return null;
}

export async function fetchQualifiedOscs(): Promise<{
  records: QualifiedOscRecord[];
  error: string | null;
}> {
  try {
    const auth = getGoogleSheetsReadAuth();
    if (!auth) {
      return { records: [], error: 'GCP_DRIVE_CREDENTIALS não configurado.' };
    }

    const spreadsheetId =
      (env.OSC_DIAGNOSTICO_SHEET_ID || process.env.OSC_DIAGNOSTICO_SHEET_ID || '').trim() ||
      DEFAULT_OSC_DIAGNOSTICO_SHEET_ID;

    const sheets = google.sheets({ version: 'v4', auth });
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'OSCs_Qualificadas!A1:AJ500'
    });

    const rows = res.data.values || [];
    if (rows.length < 2) return { records: [], error: null };

    const headers = rows[0].map((h) => String(h || '').trim());
    const idx = (name: string) => headers.indexOf(name);

    const getVal = (row: any[], name: string): string => {
      const i = idx(name);
      return i >= 0 ? String(row[i] ?? '').trim() : '';
    };

    const records: QualifiedOscRecord[] = [];
    for (const row of rows.slice(1)) {
      if (!row || row.length < 3) continue;
      const cnpj = getVal(row, 'CNPJ');
      const cnpjClean = cnpj.replace(/\D/g, '');
      if (!cnpjClean) continue;

      records.push({
        dataHoraBrt: getVal(row, 'Data_Hora_BRT'),
        cnpj,
        cnpjClean,
        razaoSocial: getVal(row, 'Razao_Social'),
        uf: getVal(row, 'UF').toUpperCase(),
        municipio: getVal(row, 'Municipio'),
        idadeAnos: parseInt(getVal(row, 'Idade_CNPJ_Anos'), 10) || 0,
        naturezaJuridica: getVal(row, 'Natureza_Juridica'),
        cnaePrincipal: getVal(row, 'CNAE_Principal'),
        contatoNome: getVal(row, 'Contato_Nome'),
        contatoCargo: getVal(row, 'Contato_Cargo'),
        contatoWhatsapp: getVal(row, 'Contato_WhatsApp'),
        contatoEmail: getVal(row, 'Contato_Email'),
        areasAtuacaoTags: getVal(row, 'Areas_Atuacao_Tags'),
        estatutoRegistrado: getVal(row, 'Estatuto_Registrado'),
        ataDiretoriaVigencia: getVal(row, 'Ata_Diretoria_Vigencia'),
        cndStatus: getVal(row, 'CND_Status'),
        situacaoCaucCepim: getVal(row, 'Situacao_CAUC_CEPIM'),
        balancoDre2Anos: getVal(row, 'Balanco_DRE_2Anos'),
        porteOrcamentoAnual: getVal(row, 'Porte_Orcamento_Anual'),
        certificacoesConselhos: getVal(row, 'Certificacoes_Conselhos'),
        experienciaEditais: getVal(row, 'Experiencia_Editais'),
        contaPjAtiva: getVal(row, 'Conta_PJ_Ativa'),
        necessidadePrincipal: getVal(row, 'Necessidade_Principal'),
        scoreProntidao: parseInt(getVal(row, 'Score_Prontidao_0_100'), 10) || 0,
        tier: getVal(row, 'Tier') || 'Tier B',
        top3EditaisSalvos: getVal(row, 'Top3_Editais_Sugeridos'),
        editalSugeridoData: getVal(row, 'Edital_Sugerido_Data'),
        origemContato: getVal(row, 'Origem_Contato'),
        campanhaTag: getVal(row, 'Campanha_Tag'),
        statusConsultor: getVal(row, 'Status_Consultor') || 'Novo',
        notasEquipe: getVal(row, 'Notas_Claude_Equipe')
      });
    }

    // Most recent first (sheet appends at bottom)
    records.reverse();
    return { records, error: null };
  } catch (err: any) {
    return { records: [], error: err?.message || 'Erro ao carregar OSCs_Qualificadas.' };
  }
}
