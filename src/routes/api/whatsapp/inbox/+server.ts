import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { google } from 'googleapis';
import { canonicalBrazilPhoneKey, normalizeBrazilPhoneCanonical } from '$lib/phone-utils';
import { sendWhatsAppText } from '$lib/server/whatsapp-gateway';
import { logWhatsAppWebhookEvent } from '$lib/server/whatsapp-monitor';
import diagnosticoCampaignLeadsData from '../../../../data/diagnostico_campaign_leads.json';

const DEFAULT_WHATSAPP_SHEET_ID = '1okK96biPmEpSwxFYFakvjfdfaFJ6tM5DKE9A_64DMAU';
const DEFAULT_DIAGNOSTICO_SHEET_ID = '1pmzsT6MIkiLfoHCRyosWNs6PH5dKEV3ibMgJMod7ZOg';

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

function parseBrtTimestamp(raw: string | null | undefined): Date | null {
  const m = String(raw || '')
    .trim()
    .match(/^(\d{2})\/(\d{2})\/(\d{4}),?\s+(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const [, dd, mm, yyyy, hh, min, ss = '00'] = m;
  const parsed = new Date(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}-03:00`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizeDigits(raw: string | null | undefined): string {
  return String(raw || '').replace(/\D/g, '');
}

async function fetchInboxData() {
  const auth = getGoogleAuth();
  if (!auth) throw new Error('GCP_DRIVE_CREDENTIALS não configurada.');

  const sheets = google.sheets({ version: 'v4', auth });
  const waSheetId =
    (env.WHATSAPP_MONITOR_SHEET_ID || process.env.WHATSAPP_MONITOR_SHEET_ID || '').trim() ||
    DEFAULT_WHATSAPP_SHEET_ID;
  const diagSheetId =
    (env.OSC_DIAGNOSTICO_SHEET_ID || process.env.OSC_DIAGNOSTICO_SHEET_ID || '').trim() ||
    DEFAULT_DIAGNOSTICO_SHEET_ID;

  // Unbounded column ranges so rows are never silently truncated beyond 500/1000/1200
  const [waRes, optOutRes, qualRes] = await Promise.all([
    sheets.spreadsheets.values.get({
      spreadsheetId: waSheetId,
      range: 'WhatsApp_Log!A2:J'
    }),
    sheets.spreadsheets.values
      .get({
        spreadsheetId: waSheetId,
        range: 'Opt_Out!A2:E'
      })
      .catch(() => ({ data: { values: [] } })),
    sheets.spreadsheets.values
      .get({
        spreadsheetId: diagSheetId,
        range: 'OSCs_Qualificadas!A2:AJ'
      })
      .catch(() => ({ data: { values: [] } }))
  ]);

  return {
    waRows: waRes.data.values || [],
    optOutRows: optOutRes.data.values || [],
    qualRows: qualRes.data.values || []
  };
}

export async function GET() {
  try {
    const { waRows, optOutRows, qualRows } = await fetchInboxData();

    // Map static campaign leads by DDD-preserving 12-digit canonical key
    const leadsByKey = new Map<string, any>();
    for (const lead of diagnosticoCampaignLeadsData as any[]) {
      const key = canonicalBrazilPhoneKey(lead.phone);
      const norm = normalizeBrazilPhoneCanonical(lead.phone);
      if (key) leadsByKey.set(key, { ...lead, phone: norm || lead.phone });
    }

    // Build opted-out phone set using Column B (phone) + DDD-preserving key
    const optedOutKeys = new Set<string>();
    for (const row of optOutRows) {
      const key = canonicalBrazilPhoneKey(row[1]);
      if (key) optedOutKeys.add(key);
    }

    // Build completed diagnostics map (by CNPJ and by DDD-preserving phone key)
    const completedByCnpj = new Map<string, { score: string; tier: string; contatoNome: string; contatoEmail: string }>();
    const completedByKey = new Map<string, { score: string; tier: string; contatoNome: string; contatoEmail: string }>();
    for (const row of qualRows) {
      const cnpj = normalizeDigits(row[1]);
      const phoneKey = canonicalBrazilPhoneKey(row[10]);
      const info = {
        score: String(row[23] || ''),
        tier: String(row[24] || ''),
        contatoNome: String(row[8] || ''),
        contatoEmail: String(row[11] || '')
      };
      if (cnpj.length === 14) completedByCnpj.set(cnpj, info);
      if (phoneKey) completedByKey.set(phoneKey, info);
    }

    interface InboxMessage {
      id: string;
      direction: 'in' | 'out';
      timestampBrt: string;
      timestampMs: number;
      text: string;
      intent: string;
      eventType: string;
      isAudio: boolean;
    }

    interface ConversationThread {
      key: string;
      phone: string;
      orgNome: string;
      ref: string | null;
      lote: number | null;
      municipio: string | null;
      uf: string | null;
      tema: string | null;
      cnpj: string | null;
      hasSim: boolean;
      hasAudio: boolean;
      isOptedOut: boolean;
      completedDiagnostico: boolean;
      diagnosticoScore: string | null;
      diagnosticoTier: string | null;
      contatoNome: string | null;
      contatoEmail: string | null;
      lastInboundMs: number;
      lastActivityMs: number;
      lastActivityBrt: string;
      window24hOpen: boolean;
      windowHoursRemaining: number;
      lastMessagePreview: string;
      messages: InboxMessage[];
    }

    const threadsMap = new Map<string, ConversationThread>();

    for (let i = 0; i < waRows.length; i++) {
      const row = waRows[i];
      const tsBrt = String(row[0] || '').trim();
      const eventType = String(row[1] || '').trim().toLowerCase();
      const rawPhone = String(row[2] || '').trim();
      const rowOrg = String(row[3] || '').trim();
      const intent = String(row[5] || '').trim().toLowerCase();
      const incomingText = String(row[7] || '').trim();
      const replyMessage = String(row[8] || '').trim();

      if (!rawPhone || eventType === 'error') continue;
      const phoneKey = canonicalBrazilPhoneKey(rawPhone);
      const normPhone = normalizeBrazilPhoneCanonical(rawPhone);
      if (!phoneKey || !normPhone) continue;

      const parsedDate = parseBrtTimestamp(tsBrt);
      const tsMs = parsedDate ? parsedDate.getTime() : i;
      const lead = leadsByKey.get(phoneKey);

      let thread = threadsMap.get(phoneKey);
      if (!thread) {
        const cleanCnpj = lead?.cnpj ? normalizeDigits(lead.cnpj) : null;
        const diagInfo = (cleanCnpj && completedByCnpj.get(cleanCnpj)) || completedByKey.get(phoneKey) || null;
        thread = {
          key: phoneKey,
          phone: lead?.phone || normPhone,
          orgNome: lead?.nome || rowOrg || `+${normPhone}`,
          ref: lead?.ref || null,
          lote: lead?.lote ?? null,
          municipio: lead?.municipio || null,
          uf: lead?.uf || null,
          tema: lead?.tema || null,
          cnpj: cleanCnpj,
          hasSim: false,
          hasAudio: false,
          isOptedOut: optedOutKeys.has(phoneKey),
          completedDiagnostico: Boolean(diagInfo),
          diagnosticoScore: diagInfo?.score || null,
          diagnosticoTier: diagInfo?.tier || null,
          contatoNome: diagInfo?.contatoNome || null,
          contatoEmail: diagInfo?.contatoEmail || null,
          lastInboundMs: 0,
          lastActivityMs: 0,
          lastActivityBrt: tsBrt,
          window24hOpen: false,
          windowHoursRemaining: 0,
          lastMessagePreview: '',
          messages: []
        };
        threadsMap.set(phoneKey, thread);
      }

      if (eventType === 'opt_out' || intent === 'diagnostico_nao') {
        thread.isOptedOut = true;
      }
      if (intent === 'diagnostico_sim') {
        thread.hasSim = true;
      }

      if (incomingText && eventType !== 'manual_reply') {
        const isAudio = incomingText.includes('[Áudio');
        if (isAudio) thread.hasAudio = true;
        thread.messages.push({
          id: `in_${i}`,
          direction: 'in',
          timestampBrt: tsBrt,
          timestampMs: tsMs,
          text: incomingText,
          intent,
          eventType,
          isAudio
        });
        if (tsMs > thread.lastInboundMs) thread.lastInboundMs = tsMs;
        if (tsMs >= thread.lastActivityMs) {
          thread.lastActivityMs = tsMs;
          thread.lastActivityBrt = tsBrt;
          thread.lastMessagePreview = incomingText;
        }
      }

      if (replyMessage) {
        thread.messages.push({
          id: `out_${i}`,
          direction: 'out',
          timestampBrt: tsBrt,
          timestampMs: tsMs + 1,
          text: replyMessage,
          intent: eventType === 'manual_reply' ? 'manual_reply' : intent,
          eventType,
          isAudio: false
        });
        if (tsMs + 1 >= thread.lastActivityMs) {
          thread.lastActivityMs = tsMs + 1;
          thread.lastActivityBrt = tsBrt;
          thread.lastMessagePreview = `Você: ${replyMessage}`;
        }
      }
    }

    const nowMs = Date.now();
    const conversations = [...threadsMap.values()]
      .filter((t) => t.messages.length > 0)
      .map((t) => {
        t.messages.sort((a, b) => a.timestampMs - b.timestampMs);
        const hoursSinceInbound = t.lastInboundMs > 0 ? (nowMs - t.lastInboundMs) / (1000 * 60 * 60) : 999;
        t.window24hOpen = hoursSinceInbound <= 23.8 && !t.isOptedOut;
        t.windowHoursRemaining = t.window24hOpen ? Math.max(0, Number((24 - hoursSinceInbound).toFixed(1))) : 0;
        return t;
      })
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs);

    return json({
      ok: true,
      total: conversations.length,
      openWindowCount: conversations.filter((c) => c.window24hOpen).length,
      simCount: conversations.filter((c) => c.hasSim).length,
      audioCount: conversations.filter((c) => c.hasAudio).length,
      optOutCount: conversations.filter((c) => c.isOptedOut).length,
      conversations
    });
  } catch (err: any) {
    console.error('[whatsapp-inbox] GET error:', err);
    return json({ ok: false, error: err?.message || 'Erro ao carregar conversas.' }, { status: 500 });
  }
}

export async function POST({ request }) {
  try {
    const body = await request.json();
    const phone = String(body?.phone || '').trim();
    const message = String(body?.message || '').trim();
    const orgNome = String(body?.orgNome || '').trim() || 'Organização';

    if (!phone || !message) {
      return json({ ok: false, error: 'Telefone e mensagem são obrigatórios.' }, { status: 400 });
    }

    const targetKey = canonicalBrazilPhoneKey(phone);
    if (!targetKey) {
      return json({ ok: false, error: 'Número de telefone brasileiro inválido.' }, { status: 400 });
    }

    // Server-side 24h Meta Cloud API window guard (prevents silent async #131047 failure!)
    const { waRows } = await fetchInboxData();
    let lastInboundMs = 0;
    for (const row of waRows) {
      const eventType = String(row[1] || '').trim().toLowerCase();
      const rowKey = canonicalBrazilPhoneKey(row[2]);
      const incomingText = String(row[7] || '').trim();
      if (!rowKey || rowKey !== targetKey) continue;
      if (!incomingText || eventType === 'manual_reply' || eventType === 'error') continue;
      const d = parseBrtTimestamp(row[0]);
      if (d && d.getTime() > lastInboundMs) lastInboundMs = d.getTime();
    }

    const hoursSinceInbound = lastInboundMs > 0 ? (Date.now() - lastInboundMs) / (1000 * 60 * 60) : 999;
    if (hoursSinceInbound > 23.8) {
      return json(
        {
          ok: false,
          windowClosed: true,
          error:
            'Janela gratuita de 24h da Meta encerrada para este contato. A Meta rejeitaria texto livre (#131047). Use "Abrir no WhatsApp pessoal" (+55 83 99146-2510).'
        },
        { status: 422 }
      );
    }

    const result = await sendWhatsAppText(phone, message, {
      simulateTypingMs: 1200,
      validateBeforeSend: false
    });

    if (!result.ok) {
      return json(
        {
          ok: false,
          blockedByOptOut: result.blockedByOptOut,
          error: result.error || 'Falha ao enviar mensagem pelo WhatsApp.'
        },
        { status: result.blockedByOptOut ? 403 : 502 }
      );
    }

    await logWhatsAppWebhookEvent({
      eventType: 'manual_reply',
      isSimulator: false,
      phone: result.phone || phone,
      orgNome,
      editalId: 'INBOX_MANUAL',
      intent: 'manual_reply',
      crmStatus: 'contacted',
      incomingText: '',
      replyMessage: message,
      detail: `Resposta manual enviada via Inbox Tríade (id: ${result.messageId || 'ok'})`
    });

    return json({
      ok: true,
      messageId: result.messageId,
      phone: result.phone,
      provider: result.provider,
      timestamp: result.timestamp
    });
  } catch (err: any) {
    console.error('[whatsapp-inbox] POST error:', err);
    return json({ ok: false, error: err?.message || 'Erro ao enviar resposta.' }, { status: 500 });
  }
}
