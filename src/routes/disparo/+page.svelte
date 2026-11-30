<script lang="ts">
  import { onMount } from 'svelte';

  let { data } = $props();

  type PlaybookId = 'sniper' | 'radar' | 'territorio' | 'reativacao' | 'single';

  interface QueueItem {
    key: string;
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
    template_name?: string;
    edital_id?: string;
    edital_teaser?: string;
    preflightStatus?: 'unchecked' | 'ready' | 'invalid_phone' | 'blocked_opt_out' | 'blocked_partner' | 'already_sent' | 'duplicate';
    preflightReason?: string;
    previewMessage?: string;
    sendStatus?: 'pending' | 'sending' | 'sent' | 'simulated' | 'failed';
    sendDetail?: string;
  }

  const UFS = [
    'AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG',
    'PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'
  ];

  const THEME_PRESETS = [
    { id: 'agro', label: 'Agroecologia / Agricultura Familiar / Rural' },
    { id: 'meio_ambiente', label: 'Meio Ambiente / Clima / Biodiversidade' },
    { id: 'mulheres', label: 'Mulheres e Equidade de Gênero' },
    { id: 'educacao_esporte', label: 'Educação, Juventude, Cultura e Esporte' },
    { id: 'saude', label: 'Saúde e Hospitais Filantrópicos' },
    { id: 'assistencia_social', label: 'Assistência Social, Idosos e PCD' }
  ];

  // Active playbook tab
  let activePlaybook = $state<PlaybookId>('sniper');

  // Shared Queue config
  let queue = $state<QueueItem[]>([]);
  let templateMode = $state<'oportunidade_edital_v1' | 'diagnostico_edital_v1'>('oportunidade_edital_v1');
  let campanhaTag = $state('sniper_2026_12');
  let editalTeaser = $state('chamada internacional de R$ 370 mil a R$ 1,2 milhão, 1ª etapa até janeiro');
  let activeEditalId = $state('');
  let allowResend = $state(false);
  let dryRunMode = $state(true);
  let forceOutsideHours = $state(false);
  let maxDaily = $state(25);
  let sentTodayCount = $state(0);

  // Runner state
  let preflightLoading = $state(false);
  let preflightSummary = $state<any>(null);
  let previewItemKey = $state<string | null>(null);
  let isRunningQueue = $state(false);
  let queueStatusMsg = $state<string | null>(null);
  let runnerTimer: ReturnType<typeof setTimeout> | null = null;

  // Playbook A: 1 Edital Sniper
  let sniperEditalId = $state('19819');
  let sniperEditalSearch = $state('');
  let sniperSelectedUfs = $state<string[]>(['RS', 'SC', 'PR']);
  let sniperTemaOverride = $state('agro');
  let sniperLimit = $state(20);
  let sniperLoading = $state(false);
  let sniperError = $state<string | null>(null);
  let sniperLeads = $state<any[]>([]);
  let sniperSelectedCnpjs = $state<string[]>([]);

  // Playbook B: Smart Radar
  let radarTema = $state('agro');
  let radarMinValor = $state(100000);
  let radarMinDays = $state(21);
  let radarUfs = $state<string[]>(['RS', 'SC', 'PR']);
  let radarIncludeNational = $state(true);
  let radarLoading = $state(false);
  let radarResults = $state<any[]>([]);
  let radarSearched = $state(false);

  // Playbook C: Território
  let terrUfs = $state<string[]>(['PB']);
  let terrTema = $state('mulheres');
  let terrMinAge = $state(2);
  let terrLimit = $state(20);
  let terrLoading = $state(false);
  let terrError = $state<string | null>(null);
  let terrLeads = $state<any[]>([]);
  let terrSelectedCnpjs = $state<string[]>([]);

  // Playbook D: Re-ativação OSCs_Qualificadas
  let reatEditalId = $state('');
  let reatMinTier = $state<'ALL' | 'A' | 'B'>('ALL');
  let reatLoading = $state(false);
  let reatError = $state<string | null>(null);
  let reatOscs = $state<any[]>([]);
  let reatSelectedCnpjs = $state<string[]>([]);
  let reatContext = $state<any>(null);

  // Playbook E: Convite Direto (1 OSC)
  let singleCnpj = $state('');
  let singleNome = $state('');
  let singleUf = $state('');
  let singleMunicipio = $state('');
  let singlePhone = $state('');
  let singleTema = $state('projetos sociais e captação de recursos');
  let singleLookupLoading = $state(false);
  let singleLookupError = $state<string | null>(null);
  let copiedLink = $state(false);

  const filteredOpenEditais = $derived.by(() => {
    const q = sniperEditalSearch.trim().toLowerCase();
    const list = data.openEditais || [];
    if (!q) return list;
    return list.filter(
      (e: any) =>
        e.titulo.toLowerCase().includes(q) ||
        e.abrangencia.toLowerCase().includes(q) ||
        e.temas.some((t: string) => t.toLowerCase().includes(q))
    );
  });

  const selectedSniperEdital = $derived(
    (data.openEditais || []).find((e: any) => e.id === sniperEditalId) || null
  );

  const readyQueueCount = $derived(
    queue.filter((q) => q.preflightStatus === 'ready' && q.sendStatus !== 'sent' && q.sendStatus !== 'simulated').length
  );

  const singleDiagnosticoUrl = $derived.by(() => {
    const clean = singleCnpj.replace(/\D/g, '');
    const params = new URLSearchParams();
    if (clean.length === 14) params.set('cnpj', clean);
    params.set('origem', 'Indicacao');
    if (campanhaTag.trim()) params.set('campanha', campanhaTag.trim());
    return `https://triade-matchmaker-ui.vercel.app/diagnostico?${params.toString()}`;
  });

  function formatBrl(v: number | null | undefined): string {
    if (!v) return 'Valor sob consulta';
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 }).format(v);
  }

  function toggleUfInList(list: string[], uf: string): string[] {
    return list.includes(uf) ? list.filter((x) => x !== uf) : [...list, uf];
  }

  function toggleCnpjSelection(list: string[], cnpj: string): string[] {
    return list.includes(cnpj) ? list.filter((x) => x !== cnpj) : [...list, cnpj];
  }

  function applySelectedEditalToQueue(edital: any) {
    if (!edital) return;
    activeEditalId = edital.id;
    templateMode = 'oportunidade_edital_v1';
    editalTeaser = edital.blindTeaser || editalTeaser;
    if (edital.id === '19819') {
      campanhaTag = 'sniper_iki_sul_2026_12';
    } else {
      campanhaTag = `sniper_${edital.id}_2026_12`;
    }
  }

  function enqueueLeads(
    leadsToAdd: Array<Partial<QueueItem> & { cnpj: string; nome: string; phone: string }>,
    opts?: { template?: 'oportunidade_edital_v1' | 'diagnostico_edital_v1'; tag?: string; teaser?: string; editalId?: string }
  ) {
    if (opts?.template) templateMode = opts.template;
    if (opts?.tag) campanhaTag = opts.tag;
    if (opts?.teaser !== undefined) editalTeaser = opts.teaser;
    if (opts?.editalId !== undefined) activeEditalId = opts.editalId;

    const existingKeys = new Set(queue.map((q) => q.key));
    const next: QueueItem[] = [...queue];

    for (const l of leadsToAdd) {
      const cleanCnpj = String(l.cnpj || '').replace(/\D/g, '');
      const key = `${cleanCnpj || l.phone}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);

      next.push({
        key,
        ref: l.ref,
        cnpj: cleanCnpj,
        nome: l.nome,
        phone: l.phone,
        uf: l.uf,
        municipio: l.municipio,
        tema: l.tema || 'projetos sociais e ambientais',
        idade_anos: l.idade_anos,
        campanha_tag: l.campanha_tag || campanhaTag,
        origem: l.origem || 'Lista',
        template_name: l.template_name || templateMode,
        edital_id: l.edital_id || activeEditalId || undefined,
        edital_teaser: (l.template_name || templateMode) === 'oportunidade_edital_v1' ? l.edital_teaser || editalTeaser : undefined,
        preflightStatus: 'unchecked',
        sendStatus: 'pending'
      });
    }

    queue = next;
    preflightSummary = null;
    queueStatusMsg = `${leadsToAdd.length} organização(ões) adicionada(s) à Fila de Disparo. Clique em "Validar Pre-Flight".`;
  }

  function loadLote6Preset() {
    const l6 = data.lote6Leads || [];
    if (!l6.length) return;
    queue = [];
    enqueueLeads(l6, {
      template: 'oportunidade_edital_v1',
      tag: 'sniper_iki_sul_2026_12',
      teaser: 'chamada internacional de R$ 370 mil a R$ 1,2 milhão, 1ª etapa até janeiro',
      editalId: '19819'
    });
    runPreflight();
  }

  // Playbook A: Search OSCs for 1 Edital
  async function runSniperDiscover() {
    sniperLoading = true;
    sniperError = null;
    sniperLeads = [];
    sniperSelectedCnpjs = [];
    try {
      if (selectedSniperEdital) applySelectedEditalToQueue(selectedSniperEdital);
      const res = await fetch('/api/disparo/discover-leads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'edital_sniper',
          editalId: sniperEditalId,
          ufs: sniperSelectedUfs,
          tema: sniperTemaOverride,
          limit: sniperLimit
        })
      });
      const out = await res.json();
      if (!res.ok || !out.ok) throw new Error(out.error || 'Erro ao buscar OSCs.');
      sniperLeads = out.leads || [];
      sniperSelectedCnpjs = sniperLeads.map((l: any) => l.cnpj);
      if (out.editalContext?.blindTeaser) {
        editalTeaser = out.editalContext.blindTeaser;
      }
    } catch (e: any) {
      sniperError = e?.message || 'Erro ao buscar OSCs.';
    } finally {
      sniperLoading = false;
    }
  }

  // Playbook B: Smart Radar
  async function runSmartRadar() {
    radarLoading = true;
    radarSearched = true;
    try {
      const res = await fetch('/api/disparo/discover-leads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'smart_radar',
          tema: radarTema,
          minValorBrl: radarMinValor,
          minDays: radarMinDays,
          ufs: radarUfs,
          includeNational: radarIncludeNational
        })
      });
      const out = await res.json();
      radarResults = out.editais || [];
    } finally {
      radarLoading = false;
    }
  }

  function sendRadarEditalToSniper(edital: any) {
    sniperEditalId = edital.id;
    applySelectedEditalToQueue(edital);
    if (edital.estadosPermitidos?.length > 0) {
      sniperSelectedUfs = edital.estadosPermitidos.slice(0, 5);
    } else if (radarUfs.length > 0) {
      sniperSelectedUfs = [...radarUfs];
    }
    sniperTemaOverride = radarTema || '';
    activePlaybook = 'sniper';
  }

  // Playbook C: Território
  async function runTerritorioDiscover() {
    terrLoading = true;
    terrError = null;
    terrLeads = [];
    terrSelectedCnpjs = [];
    try {
      const res = await fetch('/api/disparo/discover-leads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'territorio',
          ufs: terrUfs,
          tema: terrTema,
          minAge: terrMinAge,
          limit: terrLimit
        })
      });
      const out = await res.json();
      if (!res.ok || !out.ok) throw new Error(out.error || 'Erro ao buscar OSCs por território.');
      terrLeads = out.leads || [];
      terrSelectedCnpjs = terrLeads.map((l: any) => l.cnpj);
    } catch (e: any) {
      terrError = e?.message || 'Erro ao buscar OSCs.';
    } finally {
      terrLoading = false;
    }
  }

  // Playbook D: Re-ativar OSCs_Qualificadas
  async function runReactivation() {
    reatLoading = true;
    reatError = null;
    try {
      const res = await fetch('/api/disparo/reactivate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          editalId: reatEditalId,
          minTier: reatMinTier
        })
      });
      const out = await res.json();
      if (!res.ok || !out.ok) throw new Error(out.error || 'Erro ao consultar OSCs_Qualificadas.');
      reatOscs = out.oscs || [];
      reatContext = out.editalContext || null;
      reatSelectedCnpjs = reatOscs.filter((o: any) => o.isEligible && o.phone).map((o: any) => o.cnpj);
      if (out.editalContext) {
        applySelectedEditalToQueue(out.editalContext);
        campanhaTag = `reativacao_${out.editalContext.id}`;
      }
    } catch (e: any) {
      reatError = e?.message || 'Erro ao carregar OSCs qualificadas.';
    } finally {
      reatLoading = false;
    }
  }

  // Playbook E: Lookup single CNPJ
  async function lookupSingleCnpj() {
    const clean = singleCnpj.replace(/\D/g, '');
    if (clean.length !== 14) {
      singleLookupError = 'Informe um CNPJ válido com 14 dígitos.';
      return;
    }
    singleLookupLoading = true;
    singleLookupError = null;
    try {
      const res = await fetch(`/api/cnpj/${clean}`);
      const d = await res.json();
      if (!res.ok) throw new Error(d.message || d.error || 'CNPJ não encontrado.');
      singleNome = d.razao_social || d.nome_fantasia || '';
      singleUf = d.uf || '';
      singleMunicipio = d.municipio || '';
      singlePhone = d.ddd_telefone_1 || d.ddd_telefone_2 || '';
    } catch (e: any) {
      singleLookupError = e?.message || 'Erro ao consultar CNPJ.';
    } finally {
      singleLookupLoading = false;
    }
  }

  function addSingleToQueue() {
    if (!singleNome.trim() || !singlePhone.trim()) {
      singleLookupError = 'Informe nome da OSC e telefone celular WhatsApp.';
      return;
    }
    enqueueLeads(
      [
        {
          ref: 'DIR-01',
          cnpj: singleCnpj.replace(/\D/g, ''),
          nome: singleNome.trim(),
          phone: singlePhone.trim(),
          uf: singleUf.trim().toUpperCase(),
          municipio: singleMunicipio.trim(),
          tema: singleTema.trim() || 'projetos sociais',
          origem: 'Indicacao',
          campanha_tag: campanhaTag || 'convite_direto'
        }
      ],
      { template: templateMode }
    );
    runPreflight();
  }

  async function copySingleLink() {
    try {
      await navigator.clipboard.writeText(singleDiagnosticoUrl);
      copiedLink = true;
      setTimeout(() => (copiedLink = false), 2000);
    } catch {}
  }

  // Shared Pre-Flight Check
  async function runPreflight() {
    if (queue.length === 0) return;
    preflightLoading = true;
    queueStatusMsg = null;
    try {
      const res = await fetch('/api/disparo/preflight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          leads: queue.map((q) => ({
            ref: q.ref,
            cnpj: q.cnpj,
            nome: q.nome,
            phone: q.phone,
            uf: q.uf,
            municipio: q.municipio,
            tema: q.tema,
            idade_anos: q.idade_anos,
            campanha_tag: q.campanha_tag || campanhaTag,
            origem: q.origem || 'Lista',
            template_name: templateMode,
            edital_id: activeEditalId || q.edital_id,
            edital_teaser: templateMode === 'oportunidade_edital_v1' ? editalTeaser : undefined
          })),
          template_name: templateMode,
          edital_teaser: templateMode === 'oportunidade_edital_v1' ? editalTeaser : '',
          campanha_tag: campanhaTag,
          allow_resend: allowResend
        })
      });
      const out = await res.json();
      if (!res.ok || !out.ok) throw new Error(out.error || 'Falha no Pre-Flight.');
      preflightSummary = out.summary;

      const updated: QueueItem[] = queue.map((q, idx) => {
        const r = out.results?.[idx];
        if (!r) return q;
        return {
          ...q,
          phone: r.normalizedPhone || q.phone,
          template_name: r.templateName,
          edital_teaser: templateMode === 'oportunidade_edital_v1' ? editalTeaser : undefined,
          campanha_tag: q.campanha_tag || campanhaTag,
          preflightStatus: r.status,
          preflightReason: r.reason,
          previewMessage: r.previewMessage
        };
      });
      queue = updated;
      if (updated.length > 0 && !previewItemKey) {
        previewItemKey = updated[0].key;
      }
    } catch (e: any) {
      queueStatusMsg = `Erro no Pre-Flight: ${e?.message || e}`;
    } finally {
      preflightLoading = false;
    }
  }

  async function sendNextReadyItem(): Promise<boolean> {
    if (sentTodayCount >= maxDaily && !dryRunMode) {
      queueStatusMsg = `Limite diário atingido (${sentTodayCount}/${maxDaily}). Fila pausada por segurança.`;
      stopQueueRunner();
      return false;
    }

    const idx = queue.findIndex(
      (q) => q.preflightStatus === 'ready' && (q.sendStatus === 'pending' || !q.sendStatus)
    );
    if (idx < 0) {
      queueStatusMsg = 'Todos os leads aptos da fila foram processados!';
      stopQueueRunner();
      return false;
    }

    const item = queue[idx];
    queue[idx] = { ...item, sendStatus: 'sending', sendDetail: dryRunMode ? 'Simulando...' : 'Enviando via Meta API...' };

    if (dryRunMode) {
      await new Promise((r) => setTimeout(r, 350));
      queue[idx] = {
        ...queue[idx],
        sendStatus: 'simulated',
        sendDetail: `Dry-Run OK (${item.template_name})`
      };
      return true;
    }

    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'diagnostico',
          phone: item.phone,
          diagnosticoLead: {
            ref: item.ref,
            cnpj: item.cnpj,
            nome: item.nome,
            phone: item.phone,
            uf: item.uf,
            municipio: item.municipio,
            tema: item.tema,
            campanha_tag: item.campanha_tag || campanhaTag,
            origem: item.origem || 'Lista',
            variant: 'B',
            template_name: templateMode,
            edital_id: activeEditalId || item.edital_id,
            edital_teaser: templateMode === 'oportunidade_edital_v1' ? editalTeaser : undefined
          },
          validateBeforeSend: true,
          enforceBusinessHours: !forceOutsideHours,
          forceSendOutsideHours: forceOutsideHours
        })
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok || out.simulated) {
        const err = out.error || (out.simulated ? 'Gateway em modo simulação' : `HTTP ${res.status}`);
        queue[idx] = { ...queue[idx], sendStatus: 'failed', sendDetail: err };
        if (res.status === 425 || res.status === 401) {
          queueStatusMsg = `Fila pausada: ${err}`;
          stopQueueRunner();
          return false;
        }
        return true;
      }

      sentTodayCount += 1;
      queue[idx] = {
        ...queue[idx],
        sendStatus: 'sent',
        sendDetail: `Enviado via ${out.provider} (${out.messageId || 'ok'})`
      };
      return true;
    } catch (e: any) {
      queue[idx] = { ...queue[idx], sendStatus: 'failed', sendDetail: e?.message || 'Erro de rede' };
      return true;
    }
  }

  function stopQueueRunner() {
    isRunningQueue = false;
    if (runnerTimer) {
      clearTimeout(runnerTimer);
      runnerTimer = null;
    }
  }

  async function startQueueRunner() {
    if (isRunningQueue) return;
    if (readyQueueCount === 0) {
      await runPreflight();
    }
    if (readyQueueCount === 0) {
      queueStatusMsg = 'Nenhum lead apto (verde) na fila. Revise o Pre-Flight primeiro.';
      return;
    }
    isRunningQueue = true;
    queueStatusMsg = dryRunMode
      ? 'Executando simulação (Dry-Run) da fila...'
      : 'Disparo real ativo com intervalo anti-ban (35–65s entre envios)...';

    const loop = async () => {
      if (!isRunningQueue) return;
      const more = await sendNextReadyItem();
      if (!isRunningQueue || !more) return;
      const delayMs = dryRunMode ? 500 : 35_000 + Math.floor(Math.random() * 30_000);
      runnerTimer = setTimeout(loop, delayMs);
    };
    loop();
  }

  function removeQueueItem(key: string) {
    queue = queue.filter((q) => q.key !== key);
    if (previewItemKey === key) previewItemKey = queue[0]?.key || null;
  }

  function clearQueue() {
    stopQueueRunner();
    queue = [];
    preflightSummary = null;
    previewItemKey = null;
    queueStatusMsg = null;
  }

  onMount(() => {
    sentTodayCount = data.sentTodayCount || 0;
    const params = new URLSearchParams(window.location.search);
    const pb = params.get('playbook');
    const qEditalId = params.get('editalId');
    const qCnpj = params.get('cnpj');
    const qNome = params.get('nome');
    const qUf = params.get('uf');
    const qMun = params.get('mun');
    const qPhone = params.get('phone');

    if (pb === 'sniper' || pb === 'radar' || pb === 'territorio' || pb === 'reativacao' || pb === 'single') {
      activePlaybook = pb;
    }
    if (qEditalId) {
      sniperEditalId = qEditalId;
      reatEditalId = qEditalId;
      const found = (data.openEditais || []).find((e: any) => e.id === qEditalId);
      if (found) applySelectedEditalToQueue(found);
    }
    if (qCnpj || qNome) {
      activePlaybook = 'single';
      singleCnpj = qCnpj || '';
      singleNome = qNome || '';
      singleUf = qUf || '';
      singleMunicipio = qMun || '';
      singlePhone = qPhone || '';
      templateMode = 'diagnostico_edital_v1';
      campanhaTag = 'convite_matchmaker';
    }
    return () => stopQueueRunner();
  });
</script>

<svelte:head>
  <title>Central de Disparo — Tríade Matchmaker</title>
</svelte:head>

<div class="min-h-screen bg-slate-50 text-slate-900 p-4 md:p-6">
  <div class="max-w-7xl mx-auto space-y-5">

    <!-- TOP HEADER -->
    <header class="bg-gradient-to-r from-indigo-950 via-indigo-900 to-teal-900 text-white rounded-2xl p-5 shadow-sm flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
      <div>
        <div class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-teal-300">
          <span>Central de Disparo Unificada</span>
          <span>•</span>
          <span>5 Playbooks → 1 Fila Segura</span>
        </div>
        <h1 class="text-2xl font-bold mt-1">Prospecção Ativa & Re-ativação via WhatsApp Oficial</h1>
        <p class="text-sm text-indigo-100 mt-1">
          Trabalhe <strong>1 edital por aba</strong> com total simplicidade. Todas as fontes passam por Pre-Flight LGPD, bloqueio de parceiros e follow-up automático.
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2 text-xs">
        <span class="px-3 py-1.5 rounded-full bg-white/10 border border-white/15 font-medium">
          🕒 {data.businessHours?.formattedTime}
          {#if data.businessHours?.isBusinessHours}
            <strong class="text-emerald-300 ml-1">• Janela Aberta</strong>
          {:else}
            <strong class="text-amber-300 ml-1">• Fora do Horário</strong>
          {/if}
        </span>
        <span class="px-3 py-1.5 rounded-full bg-white/10 border border-white/15 font-medium">
          📡 Provedor: <strong class="uppercase text-teal-200">{data.provider}</strong>
        </span>
        <span class="px-3 py-1.5 rounded-full bg-white/10 border border-white/15 font-medium">
          📊 Hoje: <strong>{sentTodayCount} / {maxDaily}</strong>
        </span>
      </div>
    </header>

    <!-- 5 PLAYBOOK TABS -->
    <nav class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
      <button
        type="button"
        onclick={() => (activePlaybook = 'sniper')}
        class="p-3 rounded-xl border text-left transition-all {activePlaybook === 'sniper'
          ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
          : 'bg-white text-slate-700 border-slate-200 hover:border-indigo-300'}"
      >
        <div class="text-xs font-bold uppercase opacity-80">Playbook A</div>
        <div class="text-sm font-bold mt-0.5">🎯 1 Edital (Sniper)</div>
        <div class="text-[11px] opacity-80 mt-0.5">Escolher 1 edital → buscar OSCs</div>
      </button>

      <button
        type="button"
        onclick={() => (activePlaybook = 'radar')}
        class="p-3 rounded-xl border text-left transition-all {activePlaybook === 'radar'
          ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
          : 'bg-white text-slate-700 border-slate-200 hover:border-indigo-300'}"
      >
        <div class="text-xs font-bold uppercase opacity-80">Playbook B</div>
        <div class="text-sm font-bold mt-0.5">📡 Radar por Critérios</div>
        <div class="text-[11px] opacity-80 mt-0.5">Tema + Valor R$ + UF + ≥ 21d</div>
      </button>

      <button
        type="button"
        onclick={() => (activePlaybook = 'territorio')}
        class="p-3 rounded-xl border text-left transition-all {activePlaybook === 'territorio'
          ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
          : 'bg-white text-slate-700 border-slate-200 hover:border-indigo-300'}"
      >
        <div class="text-xs font-bold uppercase opacity-80">Playbook C</div>
        <div class="text-sm font-bold mt-0.5">🗺️ Teritório (UF + Tema)</div>
        <div class="text-[11px] opacity-80 mt-0.5">Encher banco de OSCs qualificadas</div>
      </button>

      <button
        type="button"
        onclick={() => {
          activePlaybook = 'reativacao';
          if (reatOscs.length === 0) runReactivation();
        }}
        class="p-3 rounded-xl border text-left transition-all {activePlaybook === 'reativacao'
          ? 'bg-teal-700 text-white border-teal-700 shadow-sm'
          : 'bg-white text-slate-700 border-slate-200 hover:border-teal-400'}"
      >
        <div class="text-xs font-bold uppercase opacity-80">Playbook D</div>
        <div class="text-sm font-bold mt-0.5">♻️ Re-ativar Qualificadas</div>
        <div class="text-[11px] opacity-80 mt-0.5">Cruzar edital com OSCs já na base</div>
      </button>

      <button
        type="button"
        onclick={() => (activePlaybook = 'single')}
        class="p-3 rounded-xl border text-left transition-all {activePlaybook === 'single'
          ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
          : 'bg-white text-slate-700 border-slate-200 hover:border-indigo-300'}"
      >
        <div class="text-xs font-bold uppercase opacity-80">Playbook E</div>
        <div class="text-sm font-bold mt-0.5">⚡ Convite Direto (1 OSC)</div>
        <div class="text-[11px] opacity-80 mt-0.5">1 CNPJ / indicação → 1 clique</div>
      </button>
    </nav>

    <!-- MAIN 2-COLUMN WORKSPACE -->
    <div class="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">

      <!-- LEFT 7 COLS: PLAYBOOK SOURCE WORKBENCH -->
      <section class="xl:col-span-7 bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">

        {#if activePlaybook === 'sniper'}
          <!-- PLAYBOOK A -->
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <div>
              <h2 class="text-lg font-bold text-slate-900">🎯 Playbook A — 1 Edital (Blind Sniper)</h2>
              <p class="text-xs text-slate-500">Selecione 1 edital aberto (≥ 21 dias). A mensagem de WhatsApp nunca revela o nome do edital — a consultora apresenta na reunião.</p>
            </div>
            {#if (data.lote6Leads || []).length > 0}
              <button
                type="button"
                onclick={loadLote6Preset}
                class="px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-300 text-emerald-800 text-xs font-bold hover:bg-emerald-100 transition-colors"
              >
                🌾 Carregar Lote 6 Pronto ({data.lote6Leads.length} OSCs Agro Sul — IKI)
              </button>
            {/if}
          </div>

          <div class="space-y-3">
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="sniper-search">
                Filtrar Editais Abertos ({data.openEditais.length} auditados ≥ 21d)
              </label>
              <input
                id="sniper-search"
                type="text"
                bind:value={sniperEditalSearch}
                placeholder="Digite ex.: IKI, Sanofi, Pró-Social, Amazônia, Isabel Salgado..."
                class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm mb-2"
              />
              <select
                bind:value={sniperEditalId}
                onchange={() => selectedSniperEdital && applySelectedEditalToQueue(selectedSniperEdital)}
                class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
              >
                {#each filteredOpenEditais as ed}
                  <option value={ed.id}>
                    [{ed.abrangencia}] {ed.titulo} — {ed.prazo} ({formatBrl(ed.valorBrl)})
                  </option>
                {/each}
              </select>
            </div>

            {#if selectedSniperEdital}
              <div class="bg-indigo-50/60 border border-indigo-200 rounded-xl p-3 text-xs space-y-1">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <strong class="text-indigo-950">{selectedSniperEdital.titulo}</strong>
                  <a href={selectedSniperEdital.url} target="_blank" rel="noopener noreferrer" class="text-indigo-700 underline font-semibold">
                    Abrir regulamento ↗
                  </a>
                </div>
                <div class="text-slate-600">
                  Prazo: <strong>{selectedSniperEdital.prazo}</strong> • Valor: <strong>{formatBrl(selectedSniperEdital.valorBrl)}</strong> • Idade mín.: <strong>{selectedSniperEdital.idadeMinimaAnos} anos</strong>
                </div>
                <div class="text-teal-800">
                  Blind Teaser sugerido: <em>"{selectedSniperEdital.blindTeaser}"</em>
                </div>
              </div>
            {/if}

            <div class="grid sm:grid-cols-2 gap-3">
              <div>
                <label class="block text-xs font-semibold text-slate-700 mb-1" for="sniper-tema">Foco temático das OSCs</label>
                <select id="sniper-tema" bind:value={sniperTemaOverride} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white">
                  <option value="">Usar temas do próprio edital</option>
                  {#each THEME_PRESETS as tp}
                    <option value={tp.id}>{tp.label}</option>
                  {/each}
                </select>
              </div>
              <div>
                <label class="block text-xs font-semibold text-slate-700 mb-1" for="sniper-limit">Quantidade máxima de OSCs</label>
                <input id="sniper-limit" type="number" min="5" max="40" bind:value={sniperLimit} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
              </div>
            </div>

            <div>
              <p class="text-xs font-semibold text-slate-700 mb-1.5">Estados alvo (clique para marcar/desmarcar):</p>
              <div class="flex flex-wrap gap-1.5">
                {#each UFS as uf}
                  {@const active = sniperSelectedUfs.includes(uf)}
                  <button
                    type="button"
                    onclick={() => (sniperSelectedUfs = toggleUfInList(sniperSelectedUfs, uf))}
                    class="px-2 py-1 rounded-md text-xs font-semibold border transition-colors {active
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-slate-50 text-slate-600 border-slate-200 hover:border-indigo-300'}"
                  >
                    {uf}
                  </button>
                {/each}
              </div>
            </div>

            <button
              type="button"
              onclick={runSniperDiscover}
              disabled={sniperLoading || !sniperEditalId}
              class="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold text-sm transition-colors"
            >
              {sniperLoading ? '🔎 Buscando e verificando OSCs na Receita Federal + IPEA...' : '🎯 Descobrir OSCs Elegíveis com Celular Válido'}
            </button>

            {#if sniperError}
              <div class="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{sniperError}</div>
            {/if}

            {#if sniperLeads.length > 0}
              <div class="border border-slate-200 rounded-xl overflow-hidden">
                <div class="bg-slate-50 px-3 py-2 flex items-center justify-between border-b border-slate-200">
                  <span class="text-xs font-bold text-slate-700">{sniperLeads.length} OSCs verificadas (ATIVA + celular)</span>
                  <button
                    type="button"
                    onclick={() => {
                      const chosen = sniperLeads.filter((l) => sniperSelectedCnpjs.includes(l.cnpj));
                      enqueueLeads(chosen, {
                        template: 'oportunidade_edital_v1',
                        tag: sniperEditalId === '19819' ? 'sniper_iki_sul_2026_12' : `sniper_${sniperEditalId}`,
                        teaser: selectedSniperEdital?.blindTeaser || editalTeaser,
                        editalId: sniperEditalId
                      });
                    }}
                    disabled={sniperSelectedCnpjs.length === 0}
                    class="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50"
                  >
                    + Enviar {sniperSelectedCnpjs.length} para Fila de Disparo →
                  </button>
                </div>
                <div class="max-h-80 overflow-y-auto divide-y divide-slate-100">
                  {#each sniperLeads as l}
                    <label class="flex items-start gap-2.5 p-2.5 hover:bg-slate-50 cursor-pointer text-xs">
                      <input
                        type="checkbox"
                        checked={sniperSelectedCnpjs.includes(l.cnpj)}
                        onchange={() => (sniperSelectedCnpjs = toggleCnpjSelection(sniperSelectedCnpjs, l.cnpj))}
                        class="mt-0.5 rounded text-indigo-600"
                      />
                      <div class="flex-1 min-w-0">
                        <div class="font-semibold text-slate-900 truncate">{l.nome}</div>
                        <div class="text-slate-500">
                          {l.municipio}/{l.uf} • {l.idade_anos} anos • +{l.phone} • <span class="text-indigo-700">{l.source}</span>
                        </div>
                      </div>
                    </label>
                  {/each}
                </div>
              </div>
            {/if}
          </div>

        {:else if activePlaybook === 'radar'}
          <!-- PLAYBOOK B -->
          <div class="border-b border-slate-100 pb-3">
            <h2 class="text-lg font-bold text-slate-900">📡 Playbook B — Radar Inteligente por Critérios</h2>
            <p class="text-xs text-slate-500">Defina tema, valor mínimo e região. O radar encontra os melhores editais abertos (≥ 21 dias) e envia o escolhido ao Sniper em 1 clique.</p>
          </div>

          <div class="grid sm:grid-cols-3 gap-3">
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="radar-tema">Tema / Palavra-chave</label>
              <select id="radar-tema" bind:value={radarTema} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white">
                <option value="">Qualquer tema</option>
                {#each THEME_PRESETS as tp}
                  <option value={tp.id}>{tp.label}</option>
                {/each}
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="radar-val">Valor mínimo (R$)</label>
              <input id="radar-val" type="number" step="50000" min="0" bind:value={radarMinValor} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="radar-days">Prazo mínimo (dias)</label>
              <input id="radar-days" type="number" min="21" max="180" bind:value={radarMinDays} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
          </div>

          <div>
            <div class="flex items-center justify-between mb-1.5">
              <span class="text-xs font-semibold text-slate-700">Estados desejados:</span>
              <label class="text-xs text-slate-600 flex items-center gap-1.5">
                <input type="checkbox" bind:checked={radarIncludeNational} class="rounded text-indigo-600" />
                Incluir editais Nacionais / Internacionais
              </label>
            </div>
            <div class="flex flex-wrap gap-1.5">
              {#each UFS as uf}
                {@const active = radarUfs.includes(uf)}
                <button
                  type="button"
                  onclick={() => (radarUfs = toggleUfInList(radarUfs, uf))}
                  class="px-2 py-1 rounded-md text-xs font-semibold border transition-colors {active
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-slate-50 text-slate-600 border-slate-200 hover:border-indigo-300'}"
                >
                  {uf}
                </button>
              {/each}
            </div>
          </div>

          <button
            type="button"
            onclick={runSmartRadar}
            disabled={radarLoading}
            class="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm disabled:opacity-50"
          >
            {radarLoading ? '📡 Filtrando editais...' : '📡 Buscar Editais que Cumprem Meus Critérios'}
          </button>

          {#if radarSearched}
            <div class="space-y-2 max-h-96 overflow-y-auto">
              {#if radarResults.length === 0}
                <div class="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800">
                  Nenhum edital encontrado com todos esses filtros. Tente reduzir o valor mínimo ou incluir editais nacionais.
                </div>
              {:else}
                {#each radarResults as ed}
                  <div class="border border-slate-200 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:border-indigo-300 transition-colors">
                    <div class="space-y-1 min-w-0">
                      <div class="text-sm font-bold text-slate-900">{ed.titulo}</div>
                      <div class="text-xs text-slate-600">
                        <span class="font-semibold text-indigo-700">{ed.abrangencia}</span> • Prazo: <strong>{ed.prazo}</strong> • Valor: <strong>{formatBrl(ed.valorBrl)}</strong>
                      </div>
                      <div class="text-[11px] text-teal-800">Teaser: <em>"{ed.blindTeaser}"</em></div>
                    </div>
                    <div class="flex sm:flex-col gap-1.5 shrink-0">
                      <button
                        type="button"
                        onclick={() => sendRadarEditalToSniper(ed)}
                        class="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold whitespace-nowrap"
                      >
                        Usar no Sniper →
                      </button>
                      <a
                        href={ed.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="px-3 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium text-center"
                      >
                        Ver PDF ↗
                      </a>
                    </div>
                  </div>
                {/each}
              {/if}
            </div>
          {/if}

        {:else if activePlaybook === 'territorio'}
          <!-- PLAYBOOK C -->
          <div class="border-b border-slate-100 pb-3">
            <h2 class="text-lg font-bold text-slate-900">🗺️ Playbook C — Teritório (Estado + Tema)</h2>
            <p class="text-xs text-slate-500">Modelo do piloto Amazonas para abrir qualquer novo estado e alimentar o banco de <code class="bg-slate-100 px-1 rounded">OSCs_Qualificadas</code>.</p>
          </div>

          <div class="grid sm:grid-cols-3 gap-3">
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="terr-tema">Tema prioritário</label>
              <select id="terr-tema" bind:value={terrTema} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white">
                {#each THEME_PRESETS as tp}
                  <option value={tp.id}>{tp.label}</option>
                {/each}
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="terr-age">Idade mín. CNPJ (anos)</label>
              <input id="terr-age" type="number" min="1" max="20" bind:value={terrMinAge} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="terr-limit">Limite de OSCs</label>
              <input id="terr-limit" type="number" min="5" max="40" bind:value={terrLimit} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
          </div>

          <div>
            <p class="text-xs font-semibold text-slate-700 mb-1.5">Selecione o(s) estado(s):</p>
            <div class="flex flex-wrap gap-1.5">
              {#each UFS as uf}
                {@const active = terrUfs.includes(uf)}
                <button
                  type="button"
                  onclick={() => (terrUfs = toggleUfInList(terrUfs, uf))}
                  class="px-2 py-1 rounded-md text-xs font-semibold border transition-colors {active
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-slate-50 text-slate-600 border-slate-200 hover:border-indigo-300'}"
                >
                  {uf}
                </button>
              {/each}
            </div>
          </div>

          <button
            type="button"
            onclick={runTerritorioDiscover}
            disabled={terrLoading || terrUfs.length === 0}
            class="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm disabled:opacity-50"
          >
            {terrLoading ? '🗺️ Buscando OSCs ativas na Receita Federal + IPEA...' : '🗺️ Buscar OSCs Qualificadas neste Território'}
          </button>

          {#if terrError}
            <div class="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{terrError}</div>
          {/if}

          {#if terrLeads.length > 0}
            <div class="border border-slate-200 rounded-xl overflow-hidden">
              <div class="bg-slate-50 px-3 py-2 flex items-center justify-between border-b border-slate-200">
                <span class="text-xs font-bold text-slate-700">{terrLeads.length} OSCs encontradas</span>
                <button
                  type="button"
                  onclick={() => {
                    const chosen = terrLeads.filter((l) => terrSelectedCnpjs.includes(l.cnpj));
                    enqueueLeads(chosen, {
                      template: 'diagnostico_edital_v1',
                      tag: `territorio_${terrUfs.join('_').toLowerCase()}_${terrTema}`
                    });
                  }}
                  disabled={terrSelectedCnpjs.length === 0}
                  class="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50"
                >
                  + Enviar {terrSelectedCnpjs.length} para Fila (Template Geral) →
                </button>
              </div>
              <div class="max-h-80 overflow-y-auto divide-y divide-slate-100">
                {#each terrLeads as l}
                  <label class="flex items-start gap-2.5 p-2.5 hover:bg-slate-50 cursor-pointer text-xs">
                    <input
                      type="checkbox"
                      checked={terrSelectedCnpjs.includes(l.cnpj)}
                      onchange={() => (terrSelectedCnpjs = toggleCnpjSelection(terrSelectedCnpjs, l.cnpj))}
                      class="mt-0.5 rounded text-indigo-600"
                    />
                    <div class="flex-1 min-w-0">
                      <div class="font-semibold text-slate-900 truncate">{l.nome}</div>
                      <div class="text-slate-500">{l.municipio}/{l.uf} • {l.idade_anos} anos • +{l.phone}</div>
                    </div>
                  </label>
                {/each}
              </div>
            </div>
          {/if}

        {:else if activePlaybook === 'reativacao'}
          <!-- PLAYBOOK D -->
          <div class="border-b border-slate-100 pb-3">
            <h2 class="text-lg font-bold text-slate-900">♻️ Playbook D — Re-ativar <code class="text-teal-700">OSCs_Qualificadas</code></h2>
            <p class="text-xs text-slate-500">Zero abordagem fria! Escolha um novo edital aberto e veja na hora quais OSCs já diagnosticadas (Tier A/B, com LGPD) combinam com ele.</p>
          </div>

          <div class="grid sm:grid-cols-3 gap-3">
            <div class="sm:col-span-2">
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="reat-edital">Cruzar com 1 Edital Aberto (opcional)</label>
              <select id="reat-edital" bind:value={reatEditalId} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white">
                <option value="">— Mostrar todas as OSCs qualificadas —</option>
                {#each data.openEditais.slice(0, 80) as ed}
                  <option value={ed.id}>[{ed.abrangencia}] {ed.titulo} ({ed.prazo})</option>
                {/each}
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="reat-tier">Filtrar Tier</label>
              <select id="reat-tier" bind:value={reatMinTier} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white">
                <option value="ALL">Todos (Tier A/B/C)</option>
                <option value="A">Somente Tier A</option>
                <option value="B">Tier A + Tier B</option>
              </select>
            </div>
          </div>

          <button
            type="button"
            onclick={runReactivation}
            disabled={reatLoading}
            class="w-full py-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 text-white font-semibold text-sm disabled:opacity-50"
          >
            {reatLoading ? '♻️ Lendo planilha OSCs_Qualificadas e cruzando elegibilidade...' : '♻️ Cruzar Banco de OSCs Qualificadas Agora'}
          </button>

          {#if reatError}
            <div class="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{reatError}</div>
          {/if}

          {#if reatOscs.length > 0}
            <div class="border border-slate-200 rounded-xl overflow-hidden">
              <div class="bg-teal-50 px-3 py-2 flex flex-wrap items-center justify-between gap-2 border-b border-teal-100">
                <span class="text-xs font-bold text-teal-900">
                  {reatOscs.length} OSCs únicas na base ({reatOscs.filter((o) => o.isEligible).length} elegíveis)
                </span>
                <button
                  type="button"
                  onclick={() => {
                    allowResend = true;
                    const chosen = reatOscs
                      .filter((o) => reatSelectedCnpjs.includes(o.cnpj))
                      .map((o) => ({
                        cnpj: o.cnpj,
                        nome: o.nome,
                        phone: o.phone,
                        uf: o.uf,
                        municipio: o.municipio,
                        tema: o.areas ? o.areas.split('|')[0].trim() : 'projetos sociais',
                        idade_anos: o.idade_anos,
                        origem: 'Lista' as const
                      }));
                    enqueueLeads(chosen, {
                      template: reatContext ? 'oportunidade_edital_v1' : 'diagnostico_edital_v1',
                      tag: reatContext ? `reativacao_${reatContext.id}` : 'reativacao_base',
                      teaser: reatContext?.blindTeaser || editalTeaser,
                      editalId: reatContext?.id || ''
                    });
                  }}
                  disabled={reatSelectedCnpjs.length === 0}
                  class="px-3 py-1 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-bold disabled:opacity-50"
                >
                  + Enviar {reatSelectedCnpjs.length} para Fila de Disparo →
                </button>
              </div>
              <div class="max-h-96 overflow-y-auto divide-y divide-slate-100">
                {#each reatOscs as o}
                  <div class="p-3 hover:bg-slate-50 flex items-start justify-between gap-3 text-xs">
                    <label class="flex items-start gap-2.5 flex-1 cursor-pointer min-w-0">
                      <input
                        type="checkbox"
                        checked={reatSelectedCnpjs.includes(o.cnpj)}
                        onchange={() => (reatSelectedCnpjs = toggleCnpjSelection(reatSelectedCnpjs, o.cnpj))}
                        class="mt-0.5 rounded text-teal-700"
                      />
                      <div class="min-w-0">
                        <div class="flex flex-wrap items-center gap-1.5">
                          <span class="font-bold text-slate-900">{o.nome}</span>
                          <span class="px-1.5 py-0.5 rounded-full text-[10px] font-bold {o.tier.includes('A') ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}">
                            {o.scoreProntidao}/100 • {o.tier}
                          </span>
                          {#if reatContext}
                            <span class="px-1.5 py-0.5 rounded-full text-[10px] font-bold {o.isEligible ? 'bg-teal-100 text-teal-800' : 'bg-rose-100 text-rose-700'}">
                              {o.isEligible ? `Match ${o.matchScore}%` : 'Fora do critério'}
                            </span>
                          {/if}
                        </div>
                        <div class="text-slate-600 mt-0.5">
                          {o.contatoNome} ({o.contatoCargo}) • {o.municipio}/{o.uf} • {o.porte}
                        </div>
                        {#if o.matchReasons?.length}
                          <div class="text-[11px] text-teal-700 mt-0.5">{o.matchReasons.join(' • ')}</div>
                        {/if}
                      </div>
                    </label>
                    {#if o.waDirectUrl}
                      <a
                        href={o.waDirectUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="shrink-0 px-2.5 py-1.5 rounded-lg bg-green-600 hover:bg-green-700 text-white text-[11px] font-bold whitespace-nowrap"
                      >
                        WhatsApp ↗
                      </a>
                    {/if}
                  </div>
                {/each}
              </div>
            </div>
          {/if}

        {:else}
          <!-- PLAYBOOK E -->
          <div class="border-b border-slate-100 pb-3">
            <h2 class="text-lg font-bold text-slate-900">⚡ Playbook E — Convite Direto (1 OSC)</h2>
            <p class="text-xs text-slate-500">Para indicações, contatos próprios da Maria Angela ou leads vindos diretamente do Matchmaker (<code class="bg-slate-100 px-1 rounded">/</code>).</p>
          </div>

          <div class="flex gap-2">
            <input
              type="text"
              bind:value={singleCnpj}
              placeholder="CNPJ (14 dígitos) — opcional para buscar dados"
              class="flex-1 px-3 py-2 rounded-lg border border-slate-300 text-sm"
            />
            <button
              type="button"
              onclick={lookupSingleCnpj}
              disabled={singleLookupLoading}
              class="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold disabled:opacity-50"
            >
              {singleLookupLoading ? 'Buscando...' : 'Buscar CNPJ'}
            </button>
          </div>

          {#if singleLookupError}
            <div class="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{singleLookupError}</div>
          {/if}

          <div class="grid sm:grid-cols-2 gap-3">
            <div class="sm:col-span-2">
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="single-nome">Nome da OSC *</label>
              <input id="single-nome" type="text" bind:value={singleNome} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="single-phone">WhatsApp (com DDD) *</label>
              <input id="single-phone" type="tel" bind:value={singlePhone} placeholder="Ex.: 83 99999-9999" class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="single-tema">Tema da OSC</label>
              <input id="single-tema" type="text" bind:value={singleTema} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="single-mun">Município</label>
              <input id="single-mun" type="text" bind:value={singleMunicipio} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700 mb-1" for="single-uf">UF</label>
              <input id="single-uf" type="text" maxlength="2" bind:value={singleUf} class="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm uppercase" />
            </div>
          </div>

          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              onclick={addSingleToQueue}
              class="flex-1 py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm"
            >
              + Adicionar à Fila de Disparo →
            </button>
            <button
              type="button"
              onclick={copySingleLink}
              class="py-2.5 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-semibold text-xs border border-slate-200"
            >
              {copiedLink ? '✓ Link copiado!' : '📋 Copiar Link /diagnostico'}
            </button>
          </div>
        {/if}
      </section>

      <!-- RIGHT 5 COLS: UNIFIED SHARED DISPARO QUEUE -->
      <aside class="xl:col-span-5 bg-white rounded-2xl border-2 border-indigo-100 p-5 shadow-sm space-y-4">
        <div class="flex items-center justify-between border-b border-slate-100 pb-3">
          <div>
            <h2 class="text-base font-bold text-slate-900">🚀 Fila de Disparo Unificada ({queue.length})</h2>
            <p class="text-[11px] text-slate-500">Pre-Flight LGPD + Blocklist + Limite diário + Preview real</p>
          </div>
          {#if queue.length > 0}
            <button type="button" onclick={clearQueue} class="text-xs text-rose-600 hover:underline font-semibold">
              Limpar fila
            </button>
          {/if}
        </div>

        <!-- Template & Blind Teaser Settings -->
        <div class="bg-slate-50 rounded-xl p-3 border border-slate-200 space-y-2.5 text-xs">
          <div>
            <label class="block font-semibold text-slate-700 mb-1" for="q-template">Template Oficial Meta</label>
            <select id="q-template" bind:value={templateMode} class="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-medium">
              <option value="oportunidade_edital_v1">oportunidade_edital_v1 (Universal Blind Sniper — 4 vars)</option>
              <option value="diagnostico_edital_v1">diagnostico_edital_v1 (Geral Estado/Tema — 3 vars • Ativo)</option>
            </select>
          </div>

          {#if templateMode === 'oportunidade_edital_v1'}
            <div>
              <label class="block font-semibold text-slate-700 mb-1" for="q-teaser">
                Descrição Blind Teaser (variável &#123;&#123;4&#125;&#125; — sem nome do edital!)
              </label>
              <input
                id="q-teaser"
                type="text"
                bind:value={editalTeaser}
                class="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs"
              />
            </div>
          {/if}

          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block font-semibold text-slate-700 mb-1" for="q-tag">Tag da Campanha</label>
              <input id="q-tag" type="text" bind:value={campanhaTag} class="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs" />
            </div>
            <div>
              <label class="block font-semibold text-slate-700 mb-1" for="q-cap">Limite diário</label>
              <input id="q-cap" type="number" min="1" max="50" bind:value={maxDaily} class="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs" />
            </div>
          </div>

          <div class="flex flex-wrap gap-3 pt-1">
            <label class="flex items-center gap-1.5 font-semibold text-amber-800 cursor-pointer">
              <input type="checkbox" bind:checked={dryRunMode} class="rounded text-amber-600" />
              Modo Simulação (Dry-Run)
            </label>
            <label class="flex items-center gap-1.5 text-slate-600 cursor-pointer">
              <input type="checkbox" bind:checked={allowResend} class="rounded text-indigo-600" />
              Permitir re-envio (Re-ativação)
            </label>
            <label class="flex items-center gap-1.5 text-slate-600 cursor-pointer">
              <input type="checkbox" bind:checked={forceOutsideHours} class="rounded text-indigo-600" />
              Forçar fora de horário
            </label>
          </div>
        </div>

        <!-- Action Buttons -->
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            onclick={runPreflight}
            disabled={preflightLoading || queue.length === 0}
            class="flex-1 py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-900 disabled:opacity-40 text-white text-xs font-bold"
          >
            {preflightLoading ? '🛡️ Validando...' : '🛡️ 1. Validar Pre-Flight'}
          </button>

          {#if !isRunningQueue}
            <button
              type="button"
              onclick={startQueueRunner}
              disabled={queue.length === 0}
              class="flex-1 py-2 px-3 rounded-xl {dryRunMode ? 'bg-amber-600 hover:bg-amber-700' : 'bg-emerald-600 hover:bg-emerald-700'} disabled:opacity-40 text-white text-xs font-bold"
            >
              {dryRunMode ? `🧪 2. Simular Fila (${readyQueueCount})` : `🚀 2. Disparar Fila (${readyQueueCount})`}
            </button>
          {:else}
            <button
              type="button"
              onclick={stopQueueRunner}
              class="flex-1 py-2 px-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold"
            >
              ⏸️ Pausar Fila
            </button>
          {/if}
        </div>

        {#if preflightSummary}
          <div class="grid grid-cols-4 gap-1.5 text-center text-[11px]">
            <div class="bg-emerald-50 border border-emerald-200 rounded-lg p-1.5">
              <div class="font-bold text-emerald-800 text-sm">{preflightSummary.ready}</div>
              <div class="text-emerald-700">Aptas</div>
            </div>
            <div class="bg-rose-50 border border-rose-200 rounded-lg p-1.5">
              <div class="font-bold text-rose-800 text-sm">{preflightSummary.blocked_opt_out + preflightSummary.blocked_partner}</div>
              <div class="text-rose-700">Bloq.</div>
            </div>
            <div class="bg-amber-50 border border-amber-200 rounded-lg p-1.5">
              <div class="font-bold text-amber-800 text-sm">{preflightSummary.already_sent}</div>
              <div class="text-amber-700">Já env.</div>
            </div>
            <div class="bg-slate-100 border border-slate-200 rounded-lg p-1.5">
              <div class="font-bold text-slate-800 text-sm">{preflightSummary.invalid_phone + preflightSummary.duplicate}</div>
              <div class="text-slate-600">Invál.</div>
            </div>
          </div>
        {/if}

        {#if queueStatusMsg}
          <div class="p-2.5 rounded-lg bg-indigo-50 border border-indigo-200 text-xs text-indigo-900 font-medium">
            {queueStatusMsg}
          </div>
        {/if}

        <!-- Queue Items List -->
        {#if queue.length === 0}
          <div class="text-center py-8 px-4 border border-dashed border-slate-300 rounded-xl text-xs text-slate-500">
            Sua fila está vazia.<br />Escolha qualquer Playbook ao lado (A, B, C, D ou E) e adicione OSCs aqui.
          </div>
        {:else}
          <div class="max-h-72 overflow-y-auto divide-y divide-slate-100 border border-slate-200 rounded-xl">
            {#each queue as item}
              <div
                class="p-2.5 text-xs flex items-start justify-between gap-2 cursor-pointer transition-colors {previewItemKey === item.key ? 'bg-indigo-50/70' : 'hover:bg-slate-50'}"
                onclick={() => (previewItemKey = item.key)}
                role="button"
                tabindex="0"
                onkeydown={(e) => e.key === 'Enter' && (previewItemKey = item.key)}
              >
                <div class="min-w-0 flex-1">
                  <div class="font-semibold text-slate-900 truncate">
                    {#if item.ref}<span class="text-indigo-700 mr-1">{item.ref}</span>{/if}{item.nome}
                  </div>
                  <div class="text-[11px] text-slate-500">{item.municipio}/{item.uf} • +{item.phone}</div>
                  <div class="flex flex-wrap gap-1 mt-1">
                    {#if item.preflightStatus === 'ready'}
                      <span class="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">✓ Apta</span>
                    {:else if item.preflightStatus === 'unchecked'}
                      <span class="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-semibold">Aguardando Pre-Flight</span>
                    {:else}
                      <span class="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 text-[10px] font-bold">{item.preflightStatus}: {item.preflightReason}</span>
                    {/if}

                    {#if item.sendStatus === 'sent'}
                      <span class="px-1.5 py-0.5 rounded bg-green-600 text-white text-[10px] font-bold">✅ Enviada</span>
                    {:else if item.sendStatus === 'simulated'}
                      <span class="px-1.5 py-0.5 rounded bg-amber-500 text-white text-[10px] font-bold">🧪 Simulada</span>
                    {:else if item.sendStatus === 'sending'}
                      <span class="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-bold">⏳ Enviando...</span>
                    {:else if item.sendStatus === 'failed'}
                      <span class="px-1.5 py-0.5 rounded bg-rose-600 text-white text-[10px] font-bold">❌ {item.sendDetail}</span>
                    {/if}
                  </div>
                </div>
                <button
                  type="button"
                  onclick={(e) => {
                    e.stopPropagation();
                    removeQueueItem(item.key);
                  }}
                  class="text-slate-400 hover:text-rose-600 text-xs px-1"
                  title="Remover da fila"
                >
                  ✕
                </button>
              </div>
            {/each}
          </div>

          <!-- Live Rendered Message Preview -->
          {#if previewItemKey}
            {@const previewItem = queue.find((q) => q.key === previewItemKey)}
            {#if previewItem?.previewMessage}
              <div class="bg-emerald-50/70 border border-emerald-200 rounded-xl p-3 text-xs space-y-1.5">
                <div class="font-bold text-emerald-900 flex items-center justify-between">
                  <span>💬 Prévia da Mensagem ({previewItem.template_name})</span>
                </div>
                <p class="whitespace-pre-line text-slate-800 leading-relaxed">{previewItem.previewMessage}</p>
                <div class="flex gap-2 pt-1">
                  <span class="px-2.5 py-1 rounded-lg bg-white border border-emerald-300 text-emerald-800 font-semibold text-[11px]">Sim, quero receber</span>
                  <span class="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-slate-600 font-semibold text-[11px]">Não tenho interesse</span>
                </div>
              </div>
            {/if}
          {/if}
        {/if}
      </aside>
    </div>
  </div>
</div>
