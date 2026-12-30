import { addSeconds } from '../lib/clock.ts';
import { randomToken, sha256 } from '../lib/crypto.ts';
import { badRequest, forbidden, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { arrayOf, bool, int, obj, oneOf, parse, str } from '../lib/validate.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx, Role } from './context.ts';
import { nowIso } from './context.ts';
import { require } from './rbac.ts';
import { json } from '../db/db.ts';

export const SCOPES = ['read', 'calls:write', 'agents:write'] as const;
export type Scope = (typeof SCOPES)[number];
export const SCOPE_LABELS: Record<Scope, string> = {
  read: 'Read agents, calls, leads, metrics and balance',
  'calls:write': 'Queue and cancel consented calls',
  'agents:write': 'Edit drafts and publish/roll back with preview + confirm',
};
/** Role a key acts with: the most privileged scope wins, capped by the creator's role. */
const SCOPE_ROLE: Record<Scope, Role> = {
  read: 'viewer',
  'calls:write': 'operator',
  'agents:write': 'admin',
};
const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2, owner: 3 };

export const createKeySchema = obj({
  name: str({ min: 2, max: 60 }),
  scopes: arrayOf(oneOf(SCOPES), { max: 3 }),
  expiresInDays: int({ min: 1, max: 365 }),
  callingConsentAttested: bool({ optional: true }),
});

/** Safer defaults than observed elsewhere: read-only scope and 90-day expiry unless chosen otherwise. */
export function createApiKey(
  ctx: Ctx,
  actor: Actor,
  input: unknown,
): { id: string; token: string; expiresAt: string } {
  require(actor, 'developers.manage');
  const d = parse(createKeySchema, input);
  const scopes = d.scopes.length ? [...new Set(d.scopes)] : (['read'] as Scope[]);
  if (!scopes.includes('read')) scopes.unshift('read');
  for (const s of scopes)
    if (RANK[SCOPE_ROLE[s]] > RANK[actor.role]) throw forbidden(`Your role cannot grant ${s}.`);
  if (scopes.includes('calls:write') && !d.callingConsentAttested)
    throw badRequest('Confirm that calls placed with this key only reach people who consented.', {
      callingConsentAttested: 'Required for calls:write.',
    });
  const prefix = randomToken(6).replace(/[-_]/g, 'x').slice(0, 8);
  const token = `cvk_${prefix}_${randomToken(24)}`;
  const id = newId();
  const expiresAt = addSeconds(ctx.clock.now(), d.expiresInDays * 86400).toISOString();
  ctx.db.run(
    `INSERT INTO api_keys (id, org_id, name, prefix, key_hash, scopes_json, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    actor.orgId,
    d.name,
    prefix,
    sha256(token),
    JSON.stringify(scopes),
    expiresAt,
    actor.userId,
    nowIso(ctx),
  );
  audit(
    ctx,
    actor,
    'api_key.created',
    { type: 'api_key', id },
    { metadata: { scopes, expiresInDays: d.expiresInDays } },
  );
  return { id, token, expiresAt };
}

export function listApiKeys(
  ctx: Ctx,
  actor: Actor,
): Array<{
  id: string;
  name: string;
  prefix: string;
  scopes: Scope[];
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
  state: 'active' | 'expired' | 'revoked';
}> {
  require(actor, 'developers.read');
  const now = nowIso(ctx);
  return ctx.db
    .all<{
      id: string;
      name: string;
      prefix: string;
      scopes_json: string;
      expires_at: string;
      revoked_at: string | null;
      last_used_at: string | null;
      created_at: string;
    }>(
      'SELECT id, name, prefix, scopes_json, expires_at, revoked_at, last_used_at, created_at FROM api_keys WHERE org_id = ? ORDER BY created_at DESC',
      actor.orgId,
    )
    .map((k) => ({
      ...k,
      scopes: json<Scope[]>(k.scopes_json, []),
      state: k.revoked_at ? 'revoked' : k.expires_at <= now ? 'expired' : 'active',
    }));
}

export function revokeApiKey(ctx: Ctx, actor: Actor, id: string): void {
  require(actor, 'developers.manage');
  const r = ctx.db.run(
    'UPDATE api_keys SET revoked_at = ? WHERE org_id = ? AND id = ? AND revoked_at IS NULL',
    nowIso(ctx),
    actor.orgId,
    id,
  );
  if (
    r.changes === 0 &&
    !ctx.db.get('SELECT 1 FROM api_keys WHERE org_id = ? AND id = ?', actor.orgId, id)
  )
    throw notFound();
  audit(ctx, actor, 'api_key.revoked', { type: 'api_key', id });
}

export interface KeyPrincipal {
  keyId: string;
  actor: Actor;
  scopes: Scope[];
}

/** Resolve a bearer key. The creator must still be a member; role is capped by their current role. */
export function authenticateApiKey(ctx: Ctx, token: string): KeyPrincipal | null {
  if (!/^cvk_[A-Za-z0-9x]{8}_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const k = ctx.db.get<{
    id: string;
    org_id: string;
    scopes_json: string;
    expires_at: string;
    revoked_at: string | null;
    created_by: string;
  }>(
    'SELECT id, org_id, scopes_json, expires_at, revoked_at, created_by FROM api_keys WHERE key_hash = ?',
    sha256(token),
  );
  if (!k || k.revoked_at || k.expires_at <= nowIso(ctx)) return null;
  const m = ctx.db.get<{ role: Role }>(
    'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?',
    k.org_id,
    k.created_by,
  );
  if (!m) return null;
  const scopes = json<Scope[]>(k.scopes_json, ['read']);
  const keyRole = scopes.map((s) => SCOPE_ROLE[s]).sort((a, b) => RANK[b] - RANK[a])[0] ?? 'viewer';
  const role = RANK[keyRole] <= RANK[m.role] ? keyRole : m.role;
  ctx.db.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', nowIso(ctx), k.id);
  return {
    keyId: k.id,
    scopes,
    actor: { userId: k.created_by, orgId: k.org_id, role, source: 'api' },
  };
}

export function logApiRequest(
  ctx: Ctx,
  orgId: string,
  keyId: string | null,
  channel: 'rest' | 'mcp',
  method: string,
  path: string,
  status: number,
  ms: number,
  requestId: string,
): void {
  ctx.db.run(
    'INSERT INTO api_requests (id, org_id, api_key_id, channel, method, path, status, duration_ms, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId(),
    orgId,
    keyId,
    channel,
    method,
    path.replace(/[0-9a-f-]{36}/g, ':id').slice(0, 200),
    status,
    ms,
    requestId,
    nowIso(ctx),
  );
}

export function listApiRequests(
  ctx: Ctx,
  actor: Actor,
  filter: 'all' | 'ok' | 'error' = 'all',
): Array<{
  id: string;
  channel: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  request_id: string;
  created_at: string;
  key_name: string | null;
}> {
  require(actor, 'developers.read');
  const cond =
    filter === 'ok' ? 'AND r.status < 400' : filter === 'error' ? 'AND r.status >= 400' : '';
  return ctx.db.all(
    `SELECT r.*, k.name AS key_name FROM api_requests r LEFT JOIN api_keys k ON k.id = r.api_key_id WHERE r.org_id = ? ${cond} ORDER BY r.created_at DESC, r.rowid DESC LIMIT 100`,
    actor.orgId,
  );
}
