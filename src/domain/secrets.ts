import { decrypt, encrypt, randomToken } from '../lib/crypto.ts';
import { newId } from '../lib/ids.ts';
import { notFound } from '../lib/errors.ts';
import type { Ctx } from './context.ts';
import { nowIso } from './context.ts';

/** Store a secret encrypted at rest; returns the secret_ref. Plaintext is never persisted. */
export function storeSecret(
  ctx: Ctx,
  orgId: string,
  plaintext: string,
  rotatedFrom?: string,
): string {
  const id = newId();
  ctx.db.run(
    'INSERT INTO secrets (id, org_id, ciphertext, last4, created_at, rotated_from) VALUES (?, ?, ?, ?, ?, ?)',
    id,
    orgId,
    encrypt(ctx.config.secretKey, plaintext),
    plaintext.slice(-4),
    nowIso(ctx),
    rotatedFrom ?? null,
  );
  return id;
}

export function readSecret(ctx: Ctx, orgId: string, ref: string): string {
  const row = ctx.db.get<{ ciphertext: string }>(
    'SELECT ciphertext FROM secrets WHERE org_id = ? AND id = ?',
    orgId,
    ref,
  );
  if (!row) throw notFound();
  return decrypt(ctx.config.secretKey, row.ciphertext);
}

export function maskedSecret(ctx: Ctx, orgId: string, ref: string | null): string {
  if (!ref) return 'Not set';
  const row = ctx.db.get<{ last4: string }>(
    'SELECT last4 FROM secrets WHERE org_id = ? AND id = ?',
    orgId,
    ref,
  );
  return row ? `••••••••${row.last4}` : 'Not set';
}

export const generateSigningSecret = (): string => `whsec_${randomToken(24)}`;
