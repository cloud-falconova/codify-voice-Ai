import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as billing from '../../src/domain/billing.ts';
import { AppError } from '../../src/lib/errors.ts';
import { addMember, makeAgent, makeOrg, testCtx } from '../helpers.ts';
import { newId } from '../../src/lib/ids.ts';

function session(ctx: ReturnType<typeof testCtx>['ctx'], orgId: string, agentId: string): string {
  const v = ctx.db.get<{ id: string }>(
    'SELECT id FROM agent_versions WHERE agent_id = ?',
    agentId,
  )!;
  const id = newId();
  ctx.db.run(
    `INSERT INTO call_sessions (id, org_id, agent_id, agent_version_id, direction, mode, provider, external_key, status, started_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'inbound', 'simulated', 'fake', ?, 'answered', ?, ?, ?)`,
    id,
    orgId,
    agentId,
    v.id,
    id,
    '',
    '',
    '',
  );
  return id;
}

test('grant, reservation, finalize once, release; late duplicate events do not double-charge', async () => {
  const { ctx } = testCtx();
  const { actor, orgId } = await makeOrg(ctx);
  const agentId = makeAgent(ctx, actor, { publish: true });
  assert.equal(billing.balance(ctx, orgId).availablePaise, 50000);
  const sid = session(ctx, orgId, agentId);
  const r = billing.reserve(ctx, orgId, `session:${sid}`, 750);
  assert.ok(r.ok);
  assert.ok(billing.reserve(ctx, orgId, `session:${sid}`, 750).ok, 'idempotent per holder');
  assert.deepEqual(
    [billing.balance(ctx, orgId).heldPaise, billing.balance(ctx, orgId).ledgerPaise],
    [750, 50000],
    'reservation is not a charge',
  );
  const f1 = billing.finalizeCallCharge(ctx, orgId, sid, 'inbound', true, 61, 'simulated');
  const f2 = billing.finalizeCallCharge(ctx, orgId, sid, 'inbound', true, 999, 'simulated');
  assert.deepEqual(f1, { chargedPaise: 153, duplicate: false });
  assert.deepEqual(f2, { chargedPaise: 153, duplicate: true });
  const b = billing.balance(ctx, orgId);
  assert.deepEqual([b.ledgerPaise, b.heldPaise, b.spentTodayPaise], [49847, 0, 153]);
  const sid2 = session(ctx, orgId, agentId);
  assert.equal(
    billing.finalizeCallCharge(ctx, orgId, sid2, 'inbound', false, 0, 'simulated').chargedPaise,
    0,
    'no-answer policy: not charged',
  );
});

test('insufficient balance, hard limit, concurrent reservations, negative balance prevention', async () => {
  const { ctx } = testCtx();
  const { actor, orgId } = await makeOrg(ctx);
  assert.deepEqual(billing.reserve(ctx, orgId, 'big', 60000), {
    ok: false,
    reason: 'insufficient_balance',
  });
  ctx.db.run('UPDATE org_settings SET hard_limit_paise = 1000 WHERE org_id = ?', orgId);
  const results = Array.from({ length: 5 }, (_, i) => billing.reserve(ctx, orgId, `h${i}`, 300));
  assert.equal(results.filter((r) => r.ok).length, 3, 'hard limit caps concurrent holds');
  assert.equal(results.at(-1)!.ok, false);
  assert.throws(
    () => billing.addAdjustment(ctx, actor, -60000, 'too big refund'),
    (e: AppError) => /negative/.test(e.message),
  );
  const viewer = await addMember(ctx, orgId, 'viewer');
  assert.throws(
    () => billing.addAdjustment(ctx, viewer, 100, 'goodwill credit'),
    (e: AppError) => e.status === 403,
  );
  billing.addAdjustment(ctx, actor, 100, 'goodwill credit');
  assert.throws(() => ctx.db.run('UPDATE ledger_entries SET amount_paise = 1'), /append-only/);
  assert.throws(() => ctx.db.run('DELETE FROM ledger_entries'), /append-only/);
});

test('rehearsal usage is recorded once per turn and never debited', async () => {
  const { ctx } = testCtx();
  const { orgId } = await makeOrg(ctx);
  assert.equal(billing.recordTestUsage(ctx, orgId, 't1', 1), 15);
  assert.equal(billing.recordTestUsage(ctx, orgId, 't1', 1), 0);
  assert.equal(billing.balance(ctx, orgId).ledgerPaise, 50000);
});
