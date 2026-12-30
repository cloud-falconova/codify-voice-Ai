import { json } from '../db/db.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { isHhmm, isValidTimeZone, localParts, WEEKDAYS, type Weekday } from '../lib/time.ts';
import { arrayOf, bool, int, obj, parse, str } from '../lib/validate.ts';
import type { AgentDraft } from './agentSchema.ts';
import { activeVersion } from './agents.ts';
import { audit } from './audit.ts';
import { balance, maxCallCost } from './billing.ts';
import { hasActiveConsent, isSuppressed } from './consent.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { emitEvent } from './events.ts';
import { getOrg } from './orgs.ts';
import { consumePreviewToken, issuePreviewToken } from './previews.ts';
import { require } from './rbac.ts';

export interface CampaignConfig {
  purpose: string;
  timezone: string;
  windowStart: string;
  windowEnd: string;
  days: Weekday[];
  holidays: string[];
  startAt: string | null;
  maxConcurrent: number;
  maxAttempts: number;
  retryAfterMin: number;
  skipRecentHours: number;
}

export const configSchema = obj({
  purpose: str({ min: 5, max: 300 }),
  timezone: str({ max: 64 }),
  windowStart: str({ max: 5 }),
  windowEnd: str({ max: 5 }),
  days: arrayOf(str({ max: 3 }), { max: 7 }),
  holidays: arrayOf(str({ max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ }), { max: 60 }),
  startAt: str({ max: 30, optional: true }),
  maxConcurrent: int({ min: 1, max: 20 }),
  maxAttempts: int({ min: 1, max: 3 }),
  retryAfterMin: int({ min: 15, max: 1440 }),
  skipRecentHours: int({ min: 0, max: 720 }),
});

export const campaignSchema = obj({
  name: str({ min: 2, max: 80 }),
  agentId: str({ max: 64 }),
  listId: str({ max: 64, optional: true }),
  config: configSchema,
  consentAttested: bool({ optional: true }),
});

export function defaultConfig(tz: string): CampaignConfig {
  return {
    purpose: 'Follow up on appointment enquiries from consented contacts.',
    timezone: tz,
    windowStart: '10:00',
    windowEnd: '18:00',
    days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
    holidays: [],
    startAt: null,
    maxConcurrent: 2,
    maxAttempts: 2,
    retryAfterMin: 60,
    skipRecentHours: 24,
  };
}

function validateConfig(c: CampaignConfig): void {
  const f: Record<string, string> = {};
  if (!isValidTimeZone(c.timezone))
    f['config.timezone'] = 'Use an IANA time zone like Asia/Kolkata.';
  if (!isHhmm(c.windowStart)) f['config.windowStart'] = 'Use HH:MM.';
  if (!isHhmm(c.windowEnd)) f['config.windowEnd'] = 'Use HH:MM.';
  if (isHhmm(c.windowStart) && isHhmm(c.windowEnd) && c.windowStart >= c.windowEnd)
    f['config.windowEnd'] = 'Must be after the start time.';
  if (c.days.length === 0 || c.days.some((d) => !(WEEKDAYS as readonly string[]).includes(d)))
    f['config.days'] = 'Pick at least one calling day.';
  if (c.startAt && Number.isNaN(Date.parse(c.startAt))) f['config.startAt'] = 'Invalid date/time.';
  if (Object.keys(f).length) throw badRequest('Campaign settings need attention.', f);
}

interface CampaignRow {
  id: string;
  org_id: string;
  name: string;
  agent_id: string;
  list_id: string | null;
  status: 'draft' | 'validated' | 'scheduled' | 'running' | 'paused' | 'completed' | 'canceled';
  config_json: string;
  revision: number;
  launched_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CampaignView extends CampaignRow {
  config: CampaignConfig;
  agent_name: string;
  list_name: string | null;
  progress: Record<string, number>;
}

function row(ctx: Ctx, orgId: string, id: string): CampaignRow {
  const c = ctx.db.get<CampaignRow>(
    'SELECT * FROM campaigns WHERE org_id = ? AND id = ?',
    orgId,
    String(id),
  );
  if (!c) throw notFound();
  return c;
}

export function createCampaign(ctx: Ctx, actor: Actor, input: unknown): string {
  require(actor, 'campaigns.manage');
  const d = parse(campaignSchema, input);
  const cfg = {
    ...d.config,
    startAt: d.config.startAt || null,
    days: d.config.days as Weekday[],
  } as CampaignConfig;
  validateConfig(cfg);
  if (!ctx.db.get('SELECT 1 FROM agents WHERE org_id = ? AND id = ?', actor.orgId, d.agentId))
    throw notFound();
  if (
    d.listId &&
    !ctx.db.get('SELECT 1 FROM contact_lists WHERE org_id = ? AND id = ?', actor.orgId, d.listId)
  )
    throw notFound();
  const id = newId();
  ctx.db.run(
    `INSERT INTO campaigns (id, org_id, name, agent_id, list_id, status, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
    id,
    actor.orgId,
    d.name,
    d.agentId,
    d.listId || null,
    JSON.stringify(cfg),
    actor.userId,
    nowIso(ctx),
    nowIso(ctx),
  );
  audit(ctx, actor, 'campaign.created', { type: 'campaign', id });
  return id;
}

export function updateCampaign(
  ctx: Ctx,
  actor: Actor,
  id: string,
  input: unknown,
  expectedRevision: number,
): number {
  require(actor, 'campaigns.manage');
  const c = row(ctx, actor.orgId, id);
  if (!['draft', 'validated'].includes(c.status))
    throw conflict('Only draft campaigns can be edited.');
  const d = parse(campaignSchema, input);
  const cfg = {
    ...d.config,
    startAt: d.config.startAt || null,
    days: d.config.days as Weekday[],
  } as CampaignConfig;
  validateConfig(cfg);
  if (
    d.listId &&
    !ctx.db.get('SELECT 1 FROM contact_lists WHERE org_id = ? AND id = ?', actor.orgId, d.listId)
  )
    throw notFound();
  const r = ctx.db.run(
    "UPDATE campaigns SET name = ?, agent_id = ?, list_id = ?, config_json = ?, status = 'draft', revision = revision + 1, updated_at = ? WHERE org_id = ? AND id = ? AND revision = ?",
    d.name,
    d.agentId,
    d.listId || null,
    JSON.stringify(cfg),
    nowIso(ctx),
    actor.orgId,
    id,
    expectedRevision,
  );
  if (r.changes === 0) throw conflict('This campaign changed elsewhere. Reload before saving.');
  return expectedRevision + 1;
}

export function getCampaign(ctx: Ctx, actor: Actor, id: string): CampaignView {
  require(actor, 'campaigns.read');
  const c = row(ctx, actor.orgId, id);
  return enrich(ctx, c);
}

function enrich(ctx: Ctx, c: CampaignRow): CampaignView {
  const progress: Record<string, number> = {};
  for (const r of ctx.db.all<{ status: string; n: number }>(
    'SELECT status, COUNT(*) n FROM call_jobs WHERE campaign_id = ? GROUP BY status',
    c.id,
  ))
    progress[r.status] = r.n;
  progress.blocked_at_launch = ctx.db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM campaign_audience WHERE campaign_id = ? AND eligible = 0',
    c.id,
  )!.n;
  return {
    ...c,
    config: json<CampaignConfig>(c.config_json, defaultConfig('Asia/Kolkata')),
    agent_name:
      ctx.db.get<{ name: string }>('SELECT name FROM agents WHERE id = ?', c.agent_id)?.name ?? '—',
    list_name: c.list_id
      ? (ctx.db.get<{ name: string }>('SELECT name FROM contact_lists WHERE id = ?', c.list_id)
          ?.name ?? null)
      : null,
    progress,
  };
}

export function listCampaigns(ctx: Ctx, actor: Actor): CampaignView[] {
  require(actor, 'campaigns.read');
  return ctx.db
    .all<CampaignRow>(
      'SELECT * FROM campaigns WHERE org_id = ? ORDER BY created_at DESC',
      actor.orgId,
    )
    .map((c) => enrich(ctx, c));
}

export interface AudienceDecision {
  contactId: string;
  name: string;
  phone: string;
  eligible: boolean;
  reason: string | null;
}

export interface CampaignPreview {
  revision: number;
  total: number;
  eligible: number;
  blocked: Record<string, number>;
  sample: AudienceDecision[];
  costPerCallMaxPaise: number;
  costBoundPaise: number;
  availablePaise: number;
  prerequisites: Array<{ label: string; ok: boolean; detail?: string }>;
  canLaunch: boolean;
  previewToken: string | null;
  firstWindow: string | null;
}

const BLOCK_LABEL: Record<string, string> = {
  no_consent: 'No active consent',
  suppressed: 'On do-not-call list',
  recent_contact: 'Contacted recently',
  in_other_campaign: 'Queued in another campaign',
};

function decide(ctx: Ctx, c: CampaignRow, cfg: CampaignConfig): AudienceDecision[] {
  if (!c.list_id) return [];
  const members = ctx.db.all<{ id: string; name: string; phone_e164: string }>(
    'SELECT c.id, c.name, c.phone_e164 FROM contact_list_members m JOIN contacts c ON c.id = m.contact_id WHERE m.list_id = ? ORDER BY c.name',
    c.list_id,
  );
  const since = new Date(ctx.clock.now().getTime() - cfg.skipRecentHours * 3600000).toISOString();
  return members.map((m) => {
    let reason: string | null = null;
    if (isSuppressed(ctx, c.org_id, m.phone_e164)) reason = 'suppressed';
    else if (!hasActiveConsent(ctx, c.org_id, m.id, 'instant_call')) reason = 'no_consent';
    else if (
      cfg.skipRecentHours > 0 &&
      ctx.db.get(
        'SELECT 1 FROM call_sessions WHERE org_id = ? AND to_e164 = ? AND connected = 1 AND started_at >= ?',
        c.org_id,
        m.phone_e164,
        since,
      )
    )
      reason = 'recent_contact';
    else if (
      ctx.db.get(
        "SELECT 1 FROM call_jobs j JOIN leads l ON l.id = j.lead_id WHERE j.org_id = ? AND l.contact_id = ? AND j.campaign_id IS NOT NULL AND j.campaign_id != ? AND j.status IN ('queued','leased','dialing')",
        c.org_id,
        m.id,
        c.id,
      )
    )
      reason = 'in_other_campaign';
    return {
      contactId: m.id,
      name: m.name,
      phone: m.phone_e164,
      eligible: reason === null,
      reason,
    };
  });
}

export function isWithinCampaignWindow(at: Date, cfg: CampaignConfig): boolean {
  const { weekday, minutes } = localParts(at, cfg.timezone);
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: cfg.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
  if (cfg.holidays.includes(date) || !cfg.days.includes(weekday)) return false;
  const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  return minutes >= toMin(cfg.windowStart) && minutes < toMin(cfg.windowEnd);
}

export function nextCampaignWindow(from: Date, cfg: CampaignConfig): Date | null {
  const start = new Date(Math.max(from.getTime(), cfg.startAt ? Date.parse(cfg.startAt) : 0));
  if (isWithinCampaignWindow(start, cfg)) return start;
  const base = Math.ceil(start.getTime() / 60000) * 60000;
  for (let i = 0; i < 31 * 24 * 4; i++) {
    const t = new Date(base + i * 15 * 60000);
    if (isWithinCampaignWindow(t, cfg)) {
      let exact = t;
      for (let j = 1; j <= 15; j++) {
        const prev = new Date(t.getTime() - j * 60000);
        if (prev < start || !isWithinCampaignWindow(prev, cfg)) break;
        exact = prev;
      }
      return exact;
    }
  }
  return null;
}

/** Server-side dry run: eligible/blocked counts, cost bounds, prerequisites. Creates nothing. */
export function previewCampaign(ctx: Ctx, actor: Actor, id: string): CampaignPreview {
  require(actor, 'campaigns.read');
  const c = row(ctx, actor.orgId, id);
  const cfg = json<CampaignConfig>(c.config_json, defaultConfig('Asia/Kolkata'));
  const decisions = decide(ctx, c, cfg);
  const eligible = decisions.filter((d) => d.eligible).length;
  const blocked: Record<string, number> = {};
  for (const d of decisions)
    if (!d.eligible)
      blocked[BLOCK_LABEL[d.reason!] ?? d.reason!] =
        (blocked[BLOCK_LABEL[d.reason!] ?? d.reason!] ?? 0) + 1;
  const v = activeVersion(ctx, actor.orgId, c.agent_id);
  const snap = v ? json<AgentDraft>(v.snapshot_json, {} as AgentDraft) : null;
  const agent = ctx.db.get<{ lifecycle: string }>(
    'SELECT lifecycle FROM agents WHERE id = ?',
    c.agent_id,
  )!;
  const perCall = snap
    ? maxCallCost(ctx, actor.orgId, 'outbound', snap.settings.maxDurationSec)
    : 0;
  const bound = perCall * eligible * cfg.maxAttempts;
  const b = balance(ctx, actor.orgId);
  const org = getOrg(ctx, actor.orgId);
  const firstWindow = nextCampaignWindow(ctx.clock.now(), cfg);
  const prerequisites = [
    { label: 'Agent has a live published version', ok: !!v && agent.lifecycle === 'active' },
    {
      label: 'Published version allows outbound calls (instant/outbound mode)',
      ok: !!snap?.modes.instant,
    },
    { label: 'A contact list is selected', ok: !!c.list_id },
    { label: 'At least one eligible contact', ok: eligible > 0 },
    {
      label: 'Balance covers concurrent calls at max duration',
      ok: b.availablePaise >= perCall * cfg.maxConcurrent,
      detail: `needs ${perCall * cfg.maxConcurrent} paise available`,
    },
    {
      label: 'Within daily hard spend limit',
      ok: b.spentTodayPaise + b.heldPaise + perCall <= org.hard_limit_paise,
    },
    { label: 'A calling window exists in the next 31 days', ok: !!firstWindow },
  ];
  const canLaunch = prerequisites.every((p) => p.ok) && ['draft', 'validated'].includes(c.status);
  if (canLaunch && c.status === 'draft' && actor.role !== 'viewer')
    ctx.db.run("UPDATE campaigns SET status = 'validated' WHERE id = ? AND status = 'draft'", c.id);
  return {
    revision: c.revision,
    total: decisions.length,
    eligible,
    blocked,
    sample: decisions.slice(0, 25),
    costPerCallMaxPaise: perCall,
    costBoundPaise: bound,
    availablePaise: b.availablePaise,
    prerequisites,
    canLaunch,
    previewToken:
      canLaunch && actor.role !== 'viewer' && actor.role !== 'operator'
        ? issuePreviewToken(ctx, actor, 'campaign.launch', { campaignId: c.id }, String(c.revision))
        : null,
    firstWindow: firstWindow?.toISOString() ?? null,
  };
}

/** Explicit launch: valid preview token + consent attestation; re-validates; snapshots audience; queues jobs. */
export function launchCampaign(
  ctx: Ctx,
  actor: Actor,
  id: string,
  input: { confirm?: unknown; previewToken?: unknown; consentAttested?: unknown },
): { queued: number; blocked: number } {
  require(actor, 'campaigns.launch');
  row(ctx, actor.orgId, id);
  if (input.confirm !== true)
    throw badRequest('Launching requires confirm:true with a preview token.', {
      confirm: 'Must be true.',
    });
  if (input.consentAttested !== true)
    throw badRequest('Confirm every contact consented to be called for this purpose.', {
      consentAttested: 'Required.',
    });
  const tok = consumePreviewToken(
    ctx,
    actor,
    'campaign.launch',
    { campaignId: id },
    input.previewToken,
  );
  return ctx.db.tx(() => {
    const c = row(ctx, actor.orgId, id);
    if (String(c.revision) !== tok.expected)
      throw conflict('The campaign changed after the preview. Preview again.');
    const p = previewCampaign(ctx, actor, id);
    if (!p.canLaunch)
      throw conflict('Launch prerequisites are no longer met.', {
        prerequisites: p.prerequisites.filter((x) => !x.ok),
      });
    const cfg = json<CampaignConfig>(c.config_json, defaultConfig('Asia/Kolkata'));
    const runAt = nextCampaignWindow(ctx.clock.now(), cfg)!;
    let queued = 0;
    let blocked = 0;
    for (const d of decide(ctx, c, cfg)) {
      let jobId: string | null = null;
      if (d.eligible) {
        const leadId = newId();
        ctx.db.run(
          `INSERT INTO leads (id, org_id, contact_id, agent_id, status, variables_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', '{}', ?, ?)`,
          leadId,
          c.org_id,
          d.contactId,
          c.agent_id,
          nowIso(ctx),
          nowIso(ctx),
        );
        jobId = newId();
        ctx.db.run(
          `INSERT INTO call_jobs (id, org_id, lead_id, agent_id, campaign_id, dedupe_key, status, status_reason, priority, run_at, max_attempts, test_mode, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', 'Waiting for campaign window and capacity', 8, ?, ?, 1, ?, ?)`,
          jobId,
          c.org_id,
          leadId,
          c.agent_id,
          c.id,
          `camp:${c.id}:${d.contactId}`,
          runAt.toISOString(),
          cfg.maxAttempts,
          nowIso(ctx),
          nowIso(ctx),
        );
        queued++;
      } else blocked++;
      ctx.db.run(
        'INSERT INTO campaign_audience (id, org_id, campaign_id, contact_id, phone_e164, eligible, reason, call_job_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        newId(),
        c.org_id,
        c.id,
        d.contactId,
        d.phone,
        d.eligible ? 1 : 0,
        d.reason,
        jobId,
        nowIso(ctx),
      );
    }
    const status = runAt.getTime() > ctx.clock.now().getTime() ? 'scheduled' : 'running';
    ctx.db.run(
      'UPDATE campaigns SET status = ?, launched_by = ?, launched_at = ?, updated_at = ? WHERE id = ?',
      status,
      actor.userId,
      nowIso(ctx),
      nowIso(ctx),
      c.id,
    );
    emitEvent(
      ctx,
      c.org_id,
      'campaign.status_changed',
      `${c.id}:${status}`,
      { campaign_id: c.id, status, queued, blocked, simulated: true },
      { agentId: c.agent_id },
    );
    audit(
      ctx,
      actor,
      'campaign.launched',
      { type: 'campaign', id },
      { metadata: { queued, blocked, firstWindow: runAt.toISOString() } },
    );
    return { queued, blocked };
  });
}

function transition(
  ctx: Ctx,
  actor: Actor,
  id: string,
  from: string[],
  to: CampaignRow['status'],
): void {
  require(actor, 'campaigns.manage');
  const c = row(ctx, actor.orgId, id);
  if (c.status === to) return; // idempotent
  if (!from.includes(c.status)) throw conflict(`Cannot change a ${c.status} campaign to ${to}.`);
  ctx.db.tx(() => {
    ctx.db.run('UPDATE campaigns SET status = ?, updated_at = ? WHERE id = ?', to, nowIso(ctx), id);
    if (to === 'canceled')
      ctx.db.run(
        "UPDATE call_jobs SET status = 'canceled', status_reason = 'Campaign canceled', updated_at = ? WHERE campaign_id = ? AND status IN ('queued','eligible','blocked')",
        nowIso(ctx),
        id,
      );
    emitEvent(
      ctx,
      actor.orgId,
      'campaign.status_changed',
      `${id}:${to}:${nowIso(ctx)}`,
      { campaign_id: id, status: to },
      { agentId: c.agent_id },
    );
  });
  audit(ctx, actor, `campaign.${to}`, { type: 'campaign', id });
}

/** Pause stops new dial attempts immediately (worker checks status before leasing). */
export const pauseCampaign = (ctx: Ctx, actor: Actor, id: string) =>
  transition(ctx, actor, id, ['scheduled', 'running'], 'paused');
export const resumeCampaign = (ctx: Ctx, actor: Actor, id: string) =>
  transition(ctx, actor, id, ['paused'], 'running');
export const cancelCampaign = (ctx: Ctx, actor: Actor, id: string) =>
  transition(ctx, actor, id, ['draft', 'validated', 'scheduled', 'running', 'paused'], 'canceled');

/** Worker gate for campaign jobs. Returns null if dialing may proceed, else a requeue time or skip. */
export function campaignGate(
  ctx: Ctx,
  campaignId: string,
):
  | { action: 'proceed' }
  | { action: 'skip'; reason: string }
  | { action: 'defer'; until: Date; reason: string } {
  const c = ctx.db.get<CampaignRow>('SELECT * FROM campaigns WHERE id = ?', campaignId);
  if (!c) return { action: 'skip', reason: 'Campaign missing' };
  if (c.status === 'paused')
    return {
      action: 'defer',
      until: new Date(ctx.clock.now().getTime() + 5 * 60000),
      reason: 'Campaign paused',
    };
  if (c.status === 'canceled' || c.status === 'completed')
    return { action: 'skip', reason: `Campaign ${c.status}` };
  const cfg = json<CampaignConfig>(c.config_json, defaultConfig('Asia/Kolkata'));
  if (!isWithinCampaignWindow(ctx.clock.now(), cfg)) {
    const next = nextCampaignWindow(ctx.clock.now(), cfg);
    return next
      ? { action: 'defer', until: next, reason: 'Outside campaign calling window' }
      : { action: 'skip', reason: 'No calling window left' };
  }
  const active = ctx.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM call_jobs WHERE campaign_id = ? AND status IN ('leased','dialing','connected')",
    campaignId,
  )!.n;
  if (active >= cfg.maxConcurrent)
    return {
      action: 'defer',
      until: new Date(ctx.clock.now().getTime() + 60000),
      reason: 'Campaign capacity in use',
    };
  if (c.status === 'scheduled') {
    ctx.db.run(
      "UPDATE campaigns SET status = 'running', updated_at = ? WHERE id = ?",
      nowIso(ctx),
      c.id,
    );
    emitEvent(
      ctx,
      c.org_id,
      'campaign.status_changed',
      `${c.id}:running`,
      { campaign_id: c.id, status: 'running' },
      { agentId: c.agent_id },
    );
  }
  return { action: 'proceed' };
}

/** Mark campaigns complete when no job can still run. */
export function completeFinishedCampaigns(ctx: Ctx): void {
  for (const c of ctx.db.all<{ id: string; org_id: string; agent_id: string }>(
    "SELECT id, org_id, agent_id FROM campaigns WHERE status IN ('running','scheduled')",
  )) {
    const open = ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM call_jobs WHERE campaign_id = ? AND status IN ('queued','eligible','leased','dialing','connected')",
      c.id,
    )!.n;
    if (open === 0) {
      ctx.db.run(
        "UPDATE campaigns SET status = 'completed', updated_at = ? WHERE id = ?",
        nowIso(ctx),
        c.id,
      );
      emitEvent(
        ctx,
        c.org_id,
        'campaign.status_changed',
        `${c.id}:completed`,
        { campaign_id: c.id, status: 'completed' },
        { agentId: c.agent_id },
      );
    }
  }
}
