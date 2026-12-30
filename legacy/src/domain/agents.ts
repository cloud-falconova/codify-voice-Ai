import { json } from '../db/db.ts';
import { canonicalJson, sha256 } from '../lib/crypto.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { arrayOf, obj, oneOf, parse, str } from '../lib/validate.ts';
import {
  ALL_LOCALES,
  PURPOSES,
  defaultDraft,
  parseDraft,
  type AgentDraft,
  type LocaleCode,
  type Purpose,
} from './agentSchema.ts';
import { audit } from './audit.ts';
import { connectorStatus } from './connectors.ts';
import { readyDocs } from './knowledge.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { consumePreviewToken, issuePreviewToken } from './previews.ts';
import { blockers, validateDraft, type Issue } from './publishValidation.ts';
import { require } from './rbac.ts';
import { emitEvent } from './events.ts';

export type Lifecycle = 'draft' | 'validated' | 'published' | 'active' | 'paused' | 'archived';

export interface AgentRow {
  id: string;
  org_id: string;
  name: string;
  purpose: Purpose;
  lifecycle: Lifecycle;
  draft_json: string;
  draft_revision: number;
  draft_updated_at: string;
  created_at: string;
  archived_at: string | null;
}

export interface VersionRow {
  id: string;
  agent_id: string;
  version_number: number;
  snapshot_json: string;
  snapshot_hash: string;
  source_draft_revision: number;
  published_by: string;
  note: string | null;
  created_at: string;
}

export interface AgentView extends AgentRow {
  draft: AgentDraft;
  activeVersion: VersionRow | null;
  hasUnpublishedChanges: boolean;
}

function row(ctx: Ctx, orgId: string, id: string): AgentRow {
  const r = ctx.db.get<AgentRow>(
    'SELECT * FROM agents WHERE org_id = ? AND id = ?',
    orgId,
    String(id),
  );
  if (!r) throw notFound();
  return r;
}

export function activeVersion(ctx: Ctx, orgId: string, agentId: string): VersionRow | null {
  return (
    ctx.db.get<VersionRow>(
      `SELECT v.* FROM agent_deployments d JOIN agent_versions v ON v.id = d.version_id
       WHERE d.org_id = ? AND d.agent_id = ? AND d.channel = 'default' ORDER BY d.seq DESC LIMIT 1`,
      orgId,
      agentId,
    ) ?? null
  );
}

export function getAgent(ctx: Ctx, actor: Actor, id: string): AgentView {
  require(actor, 'agent.read');
  const r = row(ctx, actor.orgId, id);
  const v = activeVersion(ctx, actor.orgId, r.id);
  return {
    ...r,
    draft: json<AgentDraft>(r.draft_json, {} as AgentDraft),
    activeVersion: v,
    hasUnpublishedChanges: !v || v.source_draft_revision !== r.draft_revision,
  };
}

export function listAgents(
  ctx: Ctx,
  actor: Actor,
  filters: { q?: string; status?: string } = {},
): Array<AgentRow & { version_number: number | null }> {
  require(actor, 'agent.read');
  const args: Array<string> = [actor.orgId];
  let where = 'a.org_id = ?';
  if (filters.status && filters.status !== 'all') {
    if (filters.status === 'live') where += " AND a.lifecycle = 'active'";
    else {
      where += ' AND a.lifecycle = ?';
      args.push(filters.status);
    }
  } else where += " AND a.lifecycle != 'archived'";
  if (filters.q) {
    where += ' AND a.name LIKE ?';
    args.push(`%${filters.q.replace(/[%_]/g, '')}%`);
  }
  return ctx.db.all(
    `SELECT a.*, (SELECT v.version_number FROM agent_deployments d JOIN agent_versions v ON v.id = d.version_id
       WHERE d.agent_id = a.id ORDER BY d.seq DESC LIMIT 1) AS version_number
     FROM agents a WHERE ${where} ORDER BY a.draft_updated_at DESC`,
    ...args,
  );
}

export const createAgentSchema = obj({
  name: str({ min: 2, max: 60 }),
  purpose: oneOf(PURPOSES),
  businessName: str({ min: 1, max: 80 }),
  locales: arrayOf(oneOf(ALL_LOCALES), { max: 5 }),
});

export function createAgent(ctx: Ctx, actor: Actor, input: unknown): AgentRow {
  require(actor, 'agent.edit');
  const d = parse(createAgentSchema, input);
  if (d.purpose === 'campaign')
    throw badRequest('Campaign agents are a P2 feature and not available yet.', {
      purpose: 'Campaigns are not available yet.',
    });
  if (d.locales.length === 0)
    throw badRequest('Pick at least one language.', { locales: 'Pick at least one language.' });
  const org = ctx.db.get<{ timezone: string }>(
    'SELECT timezone FROM organizations WHERE id = ?',
    actor.orgId,
  )!;
  const draft = defaultDraft(d.purpose, {
    businessName: d.businessName,
    timezone: org.timezone,
    locales: d.locales as LocaleCode[],
  });
  const id = newId();
  const now = nowIso(ctx);
  ctx.db.run(
    `INSERT INTO agents (id, org_id, name, purpose, lifecycle, draft_json, draft_revision, draft_updated_at, created_by, created_at)
     VALUES (?, ?, ?, ?, 'draft', ?, 1, ?, ?, ?)`,
    id,
    actor.orgId,
    d.name,
    d.purpose,
    JSON.stringify(draft),
    now,
    actor.userId,
    now,
  );
  audit(ctx, actor, 'agent.created', { type: 'agent', id }, { metadata: { purpose: d.purpose } });
  return row(ctx, actor.orgId, id);
}

/** Save draft with optimistic concurrency. Live versions are never touched. */
export function saveDraft(
  ctx: Ctx,
  actor: Actor,
  id: string,
  draftInput: unknown,
  expectedRevision: number,
  name?: string,
): { revision: number } {
  require(actor, 'agent.edit');
  const r = row(ctx, actor.orgId, id);
  if (r.lifecycle === 'archived')
    throw conflict('Archived agents cannot be edited. Clone it instead.');
  const draft = parseDraft(draftInput);
  const newName = name === undefined ? r.name : parse(str({ min: 2, max: 60 }), name);
  const res = ctx.db.run(
    `UPDATE agents SET draft_json = ?, name = ?, draft_revision = draft_revision + 1, draft_updated_at = ?,
       lifecycle = CASE WHEN lifecycle = 'validated' THEN 'draft' ELSE lifecycle END
     WHERE org_id = ? AND id = ? AND draft_revision = ?`,
    JSON.stringify(draft),
    newName,
    nowIso(ctx),
    actor.orgId,
    id,
    expectedRevision,
  );
  if (res.changes === 0) {
    const current = row(ctx, actor.orgId, id);
    throw conflict(
      'This draft was changed elsewhere. Reload to see the latest version before saving.',
      { currentRevision: current.draft_revision },
    );
  }
  audit(
    ctx,
    actor,
    'agent.draft_saved',
    { type: 'agent', id },
    { metadata: { revision: expectedRevision + 1 } },
  );
  return { revision: expectedRevision + 1 };
}

export function validateAgent(ctx: Ctx, actor: Actor, id: string): Issue[] {
  require(actor, 'agent.read');
  const a = getAgent(ctx, actor, id);
  const issues = validateDraft(a.draft, connectorStatus(ctx, actor.orgId));
  if (blockers(issues).length === 0 && a.lifecycle === 'draft' && actor.role !== 'viewer') {
    ctx.db.run(
      "UPDATE agents SET lifecycle = 'validated' WHERE org_id = ? AND id = ? AND lifecycle = 'draft'",
      actor.orgId,
      id,
    );
  }
  return issues;
}

/** Deployed snapshot: only approved facts/rules are included. */
export function snapshotFromDraft(d: AgentDraft): AgentDraft {
  return {
    ...d,
    facts: d.facts.filter((f) => f.status === 'approved'),
    rules: d.rules.filter((r) => r.status === 'approved'),
  };
}

export type DiffEntry = { path: string; before: unknown; after: unknown };

function flatten(
  value: unknown,
  prefix = '',
  out: Record<string, unknown> = {},
): Record<string, unknown> {
  if (Array.isArray(value)) {
    if (value.length === 0) out[prefix] = [];
    value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else out[prefix] = value;
  return out;
}

export function diff(before: unknown, after: unknown): DiffEntry[] {
  const a = flatten(before ?? {});
  const b = flatten(after ?? {});
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return keys
    .filter((k) => canonicalJson(a[k]) !== canonicalJson(b[k]))
    .map((k) => ({ path: k, before: a[k], after: b[k] }));
}

export interface PublishPreview {
  issues: Issue[];
  canPublish: boolean;
  changes: DiffEntry[];
  nextVersion: number;
  deployedFacts: number;
  deployedRules: number;
  previewToken: string | null;
  expectedRevision: number;
  effect: string;
}

export function publishPreview(ctx: Ctx, actor: Actor, id: string): PublishPreview {
  require(actor, 'agent.publish');
  const a = getAgent(ctx, actor, id);
  if (a.lifecycle === 'archived') throw conflict('Archived agents cannot be published.');
  const issues = validateDraft(a.draft, connectorStatus(ctx, actor.orgId));
  const canPublish = blockers(issues).length === 0;
  const snap = snapshotFromDraft(a.draft);
  const before = a.activeVersion ? json(a.activeVersion.snapshot_json, {}) : {};
  const max =
    ctx.db.get<{ n: number | null }>(
      'SELECT MAX(version_number) n FROM agent_versions WHERE agent_id = ?',
      id,
    )!.n ?? 0;
  return {
    issues,
    canPublish,
    changes: diff(before, snap),
    nextVersion: max + 1,
    deployedFacts: snap.facts.length,
    deployedRules: snap.rules.length,
    previewToken: canPublish
      ? issuePreviewToken(ctx, actor, 'agent.publish', { agentId: id }, String(a.draft_revision))
      : null,
    expectedRevision: a.draft_revision,
    effect: `Creates immutable version ${max + 1} and points new calls to it. In-progress calls stay on their current version.`,
  };
}

export function publish(
  ctx: Ctx,
  actor: Actor,
  id: string,
  input: { confirm?: unknown; previewToken?: unknown; note?: unknown },
): VersionRow {
  require(actor, 'agent.publish');
  row(ctx, actor.orgId, id); // 404 for missing or cross-tenant ids before any token handling
  if (input.confirm !== true)
    throw badRequest(
      'Publishing requires confirm:true with a preview token. Request a preview first.',
      { confirm: 'Must be true.' },
    );
  const token = consumePreviewToken(
    ctx,
    actor,
    'agent.publish',
    { agentId: id },
    input.previewToken,
  );
  return ctx.db.tx(() => {
    const a = getAgent(ctx, actor, id);
    if (String(a.draft_revision) !== token.expected)
      throw conflict('The draft changed after the preview. Preview again before publishing.');
    if (a.lifecycle === 'archived') throw conflict('Archived agents cannot be published.');
    const issues = validateDraft(a.draft, connectorStatus(ctx, actor.orgId));
    if (blockers(issues).length > 0)
      throw conflict('Publishing is blocked.', { issues: blockers(issues) });
    // Pin the exact knowledge document revisions that are ready at publish time.
    const snap = { ...snapshotFromDraft(a.draft), knowledgeDocs: readyDocs(ctx, actor.orgId, id) };
    const snapJson = JSON.stringify(snap);
    const max =
      ctx.db.get<{ n: number | null }>(
        'SELECT MAX(version_number) n FROM agent_versions WHERE agent_id = ?',
        id,
      )!.n ?? 0;
    const vid = newId();
    const now = nowIso(ctx);
    const note = typeof input.note === 'string' ? input.note.slice(0, 200) : null;
    ctx.db.run(
      `INSERT INTO agent_versions (id, org_id, agent_id, version_number, snapshot_json, snapshot_hash, source_draft_revision, published_by, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      vid,
      actor.orgId,
      id,
      max + 1,
      snapJson,
      sha256(snapJson),
      a.draft_revision,
      actor.userId,
      note,
      now,
    );
    addDeployment(ctx, actor, id, vid, 'publish', note);
    ctx.db.run(
      "UPDATE agents SET lifecycle = CASE WHEN lifecycle = 'paused' THEN 'paused' ELSE 'active' END WHERE id = ? AND org_id = ?",
      id,
      actor.orgId,
    );
    audit(
      ctx,
      actor,
      'agent.published',
      { type: 'agent', id },
      { metadata: { version: max + 1, versionId: vid } },
    );
    emitEvent(
      ctx,
      actor.orgId,
      'agent.published',
      vid,
      { agent_id: id, version: max + 1, version_id: vid, kind: 'publish' },
      { agentId: id },
    );
    return ctx.db.get<VersionRow>('SELECT * FROM agent_versions WHERE id = ?', vid)!;
  });
}

function addDeployment(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  versionId: string,
  kind: 'publish' | 'rollback',
  reason: string | null,
): void {
  const seq =
    (ctx.db.get<{ n: number | null }>(
      "SELECT MAX(seq) n FROM agent_deployments WHERE agent_id = ? AND channel = 'default'",
      agentId,
    )!.n ?? 0) + 1;
  ctx.db.run(
    `INSERT INTO agent_deployments (id, org_id, agent_id, version_id, channel, kind, created_by, reason, created_at, seq)
     VALUES (?, ?, ?, ?, 'default', ?, ?, ?, ?, ?)`,
    newId(),
    actor.orgId,
    agentId,
    versionId,
    kind,
    actor.userId,
    reason,
    nowIso(ctx),
    seq,
  );
}

export function listVersions(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
): Array<VersionRow & { is_active: number }> {
  require(actor, 'agent.read');
  row(ctx, actor.orgId, agentId);
  const active = activeVersion(ctx, actor.orgId, agentId);
  return ctx.db
    .all<VersionRow>(
      'SELECT * FROM agent_versions WHERE org_id = ? AND agent_id = ? ORDER BY version_number DESC',
      actor.orgId,
      agentId,
    )
    .map((v) => ({ ...v, is_active: v.id === active?.id ? 1 : 0 }));
}

export function listDeployments(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
): Array<{
  id: string;
  kind: string;
  version_number: number;
  created_by: string;
  reason: string | null;
  created_at: string;
}> {
  require(actor, 'agent.read');
  return ctx.db.all(
    `SELECT d.id, d.kind, v.version_number, d.created_by, d.reason, d.created_at FROM agent_deployments d
     JOIN agent_versions v ON v.id = d.version_id WHERE d.org_id = ? AND d.agent_id = ? ORDER BY d.seq DESC`,
    actor.orgId,
    agentId,
  );
}

export function getVersion(
  ctx: Ctx,
  orgId: string,
  agentId: string,
  versionId: string,
): VersionRow {
  const v = ctx.db.get<VersionRow>(
    'SELECT * FROM agent_versions WHERE org_id = ? AND agent_id = ? AND id = ?',
    orgId,
    agentId,
    String(versionId),
  );
  if (!v) throw notFound();
  return v;
}

export function rollbackPreview(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  versionId: string,
): { previewToken: string; changes: DiffEntry[]; effect: string; target: number } {
  require(actor, 'agent.publish');
  const target = getVersion(ctx, actor.orgId, agentId, versionId);
  const current = activeVersion(ctx, actor.orgId, agentId);
  if (!current) throw conflict('Nothing is deployed yet.');
  if (current.id === target.id)
    throw conflict(`Version ${target.version_number} is already active.`);
  return {
    previewToken: issuePreviewToken(
      ctx,
      actor,
      'agent.rollback',
      { agentId, versionId },
      current.id,
    ),
    changes: diff(json(current.snapshot_json, {}), json(target.snapshot_json, {})),
    effect: `New calls will use version ${target.version_number} instead of ${current.version_number}. History and past calls are unchanged; the draft is not modified.`,
    target: target.version_number,
  };
}

export function rollback(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  versionId: string,
  input: { confirm?: unknown; previewToken?: unknown; reason?: unknown },
): void {
  require(actor, 'agent.publish');
  row(ctx, actor.orgId, agentId);
  if (input.confirm !== true)
    throw badRequest('Rollback requires confirm:true with a preview token.', {
      confirm: 'Must be true.',
    });
  const tok = consumePreviewToken(
    ctx,
    actor,
    'agent.rollback',
    { agentId, versionId },
    input.previewToken,
  );
  ctx.db.tx(() => {
    const target = getVersion(ctx, actor.orgId, agentId, versionId);
    const current = activeVersion(ctx, actor.orgId, agentId);
    if (!current || current.id !== tok.expected)
      throw conflict('The deployment changed after the preview. Preview again.');
    const reason =
      typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim().slice(0, 200)
        : 'Rollback';
    addDeployment(ctx, actor, agentId, target.id, 'rollback', reason);
    audit(
      ctx,
      actor,
      'agent.rolled_back',
      { type: 'agent', id: agentId },
      { reason, metadata: { from: current.version_number, to: target.version_number } },
    );
    emitEvent(
      ctx,
      actor.orgId,
      'agent.published',
      `rollback:${tok.nonce}`,
      {
        agent_id: agentId,
        version: target.version_number,
        version_id: target.id,
        kind: 'rollback',
      },
      { agentId },
    );
  });
}

/** Copy a version into the draft (creates a new draft revision; deploys nothing). */
export function restoreToDraft(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  versionId: string,
): { revision: number } {
  require(actor, 'agent.edit');
  const v = getVersion(ctx, actor.orgId, agentId, versionId);
  const r = row(ctx, actor.orgId, agentId);
  const current = json<AgentDraft>(r.draft_json, {} as AgentDraft);
  const restored = json<AgentDraft>(v.snapshot_json, {} as AgentDraft);
  // Keep unapproved drafts so restoring never silently deletes pending work.
  restored.facts = [...restored.facts, ...current.facts.filter((f) => f.status === 'draft')];
  restored.rules = [...restored.rules, ...current.rules.filter((x) => x.status === 'draft')];
  const res = saveDraft(ctx, actor, agentId, restored, r.draft_revision);
  audit(
    ctx,
    actor,
    'agent.restored_to_draft',
    { type: 'agent', id: agentId },
    { metadata: { version: v.version_number } },
  );
  return res;
}

export function setPaused(
  ctx: Ctx,
  actor: Actor,
  id: string,
  paused: boolean,
  reason?: string,
): void {
  require(actor, 'agent.publish');
  const r = row(ctx, actor.orgId, id);
  if (r.lifecycle === 'archived') throw conflict('Archived agents cannot be changed.');
  if (!activeVersion(ctx, actor.orgId, id))
    throw conflict('Publish a version before pausing or resuming.');
  ctx.db.run(
    'UPDATE agents SET lifecycle = ? WHERE org_id = ? AND id = ?',
    paused ? 'paused' : 'active',
    actor.orgId,
    id,
  );
  audit(ctx, actor, paused ? 'agent.paused' : 'agent.resumed', { type: 'agent', id }, { reason });
}

export function archive(ctx: Ctx, actor: Actor, id: string, confirmName: string): void {
  require(actor, 'agent.archive');
  const r = row(ctx, actor.orgId, id);
  if (r.lifecycle === 'archived') return;
  if (String(confirmName ?? '').trim() !== r.name)
    throw badRequest('Type the agent name exactly to confirm.', { confirmName: 'Does not match.' });
  ctx.db.tx(() => {
    ctx.db.run(
      "UPDATE agents SET lifecycle = 'archived', archived_at = ? WHERE org_id = ? AND id = ?",
      nowIso(ctx),
      actor.orgId,
      id,
    );
    ctx.db.run(
      'UPDATE phone_routes SET enabled = 0 WHERE org_id = ? AND agent_id = ?',
      actor.orgId,
      id,
    );
    ctx.db.run(
      "UPDATE lead_sources SET status = 'paused' WHERE org_id = ? AND agent_id = ?",
      actor.orgId,
      id,
    );
  });
  audit(
    ctx,
    actor,
    'agent.archived',
    { type: 'agent', id },
    { reason: 'User confirmed archive; versions and call history retained' },
  );
}

export function cloneAgent(ctx: Ctx, actor: Actor, id: string): AgentRow {
  require(actor, 'agent.edit');
  const r = row(ctx, actor.orgId, id);
  const nid = newId();
  const now = nowIso(ctx);
  ctx.db.run(
    `INSERT INTO agents (id, org_id, name, purpose, lifecycle, draft_json, draft_revision, draft_updated_at, created_by, created_at)
     VALUES (?, ?, ?, ?, 'draft', ?, 1, ?, ?, ?)`,
    nid,
    actor.orgId,
    `${r.name} (copy)`.slice(0, 60),
    r.purpose,
    r.draft_json,
    now,
    actor.userId,
    now,
  );
  audit(ctx, actor, 'agent.cloned', { type: 'agent', id: nid }, { metadata: { from: id } });
  return row(ctx, actor.orgId, nid);
}

export interface Readiness {
  state: 'ready' | 'needs_attention' | 'not_published' | 'paused' | 'archived';
  label: string;
  blockers: Issue[];
  warnings: Issue[];
  checklist: Array<{ label: string; done: boolean; href: string }>;
}

export function readiness(ctx: Ctx, actor: Actor, id: string): Readiness {
  const a = getAgent(ctx, actor, id);
  const issues = validateDraft(a.draft, connectorStatus(ctx, actor.orgId));
  const bl = blockers(issues);
  const warnings = issues.filter((i) => i.severity === 'warning');
  const route = ctx.db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM phone_routes WHERE org_id = ? AND agent_id = ? AND enabled = 1',
    actor.orgId,
    id,
  )!.n;
  const source = ctx.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM lead_sources WHERE org_id = ? AND agent_id = ? AND status = 'active'",
    actor.orgId,
    id,
  )!.n;
  const rehearsed = ctx.db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM test_sessions WHERE org_id = ? AND agent_id = ?',
    actor.orgId,
    id,
  )!.n;
  const checklist = [
    { label: 'Draft has no blockers', done: bl.length === 0, href: `/app/agents/${id}/build` },
    { label: 'Rehearsed at least once', done: rehearsed > 0, href: `/app/agents/${id}/rehearse` },
    {
      label: 'A version is published',
      done: !!a.activeVersion,
      href: `/app/agents/${id}/build#publish`,
    },
  ];
  if (a.draft.modes.inbound)
    checklist.push({
      label: 'Simulated number routed to this agent',
      done: route > 0,
      href: '/app/calling/inbound',
    });
  if (a.draft.modes.instant)
    checklist.push({
      label: 'Lead source connected',
      done: source > 0,
      href: '/app/calling/instant?tab=sources',
    });
  let state: Readiness['state'];
  let label: string;
  if (a.lifecycle === 'archived') [state, label] = ['archived', 'Archived'];
  else if (a.lifecycle === 'paused') [state, label] = ['paused', 'Paused — not answering'];
  else if (!a.activeVersion)
    [state, label] = [
      'not_published',
      bl.length ? `Draft · ${bl.length} blocker(s)` : 'Draft · ready to publish',
    ];
  else if (checklist.every((c) => c.done))
    [state, label] = ['ready', `Live (simulated) · v${a.activeVersion.version_number}`];
  else
    [state, label] = [
      'needs_attention',
      `v${a.activeVersion.version_number} published · setup incomplete`,
    ];
  return { state, label, blockers: bl, warnings, checklist };
}
