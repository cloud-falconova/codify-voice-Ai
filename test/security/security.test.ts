/**
 * Security regression checks run against the real HTTP server:
 * output escaping, open redirects, injection-shaped input, header coverage, rate limiting,
 * secret leakage into HTML/API, method/route probing and body limits.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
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
  setLogSink(() => {}, false);
  await close();
});

const XSS = `<script>alert(1)</script>"'><img src=x onerror=alert(2)>`;

test('stored XSS payloads are escaped everywhere they render', async () => {
  const c = new Client(base);
  await signupViaHttp(c, 'xss@example.test', XSS);
  const a = await c.api('POST', '/api/agents', {
    name: `Agent ${XSS}`.slice(0, 60),
    purpose: 'inbound_receptionist',
    businessName: XSS.slice(0, 80),
    locales: ['en-IN'],
  });
  const id = a.json().data.id;
  await c.post('/app/contacts/lists', { name: `List ${XSS}`.slice(0, 60) });
  for (const p of [
    '/app',
    '/app/agents',
    `/app/agents/${id}/build`,
    `/app/agents/${id}/build?tab=identity`,
    '/app/contacts',
    `/app/search?q=${encodeURIComponent(XSS)}`,
    `/app/agents?q=${encodeURIComponent(XSS)}`,
  ]) {
    const r = await c.get(p);
    assert.equal(r.status, 200, p);
    assert.ok(!r.text.includes('<script>alert(1)</script>'), `raw script in ${p}`);
    assert.ok(!/<img src=x onerror/i.test(r.text), `raw img in ${p}`);
  }
  const notice = await c.get(`/app?notice=saved&msg=${encodeURIComponent(XSS)}`);
  assert.ok(!notice.text.includes('<script>alert(1)</script>'));
});

test('no open redirects through ?next or form fields', async () => {
  const c = new Client(base);
  await c.get('/signup');
  await c.post('/signup', { name: 'R', email: 'redir@example.test', password: 'password1234' });
  await c.get('/login');
  for (const next of [
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    'javascript:alert(1)',
  ]) {
    const r = await c.post('/login', {
      email: 'redir@example.test',
      password: 'password1234',
      next,
    });
    assert.ok(
      r.location === '/app' || r.location?.startsWith('/app'),
      `next=${next} → ${r.location}`,
    );
    await c.post('/logout', {});
    await c.get('/login');
  }
});

test('injection-shaped input is treated as data', async () => {
  const c = new Client(base);
  await signupViaHttp(c, 'sqli@example.test');
  const evil = `' OR 1=1; DROP TABLE agents; --`;
  assert.equal((await c.get(`/app/agents?q=${encodeURIComponent(evil)}`)).status, 200);
  assert.equal(
    (
      await c.api(
        'GET',
        `/api/conversations?direction=${encodeURIComponent(evil)}&sort=${encodeURIComponent('started_at; DROP TABLE x')}&from=${encodeURIComponent(evil)}`,
      )
    ).status,
    200,
  );
  assert.equal((await c.api('GET', `/api/agents/${encodeURIComponent(evil)}`)).status, 404);
  assert.ok(ctx.db.get("SELECT name FROM sqlite_master WHERE name = 'agents'"), 'table intact');
  const proto = await c.req('POST', '/app/agents/new', {
    '__proto__[admin]': '1',
    'constructor[prototype][x]': '1',
    name: 'Proto test',
    purpose: 'inbound_receptionist',
    businessName: 'B',
    locales: 'en-IN',
  });
  assert.ok(proto.status === 303 || proto.status === 400);
  assert.equal(({} as Record<string, unknown>).admin, undefined);
});

test('security headers on pages, API, errors and static assets', async () => {
  const c = new Client(base);
  for (const p of ['/login', '/api/agents', '/does-not-exist', '/assets/app.css', '/healthz']) {
    const r = await c.get(p);
    assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'self'/, p);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', p);
    assert.equal(r.headers.get('x-frame-options'), 'DENY', p);
    assert.ok(r.headers.get('x-request-id'), p);
  }
  const csp = (await c.get('/login')).headers.get('content-security-policy')!;
  assert.ok(!csp.includes('unsafe-inline') && !csp.includes('unsafe-eval'));
  const cookie = (await fetch(`${base}/login`)).headers.getSetCookie().join(';');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
});

test('secrets never appear in HTML or API responses after creation, nor in logs', async () => {
  const c = new Client(base);
  await signupViaHttp(c, 'secrets@example.test');
  await c.get('/app/settings?tab=credentials');
  await c.post('/app/settings/credentials', {
    name: 'crm token',
    secret: 'sk_test_SUPERSECRET123',
  });
  const k = await c.api('POST', '/api/developers/keys', {
    name: 'leak check',
    scopes: ['read'],
    expiresInDays: 7,
  });
  const token = k.json().data.token as string;
  for (const p of [
    '/app/settings?tab=credentials',
    '/app/settings?tab=connections',
    '/app/developers?tab=keys',
    '/app/developers?tab=webhooks',
  ]) {
    const r = await c.get(p);
    assert.ok(!r.text.includes('SUPERSECRET'), p);
    assert.ok(!r.text.includes(token), p);
    assert.ok(!/whsec_[A-Za-z0-9_-]{20,}/.test(r.text), `signing secret visible on ${p}`);
  }
  for (const p of ['/api/connectors', '/api/developers/keys', '/api/sources']) {
    const r = await c.api('GET', p);
    assert.ok(
      !r.text.includes('SUPERSECRET') &&
        !r.text.includes(token) &&
        !/whsec_[A-Za-z0-9_-]{20,}/.test(r.text),
      p,
    );
  }
  const joined = logs.join('\n');
  assert.ok(
    !joined.includes('SUPERSECRET') && !joined.includes(token) && !joined.includes('password1234'),
  );
});

test('method probing, unknown routes and oversized bodies are handled safely', async () => {
  const c = new Client(base);
  await signupViaHttp(c, 'probe@example.test');
  assert.equal((await c.req('DELETE', '/api/agents', {}, { json: true })).status, 405);
  assert.equal((await c.get('/app/../../etc/passwd')).status, 404);
  assert.equal((await c.get('/assets/../package.json')).status, 404);
  const big = await c.req(
    'POST',
    '/api/agents',
    { name: 'x'.repeat(2 * 1024 * 1024) },
    { json: true },
  );
  assert.equal(big.status, 413);
  const badJson = await fetch(`${base}/api/agents`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: Object.entries(c.jar)
        .map(([k, v]) => `${k}=${v}`)
        .join('; '),
      'x-csrf-token': c.csrf,
    },
    body: '{not json',
  });
  assert.equal(badJson.status, 400);
});

// Runs last: it deliberately exhausts the login limit for this client IP.
test('auth endpoints are rate limited', async () => {
  const c = new Client(base);
  await c.get('/login');
  let limited = false;
  for (let i = 0; i < 25 && !limited; i++) {
    const r = await c.post('/login', {
      email: `nobody${i}@example.test`,
      password: 'wrong-password1',
    });
    if (r.status === 429) limited = true;
  }
  assert.ok(limited, 'login should return 429 after repeated attempts');
});
