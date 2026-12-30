import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  randomToken,
  sha256,
  verifyPassword,
} from '../lib/crypto.ts';
import { addSeconds } from '../lib/clock.ts';
import { badRequest } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { obj, parse, str } from '../lib/validate.ts';
import { audit } from './audit.ts';
import type { Ctx, Role } from './context.ts';
import { nowIso } from './context.ts';

const SESSION_TTL_SEC = 60 * 60 * 12;
const RESET_TTL_SEC = 60 * 30;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

export const signupSchema = obj({
  name: str({ min: 1, max: 80 }),
  email: str({ max: 254, pattern: EMAIL_RE }),
  password: str({ min: 10, max: 200, trim: false }),
});

function checkPasswordStrength(password: string): void {
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
    throw badRequest('Choose a stronger password.', {
      password: 'Use at least 10 characters including letters and numbers.',
    });
  }
}

/**
 * Create an account. The response is identical whether or not the email already exists
 * (no account enumeration); the caller always proceeds to sign-in.
 */
export async function signup(
  ctx: Ctx,
  input: unknown,
): Promise<{ created: boolean; userId?: string }> {
  const data = parse(signupSchema, input);
  checkPasswordStrength(data.password);
  const email = data.email.toLowerCase();
  const hash = await hashPassword(data.password); // always hash for uniform timing
  const existing = ctx.db.get('SELECT id FROM users WHERE email = ?', email);
  if (existing) return { created: false };
  const id = newId();
  const now = nowIso(ctx);
  ctx.db.run(
    'INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    id,
    email,
    data.name,
    hash,
    now,
    now,
  );
  audit(ctx, { orgId: null, userId: id, source: 'web' }, 'user.signup', { type: 'user', id });
  return { created: true, userId: id };
}

export interface SessionInfo {
  sessionId: string;
  token: string;
  csrfSecret: string;
  expiresAt: string;
}

export async function login(
  ctx: Ctx,
  emailRaw: string,
  password: string,
): Promise<SessionInfo | null> {
  const email = String(emailRaw ?? '')
    .trim()
    .toLowerCase();
  const user = ctx.db.get<{ id: string; password_hash: string }>(
    'SELECT id, password_hash FROM users WHERE email = ?',
    email,
  );
  const ok = await verifyPassword(
    String(password ?? ''),
    user?.password_hash ?? DUMMY_PASSWORD_HASH,
  );
  if (!user || !ok) return null;
  const membership = ctx.db.get<{ org_id: string }>(
    'SELECT org_id FROM org_members WHERE user_id = ? ORDER BY created_at LIMIT 1',
    user.id,
  );
  return createSession(ctx, user.id, membership?.org_id ?? null);
}

export function createSession(ctx: Ctx, userId: string, orgId: string | null): SessionInfo {
  const token = randomToken();
  const csrfSecret = randomToken(16);
  const sessionId = newId();
  const expiresAt = addSeconds(ctx.clock.now(), SESSION_TTL_SEC).toISOString();
  ctx.db.run(
    `INSERT INTO sessions (id, token_hash, user_id, active_org_id, csrf_secret, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    sessionId,
    sha256(token),
    userId,
    orgId,
    csrfSecret,
    nowIso(ctx),
    expiresAt,
  );
  return { sessionId, token, csrfSecret, expiresAt };
}

export interface AuthState {
  sessionId: string;
  userId: string;
  email: string;
  name: string;
  csrfSecret: string;
  orgId: string | null;
  role: Role | null;
  orgName: string | null;
}

export function resolveSession(ctx: Ctx, token: string | undefined): AuthState | null {
  if (!token) return null;
  const row = ctx.db.get<{
    id: string;
    user_id: string;
    active_org_id: string | null;
    csrf_secret: string;
    expires_at: string;
    revoked_at: string | null;
    email: string;
    name: string;
  }>(
    `SELECT s.id, s.user_id, s.active_org_id, s.csrf_secret, s.expires_at, s.revoked_at, u.email, u.name
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    sha256(token),
  );
  if (!row || row.revoked_at || row.expires_at <= nowIso(ctx)) return null;
  let role: Role | null = null;
  let orgName: string | null = null;
  if (row.active_org_id) {
    const m = ctx.db.get<{ role: Role; name: string }>(
      `SELECT m.role, o.name FROM org_members m JOIN organizations o ON o.id = m.org_id
       WHERE m.org_id = ? AND m.user_id = ?`,
      row.active_org_id,
      row.user_id,
    );
    if (m) {
      role = m.role;
      orgName = m.name;
    }
  }
  return {
    sessionId: row.id,
    userId: row.user_id,
    email: row.email,
    name: row.name,
    csrfSecret: row.csrf_secret,
    orgId: role ? row.active_org_id : null,
    role,
    orgName,
  };
}

export function logout(ctx: Ctx, sessionId: string): void {
  ctx.db.run(
    'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
    nowIso(ctx),
    sessionId,
  );
}

/** Switch active workspace after checking membership. */
export function switchOrg(ctx: Ctx, sessionId: string, userId: string, orgId: string): boolean {
  const m = ctx.db.get('SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?', orgId, userId);
  if (!m) return false;
  ctx.db.run('UPDATE sessions SET active_org_id = ? WHERE id = ?', orgId, sessionId);
  return true;
}

export function listMemberships(
  ctx: Ctx,
  userId: string,
): Array<{ org_id: string; name: string; role: Role }> {
  return ctx.db.all(
    `SELECT m.org_id, o.name, m.role FROM org_members m JOIN organizations o ON o.id = m.org_id
     WHERE m.user_id = ? ORDER BY o.name`,
    userId,
  );
}

/**
 * Start a password reset. Always returns the same public result. The raw token is returned
 * only to the in-process caller so an email provider can deliver it; P0 has no email
 * provider, so the HTTP layer never exposes it.
 */
export function requestPasswordReset(ctx: Ctx, emailRaw: string): { token: string | null } {
  const email = String(emailRaw ?? '')
    .trim()
    .toLowerCase();
  const user = ctx.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', email);
  if (!user) return { token: null };
  const token = randomToken();
  ctx.db.run(
    'INSERT INTO password_resets (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    newId(),
    user.id,
    sha256(token),
    nowIso(ctx),
    addSeconds(ctx.clock.now(), RESET_TTL_SEC).toISOString(),
  );
  ctx.db.run(
    `INSERT INTO outbox_events (id, org_id, topic, payload_json, status, status_reason, created_at)
     VALUES (?, NULL, 'email.password_reset', ?, 'undeliverable', 'No email provider configured', ?)`,
    newId(),
    JSON.stringify({ user_id: user.id }),
    nowIso(ctx),
  );
  return { token };
}

export async function resetPassword(ctx: Ctx, token: string, password: string): Promise<boolean> {
  const row = ctx.db.get<{
    id: string;
    user_id: string;
    expires_at: string;
    used_at: string | null;
  }>(
    'SELECT id, user_id, expires_at, used_at FROM password_resets WHERE token_hash = ?',
    sha256(String(token ?? '')),
  );
  if (!row || row.used_at || row.expires_at <= nowIso(ctx)) return false;
  if (typeof password !== 'string' || password.length < 10) {
    throw badRequest('Choose a stronger password.', { password: 'At least 10 characters.' });
  }
  checkPasswordStrength(password);
  const hash = await hashPassword(password);
  ctx.db.tx(() => {
    ctx.db.run('UPDATE password_resets SET used_at = ? WHERE id = ?', nowIso(ctx), row.id);
    ctx.db.run(
      'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
      hash,
      nowIso(ctx),
      row.user_id,
    );
    ctx.db.run(
      'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
      nowIso(ctx),
      row.user_id,
    );
  });
  audit(ctx, { orgId: null, userId: row.user_id, source: 'web' }, 'user.password_reset', {
    type: 'user',
    id: row.user_id,
  });
  return true;
}
