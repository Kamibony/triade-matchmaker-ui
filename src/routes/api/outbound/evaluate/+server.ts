import { json } from '@sveltejs/kit';
import { GoogleGenerativeAI, SchemaType } from '@google/generative-ai';
import { env } from '$env/dynamic/private';
import cnpjCacheData from '../../../../data/cnpj_cache.json';
import { normalizeBrazilPhoneCanonical } from '$lib/phone-utils';
import { PORTUGUESE_STOPWORDS, normalizeText, resolveEditalUrl } from '$lib/edital-filters';

function isPlausibleEmail(raw: unknown): string | null {
  const s = String(raw || '').trim();
  if (!s || /^(n\/a|nao|não|nenhum|indispon|desconhec)/i.test(s)) return null;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) ? s : null;
}

function isPlausiblePhone(raw: unknown): string | null {
  const s = String(raw || '').trim();
  if (!s || /^(n\/a|nao|não|nenhum|indispon|desconhec)/i.test(s)) return null;
  const norm = normalizeBrazilPhoneCanonical(s);
  return norm ? s : null;
}

/**
 * Programmatic secret-leak guardrail: checks whether the generated WhatsApp message
 * leaked distinctive words from the edital title (violating the confidentiality rule).
 */
function leaksEditalTitle(message: string, editalTitulo: string): boolean {
  const msgNorm = normalizeText(message);
  const titleTokens = [
    ...new Set(
      normalizeText(editalTitulo)
        .split(/[\s,.;:/()–-]+/)
        .filter((w) => w.length >= 5 && !PORTUGUESE_STOPWORDS.has(w) && !/^\d+$/.test(w))
    )
  ];
  if (titleTokens.length === 0) return false;
  const matched = titleTokens.filter((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(msgNorm));
  // If >= 2 distinctive title tokens appear (or 1 very specific proper noun >= 7 chars like "recaatingar", "amabio", "pdrsx")
  return matched.length >= 2 || matched.some((w) => w.length >= 9);
}

function buildSafeFallbackWhatsAppMessage(osc: any, edital: any): string {
  const valor = edital?.valor_maximo_ou_global_reais || edital?.deep_metadata?.financeiro?.valor_maximo_ou_global_reais;
  const valorText =
    typeof valor === 'number' && valor >= 1000
      ? ` de até R$ ${valor.toLocaleString('pt-BR')}`
      : '';
  const tema = (Array.isArray(edital?.temas_principais) && edital.temas_principais[0]) || 'impacto social';
  return (
    `Olá, equipe da ${osc?.nome || 'organização'}! Aqui é a Maria Angela Bonifácio, da Tríade ACR (@triade_acr). ` +
    `Acompanhamos a atuação de vocês em ${osc?.municipio || osc?.uf || 'sua região'} e mapeamos uma oportunidade de financiamento aberto${valorText} voltada para ${tema} com ótima aderência ao perfil da instituição. ` +
    `Podemos agendar uma breve conversa virtual de 15 minutos para apresentar os detalhes?`
  );
}

export async function POST({ request }) {
  try {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Corpo JSON inválido.' }, { status: 400 });
    }

    const { edital, osc } = body || {};
    if (!edital || !osc) {
      return json({ error: 'Dados de edital e OSC são obrigatórios.' }, { status: 400 });
    }

    const apiKey = (env.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return json({ error: 'GEMINI_API_KEY não configurada no servidor.' }, { status: 503 });
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const cache = (cnpjCacheData || {}) as Record<string, any>;
    const cleanCnpj = String(osc.cnpj || '').replace(/\D/g, '');

    // --- Phase 3A: Reuse cached dossier first ($0), otherwise run single concise search ---
    let dossieText = '';
    const cachedDossier = cleanCnpj ? cache[cleanCnpj]?.dossieText : null;
    if (cachedDossier && String(cachedDossier).length > 80 && !String(cachedDossier).includes('indisponível')) {
      dossieText = String(cachedDossier).slice(0, 3000);
    } else {
      try {
        const searchModel = genAI.getGenerativeModel({
          model: 'gemini-3.5-flash-lite',
          generationConfig: { temperature: 0 },
          tools: [{ googleSearch: {} } as any]
        });
        const searchPrompt = `Faça uma única busca rápida no Google sobre a ONG "${String(osc.nome || '').slice(0, 160)}" (CNPJ: ${cleanCnpj}) em ${String(osc.municipio || '').slice(0, 80)}, ${String(osc.uf || '').slice(0, 2)}. Resuma de forma concisa: site/redes sociais, projetos recentes, público-alvo e contatos públicos.`;
        const searchResult = await searchModel.generateContent({
          contents: [{ role: 'user', parts: [{ text: searchPrompt }] }]
        });
        dossieText = searchResult.response.text().slice(0, 3000);
      } catch {
        console.warn('[outbound/evaluate] Pesquisa Google falhou, usando dossiê básico.');
        dossieText = `Dossiê básico: Organização focada em ${osc.cnae_primario_descricao || 'atuação social'}, localizada em ${osc.municipio || osc.uf || 'Brasil'}.`;
      }
    }

    // --- Phase 3B: Structured AI Match Evaluation with responseSchema ---
    const evalModel = genAI.getGenerativeModel({
      model: 'gemini-3.5-flash-lite',
      systemInstruction:
        'Você é um especialista em captação de recursos para OSCs no Brasil. Avalie a aderência da OSC ao edital e retorne estritamente o JSON do schema. REGRA ABSOLUTA: em whatsapp_message, NUNCA cite o título, sigla, número ou instituição financiadora do edital.',
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema: {
          type: SchemaType.OBJECT,
          properties: {
            score: { type: SchemaType.NUMBER },
            motivo_match: { type: SchemaType.STRING },
            whatsapp_message: { type: SchemaType.STRING },
            contatos_encontrados: {
              type: SchemaType.OBJECT,
              properties: {
                whatsapp: { type: SchemaType.STRING, nullable: true },
                email: { type: SchemaType.STRING, nullable: true },
                instagram: { type: SchemaType.STRING, nullable: true }
              }
            }
          },
          required: ['score', 'motivo_match', 'whatsapp_message', 'contatos_encontrados']
        }
      }
    });

    const evalPrompt = `<edital>
Título: ${String(edital.titulo || '').slice(0, 250)}
Temas: ${(edital.temas_principais || []).join(', ')}
Resumo: ${String(edital.resumo_objetivo || '').slice(0, 800)}
Valor Máximo: ${edital.valor_maximo_ou_global_reais ?? 'Não especificado'}
</edital>

<osc>
Nome: ${String(osc.nome || '').slice(0, 200)}
CNAE: ${String(osc.cnae_primario_descricao || '').slice(0, 200)}
Natureza: ${String(osc.natureza_juridica || '').slice(0, 120)}
Dossiê Web: ${dossieText}
</osc>

Gere score (0 a 100), motivo_match em pt-BR, whatsapp_message (curta, humana, escrita por 'Maria Angela Bonifácio, Tríade ACR', elogiando o trabalho da ONG e citando apenas o tema geral e faixa de valor SEM NUNCA mencionar o nome ou financiador do edital), e contatos_encontrados (use null se não encontrado — nunca escreva "N/A" ou "Não encontrado").`;

    const evalResult = await evalModel.generateContent(evalPrompt);
    let parsedMatch: any;
    try {
      const cleaned = evalResult.response.text().trim().replace(/^```json\s*/i, '').replace(/```\s*$/, '');
      parsedMatch = JSON.parse(cleaned);
    } catch {
      return json({ error: 'Falha ao analisar a resposta JSON do Gemini.' }, { status: 502 });
    }

    // Programmatic secret-leak guardrail
    let safeMessage = String(parsedMatch.whatsapp_message || '').trim();
    if (!safeMessage || leaksEditalTitle(safeMessage, String(edital.titulo || ''))) {
      console.warn('[outbound/evaluate] Guardrail ativado: whatsapp_message continha termos do título do edital.');
      safeMessage = buildSafeFallbackWhatsAppMessage(osc, edital);
    }

    // Validate AI-extracted contacts so "N/A" / "Não encontrado" NEVER overwrites Receita Federal phones/emails!
    const aiWhatsapp = isPlausiblePhone(parsedMatch.contatos_encontrados?.whatsapp);
    const aiEmail = isPlausibleEmail(parsedMatch.contatos_encontrados?.email);
    const aiInstagram = String(parsedMatch.contatos_encontrados?.instagram || '').trim();

    const resolvedContacts = {
      whatsapp: aiWhatsapp || osc.official_contacts?.ddd_telefone_1 || osc.official_contacts?.ddd_telefone_2 || null,
      email: aiEmail || isPlausibleEmail(osc.official_contacts?.email) || null,
      instagram: aiInstagram && !/^(n\/a|nao|não|nenhum)/i.test(aiInstagram) ? aiInstagram : null
    };

    const clampedScore = Math.max(0, Math.min(100, Number(parsedMatch.score) || 0));

    return json({
      edital_id: edital.id,
      edital_titulo: edital.titulo,
      edital_url: resolveEditalUrl(edital),
      osc,
      score: clampedScore,
      motivo_match: String(parsedMatch.motivo_match || '').slice(0, 1000),
      whatsapp_message: safeMessage,
      contatos_encontrados: resolvedContacts,
      dossieText
    });
  } catch (error: any) {
    console.error('[outbound/evaluate] Error:', error?.message || error);
    return json({ error: 'Erro interno ao avaliar a compatibilidade.' }, { status: 500 });
  }
}
