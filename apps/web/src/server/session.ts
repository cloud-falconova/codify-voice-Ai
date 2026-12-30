import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/**
 * The browser session (ADR 0006). The cookie holds an AES-256-GCM sealed record with the
 * refresh token and the current 5-minute access token. It is HttpOnly, SameSite=Lax and (outside
 * local http development) Secure with the __Host- prefix. Browser JavaScript never sees a bearer
 * token, and the record cannot be read or forged without the server-side key.
 */
export interface SessionData {
  /** access token */
  at: string;
  /** refresh token */
  rt: string;
  /** access token expiry, epoch ms */
  exp: number;
  /** API session id */
  sid: string;
}

export interface PendingMfa {
  mfa: string;
  exp: number;
}

const VERSION = 'v1';
let cachedKey: Buffer | null = null;

export function sessionKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env.CODIFY_WEB_SESSION_KEY ?? '';
  if (raw) {
    const key = Buffer.from(raw, 'base64url');
    if (key.length < 32) throw new Error('CODIFY_WEB_SESSION_KEY must decode to at least 32 bytes');
    cachedKey = key.subarray(0, 32);
  } else if (process.env.CODIFY_ENV === 'production') {
    throw new Error('CODIFY_WEB_SESSION_KEY is required in production');
  } else {
    // Development and tests only: sessions last as long as this process.
    cachedKey = randomBytes(32);
  }
  return cachedKey;
}

export function seal(value: unknown, purpose: string, key: Buffer = sessionKey()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`codify-web:${VERSION}:${purpose}`));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [VERSION, iv, body, cipher.getAuthTag()]
    .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
    .join('.');
}

export function unseal(
  sealed: string | undefined,
  purpose: string,
  key: Buffer = sessionKey(),
): unknown {
  if (!sealed) return null;
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  try {
    const [iv, body, tag] = parts.slice(1).map((p) => Buffer.from(p, 'base64url')) as [
      Buffer,
      Buffer,
      Buffer,
    ];
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`codify-web:${VERSION}:${purpose}`));
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

export function parseSession(sealed: string | undefined, key?: Buffer): SessionData | null {
  const v = unseal(sealed, 'session', key) as Partial<SessionData> | null;
  if (
    !v ||
    typeof v.at !== 'string' ||
    typeof v.rt !== 'string' ||
    typeof v.exp !== 'number' ||
    typeof v.sid !== 'string'
  )
    return null;
  return { at: v.at, rt: v.rt, exp: v.exp, sid: v.sid };
}

export function parsePendingMfa(sealed: string | undefined, key?: Buffer): PendingMfa | null {
  const v = unseal(sealed, 'mfa', key) as Partial<PendingMfa> | null;
  if (!v || typeof v.mfa !== 'string' || typeof v.exp !== 'number' || v.exp < Date.now())
    return null;
  return { mfa: v.mfa, exp: v.exp };
}

/** Synchronizer token bound to the API session: forms must echo it back. */
export function csrfToken(sid: string, key: Buffer = sessionKey()): string {
  return createHmac('sha256', key).update(`csrf:${sid}`).digest('base64url');
}

export function csrfValid(sid: string, presented: unknown, key: Buffer = sessionKey()): boolean {
  if (typeof presented !== 'string' || presented.length === 0) return false;
  const expected = Buffer.from(csrfToken(sid, key));
  const given = Buffer.from(presented);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export const cookieSecure = process.env.CODIFY_WEB_COOKIE_SECURE !== 'false';
const prefix = cookieSecure ? '__Host-' : '';
export const SESSION_COOKIE = `${prefix}cv_session`;
export const MFA_COOKIE = `${prefix}cv_mfa`;
export const RESET_COOKIE = `${prefix}cv_reset`;
export const INVITE_COOKIE = `${prefix}cv_invite`;
export const ACTIVATE_COOKIE = `${prefix}cv_activate`;

export function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure: cookieSecure,
    sameSite: 'lax' as const,
    path: '/',
    maxAge: maxAgeSeconds,
  };
}

export const SESSION_MAX_AGE = 30 * 24 * 3600;
