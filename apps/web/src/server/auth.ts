import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { call, type ApiResult, type CallOptions, type Schemas } from '@/server/api';
import {
  SESSION_COOKIE,
  SESSION_MAX_AGE,
  cookieOptions,
  csrfToken,
  csrfValid,
  parseSession,
  seal,
  type SessionData,
} from '@/server/session';

export type Me = Schemas['MeOut'];

/** Only trust X-Forwarded-For when a known reverse proxy sets it (CODIFY_TRUST_PROXY=1). */
export async function requestContext(): Promise<Pick<CallOptions, 'clientIp' | 'userAgent'>> {
  const h = await headers();
  const forwarded =
    process.env.CODIFY_TRUST_PROXY === '1'
      ? (h.get('x-forwarded-for') ?? '').split(',')[0]?.trim()
      : undefined;
  return { clientIp: forwarded || undefined, userAgent: h.get('user-agent') ?? undefined };
}

export async function currentSession(): Promise<SessionData | null> {
  const s = parseSession((await cookies()).get(SESSION_COOKIE)?.value);
  return s && s.exp > Date.now() ? s : null;
}

export async function setSession(tokens: Schemas['TokenOut']): Promise<void> {
  const data: SessionData = {
    at: tokens.access_token,
    rt: tokens.refresh_token,
    exp: Date.now() + tokens.expires_in * 1000,
    sid: tokens.session_id,
  };
  (await cookies()).set(SESSION_COOKIE, seal(data, 'session'), cookieOptions(SESSION_MAX_AGE));
}

export async function replaceAccessToken(
  s: SessionData,
  token: Schemas['AccessTokenOut'],
): Promise<void> {
  const data: SessionData = {
    ...s,
    at: token.access_token,
    exp: Date.now() + token.expires_in * 1000,
  };
  (await cookies()).set(SESSION_COOKIE, seal(data, 'session'), cookieOptions(SESSION_MAX_AGE));
}

export async function clearSession(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}

/** For server components: the session, or a redirect to sign-in. */
export async function requireSession(): Promise<SessionData> {
  const s = await currentSession();
  if (!s) redirect('/login');
  return s;
}

/** Authenticated API call from a page. A 401 means the session is gone: sign in again. */
export async function authed<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  s: SessionData,
  opts: Omit<CallOptions, 'token'> = {},
): Promise<ApiResult<T>> {
  const r = await call<T>(method, path, { ...opts, token: s.at });
  if (!r.ok && r.status === 401) redirect('/login?notice=expired');
  return r;
}

export async function loadMe(s: SessionData): Promise<Me> {
  const r = await authed<Me>('GET', '/v1/me', s);
  if (!r.ok) throw new Error(`profile unavailable (${r.status})`);
  return r.data;
}

export function csrfFor(s: SessionData): string {
  return csrfToken(s.sid);
}

/** For server actions: a valid session AND a matching synchronizer token, or a redirect. */
export async function requireActionSession(form: FormData): Promise<SessionData> {
  const s = await currentSession();
  if (!s) redirect('/login?notice=expired');
  if (!csrfValid(s.sid, form.get('csrf'))) redirect('/app?notice=csrf');
  return s;
}
