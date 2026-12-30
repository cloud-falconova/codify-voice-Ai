import type { AddressInfo } from 'node:net';
import { createContext } from '../src/app.ts';
import * as agents from '../src/domain/agents.ts';
import * as auth from '../src/domain/auth.ts';
import type { Actor, Ctx, Role } from '../src/domain/context.ts';
import * as orgs from '../src/domain/orgs.ts';
import { createAppServer } from '../src/http/server.ts';
import { ManualClock } from '../src/lib/clock.ts';
import type { Adapters } from '../src/adapters/index.ts';

/** Wednesday 11:00 IST — inside default business hours. */
export const OPEN_TIME = '2026-01-07T05:30:00.000Z';

export function testCtx(opts: { clock?: ManualClock; adapters?: Partial<Adapters> } = {}): {
  ctx: Ctx;
  clock: ManualClock;
} {
  const clock = opts.clock ?? new ManualClock(OPEN_TIME);
  const ctx = createContext({
    config: { databasePath: ':memory:', env: 'test', publicBaseUrl: 'http://test.local' },
    clock,
    adapters: { toolTimeoutMs: 40, ...opts.adapters },
  });
  return { ctx, clock };
}

let seq = 0;
export async function makeOrg(
  ctx: Ctx,
  name = 'Org',
): Promise<{ actor: Actor; userId: string; orgId: string; email: string }> {
  const email = `user${++seq}-${Date.now()}@example.test`;
  const u = await auth.signup(ctx, { name: `${name} owner`, email, password: 'password1234' });
  const { orgId } = orgs.createOrganization(ctx, u.userId!, {
    orgName: name,
    businessType: 'clinic',
    country: 'IN',
    timezone: 'Asia/Kolkata',
    acceptTerms: true,
    creationKey: `ck-${seq}-${Date.now()}`,
  });
  return {
    actor: { userId: u.userId!, orgId, role: 'owner', source: 'web' },
    userId: u.userId!,
    orgId,
    email,
  };
}

export async function addMember(ctx: Ctx, orgId: string, role: Role): Promise<Actor> {
  const email = `member${++seq}@example.test`;
  const u = await auth.signup(ctx, { name: 'Member', email, password: 'password1234' });
  ctx.db.run(
    'INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
    orgId,
    u.userId!,
    role,
    new Date().toISOString(),
  );
  return { userId: u.userId!, orgId, role, source: 'web' };
}

export const FACT = {
  id: 'hours',
  topic: 'hours',
  question: 'What are your opening hours?',
  answer: 'We are open 9 am to 6 pm.',
  status: 'approved' as const,
};

/** Agent with one approved fact, both languages; optionally published and instant-enabled. */
export function makeAgent(
  ctx: Ctx,
  actor: Actor,
  opts: { publish?: boolean; instant?: boolean; inbound?: boolean } = {},
): string {
  const a = agents.createAgent(ctx, actor, {
    name: 'Front desk',
    purpose: 'inbound_receptionist',
    businessName: 'Sunrise Clinic',
    locales: ['te-IN', 'en-IN'],
  });
  const v = agents.getAgent(ctx, actor, a.id);
  v.draft.facts = [FACT];
  if (opts.instant) v.draft.modes.instant = true;
  if (opts.inbound === false) v.draft.modes.inbound = false;
  agents.saveDraft(ctx, actor, a.id, v.draft, v.draft_revision);
  if (opts.publish) publishNow(ctx, actor, a.id);
  return a.id;
}

export function publishNow(ctx: Ctx, actor: Actor, id: string): number {
  const p = agents.publishPreview(ctx, actor, id);
  if (!p.canPublish)
    throw new Error(
      `cannot publish: ${JSON.stringify(p.issues.filter((i) => i.severity === 'blocker'))}`,
    );
  return agents.publish(ctx, actor, id, { confirm: true, previewToken: p.previewToken })
    .version_number;
}

/** Minimal HTTP client with cookie jar and CSRF extraction. */
export class Client {
  jar: Record<string, string> = {};
  csrf = '';
  readonly base: string;
  constructor(base: string) {
    this.base = base;
  }
  async req(
    method: string,
    path: string,
    body?: Record<string, string> | object,
    opts: { json?: boolean; headers?: Record<string, string> } = {},
  ) {
    const headers: Record<string, string> = {
      cookie: Object.entries(this.jar)
        .map(([k, v]) => `${k}=${v}`)
        .join('; '),
      ...opts.headers,
    };
    let payload: string | undefined;
    if (body !== undefined) {
      if (opts.json) {
        headers['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      } else {
        headers['content-type'] = 'application/x-www-form-urlencoded';
        payload = new URLSearchParams(body as Record<string, string>).toString();
      }
    }
    if (method !== 'GET' && this.csrf && !headers['x-csrf-token'])
      headers['x-csrf-token'] = this.csrf;
    const r = await fetch(this.base + path, { method, headers, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (v === '' || /Max-Age=0/.test(c)) delete this.jar[k];
      else this.jar[k] = v;
    }
    const text = await r.text();
    const m = /name="csrf-token" content="([^"]+)"|name="_csrf" value="([^"]+)"/.exec(text);
    if (m) this.csrf = m[1] ?? m[2];
    return {
      status: r.status,
      location: r.headers.get('location'),
      text,
      headers: r.headers,
      json: () => JSON.parse(text),
    };
  }
  get(p: string) {
    return this.req('GET', p);
  }
  post(p: string, body: Record<string, string> = {}) {
    return this.req('POST', p, body);
  }
  api(method: string, p: string, body?: object) {
    return this.req(method, p, method === 'GET' ? undefined : (body ?? {}), { json: true });
  }
}

export async function startServer(ctx: Ctx): Promise<{ base: string; close: () => Promise<void> }> {
  const { server } = createAppServer(ctx);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

/** Sign up + onboard through the real HTTP UI. */
export async function signupViaHttp(c: Client, email: string, org = 'HTTP Org'): Promise<void> {
  await c.get('/signup');
  await c.post('/signup', { name: 'Tester', email, password: 'password1234' });
  await c.get('/login');
  const r = await c.post('/login', { email, password: 'password1234' });
  if (r.status !== 303) throw new Error(`login failed ${r.status}`);
  const ob = await c.get('/onboarding');
  const ck = /name="creationKey" value="([^"]+)"/.exec(ob.text)![1];
  const done = await c.post('/onboarding', {
    creationKey: ck,
    orgName: org,
    businessType: 'clinic',
    country: 'IN',
    timezone: 'Asia/Kolkata',
    acceptTerms: 'on',
  });
  if (done.status !== 303) throw new Error(`onboarding failed ${done.status}`);
  await c.get('/app');
}
