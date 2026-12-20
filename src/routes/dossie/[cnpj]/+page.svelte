<script lang="ts">
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const osc = $derived(data.osc);
  const editais = $derived(data.liveEditais);
  const firstName = $derived((osc.contatoNome || 'equipe').trim().split(/\s+/)[0]);

  function formatBrl(val: number | null): string {
    if (val === null || !Number.isFinite(val)) return 'Consultar edital';
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: 'BRL',
      maximumFractionDigits: 0
    }).format(val);
  }

  function cleanWaPhone(raw: string): string {
    const d = String(raw || '').replace(/\D/g, '');
    if (!d) return '';
    return d.startsWith('55') ? d : `55${d}`;
  }

  const waInviteUrl = $derived.by(() => {
    const phone = cleanWaPhone(osc.contatoWhatsapp);
    if (!phone) return '';
    const topTitle = editais[0]?.titulo ? ` (como o "${editais[0].titulo}")` : '';
    const agendaLine = data.bookingUrl
      ? `\n\nVocê pode escolher o melhor horário direto na minha agenda de 15 min: ${data.bookingUrl}`
      : `\n\nQual o melhor horário para uma conversa rápida de 15 min (Google Meet ou café aqui na cidade) esta semana?`;
    const msg =
      `Olá ${firstName}, tudo bem? Aqui é a Maria Angela, da Tríade Captação de Recursos.\n\n` +
      `Recebi o autodiagnóstico da ${osc.razaoSocial} — parabéns pela prontidão documental (${osc.scoreProntidao}/100, ${osc.tier})! ` +
      `Já separei ${editais.length || 'algumas'} oportunidades abertas compatíveis com vocês${topTitle}.` +
      agendaLine;
    return `https://wa.me/${phone}?text=${encodeURIComponent(msg)}`;
  });

  function handlePrint() {
    if (typeof window !== 'undefined') window.print();
  }
</script>

<svelte:head>
  <title>Dossiê — {osc.razaoSocial} | Tríade Matchmaker</title>
  <style>
    @media print {
      @page { size: A4 portrait; margin: 9mm 10mm; }
      body { background: #fff !important; }
      .no-print { display: none !important; }
      .print-sheet { box-shadow: none !important; border: none !important; padding: 0 !important; margin: 0 !important; max-width: 100% !important; }
    }
  </style>
</svelte:head>

<div class="min-h-screen bg-slate-100 py-5 px-3 sm:px-6 text-slate-900">
  <!-- TOP ACTION BAR (HIDDEN ON PRINT) -->
  <div class="no-print max-w-4xl mx-auto mb-4 flex flex-wrap items-center justify-between gap-2.5 bg-white border border-slate-200 rounded-2xl px-4 py-3 shadow-sm">
    <div class="flex items-center gap-2">
      <a
        href="/dossie"
        class="px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-bold text-slate-700"
      >
        ← Todos os Dossiês
      </a>
      <a
        href="/conversas"
        class="px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-600"
      >
        Caixa de Entrada
      </a>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      {#if waInviteUrl}
        <a
          href={waInviteUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm"
        >
          💬 Convidar no WhatsApp (1 clique)
        </a>
      {/if}
      <button
        type="button"
        onclick={handlePrint}
        class="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-sky-700 text-white text-xs font-bold shadow-sm cursor-pointer"
      >
        🖨️ Salvar / Imprimir PDF (1 pág.)
      </button>
    </div>
  </div>

  <!-- 1-PAGE PRINTABLE DOSSIÊ -->
  <article class="print-sheet max-w-4xl mx-auto bg-white rounded-2xl border border-slate-200 shadow-md p-6 sm:p-8 space-y-5">
    <!-- HEADER -->
    <header class="rounded-xl bg-gradient-to-r from-slate-900 to-sky-950 text-white px-5 py-4 flex flex-wrap items-center justify-between gap-3">
      <div>
        <div class="text-[11px] uppercase tracking-wider text-sky-300 font-semibold">
          Dossiê Zero-Prep de Reunião • Tríade Matchmaker
        </div>
        <h1 class="text-lg sm:text-xl font-extrabold leading-tight mt-0.5">
          {osc.razaoSocial}
        </h1>
        <p class="text-xs text-slate-300 mt-1">
          CNPJ {osc.cnpj} • {osc.municipio}/{osc.uf} • {osc.idadeAnos} anos de atividade • {osc.naturezaJuridica || 'OSC'}
        </p>
      </div>
      <div class="text-right bg-white/10 border border-white/20 rounded-xl px-4 py-2">
        <div class="text-2xl font-black leading-none text-emerald-300">{osc.scoreProntidao}/100</div>
        <div class="text-[11px] font-bold uppercase tracking-wide text-white mt-1">{osc.tier}</div>
      </div>
    </header>

    <!-- 30-SECOND SNAPSHOT + DIRECT CONTACT -->
    <section class="grid grid-cols-1 md:grid-cols-2 gap-3.5">
      <div class="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3.5">
        <h2 class="text-xs font-extrabold uppercase tracking-wider text-emerald-900 mb-2">
          1. Contato Direto & Perfil Rápido
        </h2>
        <div class="text-xs space-y-1 text-slate-800">
          <div><strong>Responsável:</strong> {osc.contatoNome || '—'} {osc.contatoCargo ? `(${osc.contatoCargo})` : ''}</div>
          <div><strong>WhatsApp:</strong> {osc.contatoWhatsapp || '—'} • <strong>E-mail:</strong> {osc.contatoEmail || '—'}</div>
          <div><strong>Orçamento anual:</strong> {osc.porteOrcamentoAnual || 'Não informado'}</div>
          <div><strong>Áreas:</strong> {osc.areasAtuacaoTags || osc.cnaePrincipal || '—'}</div>
          {#if osc.necessidadePrincipal}
            <div class="pt-1 text-emerald-950">
              <strong>🎯 Demanda declarada:</strong> {osc.necessidadePrincipal}
            </div>
          {/if}
        </div>
      </div>

      <div class="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
        <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-800 mb-2">
          2. Prontidão Documental (MROSC)
        </h2>
        <div class="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-slate-700">
          <div><strong>Estatuto:</strong> {osc.estatutoRegistrado || '—'}</div>
          <div><strong>Ata Diretoria:</strong> {osc.ataDiretoriaVigencia || '—'}</div>
          <div><strong>CNDs:</strong> {osc.cndStatus || '—'}</div>
          <div><strong>CAUC/CEPIM:</strong> {osc.situacaoCaucCepim || '—'}</div>
          <div><strong>Balanço/DRE:</strong> {osc.balancoDre2Anos || '—'}</div>
          <div><strong>Experiência:</strong> {osc.experienciaEditais || '—'}</div>
        </div>
        {#if osc.notasEquipe}
          <div class="mt-2 pt-1.5 border-t border-slate-200 text-[11px] text-slate-600">
            {osc.notasEquipe}
          </div>
        {/if}
      </div>
    </section>

    <!-- LIVE TOP 3 MATCHED EDITAIS -->
    <section>
      <div class="flex items-baseline justify-between border-l-4 border-sky-600 pl-2.5 mb-2.5">
        <h2 class="text-sm font-extrabold text-slate-900">
          3. Top {editais.length || 3} Editais Abertos Compatíveis (Atualizado ao Vivo)
        </h2>
        <span class="text-[11px] text-slate-500">Filtro geográfico ativo para {osc.uf} + Nacional • prazo ≥ 21 dias</span>
      </div>

      {#if editais.length === 0}
        <div class="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
          Nenhum edital aberto com prazo ≥ 21 dias e encaixe direto para {osc.uf} neste momento. Use a reunião para ativar o <strong>Monitoramento Prioritário Tríade</strong> e preparar o banco de projetos da OSC.
        </div>
      {:else}
        <div class="space-y-2">
          {#each editais as ed, i}
            <div class="rounded-xl border border-slate-200 bg-white p-3 flex flex-wrap items-start justify-between gap-2">
              <div class="flex-1 min-w-[240px]">
                <div class="text-xs font-extrabold text-slate-900">
                  {i + 1}. {ed.titulo}
                </div>
                <div class="text-[11px] text-slate-600 mt-0.5">
                  <strong>Patrocinador:</strong> {ed.patrocinador} • <strong>Abrangência:</strong> {ed.abrangencia}
                </div>
                {#if ed.resumo}
                  <p class="text-[11px] text-slate-500 mt-1 line-clamp-2">{ed.resumo}</p>
                {/if}
              </div>
              <div class="text-right shrink-0 space-y-1">
                <div class="inline-block px-2 py-0.5 rounded-md bg-sky-50 border border-sky-200 text-[11px] font-bold text-sky-900">
                  Prazo: {ed.prazo}
                </div>
                <div class="text-[11px] font-semibold text-emerald-700">
                  {formatBrl(ed.valor)}
                </div>
                {#if ed.url}
                  <a
                    href={ed.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="no-print block text-[11px] font-bold text-sky-700 hover:underline"
                  >
                    Ver edital ↗
                  </a>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </section>

    <!-- STANDARDIZED 15-MIN MEETING SCRIPT -->
    <section class="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4">
      <div class="flex items-baseline justify-between mb-2">
        <h2 class="text-sm font-extrabold text-indigo-950">
          4. Roteiro Padrão da Reunião — Diagnóstico Ao Vivo (15 minutos)
        </h2>
        <span class="text-[11px] font-semibold text-indigo-700">Compartilhe esta tela na chamada</span>
      </div>

      <ol class="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs text-slate-800">
        <li class="bg-white rounded-lg border border-indigo-100 p-2.5">
          <div class="font-extrabold text-indigo-900">0–3 min • Validação Rápida</div>
          <p class="mt-1 text-[11.5px] leading-snug">
            “Olá {firstName}! Vi no diagnóstico que a <strong>{osc.razaoSocial}</strong> está com nota <strong>{osc.scoreProntidao}/100</strong>
            {#if osc.necessidadePrincipal}
              e prioridade em <em>{osc.necessidadePrincipal}</em>
            {/if}. Hoje vocês já têm um projeto-base escrito ou estão começando do zero?”
          </p>
        </li>
        <li class="bg-white rounded-lg border border-indigo-100 p-2.5">
          <div class="font-extrabold text-indigo-900">3–8 min • Oportunidades Reais</div>
          <p class="mt-1 text-[11.5px] leading-snug">
            Mostrar os editais da Seção 3 na tela
            {#if editais[0]}
              (destaque para <strong>{editais[0].titulo}</strong>, prazo {editais[0].prazo})
            {/if}. Explicar em 1 frase por que o CNPJ de {osc.idadeAnos} anos e o porte ({osc.porteOrcamentoAnual || 'OSC'}) se encaixam.
          </p>
        </li>
        <li class="bg-white rounded-lg border border-indigo-100 p-2.5">
          <div class="font-extrabold text-indigo-900">8–12 min • 2 Formatos de Apoio</div>
          <p class="mt-1 text-[11.5px] leading-snug">
            <strong>Opção A (Pontual):</strong> Elaboração e submissão completa para 1 edital específico (taxa de elaboração + % de êxito).<br />
            <strong>Opção B (Contínuo):</strong> Radar mensal + preparação contínua de projetos para múltiplos editais.
          </p>
        </li>
        <li class="bg-white rounded-lg border border-indigo-100 p-2.5">
          <div class="font-extrabold text-indigo-900">12–15 min • Fechamento com Data</div>
          <p class="mt-1 text-[11.5px] leading-snug">
            “Faz sentido eu te enviar ainda hoje no WhatsApp uma proposta simples de 1 página com o cronograma? Podemos validar até [dia + 2 dias]?”
          </p>
        </li>
      </ol>
    </section>

    <footer class="pt-2 border-t border-slate-200 flex items-center justify-between text-[10.5px] text-slate-400">
      <span>Tríade Matchmaker • Dossiê gerado em {data.generatedAtBrt} BRT • Uso interno do consultor</span>
      <span>Diagnóstico original: {osc.dataHoraBrt}</span>
    </footer>
  </article>
</div>
