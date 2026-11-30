<script lang="ts">
  let { data, form } = $props();
</script>

<svelte:head>
  <title>Acesso Interno — Tríade Captação de Recursos</title>
</svelte:head>

<div class="min-h-screen bg-gradient-to-br from-slate-900 via-indigo-950 to-teal-950 flex items-center justify-center p-4">
  <div class="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden">
    <div class="bg-indigo-900 px-6 py-6 text-white">
      <div class="text-xs uppercase tracking-wider text-indigo-300 font-bold">
        Tríade Captação de Recursos • @triade_acr
      </div>
      <h1 class="text-2xl font-extrabold mt-1">Acesso da Equipe</h1>
      <p class="text-xs text-indigo-200 mt-1">
        Área restrita (Matchmaker, Radar de Prospecção e Conversas WhatsApp).
      </p>
    </div>

    <form method="POST" class="p-6 space-y-4">
      <input type="hidden" name="next" value={form?.next || data.next || '/'} />

      {#if form?.error}
        <div class="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">
          {form.error}
        </div>
      {/if}

      <div>
        <label for="password" class="block text-xs font-bold uppercase tracking-wide text-slate-700 mb-1.5">
          Senha da equipe Tríade
        </label>
        <input
          id="password"
          name="password"
          type="password"
          required
          autocomplete="current-password"
          placeholder="Digite a senha de acesso..."
          class="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-600"
        />
      </div>

      <button
        type="submit"
        class="w-full py-2.5 px-4 rounded-xl bg-indigo-900 hover:bg-indigo-800 text-white font-bold text-sm shadow-sm transition-colors"
      >
        Entrar no Painel →
      </button>

      <div class="pt-3 border-t border-slate-100 text-center">
        <a href="/diagnostico" class="text-xs text-teal-700 font-semibold hover:underline">
          Ir para o Autodiagnóstico Público de OSCs →
        </a>
      </div>
    </form>
  </div>
</div>
