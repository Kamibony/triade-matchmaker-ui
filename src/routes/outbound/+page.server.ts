import editaisData from '../../data/editais_prosas.json';
import dailyLeadsData from '../../data/daily_outbound_leads.json';
import {
  DEFAULT_MIN_DEADLINE_DAYS,
  daysUntilDeadlineBrt,
  isEditalSuitableForNgos,
  isEditalWithinDeadlineBuffer,
  resolveEditalDeadlineIso,
  resolveEditalUrl,
  resolveEditalValorBrl
} from '$lib/edital-filters';
import { checkPartnerBlocklist } from '$lib/server/outbound-blocklist';

export async function load() {
  const bancoEditais: any[] = [];
  const allEditaisMap = new Map<string, { raw: any; summary: any; deadlineCheck: ReturnType<typeof isEditalWithinDeadlineBuffer>; suitable: boolean }>();

  for (const e of editaisData as any[]) {
    if (!e?.deep_metadata) continue;
    const idStr = String(e.id);
    const prazo = resolveEditalDeadlineIso(e);
    const diasRestantes = daysUntilDeadlineBrt(prazo);
    const deadlineCheck = isEditalWithinDeadlineBuffer(e, DEFAULT_MIN_DEADLINE_DAYS);
    const suitable = isEditalSuitableForNgos(e);
    const valor = resolveEditalValorBrl(e);
    const crit = e.deep_metadata.criterios_eliminatorios || {};
    const ufs = Array.isArray(crit.estados_permitidos) ? crit.estados_permitidos : [];
    const municipios = Array.isArray(crit.municipios_permitidos) ? crit.municipios_permitidos : [];
    const nacional = Boolean(crit.abrangencia_nacional) && ufs.length === 0 && municipios.length === 0;

    const summary = {
      id: idStr,
      source_portal: e.source_portal || 'Prosas',
      titulo: e.attributes?.nome || `Edital ${idStr}`,
      valor,
      prazo,
      dias_restantes: diasRestantes,
      abrangencia_nacional: nacional,
      estados_permitidos: ufs,
      municipios_permitidos: municipios,
      temas_principais: e.deep_metadata.temas_principais || [],
      resumo_objetivo: e.deep_metadata.resumo_objetivo || '',
      url: resolveEditalUrl(e)
    };

    // Always register in map BEFORE filtering so expired/unsuitable leads NEVER resurrect as "Fluxo Contínuo"!
    allEditaisMap.set(idStr, { raw: e, summary, deadlineCheck, suitable });

    if (suitable && deadlineCheck.valid) {
      bancoEditais.push(summary);
    }
  }

  bancoEditais.sort((a, b) => (b.valor || 0) - (a.valor || 0));

  const rawLeads = Array.isArray(dailyLeadsData) ? dailyLeadsData : [];
  const leads: any[] = [];

  for (const lead of rawLeads as any[]) {
    const score = Number(lead?.score) || 0;
    const motivo = String(lead?.motivo_match || '').trim().toLowerCase();
    const msg = String(lead?.whatsapp_message || '').trim().toLowerCase();
    if (score <= 0 || motivo === 'failed' || msg.includes('outreach message failed')) {
      continue;
    }

    const entry = allEditaisMap.get(String(lead.edital_id));
    // Drop leads whose edital is missing from active DB, unsuitable for NGOs, or below 21-day BRT buffer
    if (!entry || !entry.suitable || !entry.deadlineCheck.valid) {
      continue;
    }

    // Drop leads blocked by Partner/Client blocklist or CESAR permanent block
    const phone =
      lead?.contatos_encontrados?.whatsapp ||
      lead?.osc?.official_contacts?.ddd_telefone_1 ||
      lead?.osc?.official_contacts?.ddd_telefone_2 ||
      null;
    const blockCheck = await checkPartnerBlocklist({
      cnpj: lead?.osc?.cnpj,
      phone,
      nome: lead?.osc?.nome
    });
    if (blockCheck.blocked) {
      continue;
    }

    leads.push({
      ...lead,
      edital_url: entry.summary.url || lead.edital_url || null,
      edital_valor: entry.summary.valor ?? lead.edital_valor ?? null,
      edital_prazo: entry.summary.prazo,
      dias_restantes: entry.summary.dias_restantes,
      edital_ufs: entry.summary.estados_permitidos
    });
  }

  return { leads, bancoEditais };
}
