import { canonicalJson, hmac, randomToken, safeEqual, sha256, subkey } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';

const TTL_SEC = 600;

interface PreviewPayload {
  org: string;
  actor: string;
  action: string;
  params: string; // sha256 of canonical params
  expected: string; // expected state version at preview time
  exp: number;
  nonce: string;
}

/**
 * Issue an expiring, single-use signed preview token bound to tenant, actor, action,
 * normalized parameters and the expected state version. Execution must present it with
 * confirm:true and the service must re-validate current state before applying.
 */
export function issuePreviewToken(
  ctx: Ctx,
  actor: Actor,
  action: string,
  params: unknown,
  expected: string,
): string {
  const payload: PreviewPayload = {
    org: actor.orgId,
    actor: actor.userId,
    action,
    params: sha256(canonicalJson(params)),
    expected,
    exp: Math.floor(ctx.clock.now().getTime() / 1000) + TTL_SEC,
    nonce: randomToken(12),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${hmac(subkey(ctx.config.secretKey, 'preview'), body)}`;
}

const invalid = (why: string) =>
  new AppError(409, 'preview_invalid', `Preview is no longer valid: ${why}. Preview again.`);

/** Verify and consume a preview token. Throws 409 for expired/altered/replayed/mismatched tokens. */
export function consumePreviewToken(
  ctx: Ctx,
  actor: Actor,
  action: string,
  params: unknown,
  token: unknown,
): PreviewPayload {
  if (typeof token !== 'string' || !token.includes('.')) throw invalid('missing token');
  const [body, sig] = token.split('.', 2);
  if (!safeEqual(sig, hmac(subkey(ctx.config.secretKey, 'preview'), body)))
    throw invalid('signature mismatch');
  let p: PreviewPayload;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PreviewPayload;
  } catch {
    throw invalid('malformed');
  }
  if (p.org !== actor.orgId || p.actor !== actor.userId)
    throw invalid('issued to a different user or workspace');
  if (p.action !== action) throw invalid('different action');
  if (p.params !== sha256(canonicalJson(params))) throw invalid('parameters changed');
  if (p.exp * 1000 < ctx.clock.now().getTime()) throw invalid('expired');
  const res = ctx.db.run(
    'INSERT OR IGNORE INTO preview_tokens_used (nonce, org_id, action, used_at) VALUES (?, ?, ?, ?)',
    p.nonce,
    p.org,
    action,
    nowIso(ctx),
  );
  if (res.changes === 0) throw invalid('already used');
  return p;
}
