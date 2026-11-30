import { normalizeText, resolveEditalValorBrl } from '../edital-filters';

export function formatCurrencyCompact(valor: number | null): string {
  if (!valor || valor <= 0) return '';
  if (valor >= 1_000_000) {
    const m = valor / 1_000_000;
    return `até R$ ${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1).replace('.', ',')} milhões`;
  }
  if (valor >= 1_000) {
    return `até R$ ${Math.round(valor / 1_000)} mil`;
  }
  return `até R$ ${valor.toLocaleString('pt-BR')}`;
}

export function generateBlindTeaserForEdital(edital: any, deadlineIso: string | null): string {
  const nomeNorm = normalizeText(edital?.attributes?.nome || edital?.titulo || '');
  const crit = edital?.deep_metadata?.criterios_eliminatorios || {};
  const valor = resolveEditalValorBrl(edital);
  const est: string[] = Array.isArray(crit.estados_permitidos) ? crit.estados_permitidos : [];
  const isIntl = /iki|international|sanofi foundation|wadhwani|rainforest|reece|dory|pollination|japao|japan|alem|global|us\$|eur|€/.test(
    normalizeText(`${edital?.attributes?.nome || ''} ${edital?.deep_metadata?.resumo_objetivo || ''}`)
  );

  const prefix = isIntl
    ? 'chamada internacional'
    : est.length === 1
      ? `fomento estadual em ${est[0]}`
      : est.length > 1 && est.length <= 5
        ? `chamada regional (${est.join('/')})`
        : 'seleção nacional';

  if (nomeNorm.includes('iki small grants')) {
    return 'chamada internacional de R$ 370 mil a R$ 1,2 milhão, 1ª etapa até janeiro';
  }

  const valText = formatCurrencyCompact(valor);
  let prazoText = 'inscrições em fluxo contínuo';
  if (deadlineIso && /^\d{4}-\d{2}-\d{2}$/.test(deadlineIso)) {
    const [, mo, da] = deadlineIso.split('-');
    prazoText = `prazo até ${da}/${mo}`;
  }

  return [prefix, valText, prazoText].filter(Boolean).join(', ');
}
