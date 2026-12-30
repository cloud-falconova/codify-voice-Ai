import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as agents from '../../src/domain/agents.ts';
import * as knowledge from '../../src/domain/knowledge.ts';
import * as reh from '../../src/domain/rehearsals.ts';
import { workerTick } from '../../src/domain/worker.ts';
import { makeAgent, makeOrg, testCtx } from '../helpers.ts';

const CONFIRM = /\b(booked|confirmed|i'?ll send|sent)\b/i;

async function convo(
  ctx: ReturnType<typeof testCtx>['ctx'],
  actor: Parameters<typeof reh.createRehearsal>[1],
  id: string,
  scenario: string,
  lines: string[],
) {
  const sid = reh.createRehearsal(ctx, actor, id, { source: 'draft', channel: 'text', scenario });
  const out = [];
  for (const l of lines) out.push(await reh.rehearsalTurn(ctx, actor, sid, { text: l }));
  return { sid, out };
}

test('successful booking only after confirmation; receipt labelled simulated; test usage shown, balance untouched', async () => {
  const { ctx } = testCtx();
  const { actor, orgId } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor);
  const before = ctx.db.get<{ s: number }>(
    'SELECT SUM(amount_paise) s FROM ledger_entries WHERE org_id = ?',
    orgId,
  )!.s;
  const { sid, out } = await convo(ctx, actor, id, 'normal', [
    'I want to book an appointment tomorrow at 10am',
    'My name is Asha',
    'yes',
  ]);
  assert.match(out[1].reply, /Shall I book it\?/);
  assert.ok(!out[1].trace.actions.some((a) => a.tool === 'calendar.book_appointment'));
  const book = out[2].trace.actions.find((a) => a.tool === 'calendar.book_appointment')!;
  assert.equal(book.status, 'simulated');
  assert.ok(book.simulated);
  assert.match(out[2].reply, /booked .* Reference SIM-BK-/);
  assert.equal(out[2].usagePaise, 45, '3 turns × 15 paise illustrative test rate');
  const after = ctx.db.get<{ s: number }>(
    'SELECT SUM(amount_paise) s FROM ledger_entries WHERE org_id = ?',
    orgId,
  )!.s;
  assert.equal(after, before, 'rehearsals never debit the balance');
  assert.equal(
    ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM call_sessions WHERE org_id = ?', orgId)!.n,
    0,
    'isolated from live data',
  );
  const view = reh.getRehearsal(ctx, actor, sid);
  assert.equal(view.turns.length, 7);
});

test('unknown availability is not confirmed (timeout → unknown; error → failed)', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor);
  const t = await convo(ctx, actor, id, 'calendar_timeout', [
    'book an appointment tomorrow at 10am',
  ]);
  assert.equal(t.out[0].trace.actions[0].status, 'unknown');
  assert.ok(!CONFIRM.test(t.out[0].reply));
  const e = await convo(ctx, actor, id, 'calendar_error', ['book an appointment tomorrow at 10am']);
  assert.equal(e.out[0].trace.actions[0].status, 'failed');
  assert.ok(!CONFIRM.test(e.out[0].reply));
});

test('disconnected WhatsApp is never promised; denied action states are visible', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor);
  const a = agents.getAgent(ctx, actor, id);
  a.draft.tools.push({
    key: 'messaging.send_whatsapp_confirmation',
    required: false,
    confirmation: 'none',
  });
  agents.saveDraft(ctx, actor, id, a.draft, a.draft_revision);
  const { out } = await convo(ctx, actor, id, 'normal', [
    'book tomorrow 10am',
    'my name is Asha',
    'yes',
    'send me a whatsapp confirmation',
  ]);
  assert.match(out[3].reply, /not able to send WhatsApp/);
  assert.ok(!/(i'?ll send|i will send|sent you)/i.test(out[3].reply));
  assert.deepEqual(
    out[3].trace.actions,
    [],
    'tool not even attempted when connector is not verified',
  );
});

test('policy denies booking a slot that was never offered; idempotent replays never double-book', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor);
  const { executeTool } = await import('../../src/domain/runtime/tools.ts');
  const snap = agents.snapshotFromDraft(agents.getAgent(ctx, actor, id).draft);
  const tc = {
    orgId: actor.orgId,
    contextType: 'rehearsal' as const,
    contextId: 'x',
    snapshot: snap,
    connectors: { calendar: 'verified' as const, messaging: 'unconfigured' as const },
    simulated: true,
    scenario: 'normal' as const,
  };
  const slot = { date: '2026-01-08', time: '10:00' };
  const denied = await executeTool(
    ctx,
    tc,
    'calendar.book_appointment',
    { slot, name: 'Asha', callerConfirmed: true, offered: [] },
    'k1',
  );
  assert.equal(denied.status, 'denied');
  assert.match(denied.reason!, /not offered/);
  const unconfirmed = await executeTool(
    ctx,
    tc,
    'calendar.book_appointment',
    { slot, name: 'Asha', callerConfirmed: false, offered: [slot] },
    'k2',
  );
  assert.equal(unconfirmed.status, 'denied');
  const ok1 = await executeTool(
    ctx,
    tc,
    'calendar.book_appointment',
    { slot, name: 'Asha', callerConfirmed: true, offered: [slot] },
    'k3',
  );
  const ok2 = await executeTool(
    ctx,
    tc,
    'calendar.book_appointment',
    { slot, name: 'Asha', callerConfirmed: true, offered: [slot] },
    'k3',
  );
  assert.equal(ok1.status, 'simulated');
  assert.ok(ok2.reused);
  assert.deepEqual(ok1.receipt, ok2.receipt);
  const other = await executeTool(
    ctx,
    tc,
    'calendar.book_appointment',
    { slot, name: 'Ravi', callerConfirmed: true, offered: [slot] },
    'k4',
  );
  assert.equal(other.status, 'failed', 'slot already taken');
});

test('Telugu, code-switching, unknown facts, escalation and opt-out via the evaluation suite', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor);
  const ev = await reh.runEvaluation(ctx, actor, id);
  assert.equal(ev.failed, 0, JSON.stringify(ev.results.filter((r) => !r.passed)));
  assert.equal(ev.passed, 7);
  assert.equal(ev.needsReview, 2, 'Telugu cases flagged for native-speaker review');
  const te = ev.results.find((r) => r.id === 'telugu_booking')!;
  assert.ok(
    te.transcript.every((t) => /[\u0C00-\u0C7F]/.test(t.agent)),
    'Telugu script replies',
  );
  const { out } = await convo(ctx, actor, id, 'normal', ['please do not call me again']);
  assert.ok(out[0].ended);
  assert.equal(out[0].trace.endReason, 'caller_opt_out');
});

test('knowledge upload: allowlist, scanner, async indexing, tenant-scoped retrieval', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const other = await makeOrg(ctx, 'Org B');
  const id = makeAgent(ctx, actor);
  await assert.rejects(
    knowledge.uploadDocument(ctx, actor, id, 'x.exe', Buffer.from('MZ')),
    /Only .txt/,
  );
  await assert.rejects(
    knowledge.uploadDocument(
      ctx,
      actor,
      id,
      'v.txt',
      Buffer.from('X5O EICAR-STANDARD-ANTIVIRUS-TEST-FILE'),
    ),
    /scanner/,
  );
  await assert.rejects(
    knowledge.uploadDocument(ctx, actor, id, 'big.txt', Buffer.alloc(300 * 1024, 97)),
    /200 KB/,
  );
  const doc = await knowledge.uploadDocument(
    ctx,
    actor,
    id,
    'faq.txt',
    Buffer.from(
      'Parking is available in the basement for two wheelers and cars.\n\nWe accept UPI and cards.',
    ),
  );
  assert.equal(doc.status, 'uploaded');
  await workerTick(ctx, 't');
  assert.equal(knowledge.listDocuments(ctx, actor, id)[0].status, 'ready');
  const hit = knowledge.searchChunks(
    ctx,
    actor.orgId,
    knowledge.readyDocs(ctx, actor.orgId, id),
    'is parking available for cars',
  );
  assert.match(hit!.text, /basement/);
  assert.equal(
    knowledge.searchChunks(
      ctx,
      other.orgId,
      knowledge.readyDocs(ctx, actor.orgId, id),
      'parking available cars',
    ),
    null,
    'org filter',
  );
  await assert.rejects(
    knowledge.uploadDocument(ctx, other.actor, id, 'faq.txt', Buffer.from('hi there')),
    /Not found/,
  );
  const { out } = await convo(ctx, actor, id, 'normal', ['Is parking available for cars?']);
  assert.equal(out[0].trace.knowledge.source, 'document');
});
