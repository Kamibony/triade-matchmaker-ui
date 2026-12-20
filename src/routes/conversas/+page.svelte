<script lang="ts">
  import { onMount } from 'svelte';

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
    lastActivityBrt: string;
    window24hOpen: boolean;
    windowHoursRemaining: number;
    lastMessagePreview: string;
    messages: InboxMessage[];
  }

  let loading = $state(true);
  let errorMsg = $state<string | null>(null);
  let conversations = $state<ConversationThread[]>([]);
  let selectedKey = $state<string | null>(null);
  let filterMode = $state<'all' | 'open24h' | 'sim' | 'audio' | 'done' | 'optout'>('all');
  let searchQuery = $state('');

  let replyText = $state('');
  let sending = $state(false);
  let sendStatus = $state<{ ok: boolean; text: string } | null>(null);

  const filteredConversations = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((c) => {
      if (filterMode === 'open24h' && !c.window24hOpen) return false;
      if (filterMode === 'sim' && !c.hasSim) return false;
      if (filterMode === 'audio' && !c.hasAudio) return false;
      if (filterMode === 'done' && !c.completedDiagnostico) return false;
      if (filterMode === 'optout' && !c.isOptedOut) return false;

      if (q) {
        const hay = `${c.orgNome} ${c.phone} ${c.ref || ''} ${c.municipio || ''} ${c.lastMessagePreview}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  const selectedThread = $derived(
    conversations.find((c) => c.key === selectedKey) || filteredConversations[0] || null
  );

  async function loadInbox(keepSelection = true) {
    loading = true;
    errorMsg = null;
    try {
      const res = await fetch('/api/whatsapp/inbox');
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Erro ao carregar conversas.');
      }
      conversations = data.conversations || [];
      if (!keepSelection || !selectedKey || !conversations.some((c) => c.key === selectedKey)) {
        selectedKey = conversations[0]?.key || null;
      }
    } catch (err: any) {
      errorMsg = err?.message || 'Erro de conexão ao carregar conversas.';
    } finally {
      loading = false;
    }
  }

  async function handleSendReply(e: Event) {
    e.preventDefault();
    if (!selectedThread || !replyText.trim() || sending) return;
    sending = true;
    sendStatus = null;
    try {
      const res = await fetch('/api/whatsapp/inbox', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: selectedThread.phone,
          orgNome: selectedThread.orgNome,
          message: replyText.trim()
        })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Falha ao enviar resposta.');
      }
      replyText = '';
      sendStatus = { ok: true, text: 'Mensagem enviada pelo número oficial da Tríade (+55 83 8734-5900)!' };
      await loadInbox(true);
    } catch (err: any) {
      sendStatus = { ok: false, text: err?.message || 'Erro ao enviar mensagem.' };
    } finally {
      sending = false;
    }
  }

  function formatPhoneDisplay(phone: string): string {
    const d = phone.replace(/\D/g, '');
    if (d.length === 13 && d.startsWith('55')) {
      return `+55 (${d.slice(2, 4)}) ${d.slice(4, 9)}-${d.slice(9)}`;
    }
    if (d.length === 12 && d.startsWith('55')) {
      return `+55 (${d.slice(2, 4)}) ${d.slice(4, 8)}-${d.slice(8)}`;
    }
    return `+${d}`;
  }

  onMount(() => {
    loadInbox(false);
  });
</script>

<svelte:head>
  <title>Inbox WhatsApp — Tríade Captação de Recursos</title>
</svelte:head>

<div class="min-h-screen bg-slate-100 text-slate-900">
  <!-- TOP BAR -->
  <header class="bg-teal-900 text-white px-4 sm:px-6 py-3.5 shadow-sm">
    <div class="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
      <div>
        <div class="text-[11px] uppercase tracking-wider text-teal-300 font-bold">
          Tríade Captação de Recursos • Canal Oficial Meta (+55 83 8734-5900)
        </div>
        <h1 class="text-lg sm:text-xl font-extrabold leading-tight">
          Inbox de Conversas &amp; Transcrição de Áudios
        </h1>
      </div>
      <div class="flex items-center gap-2">
        <a
          href="/dossie"
          class="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-bold text-white shadow-xs"
        >
          📋 Dossiês (Tier A/B)
        </a>
        <a
          href="/diagnostico"
          class="px-3 py-1.5 rounded-lg bg-teal-800 hover:bg-teal-700 text-xs font-semibold text-teal-100 border border-teal-700"
        >
          Formulário /diagnostico
        </a>
        <button
          type="button"
          onclick={() => loadInbox(true)}
          disabled={loading}
          class="px-3.5 py-1.5 rounded-lg bg-white text-teal-900 text-xs font-bold hover:bg-teal-50 disabled:opacity-60"
        >
          {loading ? 'Atualizando...' : '↻ Atualizar'}
        </button>
      </div>
    </div>
  </header>

  <main class="max-w-7xl mx-auto p-3 sm:p-5">
    {#if errorMsg}
      <div class="mb-4 p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-sm font-medium">
        {errorMsg}
      </div>
    {/if}

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      <!-- LEFT: CONVERSATION LIST -->
      <section class="lg:col-span-5 bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div class="p-3.5 border-b border-slate-200 space-y-2.5">
          <input
            type="text"
            bind:value={searchQuery}
            placeholder="Buscar OSC, telefone, cidade ou texto..."
            class="w-full px-3 py-2 text-sm rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
          <div class="flex flex-wrap gap-1.5 text-[11px] font-bold">
            <button
              type="button"
              onclick={() => (filterMode = 'all')}
              class="px-2.5 py-1 rounded-full border {filterMode === 'all'
                ? 'bg-teal-700 text-white border-teal-700'
                : 'bg-slate-50 text-slate-700 border-slate-200'}"
            >
              Todas ({conversations.length})
            </button>
            <button
              type="button"
              onclick={() => (filterMode = 'open24h')}
              class="px-2.5 py-1 rounded-full border {filterMode === 'open24h'
                ? 'bg-emerald-600 text-white border-emerald-600'
                : 'bg-emerald-50 text-emerald-800 border-emerald-200'}"
            >
              24h grátis ({conversations.filter((c) => c.window24hOpen).length})
            </button>
            <button
              type="button"
              onclick={() => (filterMode = 'sim')}
              class="px-2.5 py-1 rounded-full border {filterMode === 'sim'
                ? 'bg-teal-700 text-white border-teal-700'
                : 'bg-slate-50 text-slate-700 border-slate-200'}"
            >
              Sim ({conversations.filter((c) => c.hasSim).length})
            </button>
            <button
              type="button"
              onclick={() => (filterMode = 'audio')}
              class="px-2.5 py-1 rounded-full border {filterMode === 'audio'
                ? 'bg-sky-600 text-white border-sky-600'
                : 'bg-sky-50 text-sky-800 border-sky-200'}"
            >
              🎙️ Áudios ({conversations.filter((c) => c.hasAudio).length})
            </button>
            <button
              type="button"
              onclick={() => (filterMode = 'done')}
              class="px-2.5 py-1 rounded-full border {filterMode === 'done'
                ? 'bg-indigo-600 text-white border-indigo-600'
                : 'bg-indigo-50 text-indigo-800 border-indigo-200'}"
            >
              ✅ Diagnóstico ({conversations.filter((c) => c.completedDiagnostico).length})
            </button>
            <button
              type="button"
              onclick={() => (filterMode = 'optout')}
              class="px-2.5 py-1 rounded-full border {filterMode === 'optout'
                ? 'bg-rose-600 text-white border-rose-600'
                : 'bg-rose-50 text-rose-800 border-rose-200'}"
            >
              🛑 Opt-Out ({conversations.filter((c) => c.isOptedOut).length})
            </button>
          </div>
        </div>

        <div class="divide-y divide-slate-100 max-h-[70vh] overflow-y-auto">
          {#if loading && conversations.length === 0}
            <div class="p-8 text-center text-sm text-slate-500">Carregando conversas...</div>
          {:else if filteredConversations.length === 0}
            <div class="p-8 text-center text-sm text-slate-500">Nenhuma conversa encontrada neste filtro.</div>
          {:else}
            {#each filteredConversations as conv}
              <button
                type="button"
                onclick={() => {
                  selectedKey = conv.key;
                  sendStatus = null;
                }}
                class="w-full text-left p-3.5 hover:bg-slate-50 transition-colors {selectedThread?.key === conv.key
                  ? 'bg-teal-50/70 border-l-4 border-teal-700'
                  : ''}"
              >
                <div class="flex items-start justify-between gap-2">
                  <div class="font-bold text-xs sm:text-sm text-slate-900 line-clamp-1">
                    {conv.ref ? `[${conv.ref}] ` : ''}{conv.orgNome}
                  </div>
                  <span class="text-[10px] text-slate-500 whitespace-nowrap shrink-0">
                    {conv.lastActivityBrt.slice(0, 16)}
                  </span>
                </div>
                <div class="text-[11px] text-slate-500 mt-0.5">
                  {formatPhoneDisplay(conv.phone)}{conv.municipio ? ` • ${conv.municipio}/${conv.uf || 'AM'}` : ''}
                </div>
                <div class="text-xs text-slate-700 mt-1 line-clamp-2">
                  {conv.lastMessagePreview}
                </div>
                <div class="flex flex-wrap gap-1 mt-1.5">
                  {#if conv.window24hOpen}
                    <span class="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                      24h aberta ({conv.windowHoursRemaining}h)
                    </span>
                  {/if}
                  {#if conv.completedDiagnostico}
                    <span class="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 text-[10px] font-bold">
                      ✅ {conv.diagnosticoScore}/100 ({conv.diagnosticoTier})
                    </span>
                  {/if}
                  {#if conv.hasSim}
                    <span class="px-1.5 py-0.5 rounded bg-teal-100 text-teal-800 text-[10px] font-bold">SIM</span>
                  {/if}
                  {#if conv.hasAudio}
                    <span class="px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 text-[10px] font-bold">🎙️ Áudio</span>
                  {/if}
                  {#if conv.isOptedOut}
                    <span class="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 text-[10px] font-bold">Opt-Out</span>
                  {/if}
                </div>
              </button>
            {/each}
          {/if}
        </div>
      </section>

      <!-- RIGHT: ACTIVE CHAT THREAD -->
      <section class="lg:col-span-7 bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col min-h-[70vh]">
        {#if !selectedThread}
          <div class="flex-1 flex items-center justify-center p-10 text-sm text-slate-500">
            Selecione uma conversa à esquerda para visualizar o histórico e responder.
          </div>
        {:else}
          <!-- CHAT HEADER -->
          <div class="p-4 border-b border-slate-200 bg-slate-50/70 rounded-t-2xl">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 class="text-base font-extrabold text-slate-900">
                  {selectedThread.ref ? `[${selectedThread.ref}] ` : ''}{selectedThread.orgNome}
                </h2>
                <p class="text-xs text-slate-600 mt-0.5">
                  {formatPhoneDisplay(selectedThread.phone)}
                  {#if selectedThread.municipio} • {selectedThread.municipio}/{selectedThread.uf || 'AM'}{/if}
                  {#if selectedThread.tema} • {selectedThread.tema}{/if}
                </p>
                {#if selectedThread.contatoNome || selectedThread.contatoEmail}
                  <p class="text-xs text-indigo-800 font-medium mt-1">
                    Contato no Diagnóstico: {selectedThread.contatoNome || ''} {selectedThread.contatoEmail ? `(${selectedThread.contatoEmail})` : ''}
                  </p>
                {/if}
              </div>

              <div class="flex flex-wrap items-center gap-2 shrink-0">
                {#if selectedThread.completedDiagnostico && selectedThread.cnpj}
                  <a
                    href={`/dossie/${selectedThread.cnpj.replace(/\D/g, '')}`}
                    class="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-xs"
                  >
                    📋 Dossiê + Roteiro 15 min
                  </a>
                {/if}
                <a
                  href={`https://wa.me/${selectedThread.phone.replace(/\D/g, '')}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
                >
                  Abrir no WhatsApp pessoal →
                </a>
              </div>
            </div>
          </div>

          <!-- MESSAGES -->
          <div class="flex-1 p-4 space-y-3 overflow-y-auto max-h-[50vh] bg-slate-50/40">
            {#each selectedThread.messages as msg}
              <div class="flex {msg.direction === 'out' ? 'justify-end' : 'justify-start'}">
                <div
                  class="max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm shadow-xs border {msg.direction === 'out'
                    ? 'bg-teal-700 text-white border-teal-800 rounded-br-sm'
                    : msg.isAudio
                      ? 'bg-sky-50 text-sky-950 border-sky-200 rounded-bl-sm'
                      : 'bg-white text-slate-800 border-slate-200 rounded-bl-sm'}"
                >
                  <div class="whitespace-pre-wrap break-words leading-relaxed">{msg.text}</div>
                  <div
                    class="text-[10px] mt-1 flex items-center justify-end gap-2 {msg.direction === 'out'
                      ? 'text-teal-200'
                      : 'text-slate-400'}"
                  >
                    {#if msg.eventType === 'manual_reply'}
                      <span>Resposta manual</span>
                    {:else if msg.direction === 'out'}
                      <span>Automático</span>
                    {/if}
                    <span>{msg.timestampBrt}</span>
                  </div>
                </div>
              </div>
            {/each}
          </div>

          <!-- REPLY COMPOSER -->
          <div class="p-4 border-t border-slate-200 bg-white rounded-b-2xl">
            {#if selectedThread.isOptedOut}
              <div class="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 font-semibold">
                🛑 Este número solicitou Opt-Out (não receber mensagens). O envio está bloqueado por segurança LGPD.
              </div>
            {:else}
              {#if !selectedThread.window24hOpen}
                <div class="mb-2.5 p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
                  ⚠️ A janela gratuita de 24h da Meta está encerrada para este contato. Para responder agora sem restrição, use o botão verde <strong>"Abrir no WhatsApp pessoal"</strong> acima (pelo número da Maria Angela: +55 83 99146-2510).
                </div>
              {:else}
                <div class="mb-2 text-[11px] font-semibold text-emerald-700">
                  ✅ Janela gratuita de 24h aberta ({selectedThread.windowHoursRemaining}h restantes) — resposta enviada pelo canal oficial Tríade ACR (+55 83 8734-5900).
                </div>
              {/if}

              {#if sendStatus}
                <div
                  class="mb-2.5 p-2.5 rounded-xl text-xs font-semibold {sendStatus.ok
                    ? 'bg-emerald-50 border border-emerald-200 text-emerald-800'
                    : 'bg-rose-50 border border-rose-200 text-rose-800'}"
                >
                  {sendStatus.text}
                </div>
              {/if}

              <form onsubmit={handleSendReply} class="flex flex-col sm:flex-row gap-2">
                <textarea
                  bind:value={replyText}
                  rows="2"
                  disabled={!selectedThread.window24hOpen}
                  placeholder={selectedThread.window24hOpen
                    ? 'Escreva uma resposta para enviar pelo canal oficial da Tríade...'
                    : 'Janela de 24h encerrada — use "Abrir no WhatsApp pessoal" acima.'}
                  class="flex-1 px-3 py-2 text-sm rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-teal-500 resize-none disabled:bg-slate-100 disabled:text-slate-400"
                ></textarea>
                <button
                  type="submit"
                  disabled={sending || !replyText.trim() || !selectedThread.window24hOpen}
                  class="px-5 py-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-sm font-bold disabled:opacity-50 shrink-0"
                >
                  {sending ? 'Enviando...' : 'Enviar →'}
                </button>
              </form>
            {/if}
          </div>
        {/if}
      </section>
    </div>
  </main>
</div>
