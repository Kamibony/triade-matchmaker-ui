<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { marked } from 'marked';
  import DOMPurify from 'dompurify';
  import { normalizeBrazilPhoneCanonical, classifyBrazilPhone } from '$lib/phone-utils';

  export let leads: any[] = [];
  export let bancoEditais: any[] = [];

  const BRAZIL_UFS = [
    'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA',
    'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN',
    'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'
  ];

  // CRM State in localStorage: key = `${edital_id}_${cnpj}` -> { status: 'contacted' | 'negotiating' | 'archived', updatedAt: string }
  let crmState: Record<string, { status: string; updatedAt: string }> = {};
  let hideContactedOrArchived = false;
  let onlyStarred = false;
  let onlyWhatsApp = false;
  let minDaysFilter = 21;

  // WhatsApp Launch Mode (configured inside Automação WA tab; defaults to 'web')
  let whatsappMode: 'api' | 'app' | 'web' = 'web';
  let copiedFeedbackKey: string | null = null;
  let directSendFeedbackKey: string | null = null;

  // Clean 3-tab Message Template Mode per card: 'opener' | 'initial' | 'followup'
  let messageModeByCard: Record<string, 'opener' | 'initial' | 'followup'> = {};
  let customMessagesByCardMode: Record<string, string> = {};

  // --- Business-Hours Automation Queue & Experiment Analytics ---
  interface QueuedLeadItem {
    key: string;
    lead: any;
    phone: string;
    phoneType: 'mobile' | 'landline';
    message: string;
    useTwoStepOpener: boolean;
    status: 'waiting_hours' | 'queued' | 'sending' | 'sent' | 'error';
    queuedAt: string;
    sentAt?: string;
    error?: string;
    replyIntent?: string;
    replyText?: string;
  }

  let autoQueue: QueuedLeadItem[] = [];
  let queueRunning = false;
  let useTwoStepAntiBan = true;
  let forceSendOutsideBusinessHours = false;
  let brtClockText = '';
  let isCurrentlyBusinessHours = false;
  let gatewayStatus: { provider: string; configured: boolean } = { provider: 'simulation', configured: false };
  let queueTimer: any = null;
  let clockTimer: any = null;

  // AI SDR Simulator / Live Tester State
  let sdrSelectedLeadKey = '';
  let sdrIncomingInput = 'Olá! Pode mandar o resumo sim! Qual é o nome desse edital e como funciona a consultoria de vocês?';
  let sdrLoading = false;
  let sdrConversation: Array<{
    role: 'ong' | 'ai';
    text: string;
    meta?: any;
    timestamp: string;
  }> = [];

  function updateBrasiliaClock() {
    try {
      const formatter = new Intl.DateTimeFormat('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        hour12: false,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit'
      });
      const parts = formatter.formatToParts(new Date());
      const map: Record<string, string> = {};
      for (const p of parts) map[p.type] = p.value;
      const hour = parseInt(map.hour || '0', 10);
      const minute = parseInt(map.minute || '0', 10);
      const wk = (map.weekday || '').toLowerCase();
      const isWeekend = wk.includes('sáb') || wk.includes('sab') || wk.includes('dom');
      const dec = hour + minute / 60;
      isCurrentlyBusinessHours = !isWeekend && dec >= 9.0 && dec <= 17.5;
      brtClockText = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} BRT (${map.weekday})`;
    } catch {
      brtClockText = 'Horário de Brasília';
    }
  }

  onMount(async () => {
    updateBrasiliaClock();
    clockTimer = setInterval(updateBrasiliaClock, 20000);

    try {
      // Remove legacy plaintext browser-stored WhatsApp API token if present
      localStorage.removeItem('triade_whatsapp_gateway_v1');

      const saved = localStorage.getItem('triade_outbound_crm_v1');
      if (saved) crmState = JSON.parse(saved);

      const savedWaMode = localStorage.getItem('triade_whatsapp_mode');
      if (savedWaMode === 'api' || savedWaMode === 'app' || savedWaMode === 'web') {
        whatsappMode = savedWaMode;
      }

      const savedQueue = localStorage.getItem('triade_whatsapp_queue_v1');
      if (savedQueue) autoQueue = JSON.parse(savedQueue);
    } catch {
      crmState = {};
    }

    try {
      const res = await fetch('/api/whatsapp/send');
      if (res.ok) {
        const data = await res.json();
        gatewayStatus = {
          provider: data.provider || 'simulation',
          configured: !!data.configured
        };
      }
    } catch {}
  });

  onDestroy(() => {
    if (queueTimer) clearTimeout(queueTimer);
    if (clockTimer) clearInterval(clockTimer);
  });

  function saveQueue() {
    try {
      localStorage.setItem('triade_whatsapp_queue_v1', JSON.stringify(autoQueue));
    } catch {}
  }

  function setWhatsAppMode(mode: 'api' | 'app' | 'web') {
    whatsappMode = mode;
    try {
      localStorage.setItem('triade_whatsapp_mode', mode);
    } catch {}
  }

  function getLeadKey(editalId: string, cnpj: string): string {
    return `${editalId}_${cnpj}`;
  }

  function setLeadStatus(editalId: string, cnpj: string, status: 'pending' | 'contacted' | 'negotiating' | 'archived') {
    const key = getLeadKey(editalId, cnpj);
    if (status === 'pending') {
      delete crmState[key];
      crmState = { ...crmState };
    } else {
      crmState = {
        ...crmState,
        [key]: {
          status,
          updatedAt: new Date().toLocaleDateString('pt-BR')
        }
      };
    }
    try {
      localStorage.setItem('triade_outbound_crm_v1', JSON.stringify(crmState));
    } catch {}
  }

  function formatCurrency(val: number | null | undefined): string {
    if (!val) return 'Valor não inf.';
    if (val >= 1000000) {
      return `R$ ${(val / 1000000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mi`;
    }
    if (val >= 1000) {
      return `R$ ${(val / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 0 })} mil`;
    }
    return val.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  function formatPrazoBadge(prazo: string | null | undefined, diasRestantes: number | null | undefined) {
    if (!prazo || prazo === 'Não informado') {
      return { label: 'Fluxo Contínuo', color: 'bg-blue-50 text-blue-700 border-blue-200' };
    }
    const dateFormatted = prazo.split('-').reverse().join('/');
    if (diasRestantes !== null && diasRestantes !== undefined) {
      if (diasRestantes < 0) {
        return { label: `Encerrado (${dateFormatted})`, color: 'bg-red-100 text-red-800 border-red-200' };
      }
      if (diasRestantes <= 21) {
        return { label: `⚠️ ${dateFormatted} (${diasRestantes}d)`, color: 'bg-amber-100 text-amber-800 border-amber-300' };
      }
      return { label: `⏳ ${dateFormatted} (${diasRestantes}d)`, color: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
    }
    return { label: `⏳ ${dateFormatted}`, color: 'bg-gray-100 text-gray-700 border-gray-200' };
  }

  // Unified filtered leads meeting score and active deadline buffer
  let activeLeads: any[] = [];
  let groupedLeads: Record<string, any> = {};
  let groupedEditaisList: Array<[string, any]> = [];
  $: {
    const validLeads: any[] = [];
    const map: Record<string, any> = {};
    for (const lead of leads) {
      if (!lead || !lead.score || lead.score <= 0 || lead.motivo_match === 'Failed') continue;
      const dias = lead.dias_restantes;
      if (minDaysFilter > 0 && dias !== null && dias !== undefined && dias < minDaysFilter) {
        continue;
      }
      validLeads.push(lead);
      const id = String(lead.edital_id);
      if (!map[id]) {
        map[id] = {
          id,
          titulo: lead.edital_titulo,
          valor: lead.edital_valor,
          prazo: lead.edital_prazo,
          dias_restantes: lead.dias_restantes,
          ufs: lead.edital_ufs || [],
          maxScore: 0,
          leads: []
        };
      }
      map[id].leads.push(lead);
      if ((lead.score || 0) > map[id].maxScore) {
        map[id].maxScore = lead.score;
      }
    }
    activeLeads = validLeads;
    groupedLeads = map;
    groupedEditaisList = Object.entries(map).sort((a, b) => {
      if (b[1].maxScore !== a[1].maxScore) return b[1].maxScore - a[1].maxScore;
      return (b[1].valor || 0) - (a[1].valor || 0);
    });
  }

  let selectedEditalId: string | null = null;
  $: if ((!selectedEditalId || !groupedLeads[selectedEditalId]) && groupedEditaisList.length > 0) {
    selectedEditalId = groupedEditaisList[0][0];
  }

  $: if (
    (!sdrSelectedLeadKey || !activeLeads.some(l => getLeadKey(l.edital_id, l.osc?.cnpj) === sdrSelectedLeadKey)) &&
    activeLeads.length > 0
  ) {
    const firstLead = activeLeads[0];
    sdrSelectedLeadKey = getLeadKey(firstLead.edital_id, firstLead.osc?.cnpj);
  }

  // --- Experiment Analytics Computed Metrics (based on active filtered leads) ---
  $: totalLeadsWithPhone = activeLeads.filter(l => hasAnyPhone(l)).length;
  $: totalMobileLeads = activeLeads.filter(l => getPhoneType(l) === 'mobile').length;
  $: sentQueueItems = autoQueue.filter(i => i.status === 'sent');
  $: repliedQueueItems = autoQueue.filter(i => !!i.replyIntent);

  let openDossierKey: string | null = null;

  // Navigation Tabs: 'daily' | 'manual' | 'automation'
  let activeTab: 'daily' | 'manual' | 'automation' = 'daily';
  let editalSource: 'banco' | 'link' = 'banco';
  let bancoSearchFilter = '';
  let bancoMinDays = 21;
  let manualSearchPdfUrl = '';
  let manualSearchKeywords = '';
  let manualSearchEditalId = '';
  let manualTargetUf = '';
  let manualTargetMunicipio = '';
  let manualSearchLoading = false;
  let manualSearchResults: any[] = [];
  let manualEvaluationProgress = '';

  $: filteredBancoEditais = bancoEditais.filter(e => {
    if (bancoMinDays > 0 && e.dias_restantes !== null && e.dias_restantes !== undefined && e.dias_restantes < bancoMinDays) {
      return false;
    }
    if (!bancoSearchFilter.trim()) return true;
    const q = bancoSearchFilter.toLowerCase();
    const matchTitle = (e.titulo || '').toLowerCase().includes(q);
    const matchTheme = (e.temas_principais || []).some((t: string) => t.toLowerCase().includes(q));
    const matchUf = (e.estados_permitidos || []).some((u: string) => u.toLowerCase().includes(q));
    return matchTitle || matchTheme || matchUf;
  });

  $: selectedBancoEditalObj = bancoEditais.find(e => String(e.id) === String(manualSearchEditalId)) || null;

  function getScoreColor(score: number) {
    if (score >= 85) return 'text-green-700 bg-green-100 border border-green-200';
    if (score >= 70) return 'text-yellow-700 bg-yellow-100 border border-yellow-200';
    return 'text-orange-700 bg-orange-100 border border-orange-200';
  }

  function toggleDossier(key: string) {
    openDossierKey = openDossierKey === key ? null : key;
  }

  function getCanonicalPhone(lead: any): string | null {
    const candidates = [
      lead.contatos_encontrados?.whatsapp,
      lead.osc?.official_contacts?.ddd_telefone_1,
      lead.osc?.official_contacts?.ddd_telefone_2
    ];
    for (const raw of candidates) {
      const canonical = normalizeBrazilPhoneCanonical(raw);
      if (canonical) return canonical;
    }
    return null;
  }

  function getPhoneType(lead: any): 'mobile' | 'landline' | null {
    const canonical = getCanonicalPhone(lead);
    if (!canonical) return null;
    const kind = classifyBrazilPhone(canonical);
    return kind === 'mobile' ? 'mobile' : kind === 'landline' ? 'landline' : null;
  }

  function hasAnyPhone(lead: any): boolean {
    return !!getCanonicalPhone(lead);
  }

  function buildAntiBanOpener(lead: any): string {
    const valorStr = lead.edital_valor ? formatCurrency(lead.edital_valor) : 'valor expressivo';
    return `Olá, pessoal da ${lead.osc?.nome}, tudo bem? Aqui é da equipe da Maria Angela, da Triade Captação de Recursos. Vimos a atuação de vocês em ${lead.osc?.municipio} e mapeamos um edital aberto de até ${valorStr} muito alinhado ao perfil da instituição. Posso enviar um resumo rápido por aqui?`;
  }

  function getActiveMessage(
    lead: any,
    explicitMode?: 'opener' | 'initial' | 'followup',
    customEdits: Record<string, string> = customMessagesByCardMode
  ): string {
    const key = getLeadKey(lead.edital_id, lead.osc?.cnpj);
    const mode = explicitMode || messageModeByCard[key] || 'initial';
    const customKey = `${key}_${mode}`;
    if (customEdits[customKey] !== undefined) {
      return customEdits[customKey];
    }

    const valorStr = lead.edital_valor ? formatCurrency(lead.edital_valor) : 'valor expressivo';
    const prazoStr = lead.dias_restantes ? `faltam apenas ${lead.dias_restantes} dias para o encerramento` : 'as inscrições estão abertas';

    if (mode === 'opener') {
      return buildAntiBanOpener(lead);
    }
    if (mode === 'followup') {
      return `Olá, equipe da ${lead.osc?.nome}! Tudo bem? Aqui é a Maria Angela Bonifacio, da Triade ACR. Enviei uma mensagem recentemente sobre uma oportunidade de edital de até ${valorStr} muito alinhada à atuação de vocês em ${lead.osc?.municipio}. Como ${prazoStr}, queria saber se vocês têm 5 minutinhos hoje ou amanhã para eu explicar como podemos estruturar esse projeto juntos?`;
    }
    const rawMsg = (lead.whatsapp_message || '').trim();
    if (!rawMsg || rawMsg.toLowerCase().includes('failed')) {
      return buildAntiBanOpener(lead);
    }
    return rawMsg;
  }

  function getWhatsAppLink(lead: any, message: string): string | null {
    const canonicalPhone = getCanonicalPhone(lead);
    if (!canonicalPhone) return null;
    const encoded = encodeURIComponent(message || '');
    if (whatsappMode === 'app') {
      return `whatsapp://send?phone=${canonicalPhone}&text=${encoded}`;
    }
    return `https://web.whatsapp.com/send?phone=${canonicalPhone}&text=${encoded}`;
  }

  function copyMessageOnly(lead: any, message: string) {
    const key = getLeadKey(lead.edital_id || 'manual', lead.osc?.cnpj || '');
    try {
      navigator.clipboard?.writeText(message || '');
      copiedFeedbackKey = key;
      setTimeout(() => {
        if (copiedFeedbackKey === key) copiedFeedbackKey = null;
      }, 2000);
    } catch {}
  }

  async function openWhatsAppSmart(event: MouseEvent, lead: any, message: string, markContacted = true) {
    event.preventDefault();
    const canonicalPhone = getCanonicalPhone(lead);
    if (!canonicalPhone) return;
    const key = getLeadKey(lead.edital_id || 'manual', lead.osc?.cnpj || '');

    try {
      navigator.clipboard?.writeText(message || '');
    } catch {}

    if (markContacted && lead.edital_id && lead.osc?.cnpj) {
      setLeadStatus(lead.edital_id, lead.osc.cnpj, 'contacted');
    }

    if (whatsappMode === 'api') {
      directSendFeedbackKey = key;
      try {
        await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            phone: canonicalPhone,
            message,
            lead,
            useTwoStepOpener: false,
            enforceBusinessHours: false,
            forceSendOutsideHours: true
          })
        });
      } catch {}
      setTimeout(() => {
        if (directSendFeedbackKey === key) directSendFeedbackKey = null;
      }, 3000);
      return;
    }

    const encoded = encodeURIComponent(message || '');
    if (whatsappMode === 'app') {
      window.location.href = `whatsapp://send?phone=${canonicalPhone}&text=${encoded}`;
    } else {
      const url = `https://web.whatsapp.com/send?phone=${canonicalPhone}&text=${encoded}`;
      const win = window.open(url, 'whatsapp_triade');
      if (win) {
        win.focus();
      }
    }
  }

  // --- Business-Hours Queue Functions ---
  function addLeadToAutoQueue(lead: any, customMsg?: string) {
    const canonicalPhone = getCanonicalPhone(lead);
    if (!canonicalPhone) return;
    const key = getLeadKey(lead.edital_id, lead.osc?.cnpj);
    if (autoQueue.some(item => item.key === key)) return;

    const msg = useTwoStepAntiBan ? buildAntiBanOpener(lead) : customMsg || getActiveMessage(lead);
    const pType = getPhoneType(lead) || 'landline';
    autoQueue = [
      ...autoQueue,
      {
        key,
        lead,
        phone: canonicalPhone,
        phoneType: pType,
        message: msg,
        useTwoStepOpener: useTwoStepAntiBan,
        status: isCurrentlyBusinessHours || forceSendOutsideBusinessHours ? 'queued' : 'waiting_hours',
        queuedAt: new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
      }
    ];
    saveQueue();
  }

  function enqueueAllLeadsForExperiment(minScore = 0, onlyMobile = false) {
    const sorted = [...activeLeads].sort((a, b) => {
      const mA = getPhoneType(a) === 'mobile' ? 1 : 0;
      const mB = getPhoneType(b) === 'mobile' ? 1 : 0;
      if (mA !== mB) return mB - mA;
      return (b.score || 0) - (a.score || 0);
    });

    for (const lead of sorted) {
      if ((lead.score || 0) < minScore) continue;
      const key = getLeadKey(lead.edital_id, lead.osc?.cnpj);
      if (crmState[key]?.status === 'archived') continue;
      if (!hasAnyPhone(lead)) continue;
      if (onlyMobile && getPhoneType(lead) !== 'mobile') continue;
      if (autoQueue.some(item => item.key === key)) continue;
      addLeadToAutoQueue(lead);
    }
    activeTab = 'automation';
  }

  function removeQueueItem(key: string) {
    autoQueue = autoQueue.filter(i => i.key !== key);
    saveQueue();
  }

  function clearSentFromQueue() {
    autoQueue = autoQueue.filter(i => i.status !== 'sent');
    saveQueue();
  }

  function escapeCsvCell(raw: unknown): string {
    let str = String(raw ?? '').replace(/\r?\n/g, ' ');
    if (/^[=+\-@\t\r]/.test(str)) {
      str = `'${str}`;
    }
    return `"${str.replace(/"/g, '""')}"`;
  }

  function exportExperimentCsv() {
    const headers = [
      'CNPJ',
      'ONG',
      'UF',
      'Municipio',
      'Edital_ID',
      'Score',
      'Telefone',
      'Tipo_Telefone',
      'Modo_Mensagem',
      'Status_Envio',
      'Horario_Envio',
      'Status_CRM',
      'Intencao_Resposta_IA'
    ];
    const rows = autoQueue.map(item => {
      const crmSt = crmState[item.key]?.status || 'pending';
      return [
        escapeCsvCell(item.lead?.osc?.cnpj || ''),
        escapeCsvCell(item.lead?.osc?.nome || ''),
        escapeCsvCell(item.lead?.osc?.uf || ''),
        escapeCsvCell(item.lead?.osc?.municipio || ''),
        escapeCsvCell(item.lead?.edital_id || ''),
        escapeCsvCell(item.lead?.score || 0),
        escapeCsvCell(item.phone),
        escapeCsvCell(item.phoneType),
        escapeCsvCell(item.useTwoStepOpener ? 'Anti-Ban 2 Linhas' : 'Pitch Completo'),
        escapeCsvCell(item.status),
        escapeCsvCell(item.sentAt || ''),
        escapeCsvCell(crmSt),
        escapeCsvCell(item.replyIntent || '')
      ].join(',');
    });
    const csvContent = '\uFEFF' + [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `experimento_whatsapp_triade_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function processNextInQueue() {
    if (!queueRunning) return;
    updateBrasiliaClock();

    if (!isCurrentlyBusinessHours && !forceSendOutsideBusinessHours) {
      autoQueue = autoQueue.map(i => (i.status === 'queued' ? { ...i, status: 'waiting_hours' } : i));
      saveQueue();
      queueTimer = setTimeout(processNextInQueue, 60000);
      return;
    }

    const nextIdx = autoQueue.findIndex(i => i.status === 'queued' || i.status === 'waiting_hours');
    if (nextIdx === -1) {
      queueRunning = false;
      return;
    }

    autoQueue[nextIdx].status = 'sending';
    autoQueue = [...autoQueue];

    const item = autoQueue[nextIdx];
    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: item.phone,
          message: item.message,
          lead: item.lead,
          useTwoStepOpener: item.useTwoStepOpener,
          enforceBusinessHours: !forceSendOutsideBusinessHours,
          forceSendOutsideHours: forceSendOutsideBusinessHours
        })
      });

      const data = await res.json();
      if (res.ok && data.ok) {
        autoQueue[nextIdx].status = 'sent';
        autoQueue[nextIdx].sentAt = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        setLeadStatus(item.lead.edital_id, item.lead.osc.cnpj, 'contacted');
      } else {
        autoQueue[nextIdx].status = data.queuedForBusinessHours ? 'waiting_hours' : 'error';
        autoQueue[nextIdx].error = data.error || 'Falha no envio';
      }
    } catch (e: any) {
      autoQueue[nextIdx].status = 'error';
      autoQueue[nextIdx].error = e.message || 'Erro de rede';
    }

    autoQueue = [...autoQueue];
    saveQueue();

    if (queueRunning) {
      const delayMs = gatewayStatus.configured ? 180000 + Math.floor(Math.random() * 120000) : 1500;
      queueTimer = setTimeout(processNextInQueue, delayMs);
    }
  }

  function toggleQueueRunner() {
    queueRunning = !queueRunning;
    if (queueRunning) {
      processNextInQueue();
    } else if (queueTimer) {
      clearTimeout(queueTimer);
    }
  }

  // --- AI SDR Simulator / Webhook Tester ---
  async function simulateIncomingOngReply(presetText?: string) {
    const textToSend = (presetText ?? sdrIncomingInput).trim();
    if (!textToSend) return;

    const selectedLead =
      activeLeads.find(l => getLeadKey(l.edital_id, l.osc?.cnpj) === sdrSelectedLeadKey) || activeLeads[0] || null;

    const nowStr = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    sdrConversation = [
      ...sdrConversation,
      { role: 'ong', text: textToSend, timestamp: nowStr }
    ];
    sdrIncomingInput = '';
    sdrLoading = true;

    try {
      const res = await fetch('/api/whatsapp/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          simulator: true,
          incomingText: textToSend,
          lead: selectedLead,
          history: sdrConversation.map(m => ({ role: m.role, text: m.text }))
        })
      });

      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Falha ao analisar resposta com IA SDR.');
      }

      const sdr = data.sdrResult;
      if (selectedLead && sdr.crm_status) {
        setLeadStatus(selectedLead.edital_id, selectedLead.osc.cnpj, sdr.crm_status);
        const qIdx = autoQueue.findIndex(q => q.key === getLeadKey(selectedLead.edital_id, selectedLead.osc.cnpj));
        if (qIdx !== -1) {
          autoQueue[qIdx].replyIntent = sdr.intent_label || sdr.intent;
          autoQueue[qIdx].replyText = textToSend;
          autoQueue = [...autoQueue];
          saveQueue();
        }
      }

      sdrConversation = [
        ...sdrConversation,
        {
          role: 'ai',
          text: sdr.reply_message,
          meta: sdr,
          timestamp: new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
        }
      ];
    } catch (e: any) {
      sdrConversation = [
        ...sdrConversation,
        {
          role: 'ai',
          text: `⚠️ Erro na análise: ${e.message}`,
          timestamp: nowStr
        }
      ];
    } finally {
      sdrLoading = false;
    }
  }

  function sortAndFilterLeads(leadList: any[]): any[] {
    let list = [...leadList];
    if (onlyWhatsApp) {
      list = list.filter(lead => hasAnyPhone(lead));
    }
    if (onlyStarred) {
      list = list.filter(lead => crmState[getLeadKey(lead.edital_id, lead.osc?.cnpj)]?.status === 'negotiating');
    }
    if (hideContactedOrArchived) {
      list = list.filter(lead => {
        const st = crmState[getLeadKey(lead.edital_id, lead.osc?.cnpj)]?.status;
        return st !== 'contacted' && st !== 'archived';
      });
    } else {
      list = list.filter(lead => crmState[getLeadKey(lead.edital_id, lead.osc?.cnpj)]?.status !== 'archived');
    }

    return list.sort((a, b) => (b.score || 0) - (a.score || 0));
  }

  async function performManualSearch() {
    if ((editalSource === 'banco' && !manualSearchEditalId) || (editalSource === 'link' && !manualSearchPdfUrl)) return;

    manualSearchLoading = true;
    manualSearchResults = [];
    manualEvaluationProgress = 'Iniciando busca inteligente de OSCs...';

    try {
      let parsedEdital = null;

      if (editalSource === 'link') {
        manualEvaluationProgress = 'Baixando e analisando PDF do Edital...';
        const parseRes = await fetch('/api/outbound/parse-edital', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pdfUrl: manualSearchPdfUrl })
        });

        const parseData = await parseRes.json().catch(() => ({}));
        if (!parseRes.ok) {
          throw new Error(parseData.error || 'Erro ao analisar o PDF do Edital. Verifique o link e tente novamente.');
        }
        parsedEdital = parseData;
        manualEvaluationProgress = `Edital extraído: "${parsedEdital.titulo}". Buscando OSCs compatíveis...`;
      } else {
        manualEvaluationProgress = 'Buscando OSCs compatíveis no banco de dados e IPEA...';
      }

      const discoverRes = await fetch('/api/outbound/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          editalId: editalSource === 'banco' ? manualSearchEditalId : undefined,
          edital: parsedEdital,
          customKeywords: manualSearchKeywords.trim() || undefined,
          targetUf: manualTargetUf || undefined,
          targetMunicipio: manualTargetMunicipio.trim() || undefined
        })
      });

      const discoverData = await discoverRes.json().catch(() => ({}));
      if (!discoverRes.ok) {
        throw new Error(discoverData.error || 'Erro na fase de descoberta de OSCs.');
      }

      const { topOscs, edital } = discoverData;

      if (!topOscs || topOscs.length === 0) {
        manualEvaluationProgress = 'Nenhuma OSC compatível encontrada para os critérios informados.';
        manualSearchResults = [];
        return;
      }

      manualSearchResults = topOscs.map((osc: any) => ({
        osc,
        loading: true,
        evaluated: false
      }));

      for (let i = 0; i < topOscs.length; i++) {
        manualEvaluationProgress = `Avaliando OSC ${i + 1} de ${topOscs.length}: ${topOscs[i].nome}...`;

        try {
          const evalRes = await fetch('/api/outbound/evaluate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ edital, osc: topOscs[i] })
          });

          if (evalRes.ok) {
            const matchResult = await evalRes.json();
            manualSearchResults[i] = {
              ...matchResult,
              edital_valor: edital.valor_maximo_ou_global_reais,
              edital_prazo: edital.prazo_de_inscricao,
              loading: false,
              evaluated: true
            };
          } else {
            manualSearchResults[i].loading = false;
            manualSearchResults[i].error = 'Erro na avaliação da OSC';
          }
        } catch (e: any) {
          manualSearchResults[i].loading = false;
          manualSearchResults[i].error = e.message || 'Erro na requisição de avaliação';
        }

        manualSearchResults = [...manualSearchResults];
      }

      manualEvaluationProgress = `Busca concluída! ${manualSearchResults.filter(r => r.evaluated).length} OSCs avaliadas.`;
    } catch (e: any) {
      alert(e.message || 'Ocorreu um erro durante a busca manual.');
      manualEvaluationProgress = `Erro na busca: ${e.message}`;
    } finally {
      manualSearchLoading = false;
    }
  }
</script>

<div class="flex h-full font-sans overflow-hidden">
  <!-- Left Pane: Editais List / Manual Search Form / Automation Summary -->
  <div class="w-1/3 bg-white border-r border-gray-200 flex flex-col h-full">
    <div class="p-5 border-b border-gray-200">
      <div class="flex items-center justify-between">
        <h1 class="text-xl font-bold text-gray-900">Radar de Prospecção</h1>
        <span class="text-xs font-medium px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700">
          {filteredBancoEditais.length} editais ativos
        </span>
      </div>

      <!-- Clean 3 Tabs -->
      <div class="flex space-x-4 mt-4 border-b border-gray-200 text-sm">
        <button
          class="pb-2 font-medium {activeTab === 'daily' ? 'text-indigo-600 border-b-2 border-indigo-600' : 'text-gray-500 hover:text-gray-700'}"
          onclick={() => { activeTab = 'daily'; }}
        >
          Pipeline Diário
        </button>
        <button
          class="pb-2 font-medium {activeTab === 'manual' ? 'text-indigo-600 border-b-2 border-indigo-600' : 'text-gray-500 hover:text-gray-700'}"
          onclick={() => { activeTab = 'manual'; }}
        >
          Busca Manual ({filteredBancoEditais.length})
        </button>
        <button
          class="pb-2 font-semibold flex items-center gap-1 {activeTab === 'automation' ? 'text-green-700 border-b-2 border-green-600' : 'text-gray-500 hover:text-gray-700'}"
          onclick={() => { activeTab = 'automation'; }}
        >
          🤖 Automação WA
          {#if autoQueue.filter(i => i.status !== 'sent').length > 0}
            <span class="px-1.5 py-0.5 text-[10px] rounded-full bg-green-100 text-green-800 font-bold">
              {autoQueue.filter(i => i.status !== 'sent').length}
            </span>
          {/if}
        </button>
      </div>
    </div>

    <div class="flex-1 overflow-y-auto">
      {#if activeTab === 'daily'}
        {#each groupedEditaisList as [id, data]}
          {@const badge = formatPrazoBadge(data.prazo, data.dias_restantes)}
          <button
            class="w-full text-left p-4 border-b border-gray-100 hover:bg-indigo-50 transition-colors {selectedEditalId === id ? 'bg-indigo-50 border-l-4 border-indigo-600' : 'border-l-4 border-transparent'}"
            onclick={() => { selectedEditalId = id; openDossierKey = null; }}
          >
            <div class="flex justify-between items-start gap-2">
              <h3 class="font-semibold text-sm text-gray-900 line-clamp-2">{data.titulo}</h3>
              <span class="shrink-0 inline-flex items-center justify-center px-2 py-0.5 rounded-full text-xs font-medium bg-indigo-100 text-indigo-800">
                {data.leads.length} leads
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-2 mt-2">
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-green-50 text-green-700 border border-green-200">
                💰 {formatCurrency(data.valor)}
              </span>
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border {badge.color}">
                {badge.label}
              </span>
              {#if data.ufs?.length > 0}
                <span class="text-xs text-gray-500 font-medium">📍 {data.ufs.join(', ')}</span>
              {/if}
            </div>
          </button>
        {/each}
      {:else if activeTab === 'manual'}
        <!-- Manual Search Form -->
        <div class="p-5 space-y-4">
          <div class="flex space-x-4 mb-2">
            <label class="inline-flex items-center cursor-pointer">
              <input type="radio" bind:group={editalSource} value="banco" class="form-radio text-indigo-600 h-4 w-4" />
              <span class="ml-2 text-sm font-medium text-gray-700">Banco de Editais ({filteredBancoEditais.length})</span>
            </label>
            <label class="inline-flex items-center cursor-pointer">
              <input type="radio" bind:group={editalSource} value="link" class="form-radio text-indigo-600 h-4 w-4" />
              <span class="ml-2 text-sm font-medium text-gray-700">Link de PDF Externo</span>
            </label>
          </div>

          {#if editalSource === 'banco'}
            <div class="space-y-3 bg-gray-50 p-3 rounded-lg border border-gray-200">
              <div class="flex items-center justify-between text-xs">
                <span class="font-semibold text-gray-700">Filtrar Editais do Banco:</span>
                <select bind:value={bancoMinDays} class="border border-gray-300 rounded px-2 py-1 text-xs bg-white">
                  <option value={0}>Qualquer prazo aberto</option>
                  <option value={15}>Mínimo 15 dias restantes</option>
                  <option value={21}>Mínimo 21 dias restantes (Padrão)</option>
                  <option value={30}>Mínimo 30 dias restantes</option>
                </select>
              </div>

              <input
                type="text"
                bind:value={bancoSearchFilter}
                placeholder="🔍 Buscar edital por tema, nome ou UF (ex: cultura, RS, criança)..."
                class="block w-full px-3 py-1.5 text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-indigo-500 focus:border-indigo-500"
              />

              <div>
                <label class="block text-xs font-semibold text-gray-700 mb-1">
                  Selecione o Edital ({filteredBancoEditais.length} disponíveis):
                </label>
                <select
                  bind:value={manualSearchEditalId}
                  class="block w-full pl-2 pr-8 py-2 text-sm border-gray-300 focus:outline-none focus:ring-indigo-500 focus:border-indigo-500 rounded-md border bg-white"
                >
                  <option value="" disabled>Escolha um edital aberto...</option>
                  {#each filteredBancoEditais as item}
                    <option value={item.id}>
                      [{item.source_portal && item.source_portal !== 'Prosas' ? `${item.source_portal} | ` : ''}{formatCurrency(item.valor)} | {item.dias_restantes !== null ? `Faltam ${item.dias_restantes}d` : 'Contínuo'}{item.estados_permitidos?.length ? ` | ${item.estados_permitidos.join(',')}` : ' | BR'}] {item.titulo}
                    </option>
                  {/each}
                </select>
              </div>

              {#if selectedBancoEditalObj}
                {@const selBadge = formatPrazoBadge(selectedBancoEditalObj.prazo, selectedBancoEditalObj.dias_restantes)}
                <div class="p-2.5 bg-white rounded border border-indigo-100 text-xs space-y-1.5">
                  <div class="flex flex-wrap gap-1.5">
                    {#if selectedBancoEditalObj.source_portal && selectedBancoEditalObj.source_portal !== 'Prosas'}
                      <span class="px-2 py-0.5 rounded font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
                        🌐 {selectedBancoEditalObj.source_portal}
                      </span>
                    {/if}
                    <span class="px-2 py-0.5 rounded font-bold bg-green-50 text-green-700 border border-green-200">
                      💰 {formatCurrency(selectedBancoEditalObj.valor)}
                    </span>
                    <span class="px-2 py-0.5 rounded font-medium border {selBadge.color}">
                      {selBadge.label}
                    </span>
                    {#if selectedBancoEditalObj.url}
                      <a href={selectedBancoEditalObj.url} target="_blank" rel="noopener noreferrer" class="text-indigo-600 hover:underline font-medium ml-auto">
                        📄 Abrir Edital ↗
                      </a>
                    {/if}
                  </div>
                  <p class="text-gray-600 line-clamp-3">{selectedBancoEditalObj.resumo_objetivo}</p>
                  <div class="pt-1.5 border-t border-indigo-100 flex flex-wrap items-center justify-between gap-2">
                    <span class="text-[11px] text-indigo-700 font-medium">Playbook A • Disparo WhatsApp (Blind Sniper)</span>
                    <a
                      href={`/disparo?playbook=sniper&editalId=${encodeURIComponent(selectedBancoEditalObj.id)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs shadow-sm transition-colors"
                      title="Abrir este edital em nova aba na Central de Disparo (1 edital por aba)"
                    >
                      🚀 Abrir na Central de Disparo ↗
                    </a>
                  </div>
                </div>
              {/if}
            </div>
          {:else}
            <div>
              <label class="block text-sm font-medium text-gray-700">Link do PDF do Edital (ou Google Drive)</label>
              <input
                type="url"
                bind:value={manualSearchPdfUrl}
                placeholder="https://exemplo.com/edital.pdf"
                class="mt-1 block w-full px-3 py-2 border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-indigo-500 focus:border-indigo-500 sm:text-sm"
              />
            </div>
          {/if}

          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="block text-xs font-semibold text-gray-700">Estado Alvo (UF)</label>
              <select
                bind:value={manualTargetUf}
                class="mt-1 block w-full px-2 py-2 text-sm border border-gray-300 rounded-md bg-white"
              >
                <option value="">Automático (Do Edital)</option>
                {#each BRAZIL_UFS as uf}
                  <option value={uf}>{uf}</option>
                {/each}
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-gray-700">Município (Opcional)</label>
              <input
                type="text"
                bind:value={manualTargetMunicipio}
                placeholder="Ex: Recife, Joinville..."
                class="mt-1 block w-full px-3 py-2 text-sm border border-gray-300 rounded-md"
              />
            </div>
          </div>

          <div>
            <label class="block text-xs font-semibold text-gray-700">Palavras-chave Extras (Opcional)</label>
            <input
              type="text"
              bind:value={manualSearchKeywords}
              placeholder="Ex: mulheres, reciclagem, idosos, musical..."
              class="mt-1 block w-full px-3 py-2 text-sm border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-indigo-500 focus:border-indigo-500 sm:text-sm"
            />
          </div>

          <button
            onclick={performManualSearch}
            disabled={manualSearchLoading || (editalSource === 'banco' ? !manualSearchEditalId : !manualSearchPdfUrl)}
            class="w-full flex justify-center py-2.5 px-4 border border-transparent rounded-md shadow-sm text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-indigo-500 disabled:bg-indigo-300"
          >
            {manualSearchLoading ? 'Buscando e Avaliando OSCs...' : '🚀 Prospectar OSCs para este Edital'}
          </button>

          {#if manualSearchLoading || manualEvaluationProgress}
            <div class="mt-3 p-3 bg-blue-50 text-blue-800 text-xs rounded-md border border-blue-200 font-medium">
              {manualEvaluationProgress}
            </div>
          {/if}
        </div>
      {:else}
        <!-- Left Pane for Automation Tab -->
        <div class="p-4 space-y-4">
          <div class="p-3.5 rounded-xl border {isCurrentlyBusinessHours ? 'bg-green-50 border-green-200' : 'bg-amber-50 border-amber-200'} space-y-1.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-bold uppercase tracking-wider {isCurrentlyBusinessHours ? 'text-green-800' : 'text-amber-800'}">
                {isCurrentlyBusinessHours ? '🟢 Horário Comercial Ativo' : '🌙 Aguardando 09h00 BRT'}
              </span>
              <span class="text-xs font-semibold text-gray-700">{brtClockText}</span>
            </div>
            <p class="text-[11px] text-gray-600">
              Disparo cadenciado: <strong>Seg–Sex, 09:00 às 17:30 BRT</strong> com intervalo humano (3–5 min).
            </p>
          </div>

          <!-- Server-side Gateway Status (credentials managed safely via server env vars) -->
          <div class="p-3.5 rounded-xl bg-gray-50 border border-gray-200 space-y-2.5 text-xs">
            <div class="flex items-center justify-between">
              <span class="font-bold text-gray-800">🔌 Gateway WhatsApp (Servidor):</span>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold {gatewayStatus.configured ? 'bg-green-100 text-green-800' : 'bg-blue-100 text-blue-800'}">
                {gatewayStatus.configured ? `Ativo (${gatewayStatus.provider})` : 'Modo Simulação'}
              </span>
            </div>

            <div>
              <label class="block text-[11px] font-medium text-gray-600">Modo do Botão Manual:</label>
              <select bind:value={whatsappMode} onchange={() => setWhatsAppMode(whatsappMode)} class="mt-0.5 w-full px-2 py-1.5 text-xs border border-gray-300 rounded bg-white">
                <option value="web">🌐 WhatsApp Web</option>
                <option value="app">⚡ App Desktop</option>
                <option value="api">🚀 API Oficial (Servidor)</option>
              </select>
            </div>
            <p class="text-[11px] text-gray-500">
              Credenciais da Meta Cloud API são gerenciadas exclusivamente no servidor (Vercel Env) para segurança LGPD.
            </p>
          </div>

          <div class="space-y-2">
            <label class="flex items-start gap-2 p-2.5 rounded-lg bg-indigo-50 border border-indigo-200 cursor-pointer text-xs">
              <input type="checkbox" bind:checked={useTwoStepAntiBan} class="mt-0.5 rounded border-indigo-300 text-indigo-600" />
              <div>
                <span class="font-bold text-indigo-900">🛡️ Abertura Anti-Ban (2 linhas s/ link)</span>
                <p class="text-[11px] text-indigo-700">
                  Pergunta primeiro se pode enviar o resumo. Protege o número da Angela e aumenta a taxa de resposta.
                </p>
              </div>
            </label>

            <label class="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-gray-50 border border-gray-200 cursor-pointer text-xs">
              <input type="checkbox" bind:checked={forceSendOutsideBusinessHours} class="rounded border-gray-300 text-indigo-600" />
              <span class="font-medium text-gray-700">Permitir disparo fora das 09h–17h30 (Teste)</span>
            </label>
          </div>

          <div class="space-y-2 pt-1 border-t border-gray-200">
            <button
              type="button"
              onclick={() => enqueueAllLeadsForExperiment(0, false)}
              class="w-full py-2 px-3 rounded-lg shadow-sm text-xs font-bold text-white bg-purple-600 hover:bg-purple-700 transition-colors"
            >
              🧪 Enfileirar TODOS os Leads ({totalLeadsWithPhone} ONGs)
            </button>

            <button
              type="button"
              onclick={toggleQueueRunner}
              disabled={autoQueue.filter(i => i.status !== 'sent').length === 0}
              class="w-full py-2.5 px-4 rounded-lg shadow-sm text-xs font-bold text-white transition-colors {queueRunning ? 'bg-amber-600 hover:bg-amber-700' : 'bg-green-600 hover:bg-green-700 disabled:bg-gray-300'}"
            >
              {queueRunning ? '⏸️ Pausar Disparo Automático' : '▶️ Iniciar Disparo Automático'}
            </button>
          </div>
        </div>
      {/if}
    </div>
  </div>

  <!-- Right Pane: Clean Leads Feed / Manual Results / Automation Console -->
  <div class="w-2/3 flex flex-col h-full bg-gray-100">
    {#if activeTab === 'daily'}
      {#if selectedEditalId && groupedLeads[selectedEditalId]}
        {@const currentGroup = groupedLeads[selectedEditalId]}
        {@const headerBadge = formatPrazoBadge(currentGroup.prazo, currentGroup.dias_restantes)}
        <div class="p-5 bg-white border-b border-gray-200 shadow-sm z-10 shrink-0 flex flex-wrap justify-between items-center gap-4">
          <div>
            <h2 class="text-lg font-bold text-gray-900">
              <span class="text-indigo-600">{currentGroup.titulo}</span>
            </h2>
            <div class="flex flex-wrap items-center gap-2 mt-1.5">
              <span class="inline-flex items-center px-2.5 py-0.5 rounded text-xs font-bold bg-green-50 text-green-700 border border-green-200">
                💰 Valor: {formatCurrency(currentGroup.valor)}
              </span>
              <span class="inline-flex items-center px-2.5 py-0.5 rounded text-xs font-semibold border {headerBadge.color}">
                {headerBadge.label}
              </span>
            </div>
          </div>

          <!-- Simple, clean filter bar -->
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <label class="inline-flex items-center cursor-pointer select-none bg-gray-50 px-3 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-100">
              <input type="checkbox" bind:checked={onlyWhatsApp} class="rounded border-gray-300 text-indigo-600 mr-1.5" />
              <span class="font-semibold text-gray-700">📱 Com Telefone</span>
            </label>

            <label class="inline-flex items-center cursor-pointer select-none bg-gray-50 px-3 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-100">
              <input type="checkbox" bind:checked={hideContactedOrArchived} class="rounded border-gray-300 text-indigo-600 mr-1.5" />
              <span class="font-semibold text-gray-700">🙈 Ocultar Contatados</span>
            </label>

            <label class="inline-flex items-center cursor-pointer select-none bg-amber-50 px-3 py-1.5 rounded-lg border border-amber-200 hover:bg-amber-100">
              <input type="checkbox" bind:checked={onlyStarred} class="rounded border-amber-300 text-amber-600 mr-1.5" />
              <span class="font-semibold text-amber-800">⭐ Favoritos</span>
            </label>
          </div>
        </div>

        <div class="flex-1 overflow-y-auto p-6 space-y-6">
          {#each sortAndFilterLeads(currentGroup.leads) as lead, index}
            {@const leadKey = getLeadKey(lead.edital_id, lead.osc.cnpj)}
            {@const crmInfo = crmState[leadKey]}
            {@const activeMode = messageModeByCard[leadKey] || 'initial'}
            {@const activeMsgText = getActiveMessage(lead, activeMode, customMessagesByCardMode)}
            {@const phoneKind = getPhoneType(lead)}

            <div class="bg-white rounded-xl shadow-sm border {crmInfo?.status === 'negotiating' ? 'border-amber-400 ring-2 ring-amber-100' : crmInfo?.status === 'contacted' ? 'border-green-200 opacity-85' : 'border-gray-200'} overflow-hidden transition-all">
              <div class="p-5 border-b border-gray-100 flex justify-between items-start gap-4">
                <div>
                  <div class="flex items-center gap-2 flex-wrap">
                    <h3 class="text-lg font-bold text-gray-900">{lead.osc.nome}</h3>
                    {#if crmInfo?.status === 'contacted'}
                      <span class="px-2 py-0.5 rounded-full text-xs font-semibold bg-green-100 text-green-800">
                        ✓ Contatado em {crmInfo.updatedAt}
                      </span>
                    {:else if crmInfo?.status === 'negotiating'}
                      <span class="px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">
                        ⭐ Favorito
                      </span>
                    {/if}
                  </div>
                  <p class="text-sm text-gray-500 mt-1">📍 {lead.osc.municipio}, {lead.osc.uf} • CNPJ: {lead.osc.cnpj} • Fundada em {lead.osc.ano_fundacao || 'N/A'}</p>

                  <div class="flex flex-wrap items-center gap-2 mt-2.5">
                    <a
                      href="/?cnpj={lead.osc.cnpj}"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="inline-flex items-center px-2.5 py-1 rounded text-xs font-semibold bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border border-indigo-200"
                    >
                      🔍 Ver Todos os Editais p/ esta ONG ↗
                    </a>
                    <a
                      href="https://www.google.com/search?q={encodeURIComponent(`${lead.osc.nome} ${lead.osc.municipio} instagram`)}"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="inline-flex items-center px-2.5 py-1 rounded text-xs font-medium bg-pink-50 text-pink-700 hover:bg-pink-100 border border-pink-200"
                    >
                      📸 Buscar Web / Instagram ↗
                    </a>
                  </div>
                </div>

                <div class="flex flex-col items-end space-y-2 shrink-0">
                  <span class="inline-flex items-center px-3 py-1 rounded-full text-sm font-bold {getScoreColor(lead.score)}">
                    Match: {lead.score}%
                  </span>
                  {#if phoneKind === 'mobile'}
                    <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-green-100 text-green-800 border border-green-200">
                      📱 Celular WhatsApp
                    </span>
                  {:else if phoneKind === 'landline'}
                    <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-50 text-blue-700 border border-blue-200">
                      ☎️ Telefone Fixo
                    </span>
                  {:else}
                    <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-gray-100 text-gray-500 border border-gray-200">
                      ⚠️ Sem Telefone
                    </span>
                  {/if}
                </div>
              </div>

              <div class="p-5 space-y-4">
                <div>
                  <h4 class="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Por que é um bom match?</h4>
                  <p class="text-gray-700 text-sm">{lead.motivo_match}</p>
                </div>

                <div class="bg-gray-50 p-3 rounded-lg border border-gray-100 grid grid-cols-2 gap-4 text-sm">
                  <div>
                    {#if lead.contatos_encontrados?.whatsapp}
                      <span class="text-green-700 font-medium">📱 Telefone: {lead.contatos_encontrados.whatsapp}</span>
                    {:else if lead.osc?.official_contacts?.ddd_telefone_1}
                      <span class="text-gray-700">📱 Telefone: {lead.osc.official_contacts.ddd_telefone_1}</span>
                    {:else}
                      <span class="text-gray-400">📱 Telefone: Não disponível</span>
                    {/if}
                  </div>
                  <div>
                    {#if lead.contatos_encontrados?.email && lead.contatos_encontrados.email !== 'N/A'}
                      <span class="text-blue-700">📧 {lead.contatos_encontrados.email}</span>
                    {:else if lead.osc?.official_contacts?.email}
                      <span class="text-gray-700">📧 {lead.osc.official_contacts.email}</span>
                    {:else}
                      <span class="text-gray-400">📧 Email: Não disponível</span>
                    {/if}
                  </div>
                </div>

                <!-- Clean Message Mode Switcher -->
                <div>
                  <div class="flex items-center justify-between mb-2">
                    <h4 class="text-xs font-semibold text-gray-500 uppercase tracking-wider">Mensagem WhatsApp</h4>
                    <div class="flex space-x-1">
                      {#each [
                        { id: 'initial', label: '💬 Mensagem Completa' },
                        { id: 'opener', label: '🛡️ Saudação Curta (2 linhas)' },
                        { id: 'followup', label: '⏰ Follow-up' }
                      ] as m}
                        <button
                          class="px-2.5 py-1 rounded text-xs font-medium transition-colors {activeMode === m.id ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}"
                          onclick={() => { messageModeByCard = { ...messageModeByCard, [leadKey]: m.id as any }; }}
                        >
                          {m.label}
                        </button>
                      {/each}
                    </div>
                  </div>
                  {#key `${leadKey}_${activeMode}`}
                    <textarea
                      class="w-full text-sm text-gray-700 p-3 border border-gray-300 rounded-md focus:ring-indigo-500 focus:border-indigo-500 shadow-sm"
                      rows="3"
                      value={activeMsgText}
                      oninput={(e) => {
                        const val = (e.target as HTMLTextAreaElement).value;
                        customMessagesByCardMode = { ...customMessagesByCardMode, [`${leadKey}_${activeMode}`]: val };
                        if (activeMode === 'initial') lead.whatsapp_message = val;
                      }}
                    ></textarea>
                  {/key}
                </div>

                <!-- Clean Action Bar -->
                <div class="flex flex-wrap justify-between items-center gap-3 pt-2 border-t border-gray-100">
                  <div class="flex items-center space-x-2">
                    <button
                      class="text-xs font-semibold text-indigo-600 hover:text-indigo-800"
                      onclick={() => toggleDossier(leadKey)}
                    >
                      {openDossierKey === leadKey ? '▲ Ocultar Dossiê' : '▼ Ver Dossiê'}
                    </button>
                    <span class="text-gray-300">|</span>
                    <button
                      class="px-2.5 py-1 rounded text-xs font-medium {crmInfo?.status === 'negotiating' ? 'bg-amber-200 text-amber-900' : 'bg-gray-100 text-gray-600 hover:bg-amber-50'}"
                      onclick={() => setLeadStatus(lead.edital_id, lead.osc.cnpj, crmInfo?.status === 'negotiating' ? 'pending' : 'negotiating')}
                    >
                      ⭐ {crmInfo?.status === 'negotiating' ? 'Favorito' : 'Favoritar'}
                    </button>
                    <button
                      class="px-2 py-1 rounded text-xs font-medium bg-gray-100 text-gray-500 hover:bg-red-50 hover:text-red-600"
                      onclick={() => setLeadStatus(lead.edital_id, lead.osc.cnpj, 'archived')}
                      title="Arquivar este lead"
                    >
                      🗑️
                    </button>
                  </div>

                  <div class="flex items-center gap-2">
                    {#if lead.edital_url}
                      <a
                        href={lead.edital_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="inline-flex items-center px-3 py-2 border border-gray-300 shadow-sm text-xs font-semibold rounded-md text-gray-700 bg-white hover:bg-gray-50"
                      >
                        📄 Ver Edital
                      </a>
                    {/if}
                    <button
                      type="button"
                      onclick={() => copyMessageOnly(lead, activeMsgText)}
                      class="inline-flex items-center px-3 py-2 border border-gray-300 shadow-sm text-xs font-semibold rounded-md text-gray-700 bg-white hover:bg-gray-50"
                    >
                      {copiedFeedbackKey === leadKey ? '✓ Copiado!' : '📋 Copiar'}
                    </button>
                    {#if getWhatsAppLink(lead, activeMsgText)}
                      <a
                        href={getWhatsAppLink(lead, activeMsgText)}
                        target="whatsapp_triade"
                        onclick={(e) => openWhatsAppSmart(e, lead, activeMsgText, true)}
                        class="inline-flex items-center px-4 py-2 border border-transparent shadow-sm text-xs font-semibold rounded-md text-white bg-green-600 hover:bg-green-700"
                      >
                        {#if directSendFeedbackKey === leadKey}
                          ✓ Enviado!
                        {:else}
                          <span class="mr-1.5">💬</span> Enviar WhatsApp
                        {/if}
                      </a>
                    {:else}
                      <button
                        disabled
                        class="inline-flex items-center px-3 py-2 border border-gray-200 text-xs font-medium rounded-md text-gray-400 bg-gray-100 cursor-not-allowed"
                      >
                        Sem Telefone
                      </button>
                    {/if}
                  </div>
                </div>

                {#if openDossierKey === leadKey}
                  <div class="mt-3 p-4 bg-gray-50 rounded-lg border border-gray-200">
                    <div class="prose prose-sm max-w-none text-gray-700">
                      {@html DOMPurify.sanitize(marked.parse(lead.dossieText || '*Dossiê não disponível*') as string)}
                    </div>
                  </div>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {:else}
        <div class="flex-1 flex items-center justify-center text-gray-500">
          Selecione um edital à esquerda.
        </div>
      {/if}
    {:else if activeTab === 'manual'}
      <!-- Manual Search Results -->
      <div class="p-5 bg-white border-b border-gray-200 shadow-sm z-10 shrink-0 flex flex-wrap justify-between items-center gap-3">
        <h2 class="text-lg font-bold text-gray-800">Resultados da Busca Manual</h2>
        <label class="inline-flex items-center cursor-pointer select-none bg-gray-50 px-3 py-1.5 rounded-lg border border-gray-200 text-xs">
          <input type="checkbox" bind:checked={onlyWhatsApp} class="rounded border-gray-300 text-indigo-600 mr-1.5" />
          <span class="font-semibold text-gray-700">📱 Apenas com Telefone</span>
        </label>
      </div>
      <div class="flex-1 overflow-y-auto p-6 space-y-6">
        {#if manualSearchResults.length === 0 && !manualSearchLoading}
          <div class="flex flex-col items-center justify-center text-gray-500 h-full space-y-2">
            <p class="font-medium">Escolha qualquer um dos {filteredBancoEditais.length} editais abertos à esquerda (ou cole o link de um PDF) e clique em Prospectar.</p>
          </div>
        {:else}
          {#each manualSearchResults as lead, index}
            {@const manualKey = `manual_${getLeadKey(lead.edital_id || 'pdf', lead.osc?.cnpj || String(index))}`}
            {#if lead.loading}
              <div class="bg-white rounded-xl shadow-sm border border-gray-200 p-6 animate-pulse flex justify-between items-center">
                <div>
                  <div class="h-4 bg-gray-200 rounded w-48 mb-2"></div>
                  <div class="h-3 bg-gray-200 rounded w-32"></div>
                </div>
                <div class="h-6 w-24 bg-indigo-100 rounded-full"></div>
              </div>
            {:else if lead.error}
              <div class="bg-red-50 rounded-xl shadow-sm border border-red-200 p-6 text-red-700">
                <h3 class="font-bold">{lead.osc?.nome || 'OSC'}</h3>
                <p class="text-sm mt-1">{lead.error}</p>
              </div>
            {:else if lead.evaluated && (!onlyWhatsApp || hasAnyPhone(lead))}
              <div class="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
                <div class="p-5 border-b border-gray-100 flex justify-between items-start">
                  <div>
                    <h3 class="text-lg font-bold text-gray-900">{lead.osc.nome}</h3>
                    <p class="text-sm text-gray-500 mt-1">📍 {lead.osc.municipio}, {lead.osc.uf} • CNPJ: {lead.osc.cnpj}</p>
                  </div>
                  <div class="flex flex-col items-end space-y-2">
                    <span class="inline-flex items-center px-3 py-1 rounded-full text-sm font-bold {getScoreColor(lead.score)}">
                      Match: {lead.score}%
                    </span>
                  </div>
                </div>
                <div class="p-5 space-y-4">
                  <div>
                    <h4 class="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Por que é um bom match?</h4>
                    <p class="text-gray-700 text-sm">{lead.motivo_match}</p>
                  </div>
                  <div>
                    <h4 class="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Mensagem Sugerida</h4>
                    <textarea
                      class="w-full text-sm text-gray-700 p-3 border border-gray-300 rounded-md focus:ring-indigo-500 focus:border-indigo-500 shadow-sm"
                      rows="3"
                      bind:value={lead.whatsapp_message}
                    ></textarea>
                  </div>
                  <div class="flex justify-between items-center pt-2">
                    <button
                      class="text-xs font-semibold text-indigo-600 hover:text-indigo-800"
                      onclick={() => toggleDossier(manualKey)}
                    >
                      {openDossierKey === manualKey ? '▲ Ocultar Dossiê' : '▼ Ver Dossiê'}
                    </button>
                    <div class="flex space-x-2">
                      {#if lead.edital_url}
                        <a
                          href={lead.edital_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="inline-flex items-center px-3 py-2 border border-gray-300 shadow-sm text-xs font-semibold rounded-md text-gray-700 bg-white hover:bg-gray-50"
                        >
                          📄 Ver Edital
                        </a>
                      {/if}
                      {#if getWhatsAppLink(lead, lead.whatsapp_message)}
                        <a
                          href={getWhatsAppLink(lead, lead.whatsapp_message)}
                          target="whatsapp_triade"
                          onclick={(e) => openWhatsAppSmart(e, lead, lead.whatsapp_message, false)}
                          class="inline-flex items-center px-4 py-2 border border-transparent shadow-sm text-xs font-semibold rounded-md text-white bg-green-600 hover:bg-green-700"
                        >
                          💬 Enviar WhatsApp
                        </a>
                      {/if}
                    </div>
                  </div>
                  {#if openDossierKey === manualKey}
                    <div class="mt-3 p-4 bg-gray-50 rounded-lg border border-gray-200">
                      <div class="prose prose-sm max-w-none text-gray-700">
                        {@html DOMPurify.sanitize(marked.parse(lead.dossieText || '*Dossiê não disponível*') as string)}
                      </div>
                    </div>
                  {/if}
                </div>
              </div>
            {/if}
          {/each}
        {/if}
      </div>
    {:else}
      <!-- Right Pane for Automation Tab: Analytics + Queue + AI SDR Simulator -->
      <div class="flex-1 overflow-y-auto p-6 space-y-6">
        <div class="bg-white rounded-xl shadow-sm border border-purple-200 p-4 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 class="text-sm font-bold text-purple-900">📊 Telemetria de Prospecção (Leads Ativos ≥ {minDaysFilter}d)</h3>
              <p class="text-xs text-gray-600">
                Acompanhe quantos e quais perfis de OSCs recebem e respondem às mensagens da Tríade.
              </p>
            </div>
            <button
              type="button"
              disabled={autoQueue.length === 0}
              onclick={exportExperimentCsv}
              class="px-3 py-1.5 rounded-lg text-xs font-bold bg-purple-600 text-white hover:bg-purple-700 disabled:bg-gray-300"
            >
              📥 Exportar CSV p/ Análise
            </button>
          </div>

          <div class="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-center">
            <div class="p-2.5 rounded-lg bg-gray-50 border border-gray-200">
              <div class="text-lg font-extrabold text-gray-900">{autoQueue.length}</div>
              <div class="text-[11px] text-gray-500 font-medium">Na Fila Total</div>
            </div>
            <div class="p-2.5 rounded-lg bg-green-50 border border-green-200">
              <div class="text-lg font-extrabold text-green-700">{autoQueue.filter(i => i.phoneType === 'mobile').length}</div>
              <div class="text-[11px] text-green-800 font-medium">📱 Celulares</div>
            </div>
            <div class="p-2.5 rounded-lg bg-blue-50 border border-blue-200">
              <div class="text-lg font-extrabold text-blue-700">{autoQueue.filter(i => i.phoneType === 'landline').length}</div>
              <div class="text-[11px] text-blue-800 font-medium">☎️ Fixos</div>
            </div>
            <div class="p-2.5 rounded-lg bg-indigo-50 border border-indigo-200">
              <div class="text-lg font-extrabold text-indigo-700">{sentQueueItems.length}</div>
              <div class="text-[11px] text-indigo-800 font-medium">✅ Já Enviados</div>
            </div>
            <div class="p-2.5 rounded-lg bg-amber-50 border border-amber-200">
              <div class="text-lg font-extrabold text-amber-700">
                {repliedQueueItems.length}
                {#if sentQueueItems.length > 0}
                  <span class="text-xs font-normal">({Math.round((repliedQueueItems.length / sentQueueItems.length) * 100)}%)</span>
                {/if}
              </div>
              <div class="text-[11px] text-amber-800 font-medium">💬 Respostas IA</div>
            </div>
          </div>
        </div>

        <!-- Business-Hours Queue -->
        <div class="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
          <div class="p-4 border-b border-gray-100 flex flex-wrap justify-between items-center gap-2 bg-gray-50">
            <div>
              <h3 class="text-base font-bold text-gray-900">🕒 Fila de Disparo em Horário Comercial ({autoQueue.length})</h3>
              <p class="text-xs text-gray-500">
                Prioriza automaticamente celulares móveis primeiro e depois telefones fixos comerciais.
              </p>
            </div>
            <div class="flex gap-2">
              {#if autoQueue.some(i => i.status === 'sent')}
                <button
                  type="button"
                  onclick={clearSentFromQueue}
                  class="px-2.5 py-1 rounded text-xs font-medium bg-white border border-gray-300 text-gray-600 hover:bg-gray-100"
                >
                  Limpar Enviados
                </button>
              {/if}
              {#if autoQueue.length > 0}
                <button
                  type="button"
                  onclick={() => { autoQueue = []; saveQueue(); }}
                  class="px-2.5 py-1 rounded text-xs font-medium bg-white border border-red-200 text-red-600 hover:bg-red-50"
                >
                  Esvaziar Fila
                </button>
              {/if}
            </div>
          </div>

          <div class="divide-y divide-gray-100 max-h-72 overflow-y-auto">
            {#if autoQueue.length === 0}
              <div class="p-6 text-center text-xs text-gray-500">
                Nenhuma ONG na fila. Clique em <strong>"🧪 Enfileirar TODOS os Leads"</strong> à esquerda para carregar todos os leads ativos!
              </div>
            {:else}
              {#each autoQueue as item}
                <div class="p-3.5 flex items-center justify-between gap-3 text-xs">
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-bold text-gray-900 truncate">{item.lead.osc?.nome}</span>
                      <span class="text-gray-400">•</span>
                      <span class="text-gray-600 font-mono">+{item.phone}</span>
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold {item.phoneType === 'mobile' ? 'bg-green-50 text-green-700' : 'bg-blue-50 text-blue-700'}">
                        {item.phoneType === 'mobile' ? '📱 Celular' : '☎️ Fixo'}
                      </span>
                      <span class="px-2 py-0.5 rounded-full text-[10px] font-bold {getScoreColor(item.lead.score)}">
                        {item.lead.score}%
                      </span>
                    </div>
                    <p class="text-gray-500 truncate mt-0.5">{item.message}</p>
                  </div>

                  <div class="flex items-center gap-2 shrink-0">
                    {#if item.status === 'waiting_hours'}
                      <span class="px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 font-semibold">
                        🌙 Aguardando 09h00 BRT
                      </span>
                    {:else if item.status === 'queued'}
                      <span class="px-2.5 py-1 rounded-full bg-blue-100 text-blue-800 font-semibold">
                        ⏳ Na Fila
                      </span>
                    {:else if item.status === 'sending'}
                      <span class="px-2.5 py-1 rounded-full bg-indigo-100 text-indigo-800 font-semibold animate-pulse">
                        💬 Enviando...
                      </span>
                    {:else if item.status === 'sent'}
                      <span class="px-2.5 py-1 rounded-full bg-green-100 text-green-800 font-semibold">
                        ✓ Enviado às {item.sentAt}
                      </span>
                    {:else if item.status === 'error'}
                      <span class="px-2.5 py-1 rounded-full bg-red-100 text-red-800 font-semibold" title={item.error}>
                        ⚠️ {item.error || 'Erro'}
                      </span>
                    {/if}
                    <button
                      type="button"
                      onclick={() => removeQueueItem(item.key)}
                      class="text-gray-400 hover:text-red-600 px-1"
                      title="Remover da fila"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              {/each}
            {/if}
          </div>
        </div>

        <!-- Interactive AI SDR Simulator -->
        <div class="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
          <div class="p-4 border-b border-gray-100 bg-gradient-to-r from-emerald-50 to-teal-50">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 class="text-base font-bold text-gray-900">🧠 Agente IA SDR — Simulador de Respostas de WhatsApp</h3>
                <p class="text-xs text-gray-600">
                  Teste como o Assistente de IA identifica a intenção da ONG, mantém o edital em segredo e notifica a Angela.
                </p>
              </div>
              <button
                type="button"
                onclick={() => { sdrConversation = []; }}
                class="px-2.5 py-1 rounded text-xs font-medium bg-white border border-gray-300 text-gray-600 hover:bg-gray-100"
              >
                Limpar Chat
              </button>
            </div>

            <div class="mt-3">
              <label class="block text-xs font-semibold text-gray-700 mb-1">ONG em conversa:</label>
              <select
                bind:value={sdrSelectedLeadKey}
                class="w-full px-3 py-1.5 text-xs border border-gray-300 rounded-md bg-white"
              >
                {#each activeLeads.slice(0, 60) as l}
                  <option value={getLeadKey(l.edital_id, l.osc?.cnpj)}>
                    [{l.score}%] {l.osc?.nome} ({l.osc?.municipio}/{l.osc?.uf}) — Edital: {formatCurrency(l.edital_valor)}
                  </option>
                {/each}
              </select>
            </div>

            <div class="mt-3 flex flex-wrap gap-1.5">
              {#each [
                'Olá! Pode enviar o resumo sim, temos interesse!',
                'Qual é o nome desse edital e qual instituição está financiando?',
                'Qual é o valor máximo, o prazo e como funciona a consultoria de vocês?',
                'Não temos interesse no momento, obrigado.'
              ] as preset}
                <button
                  type="button"
                  disabled={sdrLoading}
                  onclick={() => simulateIncomingOngReply(preset)}
                  class="px-2.5 py-1 rounded-full text-[11px] font-medium bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-100 transition-colors"
                >
                  "{preset.slice(0, 45)}{preset.length > 45 ? '...' : ''}"
                </button>
              {/each}
            </div>
          </div>

          <div class="p-4 bg-gray-50 space-y-3 max-h-96 overflow-y-auto">
            {#if sdrConversation.length === 0 && !sdrLoading}
              <div class="text-center py-6 text-xs text-gray-500">
                Clique em um dos botões de teste acima ou digite uma mensagem abaixo.
              </div>
            {/if}

            {#each sdrConversation as msg}
              {#if msg.role === 'ong'}
                <div class="flex justify-start">
                  <div class="max-w-lg bg-white border border-gray-200 rounded-2xl rounded-tl-none px-4 py-2.5 shadow-sm text-xs">
                    <div class="font-bold text-gray-700 mb-0.5">🏢 Resposta da ONG ({msg.timestamp})</div>
                    <p class="text-gray-800 whitespace-pre-line">{msg.text}</p>
                  </div>
                </div>
              {:else}
                <div class="flex justify-end">
                  <div class="max-w-xl bg-emerald-50 border border-emerald-200 rounded-2xl rounded-tr-none px-4 py-3 shadow-sm text-xs space-y-2">
                    {#if msg.meta}
                      <div class="flex flex-wrap items-center gap-1.5 pb-1.5 border-b border-emerald-200">
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-700 text-white">
                          {msg.meta.intent_label || msg.meta.intent}
                        </span>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-white text-emerald-800 border border-emerald-300">
                          CRM → {msg.meta.crm_status}
                        </span>
                        <span class="text-[11px] text-emerald-900 font-medium">
                          {msg.meta.analysis}
                        </span>
                      </div>
                    {/if}
                    <div>
                      <div class="font-bold text-emerald-900 mb-0.5">🤖 Resposta Automática IA Triade ({msg.timestamp}):</div>
                      <p class="text-gray-800 whitespace-pre-line">{msg.text}</p>
                    </div>
                    {#if msg.meta?.should_notify_angela && msg.meta?.angela_alert}
                      <div class="p-2 rounded bg-amber-50 border border-amber-200 text-[11px] text-amber-900">
                        <strong>📲 Alerta enviado ao celular da Maria Angela:</strong><br />
                        {msg.meta.angela_alert}
                      </div>
                    {/if}
                  </div>
                </div>
              {/if}
            {/each}

            {#if sdrLoading}
              <div class="flex justify-end">
                <div class="bg-emerald-50 border border-emerald-200 rounded-2xl px-4 py-2.5 text-xs text-emerald-800 animate-pulse font-medium">
                  🧠 IA analisando intenção, consultando edital e redigindo resposta...
                </div>
              </div>
            {/if}
          </div>

          <form
            onsubmit={(e) => { e.preventDefault(); simulateIncomingOngReply(); }}
            class="p-3 bg-white border-t border-gray-200 flex gap-2"
          >
            <input
              type="text"
              bind:value={sdrIncomingInput}
              placeholder="Digite aqui uma resposta ou pergunta da ONG para testar a IA..."
              class="flex-1 px-3 py-2 text-xs border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
            <button
              type="submit"
              disabled={sdrLoading || !sdrIncomingInput.trim()}
              class="px-4 py-2 rounded-lg text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 disabled:bg-gray-300"
            >
              Simular Resposta ➔
            </button>
          </form>
        </div>
      </div>
    {/if}
  </div>
</div>