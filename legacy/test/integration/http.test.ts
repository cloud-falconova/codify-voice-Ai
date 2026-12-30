import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { requestPasswordReset } from '../../src/domain/auth.ts';
import { setLogSink } from '../../src/lib/log.ts';
import { Client, signupViaHttp, startServer, testCtx } from '../helpers.ts';

const { ctx } = testCtx();
let base = '';
let close: () => Promise<void>;
const logs: string[] = [];
before(async () => {
  setLogSink((l) => logs.push(l), true);
  ({ base, close } = await startServer(ctx));
});
after(async () => {
  setLogSink((l) => process.stdout.write(l + '\n'), false);
  await close();
});

async function userWithAgent(email: string) {
  const c = new Client(base);
  await signupViaHttp(c, email, `Org ${email}`);
  const created = await c.api('POST', '/api/agents', {
    name: 'Desk',
    purpose: 'inbound_receptionist',
    businessName: 'Biz',
    locales: ['en-IN'],
  });
  assert.equal(created.status, 201, created.text);
  return { c, agentId: created.json().data.id as string };
}

test('health and readiness endpoints', async () => {
  const c = new Client(base);
  assert.equal((await c.get('/healthz')).status, 200);
  assert.equal((await c.get('/readyz')).json().db, 'ok');
});

test('security headers, protected routes redirect, API requires auth', async () => {
  const c = new Client(base);
  const r = await c.get('/login');
  assert.match(r.headers.get('content-security-policy')!, /script-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  const app = await c.get('/app/agents');
  assert.equal(app.status, 303);
  assert.match(app.location!, /^\/login\?next=/);
  assert.equal((await c.get('/api/agents')).status, 401);
});

test('signup does not enumerate accounts; login errors are generic; no passwords in logs', async () => {
  const c = new Client(base);
  await c.get('/signup');
  const a = await c.post('/signup', {
    name: 'A',
    email: 'enum@example.test',
    password: 'password1234',
  });
  const b = await c.post('/signup', {
    name: 'B',
    email: 'enum@example.test',
    password: 'password5678',
  });
  assert.equal(a.location, b.location);
  assert.equal(a.location, '/login?notice=signup');
  await c.get('/login');
  const bad1 = await c.post('/login', { email: 'enum@example.test', password: 'wrong-password1' });
  const bad2 = await c.post('/login', {
    email: 'nobody@example.test',
    password: 'wrong-password1',
  });
  assert.equal(bad1.status, 401);
  assert.equal(bad2.status, 401);
  assert.ok(
    bad1.text.includes('Email or password is incorrect.') &&
      bad2.text.includes('Email or password is incorrect.'),
  );
  const weak = await c.post('/signup', {
    name: 'W',
    email: 'weak@example.test',
    password: 'short',
  });
  assert.equal(weak.status, 400);
  assert.ok(weak.text.includes('value="weak@example.test"'), 'preserves input');
  await c.get('/forgot-password');
  const f1 = await c.post('/forgot-password', { email: 'enum@example.test' });
  const f2 = await c.post('/forgot-password', { email: 'nobody@example.test' });
  assert.equal(f1.location, f2.location);
  const joined = logs.join('\n');
  assert.ok(!joined.includes('password1234') && !joined.includes('enum@example.test'));
});

test('CSRF and cross-origin writes are rejected', async () => {
  const { c } = await userWithAgent('csrf@example.test');
  const noToken = await c.req(
    'POST',
    '/api/agents',
    { name: 'X' },
    { json: true, headers: { 'x-csrf-token': 'nope' } },
  );
  assert.equal(noToken.status, 403);
  assert.equal(noToken.json().error.code, 'csrf_failed');
  const cross = await c.req(
    'POST',
    '/api/agents',
    { name: 'X' },
    { json: true, headers: { origin: 'https://evil.example' } },
  );
  assert.equal(cross.status, 403);
});

test('tenant isolation: user B cannot read or change user A data by direct id', async () => {
  const A = await userWithAgent('a-iso@example.test');
  const B = await userWithAgent('b-iso@example.test');
  const own = await A.c.api('GET', `/api/agents/${A.agentId}`);
  assert.equal(own.status, 200);
  for (const [m, p, body] of [
    ['GET', `/api/agents/${A.agentId}`],
    ['GET', `/api/agents/${A.agentId}/draft`],
    ['PATCH', `/api/agents/${A.agentId}/draft`, { revision: 1, draft: {} }],
    ['POST', `/api/agents/${A.agentId}/publish`, {}],
    ['GET', `/api/agents/${A.agentId}/versions`],
    ['GET', `/api/conversations/00000000-0000-4000-8000-000000000000`],
    ['GET', `/api/call-jobs/${A.agentId}`],
    ['PATCH', `/api/leads/${A.agentId}/outcome`, { status: 'qualified', reason: 'hacking it' }],
    ['GET', `/api/exports/${A.agentId}?token=x`],
  ] as Array<[string, string, object?]>) {
    const r = await B.c.api(m, p, body);
    assert.equal(r.status, 404, `${m} ${p} → ${r.status}`);
    assert.equal(r.json().error.message, 'Not found.');
  }
  const page = await B.c.get(`/app/agents/${A.agentId}/build`);
  assert.equal(page.status, 404);
  const list = await B.c.api('GET', '/api/agents');
  assert.ok(!list.text.includes(A.agentId));
  const switchTry = await B.c.post('/app/switch-workspace', {
    orgId: ctx.db.get<{ org_id: string }>('SELECT org_id FROM agents WHERE id = ?', A.agentId)!
      .org_id,
  });
  assert.equal(switchTry.status, 404, 'workspace switch checks membership');
});

test('API contract: draft ETag concurrency, typed field errors, publish preview/confirm, gated top-up', async () => {
  const { c, agentId } = await userWithAgent('api@example.test');
  const d = await c.api('GET', `/api/agents/${agentId}/draft`);
  assert.equal(d.headers.get('etag'), '"rev-1"');
  const draft = d.json().data.draft;
  draft.facts = [
    { id: 'f1', topic: 'hours', question: 'Opening hours?', answer: '9 to 6', status: 'approved' },
  ];
  const saved = await c.req(
    'PATCH',
    `/api/agents/${agentId}/draft`,
    { draft },
    { json: true, headers: { 'if-match': '"rev-1"' } },
  );
  assert.equal(saved.status, 200);
  const stale = await c.req(
    'PATCH',
    `/api/agents/${agentId}/draft`,
    { draft },
    { json: true, headers: { 'if-match': '"rev-1"' } },
  );
  assert.equal(stale.status, 409);
  const bad = await c.api('PATCH', `/api/agents/${agentId}/draft`, {
    revision: 2,
    draft: { ...draft, settings: { ...draft.settings, maxDurationSec: 5 } },
  });
  assert.equal(bad.status, 400);
  assert.ok(bad.json().error.fields['settings.maxDurationSec']);
  assert.ok(bad.json().error.request_id);
  const preview = await c.api('POST', `/api/agents/${agentId}/publish`, { confirm: false });
  assert.equal(preview.json().data.preview.canPublish, true);
  assert.equal(
    (await c.api('GET', `/api/agents/${agentId}/versions`)).json().data.versions.length,
    0,
  );
  const pub = await c.api('POST', `/api/agents/${agentId}/publish`, {
    confirm: true,
    previewToken: preview.json().data.preview.previewToken,
  });
  assert.equal(pub.json().data.published.version, 1);
  const again = await c.api('POST', `/api/agents/${agentId}/publish`, {
    confirm: true,
    previewToken: preview.json().data.preview.previewToken,
  });
  assert.equal(again.status, 409);
  assert.equal((await c.api('POST', '/api/billing/topup-intent', {})).status, 501);
  assert.equal(
    (await c.api('GET', '/api/developers/keys')).status,
    200,
    'developer keys are implemented (dashboard session)',
  );
  const conns = await c.api('GET', '/api/connectors');
  assert.ok(!conns.text.includes('whsec_'), 'secrets never returned');
  const reh = await c.api('POST', '/api/rehearsals', {
    agentId,
    source: 'version',
    channel: 'text',
    scenario: 'normal',
  });
  const turn = await c.api('POST', `/api/rehearsals/${reh.json().data.id}/turn`, {
    text: 'What are your opening hours?',
  });
  assert.equal(turn.json().data.reply, '9 to 6');
});

test('inbound simulation through HTTP, conversation API, export is short-lived and audited', async () => {
  const { c, agentId } = await userWithAgent('flow@example.test');
  const preview = await c.api('POST', `/api/agents/${agentId}/publish`, {});
  await c.api('POST', `/api/agents/${agentId}/publish`, {
    confirm: true,
    previewToken: preview.json().data.preview.previewToken,
  });
  const num = await c.api('POST', '/api/inbound/numbers', { label: 'Main' });
  const route = await c.api('POST', '/api/inbound/routes', {
    phoneNumberId: num.json().data.id,
    agentId,
    enabled: true,
    respectBusinessHours: false,
    fallback: 'take_message',
    maxConcurrent: 2,
  });
  const sim = await c.api('POST', '/api/inbound/simulate', {
    routeId: route.json().data.id,
    delivery: 'replay',
    language: 'en-IN',
    calendarScenario: 'normal',
  });
  assert.equal(sim.status, 200, sim.text);
  const sid = sim.json().data.sessionId;
  const detail = await c.api('GET', `/api/conversations/${sid}`);
  assert.equal(detail.json().data.outcome.disposition, 'booked');
  assert.equal(
    (await c.api('GET', `/api/conversations/${sid}/recording-link`)).json().data.available,
    false,
  );
  const list = await c.api('GET', '/api/conversations?direction=inbound');
  assert.equal(list.json().data.rows.length, 1);
  const ex = await c.api('POST', '/api/exports', { kind: 'conversations' });
  const { id, token } = ex.json().data;
  const dl = await c.get(`/api/exports/${id}?token=${token}`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-type')!, /text\/csv/);
  assert.ok(dl.text.includes(sid));
  assert.equal((await c.get(`/api/exports/${id}?token=wrong`)).status, 404);
  const audit = ctx.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM audit_events WHERE action = 'export.downloaded'",
  )!.n;
  assert.ok(audit >= 1);
  const html = await c.get(`/app/results/conversations?open=${sid}&dtab=events`);
  assert.equal(html.status, 200);
  assert.ok(html.text.includes('role="dialog"') && html.text.includes('call.completed'));
});

test('source webhook over HTTP: signed, deduped, replay-safe', async () => {
  const { c, agentId } = await userWithAgent('hook@example.test');
  const d = (await c.api('GET', `/api/agents/${agentId}/draft`)).json().data;
  d.draft.modes.instant = true;
  await c.api('PATCH', `/api/agents/${agentId}/draft`, { revision: d.revision, draft: d.draft });
  const pv = await c.api('POST', `/api/agents/${agentId}/publish`, {});
  await c.api('POST', `/api/agents/${agentId}/publish`, {
    confirm: true,
    previewToken: pv.json().data.preview.previewToken,
  });
  const src = (await c.api('POST', '/api/sources', { name: 'Form', agentId })).json().data;
  const { signSourceBody } = await import('../../src/domain/instant.ts');
  const body = JSON.stringify({
    event_id: 'evt-1',
    lead: { name: 'L', phone: '+919000000031' },
    consent: {
      granted: true,
      method: 'web_form',
      text: 'I agree to be called about this.',
      captured_at: ctx.clock.now().toISOString(),
    },
  });
  const ts = String(Math.floor(ctx.clock.now().getTime() / 1000));
  const post = (sig: string) =>
    fetch(`${base}/api/webhooks/sources/${src.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-codify-timestamp': ts,
        'x-codify-signature': sig,
      },
      body,
    });
  assert.equal((await post('00')).status, 401);
  const r1 = await post(signSourceBody(src.secret, ts, body));
  assert.equal(r1.status, 202);
  const r2 = await post(signSourceBody(src.secret, ts, body));
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).duplicate, true);
  const jobs = await c.api('GET', '/api/call-jobs');
  assert.equal(jobs.json().data.length, 1);
  const cancel = await c.api('PATCH', `/api/call-jobs/${jobs.json().data[0].id}`, {
    action: 'cancel',
  });
  assert.equal(cancel.json().data.status, 'canceled');
});

test('sign-out revokes the session server-side and clears cache; old cookie no longer works', async () => {
  const c = new Client(base);
  await signupViaHttp(c, 'logout@example.test');
  const cookie = { ...c.jar };
  const out = await c.post('/logout', {});
  assert.equal(out.location, '/login?notice=signed_out');
  assert.equal(out.headers.get('clear-site-data'), '"cache"');
  const replay = new Client(base);
  replay.jar = cookie;
  assert.equal((await replay.get('/app')).status, 303);
  assert.equal((await replay.api('GET', '/api/agents')).status, 401);
  const app = await c.get('/login');
  assert.equal(app.headers.get('cache-control'), 'no-store');
});

test('password reset: token works once and revokes other sessions', async () => {
  const c = new Client(base);
  await signupViaHttp(c, 'reset@example.test');
  const { token } = requestPasswordReset(ctx, 'reset@example.test');
  const r = new Client(base);
  await r.get(`/reset-password?token=${token}`);
  const ok = await r.post('/reset-password', { token: token!, password: 'newpassword123' });
  assert.equal(ok.location, '/login?notice=reset_done');
  const reuse = await r.post('/reset-password', { token: token!, password: 'newpassword456' });
  assert.equal(reuse.status, 400);
  assert.equal((await c.get('/app')).status, 303, 'existing session revoked');
});

test('viewer role: read-only UI and masked phone numbers', async () => {
  const { c } = await userWithAgent('owner-v@example.test');
  const inv = await c.get('/app/settings?tab=members');
  assert.equal(inv.status, 200);
  const created = await c.post('/app/settings/members/invite', {
    email: 'viewer-v@example.test',
    role: 'viewer',
  });
  const link = /\/invite\?token=([A-Za-z0-9_-]+)/.exec(created.text)![1];
  const v = new Client(base);
  await v.get('/signup');
  await v.post('/signup', { name: 'V', email: 'viewer-v@example.test', password: 'password1234' });
  await v.get('/login');
  await v.post('/login', { email: 'viewer-v@example.test', password: 'password1234' });
  await v.get(`/invite?token=${link}`);
  const acc = await v.post('/invite', { token: link });
  assert.equal(acc.location, '/app');
  const agents = await v.api('GET', '/api/agents');
  const id = agents.json().data[0].id;
  const build = await v.get(`/app/agents/${id}/build`);
  assert.ok(build.text.includes('Read-only: your role cannot edit agents'));
  assert.equal(
    (
      await v.api('POST', '/api/agents', {
        name: 'nope',
        purpose: 'inbound_receptionist',
        businessName: 'x',
        locales: ['en-IN'],
      })
    ).status,
    403,
  );
});
