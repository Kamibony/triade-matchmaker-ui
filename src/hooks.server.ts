import { json, redirect, type Handle } from '@sveltejs/kit';
import {
  SESSION_COOKIE_NAME,
  isAuthEnforced,
  verifyInternalApiHeader,
  verifySessionToken
} from '$lib/server/auth';

const PUBLIC_PAGE_PREFIXES = ['/diagnostico', '/login', '/logout'];
const PUBLIC_API_EXACT = new Set(['/api/diagnostico', '/api/whatsapp/webhook']);

// Simple in-memory IP rate limiter for public endpoints (mitigates bursts per lambda instance)
const rateBucket = new Map<string, number[]>();
const RATE_WINDOW_MS = 60_000;

function checkPublicRateLimit(key: string, maxRequestsPerMin: number): boolean {
  const now = Date.now();
  const prev = (rateBucket.get(key) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (prev.length >= maxRequestsPerMin) {
    rateBucket.set(key, prev);
    return false;
  }
  prev.push(now);
  rateBucket.set(key, prev);
  if (rateBucket.size > 2000) {
    for (const [k, list] of rateBucket.entries()) {
      if (!list.some((ts) => now - ts < RATE_WINDOW_MS)) rateBucket.delete(k);
    }
  }
  return true;
}

function isPublicPath(pathname: string): boolean {
  if (pathname.startsWith('/_app/') || pathname === '/favicon.ico' || pathname === '/robots.txt') {
    return true;
  }
  if (PUBLIC_PAGE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return true;
  }
  if (PUBLIC_API_EXACT.has(pathname)) return true;
  if (pathname.startsWith('/api/cnpj/')) return true;
  return false;
}

export const handle: Handle = async ({ event, resolve }) => {
  const { pathname } = event.url;

  const hasValidSession = verifySessionToken(event.cookies.get(SESSION_COOKIE_NAME));
  const hasValidBearer = verifyInternalApiHeader(event.request);
  const authenticated = hasValidSession || hasValidBearer;

  event.locals.authenticated = authenticated;
  event.locals.authMethod = hasValidBearer ? 'bearer' : hasValidSession ? 'cookie' : null;

  // Rate limit public endpoints to protect BrasilAPI quota, Google Sheets, and Angela WhatsApp alerts
  if (pathname === '/api/diagnostico' && event.request.method === 'POST') {
    const ip = event.getClientAddress?.() || event.request.headers.get('x-forwarded-for') || 'unknown';
    if (!checkPublicRateLimit(`diag:${ip}`, 10)) {
      return json(
        { error: 'Muitas tentativas em curto intervalo. Aguarde 1 minuto e tente novamente.' },
        { status: 429 }
      );
    }
  } else if (pathname.startsWith('/api/cnpj/')) {
    const ip = event.getClientAddress?.() || event.request.headers.get('x-forwarded-for') || 'unknown';
    if (!checkPublicRateLimit(`cnpj:${ip}`, 30)) {
      return json(
        { error: 'Limite de consultas de CNPJ excedido. Aguarde 1 minuto.' },
        { status: 429 }
      );
    }
  }

  if (isPublicPath(pathname)) {
    return resolve(event);
  }

  // Enforce authentication for all internal routes & APIs whenever TRIADE_APP_PASSWORD or INTERNAL_API_SECRET is configured
  if (isAuthEnforced() && !authenticated) {
    if (pathname.startsWith('/api/')) {
      return json(
        {
          ok: false,
          error: 'Acesso restrito à equipe Tríade. Autentique-se em /login ou envie Authorization: Bearer.'
        },
        { status: 401 }
      );
    }
    const next = encodeURIComponent(`${pathname}${event.url.search}`);
    throw redirect(303, `/login?next=${next}`);
  }

  return resolve(event);
};
