<script lang="ts">
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  let search = $state('');
  let tierFilter = $state<'ALL' | 'Tier A' | 'Tier B'>('ALL');
  let ufFilter = $state<string>('ALL');

  const availableUfs = $derived(
    [...new Set(data.records.map((r) => r.uf).filter(Boolean))].sort()
  );

  const filtered = $derived(
    data.records.filter((r) => {
      if (tierFilter !== 'ALL' && r.tier !== tierFilter) return false;
      if (ufFilter !== 'ALL' && r.uf !== ufFilter) return false;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        const hay = `${r.razaoSocial} ${r.cnpj} ${r.municipio} ${r.uf} ${r.contatoNome} ${r.areasAtuacaoTags}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
  );

  const tierACount = $derived(data.records.filter((r) => r.tier === 'Tier A').length);
</script>

<svelte:head>
  <title>Dossiês de Reunião — Tríade Matchmaker</title>
</svelte:head>

<div class="min-h-screen bg-slate-50 text-slate-900">
  <header class="bg-slate-900 text-white border-b border-slate-800">
    <div class="max-w-6xl mx-auto px-4 sm:px-6 py-5 flex flex-wrap items-center justify-between gap-4">
      <div>
        <div class="text-xs font-semibold uppercase tracking-wider text-sky-400">
          Tríade Matchmaker • Ferramenta do Consultor
        </div>
        <h1 class="text-xl sm:text-2xl font-extrabold mt-0.5">
          Dossiês Zero-Prep & Roteiro de Reunião (15 min)
        </h1>
        <p class="text-xs sm:text-sm text-slate-300 mt-1">
          Clique em qualquer OSC qualificada para abrir o Dossiê de 1 página com Top 3 editais ao vivo e roteiro pronto.
        </p>
      </div>
      <div class="flex items-center gap-2">
        <a
          href="/conversas"
          class="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-200 border border-slate-700"
        >
          ← Caixa de Entrada
        </a>
        <a
          href="/"
          class="px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-xs font-bold text-white"
        >
          Radar de Editais
        </a>
      </div>
    </div>
  </header>

  <main class="max-w-6xl mx-auto px-4 sm:px-6 py-6 space-y-5">
    {#if data.error}
      <div class="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
        Erro ao carregar a base de OSCs qualificadas: {data.error}
      </div>
    {/if}

    <!-- KPIs + FILTERS -->
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onclick={() => (tierFilter = 'ALL')}
          class={`px-3 py-1.5 rounded-lg text-xs font-bold border ${tierFilter === 'ALL' ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'}`}
        >
          Todas ({data.records.length})
        </button>
        <button
          type="button"
          onclick={() => (tierFilter = 'Tier A')}
          class={`px-3 py-1.5 rounded-lg text-xs font-bold border ${tierFilter === 'Tier A' ? 'bg-emerald-700 text-white border-emerald-700' : 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'}`}
        >
          Tier A ({tierACount})
        </button>
        <button
          type="button"
          onclick={() => (tierFilter = 'Tier B')}
          class={`px-3 py-1.5 rounded-lg text-xs font-bold border ${tierFilter === 'Tier B' ? 'bg-amber-600 text-white border-amber-600' : 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'}`}
        >
          Tier B ({data.records.length - tierACount})
        </button>

        <select
          bind:value={ufFilter}
          class="px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-white text-slate-700"
        >
          <option value="ALL">Todos os Estados</option>
          {#each availableUfs as uf}
            <option value={uf}>{uf}</option>
          {/each}
        </select>
      </div>

      <input
        type="search"
        bind:value={search}
        placeholder="Buscar por OSC, cidade, contato ou CNPJ..."
        class="w-full sm:w-72 px-3 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500"
      />
    </div>

    <!-- LIST -->
    <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
      {#each filtered as osc (osc.cnpjClean + osc.dataHoraBrt)}
        <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm hover:border-sky-300 transition flex flex-col justify-between gap-3">
          <div>
            <div class="flex items-start justify-between gap-2">
              <div>
                <h2 class="text-sm font-extrabold text-slate-900 leading-snug">
                  {osc.razaoSocial}
                </h2>
                <p class="text-[11px] text-slate-500 mt-0.5">
                  CNPJ {osc.cnpj} • {osc.municipio}/{osc.uf} • {osc.idadeAnos} anos
                </p>
              </div>
              <span
                class={`px-2.5 py-1 rounded-full text-[11px] font-extrabold shrink-0 ${osc.tier === 'Tier A' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}
              >
                {osc.scoreProntidao}/100 • {osc.tier}
              </span>
            </div>

            <div class="mt-2.5 text-xs text-slate-700 space-y-1">
              <div>
                <span class="font-semibold text-slate-900">Contato:</span>
                {osc.contatoNome || '—'} {osc.contatoCargo ? `(${osc.contatoCargo})` : ''} • {osc.contatoWhatsapp || '—'}
              </div>
              {#if osc.porteOrcamentoAnual}
                <div>
                  <span class="font-semibold text-slate-900">Porte:</span> {osc.porteOrcamentoAnual}
                </div>
              {/if}
              {#if osc.necessidadePrincipal}
                <div class="line-clamp-2">
                  <span class="font-semibold text-slate-900">Demanda:</span> {osc.necessidadePrincipal}
                </div>
              {/if}
            </div>
          </div>

          <div class="flex items-center justify-between pt-2.5 border-t border-slate-100">
            <span class="text-[11px] text-slate-400">Recebido em {osc.dataHoraBrt}</span>
            <a
              href={`/dossie/${osc.cnpjClean}`}
              class="px-3.5 py-1.5 rounded-xl bg-slate-900 hover:bg-sky-700 text-white text-xs font-bold transition"
            >
              📋 Abrir Dossiê + Roteiro →
            </a>
          </div>
        </div>
      {:else}
        <div class="col-span-full bg-white rounded-2xl border border-slate-200 p-8 text-center text-sm text-slate-500">
          Nenhuma OSC encontrada com os filtros selecionados.
        </div>
      {/each}
    </div>
  </main>
</div>
