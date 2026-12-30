import { NextResponse, type NextRequest } from 'next/server';
import { call, type Schemas } from '@/server/api';
import {
  ACTIVATE_COOKIE,
  INVITE_COOKIE,
  RESET_COOKIE,
  SESSION_COOKIE,
  SESSION_MAX_AGE,
  cookieOptions,
  parseSession,
  seal,
  type SessionData,
} from '@/server/session';

const REFRESH_EARLY_MS = 60_000;
/** One-time links: move the token from the URL into a short-lived HttpOnly cookie, then load the
 * clean URL, so the secret does not linger in history, logs or Referer headers. */
const HANDOFF: Record<string, { cookie: string; maxAge: number }> = {
  '/reset-password': { cookie: RESET_COOKIE, maxAge: 30 * 60 },
  '/invite': { cookie: INVITE_COOKIE, maxAge: 24 * 3600 },
  '/activate': { cookie: ACTIVATE_COOKIE, maxAge: 24 * 3600 },
};

/**
 * Runs before every page request:
 * 1. Per-request CSP nonce. Next.js attaches the nonce to its own scripts when it sees the CSP
 *    header on the request. No 'unsafe-inline' or 'unsafe-eval' outside development.
 * 2. Session refresh. When the access token is about to expire, rotate the refresh token once
 *    here, so pages and actions in this request already see the new session.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const handoff = HANDOFF[request.nextUrl.pathname];
  const linkToken = request.nextUrl.searchParams.get('token');
  if (handoff && linkToken) {
    const clean = request.nextUrl.clone();
    clean.search = '';
    const res = NextResponse.redirect(clean, 303);
    res.cookies.set(handoff.cookie, linkToken.slice(0, 200), cookieOptions(handoff.maxAge));
    res.headers.set('Referrer-Policy', 'no-referrer');
    return res;
  }
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const dev = process.env.NODE_ENV === 'development';
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');

  let refreshed: string | null | undefined; // string: new cookie, null: clear, undefined: keep
  const current = parseSession(request.cookies.get(SESSION_COOKIE)?.value);
  if (current && current.exp - Date.now() < REFRESH_EARLY_MS) {
    const r = await call<Schemas['TokenOut']>('POST', '/v1/auth/refresh', {
      body: { refresh_token: current.rt },
    });
    if (r.ok) {
      const next: SessionData = {
        at: r.data.access_token,
        rt: r.data.refresh_token,
        exp: Date.now() + r.data.expires_in * 1000,
        sid: r.data.session_id,
      };
      refreshed = seal(next, 'session');
      request.cookies.set(SESSION_COOKIE, refreshed);
    } else if (r.status === 401) {
      refreshed = null;
      request.cookies.delete(SESSION_COOKIE);
    }
    // 409 (refreshed concurrently by another request) or 5xx: keep the cookie as is.
  }

  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', csp);
  if (typeof refreshed === 'string') {
    response.cookies.set(SESSION_COOKIE, refreshed, cookieOptions(SESSION_MAX_AGE));
  } else if (refreshed === null) {
    response.cookies.delete(SESSION_COOKIE);
  }
  return response;
}

export const config = {
  matcher: [{ source: '/((?!_next/static|_next/image|favicon.ico|healthz|robots.txt).*)' }],
};
