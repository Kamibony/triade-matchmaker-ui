import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import sentLogData from '../../../../data/diagnostico_sent_log.json';
import { isPhoneOptedOut } from '$lib/server/whatsapp-optout';
import { checkPartnerBlocklist } from '$lib/server/outbound-blocklist';
import {
  buildDiagnosticoMetaTemplateParams,
  buildDiagnosticoOpenerMessage,
  buildOportunidadeEditalOpenerMessage,
  buildOportunidadeEditalTemplateParams,
  type DiagnosticoCampaignLead
} from '$lib/server/diagnostico-whatsapp';
import { canonicalBrazilPhoneKey, normalizeBrazilPhoneCanonical } from '$lib/phone-utils';
import { getActiveWhatsAppProvider, getBrasiliaTimeInfo } from '$lib/server/whatsapp-gateway';

export interface PreflightLeadInput {
  ref?: string;
  cnpj: string;
  nome: string;
  phone: string;
  uf?: string;
  municipio?: string;
  tema?: string;
  idade_anos?: number;
  campanha_tag?: string;
  origem?: 'Lista' | 'Indicacao' | 'Organico';
  variant?: 'A' | 'B';
  template_name?: string;
  edital_id?: string;
  edital_teaser?: string;
}

function isValidBrazilMobile(rawPhone: string | null | undefined): string | null {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;
  let nat = digits;
  if (nat.startsWith('55') && (nat.length === 12 || nat.length === 13)) {
    nat = nat.slice(2);
  }
  if (nat.length === 11 && nat[2] === '9' && ['6', '7', '8', '9'].includes(nat[3])) {
    return `55${nat}`;
  }
  if (nat.length === 10 && ['6', '7', '8', '9'].includes(nat[2])) {
    return `55${nat.slice(0, 2)}9${nat.slice(2)}`;
  }
  return null;
}

export const POST: RequestHandler = async ({ request }) => {
  try {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: 'Corpo JSON inválido.' }, { status: 400 });
    }

    const rawLeads: PreflightLeadInput[] = Array.isArray(body?.leads) ? body.leads.slice(0, 100) : [];
    const templateName = String(body?.template_name || 'oportunidade_edital_v1').trim();
    const editalTeaser = String(body?.edital_teaser || '').trim();
    const campanhaTag = String(body?.campanha_tag || '').trim();
    const allowResend = Boolean(body?.allow_resend);

    const terminalStatuses = new Set(['sent', 'blocked_opt_out', 'not_on_whatsapp']);
    const sentEntries = Array.isArray(sentLogData) ? (sentLogData as any[]) : [];
    const sentCnpjs = new Set(
      sentEntries
        .filter((e) => terminalStatuses.has(e.status))
        .map((e) => String(e.cnpj || '').replace(/\D/g, ''))
    );
    const sentPhones = new Set(
      sentEntries
        .filter((e) => terminalStatuses.has(e.status))
        .map((e) => canonicalBrazilPhoneKey(e.phone))
        .filter(Boolean)
    );

    const seenCnpjs = new Set<string>();
    const seenPhones = new Set<string>();

    const results: Array<{
      lead: PreflightLeadInput;
      status: 'ready' | 'invalid_phone' | 'blocked_opt_out' | 'blocked_partner' | 'already_sent' | 'duplicate';
      reason: string;
      normalizedPhone: string | null;
      previewMessage: string;
      templateName: string;
      templateParams: string[];
    }> = [];

    for (const raw of rawLeads) {
      const cleanCnpj = String(raw?.cnpj || '').replace(/\D/g, '');
      const normalizedMobile = isValidBrazilMobile(raw?.phone);
      const canonicalPhone = normalizedMobile
        ? canonicalBrazilPhoneKey(normalizedMobile)
        : canonicalBrazilPhoneKey(raw?.phone);

      const effectiveTemplate = raw?.template_name || templateName;
      const effectiveTeaser = raw?.edital_teaser || editalTeaser;
      const useOportunidade =
        effectiveTemplate === 'oportunidade_edital_v1' || Boolean(effectiveTeaser);

      const enrichedLead: PreflightLeadInput = {
        ...raw,
        cnpj: cleanCnpj,
        phone: normalizedMobile || normalizeBrazilPhoneCanonical(raw?.phone) || String(raw?.phone || ''),
        campanha_tag: raw?.campanha_tag || campanhaTag || undefined,
        template_name: useOportunidade ? 'oportunidade_edital_v1' : 'diagnostico_edital_v1',
        edital_teaser: useOportunidade ? effectiveTeaser : undefined,
        variant: raw?.variant || 'B',
        origem: raw?.origem || 'Lista'
      };

      const templateParams = useOportunidade
        ? buildOportunidadeEditalTemplateParams(enrichedLead as DiagnosticoCampaignLead)
        : buildDiagnosticoMetaTemplateParams(enrichedLead as DiagnosticoCampaignLead);

      const previewMessage = useOportunidade
        ? buildOportunidadeEditalOpenerMessage(enrichedLead as DiagnosticoCampaignLead)
        : buildDiagnosticoOpenerMessage(enrichedLead as DiagnosticoCampaignLead);

      if (!normalizedMobile) {
        results.push({
          lead: enrichedLead,
          status: 'invalid_phone',
          reason: 'Telefone fixo ou inválido (necessário celular WhatsApp com DDD + 9).',
          normalizedPhone: null,
          previewMessage,
          templateName: enrichedLead.template_name || 'diagnostico_edital_v1',
          templateParams
        });
        continue;
      }

      if ((cleanCnpj && seenCnpjs.has(cleanCnpj)) || (canonicalPhone && seenPhones.has(canonicalPhone))) {
        results.push({
          lead: enrichedLead,
          status: 'duplicate',
          reason: 'Duplicado nesta mesma fila.',
          normalizedPhone: normalizedMobile,
          previewMessage,
          templateName: enrichedLead.template_name || 'diagnostico_edital_v1',
          templateParams
        });
        continue;
      }

      if (cleanCnpj) seenCnpjs.add(cleanCnpj);
      if (canonicalPhone) seenPhones.add(canonicalPhone);

      const partnerConflict = await checkPartnerBlocklist({
        cnpj: cleanCnpj,
        phone: normalizedMobile,
        nome: raw?.nome
      });
      if (partnerConflict.blocked) {
        results.push({
          lead: enrichedLead,
          status: 'blocked_partner',
          reason: partnerConflict.reason || 'Bloqueado na lista de parceiros (Lusmar / Somax).',
          normalizedPhone: normalizedMobile,
          previewMessage,
          templateName: enrichedLead.template_name || 'diagnostico_edital_v1',
          templateParams
        });
        continue;
      }

      const optOut = await isPhoneOptedOut(normalizedMobile);
      if (optOut.blocked) {
        results.push({
          lead: enrichedLead,
          status: 'blocked_opt_out',
          reason: optOut.reason || 'Contato em Opt-Out / PARAR.',
          normalizedPhone: normalizedMobile,
          previewMessage,
          templateName: enrichedLead.template_name || 'diagnostico_edital_v1',
          templateParams
        });
        continue;
      }

      if (
        !allowResend &&
        ((cleanCnpj && sentCnpjs.has(cleanCnpj)) || (canonicalPhone && sentPhones.has(canonicalPhone)))
      ) {
        results.push({
          lead: enrichedLead,
          status: 'already_sent',
          reason: 'Já abordada anteriormente no histórico de disparos.',
          normalizedPhone: normalizedMobile,
          previewMessage,
          templateName: enrichedLead.template_name || 'diagnostico_edital_v1',
          templateParams
        });
        continue;
      }

      results.push({
        lead: enrichedLead,
        status: 'ready',
        reason: 'Apta para disparo (LGPD, parceiros e celular validados).',
        normalizedPhone: normalizedMobile,
        previewMessage,
        templateName: enrichedLead.template_name || 'diagnostico_edital_v1',
        templateParams
      });
    }

    const summary = {
      total: results.length,
      ready: results.filter((r) => r.status === 'ready').length,
      blocked_opt_out: results.filter((r) => r.status === 'blocked_opt_out').length,
      blocked_partner: results.filter((r) => r.status === 'blocked_partner').length,
      already_sent: results.filter((r) => r.status === 'already_sent').length,
      invalid_phone: results.filter((r) => r.status === 'invalid_phone').length,
      duplicate: results.filter((r) => r.status === 'duplicate').length
    };

    return json({
      ok: true,
      summary,
      results,
      provider: getActiveWhatsAppProvider(),
      businessHours: getBrasiliaTimeInfo()
    });
  } catch (err: any) {
    return json({ ok: false, error: err?.message || 'Erro no pre-flight do Disparo.' }, { status: 500 });
  }
};
