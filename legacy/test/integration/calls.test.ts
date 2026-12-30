import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as agents from '../../src/domain/agents.ts';
import { balance } from '../../src/domain/billing.ts';
import * as conv from '../../src/domain/conversations.ts';
import * as inbound from '../../src/domain/inbound.ts';
import { computeMetrics } from '../../src/domain/metrics.ts';
import { readSecret } from '../../src/domain/secrets.ts';
import { AppError } from '../../src/lib/errors.ts';
import { makeAgent, makeOrg, testCtx } from '../helpers.ts';

async function setup(opts: { publish?: boolean } = { publish: true }) {
  const t = testCtx();
  const o = await makeOrg(t.ctx);
  const agentId = makeAgent(t.ctx, o.actor, { publish: opts.publish });
  const num = inbound.addSimulatedNumber(t.ctx, o.actor, 'Main');
  const routeId = inbound.upsertRoute(t.ctx, o.actor, {
    phoneNumberId: num.id,
    agentId,
    enabled: true,
    respectBusinessHours: true,
    fallback: 'take_message',
    maxConcurrent: 1,
  });
  return { ...t, ...o, agentId, num, routeId };
}

const counts = (ctx: ReturnType<typeof testCtx>['ctx'], orgId: string) => ({
  sessions: ctx.db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM call_sessions WHERE org_id = ?',
    orgId,
  )!.n,
  charges: ctx.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM ledger_entries WHERE org_id = ? AND kind = 'charge'",
    orgId,
  )!.n,
  openLeases: ctx.db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM channel_leases WHERE org_id = ? AND released_at IS NULL',
    orgId,
  )!.n,
  held: ctx.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM usage_reservations WHERE org_id = ? AND status = 'held'",
    orgId,
  )!.n,
});

for (const delivery of ['normal', 'replay', 'late_events'] as const) {
  test(`inbound simulator (${delivery}): exactly one session and one charge, lease and reservation released`, async () => {
    const { ctx, actor, orgId, routeId } = await setup();
    const dialsBefore = (ctx.adapters.telephony as unknown as { dialCount: number }).dialCount;
    const r = await inbound.simulateInboundCall(ctx, actor, {
      routeId,
      delivery,
      language: 'en-IN',
      calendarScenario: 'normal',
    });
    assert.deepEqual(counts(ctx, orgId), { sessions: 1, charges: 1, openLeases: 0, held: 0 });
    if (delivery === 'replay')
      assert.ok(r.deliveries.filter((d) => d.result === 'duplicate').length >= 3);
    if (delivery === 'late_events') {
      assert.ok(r.deliveries.some((d) => d.result === 'ignored_stale'));
      assert.ok(r.deliveries.some((d) => d.result === 'ignored_already_final'));
    }
    const d = conv.getConversation(ctx, actor, r.sessionId!);
    assert.equal(d.session.status, 'finalized');
    assert.equal(d.outcome!.disposition, 'booked');
    assert.equal(d.session.mode, 'simulated');
    const charge = -d.ledger[0].amount_paise;
    assert.equal(charge, Math.ceil((d.session.duration_sec! * 150) / 60));
    assert.equal(balance(ctx, orgId).ledgerPaise, 50000 - charge);
    assert.equal(
      (ctx.adapters.telephony as unknown as { dialCount: number }).dialCount,
      dialsBefore,
      'no outbound connection',
    );
    const m = computeMetrics(ctx, actor);
    assert.equal(m.attempted, 1);
    assert.equal(m.connectRate.value, 1);
    assert.equal(m.costPaise, charge);
    assert.equal(
      computeMetrics(ctx, actor, { mode: 'live' }).connectRate.value,
      null,
      'no live data → "—"',
    );
  });
}

test('routing disabled / unpublished agent explains why instead of answering', async () => {
  const { ctx, actor, routeId, num, agentId } = await setup({ publish: false });
  const st = inbound.inboundStatus(ctx, actor.orgId);
  assert.equal(st.routes[0].answering, false);
  assert.ok(st.routes[0].reasons.includes('Agent has no published version.'));
  await assert.rejects(
    inbound.simulateInboundCall(ctx, actor, {
      routeId,
      delivery: 'normal',
      language: 'en-IN',
      calendarScenario: 'normal',
    }),
    (e: AppError) => e.code === 'route_not_ready' && /no published version/.test(e.message),
  );
  inbound.upsertRoute(ctx, actor, {
    phoneNumberId: num.id,
    agentId,
    enabled: false,
    respectBusinessHours: true,
    fallback: 'take_message',
    maxConcurrent: 1,
  });
  assert.ok(
    inbound.inboundStatus(ctx, actor.orgId).routes[0].reasons.includes('Route is turned off.'),
  );
});

test('outside business hours goes to fallback: missed session, callback task, no charge', async () => {
  const { ctx, clock, actor, orgId, routeId } = await setup();
  clock.set('2026-01-07T16:00:00Z'); // 21:30 IST
  const r = await inbound.simulateInboundCall(ctx, actor, {
    routeId,
    delivery: 'normal',
    language: 'en-IN',
    calendarScenario: 'normal',
  });
  assert.match(r.outcome, /fallback/);
  const c = counts(ctx, orgId);
  assert.equal(c.sessions, 1);
  assert.equal(c.charges, 0);
  assert.equal(conv.listCallbacks(ctx, actor)[0].reason, 'Missed: outside_hours');
});

test('webhook rejects bad signatures, stale timestamps and unknown numbers identically', async () => {
  const { ctx, orgId, num } = await setup();
  const conn = ctx.db.get<{ secret_ref: string }>(
    "SELECT secret_ref FROM provider_connections WHERE org_id = ? AND provider = 'fake'",
    orgId,
  )!;
  const secret = readSecret(ctx, orgId, conn.secret_ref);
  const body = JSON.stringify({
    event_id: 'e1',
    type: 'call.ringing',
    call_id: 'c1',
    occurred_at: new Date().toISOString(),
    from: '+919000000001',
    to: num.e164,
  });
  const ts = String(Math.floor(ctx.clock.now().getTime() / 1000));
  assert.equal(
    inbound.handleTelephonyWebhook(ctx, 'fake', body, {
      'x-codify-sim-timestamp': ts,
      'x-codify-sim-signature': 'bad',
    }).status,
    401,
  );
  const old = String(Number(ts) - 1000);
  assert.equal(
    inbound.handleTelephonyWebhook(ctx, 'fake', body, {
      'x-codify-sim-timestamp': old,
      'x-codify-sim-signature': ctx.adapters.telephony.sign(secret, old, body),
    }).body.error && true,
    true,
  );
  const unknown = body.replace(num.e164, '+914000099999');
  assert.equal(
    inbound.handleTelephonyWebhook(ctx, 'fake', unknown, {
      'x-codify-sim-timestamp': ts,
      'x-codify-sim-signature': ctx.adapters.telephony.sign(secret, ts, unknown),
    }).status,
    401,
  );
  assert.equal(inbound.handleTelephonyWebhook(ctx, 'exotel', body, {}).status, 404);
  const ok = inbound.handleTelephonyWebhook(ctx, 'fake', body, {
    'x-codify-sim-timestamp': ts,
    'x-codify-sim-signature': ctx.adapters.telephony.sign(secret, ts, body),
  });
  assert.equal(ok.body.result, 'session_created');
  assert.equal(
    ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM call_events')!.n,
    1,
    'only verified events persisted',
  );
});

test('capacity: a second concurrent call goes to fallback; in-flight call stays pinned to its version', async () => {
  const { ctx, actor, orgId, num, agentId } = await setup();
  const conn = ctx.db.get<{ secret_ref: string }>(
    "SELECT secret_ref FROM provider_connections WHERE org_id = ? AND provider = 'fake'",
    orgId,
  )!;
  const secret = readSecret(ctx, orgId, conn.secret_ref);
  const send = (ev: object) => {
    const body = JSON.stringify(ev);
    const ts = String(Math.floor(ctx.clock.now().getTime() / 1000));
    return inbound.handleTelephonyWebhook(ctx, 'fake', body, {
      'x-codify-sim-timestamp': ts,
      'x-codify-sim-signature': ctx.adapters.telephony.sign(secret, ts, body),
    });
  };
  const ev = (id: string, call: string, type = 'call.ringing') => ({
    event_id: id,
    type,
    call_id: call,
    occurred_at: '',
    from: '+919000000001',
    to: num.e164,
  });
  assert.equal(send(ev('a1', 'A')).body.result, 'session_created');
  assert.equal(send(ev('b1', 'B')).body.result, 'fallback_capacity_full');
  const a = agents.getAgent(ctx, actor, agentId);
  a.draft.facts[0].answer = 'changed';
  agents.saveDraft(ctx, actor, agentId, a.draft, a.draft_revision);
  const p = agents.publishPreview(ctx, actor, agentId);
  const v2 = agents.publish(ctx, actor, agentId, { confirm: true, previewToken: p.previewToken });
  const sA = ctx.db.get<{ agent_version_id: string }>(
    "SELECT agent_version_id FROM call_sessions WHERE external_key = 'A'",
  )!;
  assert.notEqual(sA.agent_version_id, v2.id, 'pinned to the version it started with');
  send({ ...ev('a2', 'A', 'call.completed'), duration_sec: 30 });
  assert.equal(send(ev('c1', 'C')).body.result, 'session_created', 'lease released');
});
