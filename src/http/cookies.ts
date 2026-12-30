import type { Ctx } from '../domain/context.ts';
import { hmac, subkey } from '../lib/crypto.ts';

export const SESSION_COOKIE = 'cv_session';
export const PRE_COOKIE = 'cv_pre';

export function cookie(ctx: Ctx, name: string, value: string, maxAgeSec: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${ctx.config.cookieSecure ? '; Secure' : ''}`;
}

export function csrfFor(ctx: Ctx, secret: string): string {
  return hmac(subkey(ctx.config.secretKey, 'csrf'), secret).slice(0, 43);
}
