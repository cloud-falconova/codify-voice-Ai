import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import * as apikeys from '../../src/domain/apikeys.ts';
import { Client, signupViaHttp, startServer, testCtx } from '../helpers.ts';

const { ctx, clock } = testCtx();
let base = '';
let close: () => Promise<void>;
before(async () => ({ base, close } = await startServer(ctx)));
after(async () => close());

const call = (token: string, method: string, path: string, body?: unknown) =>
  fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({
    status: r.status,
    json: await r.json().catch(() => null),
    headers: r.headers,
  }));
const mcp = (token: string, method: string, params?: unknown, id = 1) =>
  call(token, 'POST', '/api/mcp', { jsonrpc: '2.0', id, method, params });

async function workspace(email: string) {
  const c = new Client(base);
  await signupViaHttp(c, email, `Org ${email}`);
  const a = await c.api('POST', '/api/agents', {
    name: 'Desk',
    purpose: 'inbound_receptionist',
    businessName: 'Biz',
    locales: ['en-IN'],
  });
  const agentId = a.json().data.id as string;
  const key = async (scopes: string[], extra: Record<string, unknown> = {}) => {
    const r = await c.api('POST', '/api/developers/keys', {
      name: `k-${scopes.join('-')}`,
      scopes,
      expiresInDays: 30,
      ...extra,
    });
    assert.equal(r.status, 201, r.text);
    return r.json().data as { id: string; token: string };
  };
  return { c, agentId, key };
}

test('API keys: read-only by default, scopes enforced, dashboard-only endpoints refused, hashed at rest', async () => {
  const w = await workspace('dev1@example.test');
  const ro = await w.key([]);
  const row = ctx.db.get<{ key_hash: string; scopes_json: string }>(
    'SELECT key_hash, scopes_json FROM api_keys WHERE id = ?',
    ro.id,
  )!;
  assert.notEqual(row.key_hash, ro.token);
  assert.deepEqual(JSON.parse(row.scopes_json), ['read']);
  assert.equal((await call(ro.token, 'GET', '/api/agents')).status, 200);
  const pub = await call(ro.token, 'POST', `/api/agents/${w.agentId}/publish`, {});
  assert.equal(pub.status, 403);
  assert.equal(pub.json.error.code, 'insufficient_scope');
  assert.equal(
    (await call(ro.token, 'POST', '/api/exports', { kind: 'leads' })).status,
    403,
    'exports are dashboard-only',
  );
  assert.equal(
    (await call(ro.token, 'GET', '/api/developers/keys')).status,
    403,
    'keys cannot manage keys',
  );
  assert.equal((await call('cvk_badbadba_' + 'x'.repeat(30), 'GET', '/api/agents')).status, 401);
  const noConsent = await w.c.api('POST', '/api/developers/keys', {
    name: 'calls',
    scopes: ['calls:write'],
    expiresInDays: 30,
  });
  assert.equal(noConsent.status, 400, 'calls:write needs consent attestation');
  const logged = ctx.db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM api_requests WHERE api_key_id = ?',
    ro.id,
  )!.n;
  assert.ok(logged >= 4);
});

test('API keys: build scope publishes with preview/confirm; revoked and expired keys stop working; cross-tenant ids are 404', async () => {
  const w = await workspace('dev2@example.test');
  const other = await workspace('dev3@example.test');
  const build = await w.key(['read', 'agents:write']);
  const pv = await call(build.token, 'POST', `/api/agents/${w.agentId}/publish`, {});
  assert.equal(pv.status, 200);
  const done = await call(build.token, 'POST', `/api/agents/${w.agentId}/publish`, {
    confirm: true,
    previewToken: pv.json.data.preview.previewToken,
  });
  assert.equal(done.json.data.published.version, 1);
  assert.equal((await call(build.token, 'GET', `/api/agents/${other.agentId}`)).status, 404);
  assert.equal(
    (await call(build.token, 'POST', `/api/agents/${other.agentId}/publish`, {})).status,
    404,
  );
  apikeys.revokeApiKey(
    ctx,
    {
      userId: ctx.db.get<{ created_by: string }>(
        'SELECT created_by FROM api_keys WHERE id = ?',
        build.id,
      )!.created_by,
      orgId: ctx.db.get<{ org_id: string }>('SELECT org_id FROM api_keys WHERE id = ?', build.id)!
        .org_id,
      role: 'owner',
      source: 'web',
    },
    build.id,
  );
  assert.equal((await call(build.token, 'GET', '/api/agents')).status, 401);
  const short = await w.key([]);
  ctx.db.run(
    'UPDATE api_keys SET expires_at = ? WHERE id = ?',
    new Date(clock.now().getTime() - 1000).toISOString(),
    short.id,
  );
  assert.equal((await call(short.token, 'GET', '/api/agents')).status, 401);
});

test('MCP: initialize, scope-filtered tools, preview without side effects, confirm, bad token, operate tool with consent', async () => {
  const w = await workspace('mcp@example.test');
  const ro = await w.key([]);
  const init = await mcp(ro.token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  });
  assert.equal(init.json.result.serverInfo.name, 'codify-voice');
  const roTools = (await mcp(ro.token, 'tools/list')).json.result.tools.map(
    (t: { name: string }) => t.name,
  );
  assert.ok(
    roTools.includes('list_agents') &&
      !roTools.includes('publish_agent') &&
      !roTools.includes('queue_call'),
  );
  const denied = await mcp(ro.token, 'tools/call', {
    name: 'publish_agent',
    arguments: { agent_id: w.agentId },
  });
  assert.equal(denied.json.result.isError, true);
  const full = await w.key(['read', 'agents:write', 'calls:write'], {
    callingConsentAttested: true,
  });
  const preview = await mcp(full.token, 'tools/call', {
    name: 'publish_agent',
    arguments: { agent_id: w.agentId },
  });
  const pv = preview.json.result.structuredContent.result.preview;
  assert.equal(pv.canPublish, true);
  assert.equal(
    ctx.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM agent_versions WHERE agent_id = ?',
      w.agentId,
    )!.n,
    0,
    'preview has no side effects',
  );
  const tampered = pv.previewToken.replace(/.$/, (ch: string) => (ch === 'a' ? 'b' : 'a'));
  const bad = await mcp(full.token, 'tools/call', {
    name: 'publish_agent',
    arguments: { agent_id: w.agentId, confirm: true, preview_token: tampered },
  });
  assert.equal(bad.json.result.isError, true);
  const ok = await mcp(full.token, 'tools/call', {
    name: 'publish_agent',
    arguments: { agent_id: w.agentId, confirm: true, preview_token: pv.previewToken },
  });
  assert.equal(ok.json.result.structuredContent.result.published, 1);
  const dup = await mcp(full.token, 'tools/call', {
    name: 'publish_agent',
    arguments: { agent_id: w.agentId, confirm: true, preview_token: pv.previewToken },
  });
  assert.equal(dup.json.result.isError, true, 'single use');
  const q = await mcp(full.token, 'tools/call', {
    name: 'queue_call',
    arguments: {
      agent_id: w.agentId,
      name: 'L',
      phone: '+919333333333',
      consent_confirmed: true,
      consent_text: 'Agreed on our web form.',
      idempotency_key: 'mcp-call-0001',
    },
  });
  assert.equal(
    q.json.result.structuredContent.result.reason,
    'agent_not_ready',
    'eligibility rules apply (instant mode off)',
  );
  assert.equal((await mcp(full.token, 'nope')).json.error.code, -32601);
  const session = await fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
    body: '{}',
  });
  assert.notEqual(session.status, 200);
});
