import { env } from '$env/dynamic/private';
import { google } from 'googleapis';
import {
  getBrazilPhoneVariants,
  normalizeBrazilPhoneCanonical
} from '$lib/phone-utils';
import { checkPartnerBlocklist } from '$lib/server/outbound-blocklist';

const DEFAULT_MONITOR_SHEET_ID = '1okK96biPmEpSwxFYFakvjfdfaFJ6tM5DKE9A_64DMAU';

/**
 * Contatos com bloqueio permanente hardcoded (ex: CESAR Recife +55 81 3419-6700).
 * Nunca devem receber mensagens automáticas ou manuais do sistema.
 */
export const HARD_BLOCKED_PHONES = new Set<string>(getBrazilPhoneVariants('558134196700'));

let optOutMemoryCache = new Set<string>();
const localRecordedOptOuts = new Set<string>();
let lastSheetSyncAt = 0;
let hasEverSyncedSheet = false;
const SHEET_CACHE_TTL_MS = 30_000;

function getPhoneVariants(raw: string | null | undefined): string[] {
  return getBrazilPhoneVariants(raw);
}

function getGoogleSheetsAuth() {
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

function getBrasiliaTimestamp(): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(new Date());
}

/**
 * Detecta pedidos claros de descadastro / PARAR nas mensagens recebidas.
 */
export function detectOptOutCommand(text: string | null | undefined): boolean {
  if (!text) return false;
  const normalized = text
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (!normalized) return false;

  if (/^(parar|pare|stop|sair|cancelar|descadastrar|remover)[\s.!?,;:]*$/i.test(normalized)) {
    return true;
  }
  if (/^parar\b/i.test(normalized)) {
    return true;
  }

  if (
    /\b(nao quero|nao mandar|nao envie|nao enviar|pare de mandar|parar de mandar|pode parar|favor parar|nao tenho interesse.*parar|tirar.*lista|remover.*lista)\b/i.test(
      normalized
    )
  ) {
    return true;
  }

  return false;
}

async function syncOptOutFromSheet(force = false): Promise<{ ok: boolean; error?: string }> {
  const now = Date.now();
  if (!force && hasEverSyncedSheet && now - lastSheetSyncAt < SHEET_CACHE_TTL_MS) {
    return { ok: true };
  }

  try {
    const auth = getGoogleSheetsAuth();
    if (!auth) {
      return { ok: true };
    }

    const spreadsheetId =
      (env.WHATSAPP_MONITOR_SHEET_ID || process.env.WHATSAPP_MONITOR_SHEET_ID || '').trim() ||
      DEFAULT_MONITOR_SHEET_ID;

    const sheets = google.sheets({ version: 'v4', auth });
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'Opt_Out!B:B'
    });

    const freshSet = new Set<string>(localRecordedOptOuts);
    const rows = res.data.values || [];
    for (const row of rows) {
      const cell = String(row?.[0] || '').trim();
      if (!cell || cell.toLowerCase().includes('telefone')) continue;
      for (const variant of getPhoneVariants(cell)) {
        freshSet.add(variant);
      }
    }
    optOutMemoryCache = freshSet;
    lastSheetSyncAt = now;
    hasEverSyncedSheet = true;
    return { ok: true };
  } catch (err: any) {
    console.warn('[whatsapp-optout] Aviso ao ler aba Opt_Out:', err?.message || err);
    return { ok: false, error: err?.message || 'Erro ao consultar Opt_Out' };
  }
}

export async function isPhoneOptedOut(rawPhone: string | null | undefined): Promise<{
  blocked: boolean;
  reason?: string;
}> {
  const variants = getPhoneVariants(rawPhone);
  if (variants.length === 0) return { blocked: false };

  // 1. Checa bloqueio permanente hardcoded (ex: CESAR +55 81 3419-6700)
  for (const v of variants) {
    if (HARD_BLOCKED_PHONES.has(v)) {
      return {
        blocked: true,
        reason: `Contato bloqueado permanentemente (exclusão definitiva / CESAR).`
      };
    }
  }

  // 2. Checa blocklist de parceiros/clientes (Tríade / Somax / Pulsar / Lusmar)
  const partnerCheck = await checkPartnerBlocklist({ phone: rawPhone });
  if (partnerCheck.blocked) {
    return { blocked: true, reason: partnerCheck.reason };
  }

  // 3. Checa cache em memória + sincroniza aba Opt_Out do Google Sheets
  for (const v of variants) {
    if (optOutMemoryCache.has(v)) {
      return {
        blocked: true,
        reason: `Contato em lista Opt-Out / PARAR.`
      };
    }
  }

  const syncRes = await syncOptOutFromSheet();
  if (!syncRes.ok && !hasEverSyncedSheet) {
    // Fail-closed: se nunca conseguiu sincronizar Opt_Out em produção, bloqueia envio por segurança LGPD
    return {
      blocked: true,
      reason: 'Bloqueio preventivo LGPD: não foi possível consultar a lista Opt_Out no Google Sheets.'
    };
  }

  for (const v of variants) {
    if (optOutMemoryCache.has(v)) {
      return {
        blocked: true,
        reason: `Contato em lista Opt-Out / PARAR.`
      };
    }
  }

  return { blocked: false };
}

export async function recordOptOutPhone(params: {
  phone: string | null | undefined;
  orgNome?: string | null;
  reason?: string | null;
}): Promise<{ ok: boolean; recordedToSheets: boolean; error?: string }> {
  const norm = normalizeBrazilPhoneCanonical(params.phone);
  if (!norm) {
    return { ok: false, recordedToSheets: false, error: 'Telefone inválido para opt-out.' };
  }

  for (const v of getPhoneVariants(norm)) {
    optOutMemoryCache.add(v);
    localRecordedOptOuts.add(v);
  }

  try {
    const auth = getGoogleSheetsAuth();
    if (!auth) {
      return { ok: true, recordedToSheets: false, error: 'GCP_DRIVE_CREDENTIALS não configurada.' };
    }

    const spreadsheetId =
      (env.WHATSAPP_MONITOR_SHEET_ID || process.env.WHATSAPP_MONITOR_SHEET_ID || '').trim() ||
      DEFAULT_MONITOR_SHEET_ID;

    const sheets = google.sheets({ version: 'v4', auth });
    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: 'Opt_Out!A:E',
      valueInputOption: 'RAW',
      requestBody: {
        values: [
          [
            getBrasiliaTimestamp(),
            norm,
            params.orgNome || 'OSC',
            (params.reason || 'PARAR').slice(0, 300),
            'SIM'
          ]
        ]
      }
    });

    lastSheetSyncAt = Date.now();
    return { ok: true, recordedToSheets: true };
  } catch (err: any) {
    console.warn('[whatsapp-optout] Falha ao gravar Opt_Out no Sheets:', err?.message || err);
    return {
      ok: true,
      recordedToSheets: false,
      error: err?.message || 'Erro ao gravar na aba Opt_Out'
    };
  }
}
