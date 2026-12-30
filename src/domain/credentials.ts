import { checkEgressUrl } from '../adapters/webhookTransport.ts';
import { json } from '../db/db.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { arrayOf, int, obj, oneOf, parse, str } from '../lib/validate.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { require } from './rbac.ts';
import { maskedSecret, readSecret, storeSecret } from './secrets.ts';

/** Saved credentials: encrypted at rest, never returned after creation. */
export function createCredential(ctx: Ctx, actor: Actor, input: unknown): string {
  require(actor, 'credentials.manage');
  const d = parse(
    obj({
      name: str({ min: 2, max: 60, pattern: /^[\w .-]+$/ }),
      secret: str({ min: 8, max: 4000, trim: false }),
    }),
    input,
  );
  if (ctx.db.get('SELECT 1 FROM credentials WHERE org_id = ? AND name = ?', actor.orgId, d.name))
    throw conflict('A credential with this name exists.');
  const id = newId();
  ctx.db.run(
    'INSERT INTO credentials (id, org_id, name, secret_ref, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    id,
    actor.orgId,
    d.name,
    storeSecret(ctx, actor.orgId, d.secret),
    actor.userId,
    nowIso(ctx),
  );
  audit(ctx, actor, 'credential.created', { type: 'credential', id });
  return id;
}

export function listCredentials(
  ctx: Ctx,
  actor: Actor,
): Array<{
  id: string;
  name: string;
  masked: string;
  created_at: string;
  revoked_at: string | null;
  used_by: number;
}> {
  require(actor, 'credentials.manage');
  return ctx.db
    .all<{
      id: string;
      name: string;
      secret_ref: string;
      created_at: string;
      revoked_at: string | null;
    }>('SELECT * FROM credentials WHERE org_id = ? ORDER BY created_at DESC', actor.orgId)
    .map((c) => ({
      id: c.id,
      name: c.name,
      masked: maskedSecret(ctx, actor.orgId, c.secret_ref),
      created_at: c.created_at,
      revoked_at: c.revoked_at,
      used_by: ctx.db.get<{ n: number }>(
        'SELECT COUNT(*) n FROM http_actions WHERE credential_id = ?',
        c.id,
      )!.n,
    }));
}

export function revokeCredential(ctx: Ctx, actor: Actor, id: string): void {
  require(actor, 'credentials.manage');
  const r = ctx.db.run(
    'UPDATE credentials SET revoked_at = ? WHERE org_id = ? AND id = ? AND revoked_at IS NULL',
    nowIso(ctx),
    actor.orgId,
    id,
  );
  if (r.changes === 0) throw notFound();
  audit(ctx, actor, 'credential.revoked', { type: 'credential', id });
}

const HEADER_NAME = /^[A-Za-z0-9-]{1,60}$/;
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'cookie',
  'connection',
  'transfer-encoding',
]);

export const actionSchema = obj({
  name: str({ min: 2, max: 60, pattern: /^[a-z][a-z0-9_]{1,59}$/ }),
  whenToUse: str({ min: 10, max: 500 }),
  method: oneOf(['GET', 'POST'] as const),
  url: str({ min: 8, max: 500 }),
  headers: arrayOf(obj({ name: str({ max: 60 }), value: str({ max: 500 }) }), { max: 10 }),
  query: arrayOf(obj({ name: str({ max: 60 }), value: str({ max: 500 }) }), { max: 20 }),
  credentialId: str({ max: 64, optional: true }),
  timeoutMs: int({ min: 500, max: 10000 }),
});

const egress = (ctx: Ctx) => ({
  allowInsecureHttp: ctx.config.allowInsecureEgress,
  allowPrivateNetworks: ctx.config.allowPrivateEgress,
});

export async function saveHttpAction(
  ctx: Ctx,
  actor: Actor,
  input: unknown,
  id?: string,
): Promise<string> {
  require(actor, 'credentials.manage');
  const d = parse(actionSchema, input);
  for (const h of d.headers) {
    if (!HEADER_NAME.test(h.name) || FORBIDDEN_HEADERS.has(h.name.toLowerCase()))
      throw badRequest(`Header "${h.name}" is not allowed.`, { headers: 'Invalid header.' });
    if (/authorization|api[-_]?key|token|secret/i.test(h.name) && h.value)
      throw badRequest('Put secrets in a saved credential, not a plain header.', {
        headers: 'Use a credential for secrets.',
      });
  }
  const problem = await checkEgressUrl(d.url, egress(ctx));
  if (problem) throw badRequest(problem, { url: problem });
  if (
    d.credentialId &&
    !ctx.db.get(
      'SELECT 1 FROM credentials WHERE org_id = ? AND id = ? AND revoked_at IS NULL',
      actor.orgId,
      d.credentialId,
    )
  )
    throw notFound();
  const now = nowIso(ctx);
  if (id) {
    const r = ctx.db.run(
      'UPDATE http_actions SET name = ?, when_to_use = ?, method = ?, url = ?, headers_json = ?, query_json = ?, credential_id = ?, timeout_ms = ?, updated_at = ? WHERE org_id = ? AND id = ?',
      d.name,
      d.whenToUse,
      d.method,
      d.url,
      JSON.stringify(d.headers),
      JSON.stringify(d.query),
      d.credentialId || null,
      d.timeoutMs,
      now,
      actor.orgId,
      id,
    );
    if (r.changes === 0) throw notFound();
  } else {
    if (ctx.db.get('SELECT 1 FROM http_actions WHERE org_id = ? AND name = ?', actor.orgId, d.name))
      throw conflict('An action with this name exists.');
    id = newId();
    ctx.db.run(
      `INSERT INTO http_actions (id, org_id, name, when_to_use, method, url, headers_json, query_json, credential_id, timeout_ms, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actor.orgId,
      d.name,
      d.whenToUse,
      d.method,
      d.url,
      JSON.stringify(d.headers),
      JSON.stringify(d.query),
      d.credentialId || null,
      d.timeoutMs,
      actor.userId,
      now,
      now,
    );
  }
  audit(ctx, actor, 'http_action.saved', { type: 'http_action', id });
  return id;
}

export interface HttpActionRow {
  id: string;
  name: string;
  when_to_use: string;
  method: 'GET' | 'POST';
  url: string;
  headers_json: string;
  query_json: string;
  credential_id: string | null;
  timeout_ms: number;
  last_test_at: string | null;
  last_test_status: string | null;
  updated_at: string;
}

export function listHttpActions(ctx: Ctx, actor: Actor): HttpActionRow[] {
  require(actor, 'credentials.manage');
  return ctx.db.all<HttpActionRow>(
    'SELECT * FROM http_actions WHERE org_id = ? ORDER BY name',
    actor.orgId,
  );
}

/**
 * Explicit, user-initiated test request. Shows a dry-run summary first; only performs the
 * request when confirm=true. Egress is SSRF-guarded; redirects are not followed.
 */
export async function testHttpAction(
  ctx: Ctx,
  actor: Actor,
  id: string,
  confirm: boolean,
  body = '{}',
): Promise<{
  dryRun: { method: string; url: string; headers: string[] };
  executed: boolean;
  status?: number;
  ms?: number;
  error?: string;
  preview?: string;
}> {
  require(actor, 'credentials.manage');
  const a = ctx.db.get<HttpActionRow>(
    'SELECT * FROM http_actions WHERE org_id = ? AND id = ?',
    actor.orgId,
    String(id),
  );
  if (!a) throw notFound();
  const u = new URL(a.url);
  for (const q of json<Array<{ name: string; value: string }>>(a.query_json, []))
    u.searchParams.set(q.name, q.value);
  const headers: Record<string, string> = { 'user-agent': 'CodifyVoice-Actions/1' };
  for (const hh of json<Array<{ name: string; value: string }>>(a.headers_json, []))
    headers[hh.name] = hh.value;
  const dryRun = {
    method: a.method,
    url: u.toString(),
    headers: [
      ...Object.keys(headers),
      ...(a.credential_id ? ['authorization (from saved credential, hidden)'] : []),
    ],
  };
  if (!confirm) return { dryRun, executed: false };
  const problem = await checkEgressUrl(u.toString(), egress(ctx));
  if (problem) return { dryRun, executed: false, error: problem };
  if (a.credential_id) {
    const c = ctx.db.get<{ secret_ref: string; revoked_at: string | null }>(
      'SELECT secret_ref, revoked_at FROM credentials WHERE id = ?',
      a.credential_id,
    );
    if (!c || c.revoked_at) return { dryRun, executed: false, error: 'Credential is revoked.' };
    headers.authorization = `Bearer ${readSecret(ctx, actor.orgId, c.secret_ref)}`;
  }
  const started = Date.now();
  let out: { status?: number; error?: string; preview?: string };
  try {
    const r = await fetch(u, {
      method: a.method,
      headers: a.method === 'POST' ? { ...headers, 'content-type': 'application/json' } : headers,
      body: a.method === 'POST' ? body : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(a.timeout_ms),
    });
    const text = (await r.text()).slice(0, 500);
    out = { status: r.status, preview: text };
  } catch (e) {
    out = { error: e instanceof Error ? e.message : 'request failed' };
  }
  const ms = Date.now() - started;
  ctx.db.run(
    'UPDATE http_actions SET last_test_at = ?, last_test_status = ? WHERE id = ?',
    nowIso(ctx),
    out.status ? `HTTP ${out.status}` : `Error: ${out.error}`,
    a.id,
  );
  audit(
    ctx,
    actor,
    'http_action.tested',
    { type: 'http_action', id: a.id },
    { metadata: { status: out.status ?? null } },
  );
  return { dryRun, executed: true, ms, ...out };
}
