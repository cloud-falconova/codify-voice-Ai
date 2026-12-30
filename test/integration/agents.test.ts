import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as agents from '../../src/domain/agents.ts';
import * as connectors from '../../src/domain/connectors.ts';
import { AppError } from '../../src/lib/errors.ts';
import { addMember, makeAgent, makeOrg, publishNow, testCtx } from '../helpers.ts';

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof AppError ? `${e.status}:${e.code}` : String(e);
  }
  return 'ok';
};

test('wizard creates a draft; undefined variable + disconnected connector block publish; fixing both allows it', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor);
  const a = agents.getAgent(ctx, actor, id);
  assert.equal(a.lifecycle, 'draft');
  assert.equal(a.activeVersion, null);
  a.draft.locales[1].greeting = 'Hi from {{clinic_address}}';
  agents.saveDraft(ctx, actor, id, a.draft, a.draft_revision);
  const cal = connectors
    .listConnections(ctx, actor.orgId)
    .find((c) => c.provider === 'fake_calendar')!;
  connectors.setSimulatedConnector(ctx, actor, cal.id, false);
  const p = agents.publishPreview(ctx, actor, id);
  assert.equal(p.canPublish, false);
  assert.equal(p.previewToken, null);
  const codes = p.issues
    .filter((i) => i.severity === 'blocker')
    .map((i) => i.code)
    .sort();
  assert.deepEqual(codes, [
    'required_tool_disconnected',
    'required_tool_disconnected',
    'undefined_variable',
  ]);
  assert.equal(
    code(() => agents.publish(ctx, actor, id, { confirm: true, previewToken: 'x.y' })),
    '409:preview_invalid',
  );
  const b = agents.getAgent(ctx, actor, id);
  b.draft.variables.push({
    name: 'clinic_address',
    type: 'string',
    required: true,
    source: 'business',
    defaultValue: '12 Lake View Rd',
    sensitivity: 'normal',
  });
  agents.saveDraft(ctx, actor, id, b.draft, b.draft_revision);
  connectors.setSimulatedConnector(ctx, actor, cal.id, true);
  assert.equal(publishNow(ctx, actor, id), 1);
  assert.equal(agents.getAgent(ctx, actor, id).lifecycle, 'active');
});

test('preview tokens: confirm=false has no side effects; expired, altered, replayed, stale and cross-actor tokens fail', async () => {
  const { ctx, clock } = testCtx();
  const { actor } = await makeOrg(ctx);
  const other = await makeOrg(ctx, 'Other');
  const admin2 = await addMember(ctx, actor.orgId, 'admin');
  const id = makeAgent(ctx, actor);
  const p = agents.publishPreview(ctx, actor, id);
  assert.equal(agents.listVersions(ctx, actor, id).length, 0, 'preview creates nothing');
  assert.equal(
    code(() => agents.publish(ctx, actor, id, { previewToken: p.previewToken })),
    '400:validation_failed',
  );
  const [body, sig] = p.previewToken!.split('.');
  const tampered = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), expected: '999' }),
  ).toString('base64url');
  assert.equal(
    code(() =>
      agents.publish(ctx, actor, id, { confirm: true, previewToken: `${tampered}.${sig}` }),
    ),
    '409:preview_invalid',
  );
  assert.equal(
    code(() => agents.publish(ctx, admin2, id, { confirm: true, previewToken: p.previewToken })),
    '409:preview_invalid',
  );
  assert.equal(
    code(() =>
      agents.publish(ctx, { ...other.actor }, id, { confirm: true, previewToken: p.previewToken }),
    ),
    '404:not_found',
  );
  // stale: draft changes after preview
  const a = agents.getAgent(ctx, actor, id);
  agents.saveDraft(ctx, actor, id, a.draft, a.draft_revision);
  assert.equal(
    code(() => agents.publish(ctx, actor, id, { confirm: true, previewToken: p.previewToken })),
    '409:conflict',
  );
  // expired
  const p2 = agents.publishPreview(ctx, actor, id);
  clock.advance(11 * 60 * 1000);
  assert.equal(
    code(() => agents.publish(ctx, actor, id, { confirm: true, previewToken: p2.previewToken })),
    '409:preview_invalid',
  );
  // duplicate apply
  const p3 = agents.publishPreview(ctx, actor, id);
  agents.publish(ctx, actor, id, { confirm: true, previewToken: p3.previewToken });
  assert.equal(
    code(() => agents.publish(ctx, actor, id, { confirm: true, previewToken: p3.previewToken })),
    '409:preview_invalid',
  );
  assert.equal(agents.listVersions(ctx, actor, id).length, 1);
});

test('optimistic concurrency on drafts', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor);
  const a = agents.getAgent(ctx, actor, id);
  agents.saveDraft(ctx, actor, id, a.draft, a.draft_revision);
  assert.equal(
    code(() => agents.saveDraft(ctx, actor, id, a.draft, a.draft_revision)),
    '409:conflict',
  );
});

test('versions are immutable; rollback moves the pointer with audit; draft edits and mode changes keep history', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor, { publish: true });
  const a = agents.getAgent(ctx, actor, id);
  a.draft.facts[0].answer = 'We are open 10 am to 7 pm.';
  a.draft.modes = { inbound: false, instant: true };
  agents.saveDraft(ctx, actor, id, a.draft, a.draft_revision);
  assert.equal(
    agents.activeVersion(ctx, actor.orgId, id)!.version_number,
    1,
    'draft edits never touch live',
  );
  publishNow(ctx, actor, id);
  const versions = agents.listVersions(ctx, actor, id);
  assert.equal(versions.length, 2);
  assert.throws(
    () => ctx.db.run("UPDATE agent_versions SET note = 'x' WHERE agent_id = ?", id),
    /immutable/,
  );
  const v1 = versions.find((v) => v.version_number === 1)!;
  const rb = agents.rollbackPreview(ctx, actor, id, v1.id);
  assert.ok(rb.changes.some((c) => c.path === 'facts[0].answer'));
  agents.rollback(ctx, actor, id, v1.id, {
    confirm: true,
    previewToken: rb.previewToken,
    reason: 'Wrong hours',
  });
  assert.equal(agents.activeVersion(ctx, actor.orgId, id)!.version_number, 1);
  assert.equal(
    agents.listVersions(ctx, actor, id).length,
    2,
    'rollback creates no version and deletes none',
  );
  assert.deepEqual(
    agents.listDeployments(ctx, actor, id).map((d) => d.kind),
    ['rollback', 'publish', 'publish'],
  );
  const audit = ctx.db.get<{ reason: string }>(
    "SELECT reason FROM audit_events WHERE action = 'agent.rolled_back' AND target_id = ?",
    id,
  )!;
  assert.equal(audit.reason, 'Wrong hours');
  assert.equal(
    agents.getAgent(ctx, actor, id).draft.facts[0].answer,
    'We are open 10 am to 7 pm.',
    'draft unchanged',
  );
  agents.restoreToDraft(ctx, actor, id, v1.id);
  assert.equal(agents.getAgent(ctx, actor, id).draft.facts[0].answer, 'We are open 9 am to 6 pm.');
});

test('only approved facts are deployed; RBAC blocks viewers/operators from editing and publishing', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor);
  const a = agents.getAgent(ctx, actor, id);
  a.draft.facts.push({
    id: 'd1',
    topic: 'x',
    question: 'Do you do x-rays?',
    answer: 'Unconfirmed',
    status: 'draft',
  });
  agents.saveDraft(ctx, actor, id, a.draft, a.draft_revision);
  publishNow(ctx, actor, id);
  const snap = JSON.parse(agents.activeVersion(ctx, actor.orgId, id)!.snapshot_json);
  assert.deepEqual(
    snap.facts.map((f: { id: string }) => f.id),
    ['hours'],
  );
  const viewer = await addMember(ctx, actor.orgId, 'viewer');
  const operator = await addMember(ctx, actor.orgId, 'operator');
  assert.equal(
    code(() => agents.saveDraft(ctx, viewer, id, a.draft, 99)),
    '403:forbidden',
  );
  assert.equal(
    code(() => agents.publishPreview(ctx, operator, id)),
    '403:forbidden',
  );
  assert.equal(
    code(() => agents.createAgent(ctx, operator, {})),
    '403:forbidden',
  );
});

test('archive requires exact name, keeps history and disables routing; pause/resume audited', async () => {
  const { ctx } = testCtx();
  const { actor } = await makeOrg(ctx);
  const id = makeAgent(ctx, actor, { publish: true });
  agents.setPaused(ctx, actor, id, true, 'lunch');
  assert.equal(agents.readiness(ctx, actor, id).state, 'paused');
  agents.setPaused(ctx, actor, id, false);
  assert.equal(
    code(() => agents.archive(ctx, actor, id, 'wrong')),
    '400:validation_failed',
  );
  agents.archive(ctx, actor, id, 'Front desk');
  assert.equal(agents.getAgent(ctx, actor, id).lifecycle, 'archived');
  assert.equal(agents.listVersions(ctx, actor, id).length, 1);
  const a = agents.getAgent(ctx, actor, id);
  assert.equal(
    code(() => agents.saveDraft(ctx, actor, id, a.draft, a.draft_revision)),
    '409:conflict',
  );
  const clone = agents.cloneAgent(ctx, actor, id);
  assert.equal(clone.lifecycle, 'draft');
});
