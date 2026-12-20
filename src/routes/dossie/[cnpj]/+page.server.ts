import { error } from '@sveltejs/kit';
import { env as publicEnv } from '$env/dynamic/public';
import type { PageServerLoad } from './$types';
import { fetchQualifiedOscs } from '$lib/server/diagnostico-sheet';
import {
  findTopOpenEditaisForOsc,
  mapAreaLabelsToIds,
  normalizePorteFromLabel
} from '$lib/server/diagnostico-matcher';

export const load: PageServerLoad = async ({ params }) => {
  const targetCnpj = String(params.cnpj || '').replace(/\D/g, '');
  if (!targetCnpj) {
    throw error(400, 'CNPJ inválido.');
  }

  const { records, error: sheetError } = await fetchQualifiedOscs();
  if (sheetError) {
    throw error(500, `Erro ao carregar base de diagnósticos: ${sheetError}`);
  }

  const osc = records.find((r) => r.cnpjClean === targetCnpj);
  if (!osc) {
    throw error(404, 'OSC não encontrada na base de Autodiagnósticos.');
  }

  const areaIds = mapAreaLabelsToIds(osc.areasAtuacaoTags);
  const porte = normalizePorteFromLabel(osc.porteOrcamentoAnual);

  // Compute LIVE, geo-verified Top 3 open editais against current editais_prosas.json
  const liveEditais = findTopOpenEditaisForOsc(
    {
      cnpj: osc.cnpjClean,
      nome: osc.razaoSocial,
      uf: osc.uf,
      municipio: osc.municipio,
      natureza_juridica: osc.naturezaJuridica || 'Associacao Privada',
      idade_anos: osc.idadeAnos || 3,
      cnae_principal: osc.cnaePrincipal || '',
      areas: areaIds,
      necessidade_principal: osc.necessidadePrincipal || '',
      porte_orcamento: porte
    },
    3
  );

  const bookingUrl = (publicEnv.PUBLIC_CONSULTANT_BOOKING_URL || '').trim();

  return {
    osc,
    liveEditais,
    bookingUrl,
    generatedAtBrt: new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date())
  };
};
