import crypto from 'node:crypto';
import { env } from '$env/dynamic/private';

export const SESSION_COOKIE_NAME = 'triade_session';
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days

function getSigningSecret(): string {
  return (
    env.TRIADE_SESSION_SECRET ||
    process.env.TRIADE_SESSION_SECRET ||
    env.INTERNAL_API_SECRET ||
    process.env.INTERNAL_API_SECRET ||
    env.TRIADE_APP_PASSWORD ||
    process.env.TRIADE_APP_PASSWORD ||
    ''
  ).trim();
}

export function getConfiguredAppPassword(): string {
  return (env.TRIADE_APP_PASSWORD || process.env.TRIADE_APP_PASSWORD || '').trim();
}

export function getConfiguredInternalApiSecret(): string {
  return (
    env.INTERNAL_API_SECRET ||
    process.env.INTERNAL_API_SECRET ||
    env.TRIADE_APP_PASSWORD ||
    process.env.TRIADE_APP_PASSWORD ||
    ''
  ).trim();
}

export function isAuthEnforced(): boolean {
  return Boolean(getConfiguredAppPassword() || getConfiguredInternalApiSecret());
}

export function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createSessionToken(subject = 'triade_team'): string {
  const secret = getSigningSecret();
  if (!secret) throw new Error('TRIADE_APP_PASSWORD não configurada no servidor.');
  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS;
  const payload = Buffer.from(JSON.stringify({ sub: subject, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string | undefined | null): boolean {
  if (!token) return false;
  const secret = getSigningSecret();
  if (!secret) return false;

  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  if (!payload || !sig) return false;

  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeEqualStrings(sig, expectedSig)) return false;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed?.exp || typeof parsed.exp !== 'number') return false;
    return parsed.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

export function verifyInternalApiHeader(request: Request): boolean {
  const configured = getConfiguredInternalApiSecret();
  if (!configured) return false;

  const authHeader = (request.headers.get('authorization') || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token && safeEqualStrings(token, configured)) return true;
  }

  const apiKey = (request.headers.get('x-api-key') || '').trim();
  if (apiKey && safeEqualStrings(apiKey, configured)) return true;

  return false;
}

export function verifyPasswordAttempt(candidate: string): boolean {
  const configured = getConfiguredAppPassword();
  if (!configured || !candidate) return false;
  return safeEqualStrings(candidate.trim(), configured);
}

export function getSessionCookieOptions(isSecure: boolean) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: isSecure,
    maxAge: SESSION_MAX_AGE_SECONDS
  };
}
