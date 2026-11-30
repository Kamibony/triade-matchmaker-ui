import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  getSessionCookieOptions,
  isAuthEnforced,
  verifyPasswordAttempt
} from '$lib/server/auth';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (locals.authenticated || !isAuthEnforced()) {
    const next = url.searchParams.get('next');
    const safeNext = next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
    throw redirect(303, safeNext);
  }
  return {
    next: url.searchParams.get('next') || '/'
  };
};

export const actions: Actions = {
  default: async ({ request, cookies, url }) => {
    const formData = await request.formData();
    const password = String(formData.get('password') || '');
    const next = String(formData.get('next') || '/');
    const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/';

    if (!verifyPasswordAttempt(password)) {
      return fail(401, {
        error: 'Senha incorreta. Tente novamente.',
        next: safeNext
      });
    }

    const token = createSessionToken('triade_team');
    const isSecure = url.protocol === 'https:';
    cookies.set(SESSION_COOKIE_NAME, token, getSessionCookieOptions(isSecure));

    throw redirect(303, safeNext);
  }
};
