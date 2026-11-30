import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { google } from 'googleapis';
import type { RequestHandler } from './$types';
import editaisData from '../../../../data/editais_prosas.json';
import { calculateMatches } from '../../../../lib/matcher';
import {
  DEFAULT_MIN_DEADLINE_DAYS,
  PORTUGUESE_STOPWORDS,
  isEditalWithinDeadlineBuffer,
  normalizeText,
  resolveEditalUrl,
  resolveEditalValorBrl
} from '$lib/edital-filters';
import { normalizeBrazilPhoneCanonical } from '$lib/phone-utils';
import { generateBlindTeaserForEdital } from '$lib/server/disparo-helpers';

const DEFAULT_OSC_DIAGNOSTICO_SHEET_ID = '1pmzsT6MIkiLfoHCRyosWNs6PH5dKEV3ibMgJMod7ZOg';

function getGoogleAuth() {
  const credsEnv = (env.GCP_DRIVE_CREDENTIALS || process.env.GCP_DRIVE_CREDENTIALS || '').trim();
  if (!credsEnv) return null;

  const credentials = JSON.parse(credsEnv);
  if (credentials.refreshToken && credentials.clientId && credentials.clientSecret) {
    const auth = new google.auth.OAuth2(credentials.clientId, credentials.clientSecret);
    auth.setCredentials({ refresh_token: credentials.refreshToken });
    return auth;
  }

  if (credentials.private_key && credentials.client_email) {
    return new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly']
    });
  }

  return null;
}

export const POST: RequestHandler = async ({ request }) => {
  try {
    let body: any = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }

    const editalId = String(body?.editalId || '').trim();
    const minTier = String(body?.minTier || 'ALL').toUpperCase(); // 'A' | 'B' | 'ALL'

    const auth = getGoogleAuth();
    if (!auth) {
      return json(
        { ok: false, error: 'GCP_DRIVE_CREDENTIALS não configurada para consultar OSCs_Qualificadas.' },
        { status: 503 }
      );
    }

    const spreadsheetId =
      (env.OSC_DIAGNOSTICO_SHEET_ID || process.env.OSC_DIAGNOSTICO_SHEET_ID || '').trim() ||
      DEFAULT_OSC_DIAGNOSTICO_SHEET_ID;

    const sheets = google.sheets({ version: 'v4', auth });
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'OSCs_Qualificadas!A1:AJ'
    });

    const rows = res.data.values || [];
    if (rows.length < 2) {
      return json({ ok: true, oscs: [], totalQualified: 0 });
    }

    const header = rows[0].map((h) => String(h || '').trim());
    const byCnpj = new Map<string, Record<string, string>>();
    for (const r of rows.slice(1)) {
      const obj: Record<string, string> = {};
      header.forEach((h, i) => {
        obj[h] = String(r[i] ?? '').trim();
      });
      const cleanCnpj = (obj.CNPJ || '').replace(/\D/g, '');
      if (!cleanCnpj) continue;
      // Keep latest submission per CNPJ
      byCnpj.set(cleanCnpj, obj);
    }

    const selectedEdital = editalId
      ? (editaisData as any[]).find((e) => String(e.id) === editalId)
      : null;

    const dl = selectedEdital ? isEditalWithinDeadlineBuffer(selectedEdital, DEFAULT_MIN_DEADLINE_DAYS) : null;
    const blindTeaser = selectedEdital ? generateBlindTeaserForEdital(selectedEdital, dl?.deadlineIso || null) : '';

    const editalTemasNorm = selectedEdital
      ? normalizeText(
          `${selectedEdital.attributes?.nome || ''} ${(selectedEdital.deep_metadata?.temas_principais || []).join(' ')} ${selectedEdital.deep_metadata?.resumo_objetivo || ''}`
        )
      : '';

    const qualifiedList: any[] = [];

    for (const [cleanCnpj, o] of byCnpj.entries()) {
      const tier = o.Tier || 'Tier C';
      if (minTier === 'A' && !tier.includes('A')) continue;
      if (minTier === 'B' && !tier.includes('A') && !tier.includes('B')) continue;

      const phone = normalizeBrazilPhoneCanonical(o.Contato_WhatsApp || '');
      const idade = Number(o.Idade_CNPJ_Anos || 0);
      const scoreProntidao = Number(o.Score_Prontidao_0_100 || 0);

      let isEligible = true;
      let matchScore = scoreProntidao;
      let matchReasons: string[] = [];

      if (selectedEdital?.deep_metadata) {
        const oscProfile: any = {
          cnpj: cleanCnpj,
          nome: o.Razao_Social,
          uf: o.UF,
          municipio: o.Municipio,
          natureza_juridica: o.Natureza_Juridica,
          cnae_principal: o.CNAE_Principal,
          idade_anos: idade,
          foco_atividades: `${o.Areas_Atuacao_Tags || ''} ${o.Necessidade_Principal || ''} ${o.CNAE_Principal || ''}`
        };

        const mRes = calculateMatches(selectedEdital.deep_metadata, [oscProfile]);
        isEligible = Boolean(mRes.length && mRes[0].eligibility?.isEligible);

        const oscTokens = [
          ...new Set(
            normalizeText(`${o.Areas_Atuacao_Tags || ''} ${o.Necessidade_Principal || ''}`)
              .split(/[\s|,.;:()/-]+/)
              .filter((w) => w.length > 3 && !PORTUGUESE_STOPWORDS.has(w))
          )
        ];

        const matchedThemes = oscTokens.filter((tk) => editalTemasNorm.includes(tk));
        if (isEligible) {
          matchReasons.push(`Elegível (${o.UF || 'BR'}, ${idade} anos)`);
        } else {
          matchReasons.push(mRes[0]?.eligibility?.reasons?.[0] || 'Restrição geográfica/etária no edital');
        }
        if (matchedThemes.length > 0) {
          matchReasons.push(`Aderência temática: ${matchedThemes.slice(0, 4).join(', ')}`);
        }

        matchScore = (isEligible ? 50 : 0) + Math.min(35, matchedThemes.length * 10) + Math.round(scoreProntidao * 0.15);
      } else {
        matchReasons.push(`Prontidão ${scoreProntidao}/100 (${tier})`);
      }

      const personalMsg = selectedEdital
        ? `Olá, ${o.Contato_Nome || 'equipe'}! Aqui é a Maria Angela, da Tríade Captação de Recursos (@triade_acr). Como vocês já concluíram o autodiagnóstico da ${o.Razao_Social} (${scoreProntidao}/100), acabei de separar uma nova oportunidade aberta compatível com o perfil de vocês (${blindTeaser}). Podemos conversar 15 minutos esta semana para eu te apresentar os detalhes?`
        : `Olá, ${o.Contato_Nome || 'equipe'}! Aqui é a Maria Angela, da Tríade Captação de Recursos (@triade_acr). Vi que a ${o.Razao_Social} concluiu nosso autodiagnóstico (${scoreProntidao}/100 — ${tier}) e separei oportunidades abertas compatíveis. Vamos agendar uma conversa rápida de 20 minutos?`;

      qualifiedList.push({
        cnpj: cleanCnpj,
        cnpjFormatted: o.CNPJ,
        nome: o.Razao_Social,
        uf: o.UF,
        municipio: o.Municipio,
        idade_anos: idade,
        contatoNome: o.Contato_Nome,
        contatoCargo: o.Contato_Cargo,
        phone: phone || o.Contato_WhatsApp || '',
        email: o.Contato_Email,
        areas: o.Areas_Atuacao_Tags,
        porte: o.Porte_Orcamento_Anual,
        necessidade: o.Necessidade_Principal,
        scoreProntidao,
        tier,
        dataDiagnostico: o.Data_Hora_BRT,
        campanhaTag: o.Campanha_Tag,
        notas: o.Notas_Claude_Equipe,
        statusConsultor: o.Status_Consultor || 'Novo',
        isEligible,
        matchScore,
        matchReasons,
        waDirectUrl: phone ? `https://wa.me/${phone}?text=${encodeURIComponent(personalMsg)}` : null,
        personalMessage: personalMsg
      });
    }

    qualifiedList.sort((a, b) => {
      if (a.isEligible !== b.isEligible) return a.isEligible ? -1 : 1;
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      return b.scoreProntidao - a.scoreProntidao;
    });

    return json({
      ok: true,
      totalQualified: byCnpj.size,
      oscs: qualifiedList,
      editalContext: selectedEdital
        ? {
            id: String(selectedEdital.id),
            titulo: selectedEdital.attributes?.nome || String(selectedEdital.id),
            prazo: dl?.deadlineIso || 'Fluxo contínuo',
            valorBrl: resolveEditalValorBrl(selectedEdital),
            url: resolveEditalUrl(selectedEdital),
            blindTeaser
          }
        : null
    });
  } catch (err: any) {
    return json({ ok: false, error: err?.message || 'Erro ao consultar OSCs_Qualificadas.' }, { status: 500 });
  }
};
