import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { isValidCnpj } from '$lib/edital-filters';

const cnpjCache = new Map<string, { data: Record<string, any>; expiresAt: number }>();
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * LGPD-safe projection of Receita Federal public PJ data.
 * Explicitly omits `qsa` (natural persons' names & masked CPFs).
 */
function pickSafeOrgFields(raw: any): Record<string, any> {
  return {
    cnpj: raw.cnpj,
    razao_social: raw.razao_social,
    nome_fantasia: raw.nome_fantasia,
    descricao_situacao_cadastral: raw.descricao_situacao_cadastral,
    situacao_cadastral: raw.situacao_cadastral,
    data_inicio_atividade: raw.data_inicio_atividade,
    natureza_juridica: raw.natureza_juridica,
    codigo_natureza_juridica: raw.codigo_natureza_juridica,
    cnae_fiscal: raw.cnae_fiscal,
    cnae_fiscal_descricao: raw.cnae_fiscal_descricao,
    cnaes_secundarios: Array.isArray(raw.cnaes_secundarios) ? raw.cnaes_secundarios.slice(0, 15) : [],
    uf: raw.uf,
    municipio: raw.municipio,
    bairro: raw.bairro,
    cep: raw.cep,
    ddd_telefone_1: raw.ddd_telefone_1,
    ddd_telefone_2: raw.ddd_telefone_2,
    email: raw.email
  };
}

export const GET: RequestHandler = async ({ params }) => {
  const cleanCnpj = String(params.cnpj || '').replace(/\D/g, '');
  if (!isValidCnpj(cleanCnpj)) {
    return json({ message: 'CNPJ inválido. Informe 14 dígitos válidos.' }, { status: 400 });
  }

  const cached = cnpjCache.get(cleanCnpj);
  if (cached && cached.expiresAt > Date.now()) {
    return json(cached.data, {
      headers: { 'Cache-Control': 'public, max-age=3600' }
    });
  }

  try {
    const response = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cleanCnpj}`, {
      headers: {
        'User-Agent': 'TriadeMatchmaker/1.0',
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(8000)
    });

    if (!response.ok) {
      return json(
        { message: response.status === 404 ? 'CNPJ não encontrado na Receita Federal.' : 'Erro ao consultar Receita Federal.' },
        { status: response.status === 404 ? 404 : 502 }
      );
    }

    const rawData = await response.json();
    const safeData = pickSafeOrgFields(rawData);

    if (cnpjCache.size > 500) {
      const oldestKey = cnpjCache.keys().next().value;
      if (oldestKey) cnpjCache.delete(oldestKey);
    }
    cnpjCache.set(cleanCnpj, { data: safeData, expiresAt: Date.now() + CACHE_TTL_MS });

    return json(safeData, {
      headers: { 'Cache-Control': 'public, max-age=3600' }
    });
  } catch (error: any) {
    return json(
      { message: error?.name === 'TimeoutError' ? 'Tempo esgotado ao consultar Receita Federal.' : 'Erro de rede ao consultar CNPJ.' },
      { status: 504 }
    );
  }
};
