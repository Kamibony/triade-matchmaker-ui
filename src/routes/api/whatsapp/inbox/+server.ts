import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { google } from 'googleapis';
import { normalizeBrazilPhone, sendWhatsAppText } from '$lib/server/whatsapp-gateway';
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

export async function GET() {
  try {
    const auth = getGoogleAuth();
    if (!auth) {
      return json({ ok: false, error: 'GCP_DRIVE_CREDENTIALS não configurada.' }, { status: 500 });
    }

    const sheets = google.sheets({ version: 'v4', auth });
    const waSheetId =
      (env.WHATSAPP_MONITOR_SHEET_ID || process.env.WHATSAPP_MONITOR_SHEET_ID || '').trim() ||
      DEFAULT_WHATSAPP_SHEET_ID;
    const diagSheetId =
      (env.OSC_DIAGNOSTICO_SHEET_ID || process.env.OSC_DIAGNOSTICO_SHEET_ID || '').trim() ||
      DEFAULT_DIAGNOSTICO_SHEET_ID;

    const [waRes, optOutRes, qualRes] = await Promise.all([
      sheets.spreadsheets.values.get({
        spreadsheetId: waSheetId,
        range: 'WhatsApp_Log!A2:J1200'
      }),
      sheets.spreadsheets.values
        .get({
          spreadsheetId: waSheetId,
          range: 'Opt_Out!A2:C500'
        })
        .catch(() => ({ data: { values: [] } })),
      sheets.spreadsheets.values
        .get({
          spreadsheetId: diagSheetId,
          range: 'OSCs_Qualificadas!A2:Z500'
        })
        .catch(() => ({ data: { values: [] } }))
    ]);

    // Map static campaign leads by last 8 digits
    const leadsByLast8 = new Map<string, any>();
    for (const lead of diagnosticoCampaignLeadsData as any[]) {
      const norm = normalizeBrazilPhone(lead.phone);
      if (norm) leadsByLast8.set(norm.slice(-8), { ...lead, phone: norm });
    }

    // Build opted-out phone set (last 8 digits)
    const optedOutLast8 = new Set<string>();
    for (const row of optOutRes.data.values || []) {
      const digits = normalizeDigits(row[1] || row[0]);
      if (digits.length >= 8) optedOutLast8.add(digits.slice(-8));
    }

    // Build completed diagnostics map (by CNPJ and by phone last 8)
    const completedByCnpj = new Map<string, { score: string; tier: string; contatoNome: string; contatoEmail: string }>();
    const completedByLast8 = new Map<string, { score: string; tier: string; contatoNome: string; contatoEmail: string }>();
    for (const row of qualRes.data.values || []) {
      const cnpj = normalizeDigits(row[1]);
      const phone = normalizeDigits(row[10]);
      const info = {
        score: String(row[23] || ''),
        tier: String(row[24] || ''),
        contatoNome: String(row[8] || ''),
        contatoEmail: String(row[11] || '')
      };
      if (cnpj.length === 14) completedByCnpj.set(cnpj, info);
      if (phone.length >= 8) completedByLast8.set(phone.slice(-8), info);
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
    const rows = waRes.data.values || [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const tsBrt = String(row[0] || '').trim();
      const eventType = String(row[1] || '').trim().toLowerCase();
      const rawPhone = String(row[2] || '').trim();
      const rowOrg = String(row[3] || '').trim();
      const intent = String(row[5] || '').trim().toLowerCase();
      const incomingText = String(row[7] || '').trim();
      const replyMessage = String(row[8] || '').trim();

      if (!rawPhone || eventType === 'error') continue;
      const normPhone = normalizeBrazilPhone(rawPhone) || normalizeDigits(rawPhone);
      if (normPhone.length < 10) continue;

      const last8 = normPhone.slice(-8);
      const parsedDate = parseBrtTimestamp(tsBrt);
      const tsMs = parsedDate ? parsedDate.getTime() : i;
      const lead = leadsByLast8.get(last8);

      let thread = threadsMap.get(last8);
      if (!thread) {
        const cleanCnpj = lead?.cnpj ? normalizeDigits(lead.cnpj) : null;
        const diagInfo = (cleanCnpj && completedByCnpj.get(cleanCnpj)) || completedByLast8.get(last8) || null;
        thread = {
          key: last8,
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
          isOptedOut: optedOutLast8.has(last8),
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
        threadsMap.set(last8, thread);
      }

      if (eventType === 'opt_out' || intent === 'diagnostico_nao') {
        thread.isOptedOut = true;
      }
      if (intent === 'diagnostico_sim') {
        thread.hasSim = true;
      }

      if (incomingText) {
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
