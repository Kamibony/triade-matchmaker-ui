import type { PageServerLoad } from './$types';
import editaisData from '../../data/editais_prosas.json';
import campaignLeadsData from '../../data/diagnostico_campaign_leads.json';
import sentLogData from '../../data/diagnostico_sent_log.json';
import {
  DEFAULT_MIN_DEADLINE_DAYS,
  isEditalSuitableForNgos,
  isEditalWithinDeadlineBuffer,
  resolveEditalUrl,
  resolveEditalValorBrl
} from '$lib/edital-filters';
import { getActiveWhatsAppProvider, getBrasiliaTimeInfo } from '$lib/server/whatsapp-gateway';
import { generateBlindTeaserForEdital } from '$lib/server/disparo-helpers';

function getBrasiliaDateKey(date: Date): string {
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  return `${parts.find((p) => p.type === 'year')?.value || ''}-${parts.find((p) => p.type === 'month')?.value || ''}-${parts.find((p) => p.type === 'day')?.value || ''}`;
}

export const load: PageServerLoad = async () => {
  const openEditais: Array<{
    id: string;
    titulo: string;
    prazo: string;
    diasRestantes: number | null;
    valorBrl: number | null;
    abrangencia: string;
    estadosPermitidos: string[];
    temas: string[];
    idadeMinimaAnos: number;
    url: string;
    blindTeaser: string;
  }> = [];

  for (const e of editaisData as any[]) {
    if (!isEditalSuitableForNgos(e)) continue;
    const dl = isEditalWithinDeadlineBuffer(e, DEFAULT_MIN_DEADLINE_DAYS);
    if (!dl.valid) continue;

    const dm = e.deep_metadata || {};
    const crit = dm.criterios_eliminatorios || {};
    const est: string[] = Array.isArray(crit.estados_permitidos)
      ? crit.estados_permitidos.map((s: string) => String(s).trim().toUpperCase())
      : [];
    const mun: string[] = Array.isArray(crit.municipios_permitidos) ? crit.municipios_permitidos : [];
    const isNacional = Boolean(crit.abrangencia_nacional) && est.length === 0 && mun.length === 0;

    openEditais.push({
      id: String(e.id),
      titulo: String(e.attributes?.nome || e.id),
      prazo: dl.deadlineIso || 'Fluxo contínuo',
      diasRestantes: dl.daysRemaining,
      valorBrl: resolveEditalValorBrl(e),
      abrangencia: isNacional ? 'Nacional' : est.length ? est.join(', ') : 'Regional',
      estadosPermitidos: est,
      temas: (dm.temas_principais || []).slice(0, 5),
      idadeMinimaAnos: Number(crit.idade_minima_cnpj_anos || 2),
      url: resolveEditalUrl(e),
      blindTeaser: generateBlindTeaserForEdital(e, dl.deadlineIso)
    });
  }

  openEditais.sort((a, b) => {
    const aHasDate = a.prazo !== 'Fluxo contínuo' ? 1 : 0;
    const bHasDate = b.prazo !== 'Fluxo contínuo' ? 1 : 0;
    if (bHasDate !== aHasDate) return bHasDate - aHasDate;
    return (b.valorBrl || 0) - (a.valorBrl || 0);
  });

  const allCampaignLeads = Array.isArray(campaignLeadsData) ? (campaignLeadsData as any[]) : [];
  const lote6Leads = allCampaignLeads.filter((l) => l.lote === 6);

  const todayKey = getBrasiliaDateKey(new Date());
  const sentEntries = Array.isArray(sentLogData) ? (sentLogData as any[]) : [];
  const sentTodayCount = sentEntries.filter(
    (e) => e.status === 'sent' && e.sentAt && getBrasiliaDateKey(new Date(e.sentAt)) === todayKey
  ).length;

  return {
    openEditais,
    lote6Leads,
    provider: getActiveWhatsAppProvider(),
    businessHours: getBrasiliaTimeInfo(),
    sentTodayCount
  };
};
