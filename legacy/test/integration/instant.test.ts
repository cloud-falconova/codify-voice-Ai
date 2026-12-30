import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addSuppression, revokeConsent } from '../../src/domain/consent.ts';
import * as instant from '../../src/domain/instant.ts';
import { readSecret } from '../../src/domain/secrets.ts';
import { workerTick } from '../../src/domain/worker.ts';
import { AppError } from '../../src/lib/errors.ts';
import type { FakeTelephony } from '../../src/adapters/telephony.ts';
import { makeAgent, makeOrg, testCtx } from '../helpers.ts';

async function setup() {
  const t = testCtx();
  const o = await makeOrg(t.ctx);
  const agentId = makeAgent(t.ctx, o.actor, { publish: true, instant: true });
  const src = instant.createLeadSource(t.ctx, o.actor, { name: 'Web form', agentId });
  const send = (payload: object, opts: { sig?: string; ts?: number } = {}) => {
    const body = JSON.stringify(payload);
    const ts = String(opts.ts ?? Math.floor(t.ctx.clock.now().getTime() / 1000));
    return instant.handleSourceWebhook(t.ctx, src.id, body, {
      'x-codify-timestamp': ts,
      'x-codify-signature': opts.sig ?? instant.signSourceBody(src.secret, ts, body),
    });
  };
  const lead = (id: string, phone = '+919000000001', consent = true) => ({
    event_id: id,
    lead: { name: 'Synthetic Lead', phone },
    consent: consent
      ? {
          granted: true,
          method: 'web_form',
          text: 'I agree to be called about my enquiry.',
          captured_at: t.ctx.clock.now().toISOString(),
        }
      : { granted: false, method: 'web_form', text: '', captured_at: '' },
  });
  return { ...t, ...o, agentId, src, send, lead, tel: t.ctx.adapters.telephony as FakeTelephony };
}

test('one signed event queues one call; identical replay neither duplicates nor calls again', async () => {
  const { ctx, send, lead, tel, orgId } = await setup();
  const r1 = send(lead('form-1'));
  assert.equal(r1.status, 202);
  assert.equal(r1.body.result, 'queued');
  const r2 = send(lead('form-1'));
  assert.equal(r2.status, 200);
  assert.equal(r2.body.duplicate, true);
  assert.equal(r2.body.receipt_id, r1.body.receipt_id);
  await workerTick(ctx, 'w1');
  await workerTick(ctx, 'w2');
  assert.equal(tel.dialCount, 1);
  const job = ctx.db.get<{ status: string; session_id: string }>(
    'SELECT status, session_id FROM call_jobs WHERE org_id = ?',
    orgId,
  )!;
  assert.equal(job.status, 'completed');
  assert.equal(
    ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM ledger_entries WHERE kind = 'charge' AND org_id = ?",
      orgId,
    )!.n,
    1,
  );
  assert.equal(
    ctx.db.get<{ disposition: string }>(
      'SELECT disposition FROM outcomes WHERE session_id = ?',
      job.session_id,
    )!.disposition,
    'booked',
  );
});

test('bad signature and stale timestamp are rejected before anything is stored', async () => {
  const { ctx, send, lead } = await setup();
  assert.equal(send(lead('x'), { sig: 'deadbeef' }).status, 401);
  assert.equal(
    send(lead('y'), { ts: Math.floor(ctx.clock.now().getTime() / 1000) - 3600 }).status,
    401,
  );
  assert.equal(ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM source_events')!.n, 0);
});

test('missing consent, DNC, invalid number, cap, budget handled safely', async () => {
  const { ctx, send, lead, orgId, tel } = await setup();
  assert.equal(send(lead('a', '+919000000001', false)).body.reason, 'no_consent');
  assert.equal(send(lead('b', '12345')).body.reason, 'invalid_number');
  addSuppression(ctx, orgId, '+919000000002', 'test', 'system');
  assert.equal(send(lead('c', '+919000000002')).body.reason, 'suppressed');
  ctx.db.run('UPDATE org_settings SET daily_outbound_cap = 1 WHERE org_id = ?', orgId);
  assert.equal(send(lead('d', '+919000000003')).body.result, 'queued');
  assert.equal(send(lead('e', '+919000000004')).body.reason, 'cap_reached');
  ctx.db.run('UPDATE org_settings SET daily_outbound_cap = 100 WHERE org_id = ?', orgId);
  ctx.db.run(
    "INSERT INTO ledger_entries (id, org_id, entry_key, kind, amount_paise, description, created_by, created_at) VALUES ('drain', ?, 'drain', 'adjustment', -49990, 'test drain', 'test', ?)",
    orgId,
    ctx.clock.now().toISOString(),
  );
  assert.equal(send(lead('f', '+919000000005')).body.reason, 'insufficient_balance');
  assert.equal(tel.dialCount, 0);
});

test('outside hours schedules for next opening; revoked consent and DNC are re-checked right before dialing', async () => {
  const { ctx, clock, send, lead, orgId, tel, actor } = await setup();
  clock.set('2026-01-07T16:00:00Z'); // 21:30 IST
  const r = send(lead('late'));
  assert.equal(r.body.result, 'scheduled');
  assert.equal(r.body.run_at, '2026-01-08T03:30:00.000Z');
  await workerTick(ctx);
  assert.equal(tel.dialCount, 0, 'not due yet');
  clock.set('2026-01-08T04:00:00Z');
  const contact = ctx.db.get<{ id: string }>('SELECT id FROM contacts WHERE org_id = ?', orgId)!;
  revokeConsent(ctx, actor, contact.id, 'asked');
  await workerTick(ctx);
  assert.equal(tel.dialCount, 0);
  assert.equal(
    ctx.db.get<{ status: string }>('SELECT status FROM call_jobs WHERE org_id = ?', orgId)!.status,
    'canceled',
  );
  // DNC added after queueing but job somehow still queued → blocked at pre-dial check
  const r2 = send(lead('n2', '+919000000007'));
  ctx.db.run(
    "INSERT INTO suppression_entries (id, org_id, phone_e164, reason, created_by, created_at) VALUES ('s', ?, '+919000000007', 'late', 'x', ?)",
    orgId,
    ctx.clock.now().toISOString(),
  );
  await workerTick(ctx);
  assert.equal(tel.dialCount, 0);
  assert.match(
    ctx.db.get<{ status_reason: string }>(
      'SELECT status_reason FROM call_jobs WHERE id = ?',
      String(r2.body.job_id),
    )!.status_reason,
    /do-not-call/,
  );
});

test('no answer retries within limits without duplicate dials; cancel is idempotent; manual job needs idempotency', async () => {
  const { ctx, clock, send, lead, orgId, tel, actor, agentId } = await setup();
  const r = send(lead('na', '+919000000010')); // …0 → no answer
  await workerTick(ctx);
  let job = ctx.db.get<{ status: string; attempts: number; run_at: string }>(
    'SELECT status, attempts, run_at FROM call_jobs WHERE id = ?',
    String(r.body.job_id),
  )!;
  assert.equal(job.status, 'queued');
  assert.equal(job.attempts, 1);
  await workerTick(ctx);
  assert.equal(tel.dialCount, 1, 'backoff respected');
  clock.advance(16 * 60 * 1000);
  await workerTick(ctx);
  job = ctx.db.get(
    'SELECT status, attempts, run_at FROM call_jobs WHERE id = ?',
    String(r.body.job_id),
  )!;
  assert.equal(job.status, 'no_answer');
  assert.equal(job.attempts, 2);
  assert.equal(tel.dialCount, 2);
  assert.equal(
    ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM ledger_entries WHERE kind = 'charge' AND org_id = ?",
      orgId,
    )!.n,
    0,
    'unanswered not charged',
  );
  assert.throws(
    () => instant.retryCallJob(ctx, actor, String(r.body.job_id)),
    (e: AppError) => /Retry limit/.test(e.message),
  );
  const input = {
    agentId,
    name: 'Manual',
    phone: '+919000000021',
    consentConfirmed: true,
    consentText: 'Agreed on the phone today.',
    idempotencyKey: 'manual-key-1',
  };
  const m1 = instant.createManualCallJob(ctx, actor, input);
  const m2 = instant.createManualCallJob(ctx, actor, input);
  assert.equal(m2.result, 'duplicate');
  assert.equal(m2.jobId, m1.jobId);
  assert.deepEqual(instant.cancelCallJob(ctx, actor, m1.jobId!), { status: 'canceled' });
  assert.deepEqual(instant.cancelCallJob(ctx, actor, m1.jobId!), { status: 'canceled' });
  await workerTick(ctx);
  assert.equal(tel.dialCount, 2);
});

test('stale dialing lease is reconciled, never blindly redialed', async () => {
  const { ctx, clock, send, lead, tel } = await setup();
  const r = send(lead('stale'));
  ctx.db.run(
    "UPDATE call_jobs SET status = 'dialing', lease_owner = 'dead', lease_expires_at = ?, attempts = 1 WHERE id = ?",
    ctx.clock.now().toISOString(),
    String(r.body.job_id),
  );
  clock.advance(1000);
  await workerTick(ctx);
  const j = ctx.db.get<{ status: string; status_reason: string }>(
    'SELECT status, status_reason FROM call_jobs WHERE id = ?',
    String(r.body.job_id),
  )!;
  assert.equal(j.status, 'failed');
  assert.match(j.status_reason, /operator review/);
  assert.equal(tel.dialCount, 0);
});

test('source secret is stored encrypted and rotation invalidates the old one', async () => {
  const { ctx, src, actor, lead } = await setup();
  const row = ctx.db.get<{ ciphertext: string }>(
    'SELECT s.ciphertext FROM secrets s JOIN lead_sources l ON l.secret_ref = s.id WHERE l.id = ?',
    src.id,
  )!;
  assert.ok(!row.ciphertext.includes(src.secret));
  const { secret } = instant.rotateSourceSecret(ctx, actor, src.id);
  const body = JSON.stringify(lead('rot'));
  const ts = String(Math.floor(ctx.clock.now().getTime() / 1000));
  assert.equal(
    instant.handleSourceWebhook(ctx, src.id, body, {
      'x-codify-timestamp': ts,
      'x-codify-signature': instant.signSourceBody(src.secret, ts, body),
    }).status,
    401,
  );
  assert.equal(
    instant.handleSourceWebhook(ctx, src.id, body, {
      'x-codify-timestamp': ts,
      'x-codify-signature': instant.signSourceBody(secret, ts, body),
    }).status,
    202,
  );
  assert.equal(
    readSecret(
      ctx,
      actor.orgId,
      ctx.db.get<{ secret_ref: string }>(
        'SELECT secret_ref FROM lead_sources WHERE id = ?',
        src.id,
      )!.secret_ref,
    ),
    secret,
  );
});
