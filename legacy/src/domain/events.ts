import { newId } from '../lib/ids.ts';
import { json } from '../db/db.ts';
import type { Ctx } from './context.ts';
import { nowIso } from './context.ts';

/** Public event catalogue. Delivery always goes through the unified webhook engine. */
export const EVENT_TYPES = [
  'call.completed',
  'call.not_connected',
  'call.inbound_answered',
  'call.inbound_missed',
  'lead.created',
  'agent.published',
  'campaign.status_changed',
] as const;
export type EventType = (typeof EVENT_TYPES)[number] | 'webhook.test';

export const EVENT_LABELS: Record<(typeof EVENT_TYPES)[number], string> = {
  'call.completed': 'Connected call finalized with outcome',
  'call.not_connected': 'Call attempt ended without connecting',
  'call.inbound_answered': 'Incoming call answered',
  'call.inbound_missed': 'Incoming call missed or sent to fallback',
  'lead.created': 'New lead recorded',
  'agent.published': 'Agent version published or rolled back',
  'campaign.status_changed': 'Campaign status transition',
};

/**
 * Record a stable domain event (idempotent per org/type/subject) and fan out pending
 * deliveries to matching subscriptions. Safe inside a caller's transaction.
 */
export function emitEvent(
  ctx: Ctx,
  orgId: string,
  type: EventType,
  subjectId: string,
  payload: Record<string, unknown>,
  opts: { agentId?: string | null; transcript?: unknown; onlySubscription?: string } = {},
): string | null {
  const id = newId();
  const ins = ctx.db.run(
    `INSERT OR IGNORE INTO domain_events (id, org_id, type, agent_id, subject_id, payload_json, transcript_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    orgId,
    type,
    opts.agentId ?? null,
    subjectId,
    JSON.stringify(payload),
    opts.transcript === undefined ? null : JSON.stringify(opts.transcript),
    nowIso(ctx),
  );
  if (ins.changes === 0) return null; // duplicate logical event
  const subs = ctx.db.all<{ id: string; events_json: string; agent_id: string | null }>(
    "SELECT id, events_json, agent_id FROM webhook_subscriptions WHERE org_id = ? AND status = 'active'",
    orgId,
  );
  for (const s of subs) {
    if (opts.onlySubscription && s.id !== opts.onlySubscription) continue;
    const evs = json<string[]>(s.events_json, []);
    const matches =
      type === 'webhook.test'
        ? s.id === opts.onlySubscription
        : evs.includes('*') || evs.includes(type);
    if (!matches) continue;
    if (s.agent_id && opts.agentId && s.agent_id !== opts.agentId) continue;
    if (s.agent_id && !opts.agentId && type !== 'webhook.test') continue;
    ctx.db.run(
      `INSERT OR IGNORE INTO webhook_deliveries (id, org_id, subscription_id, event_id, status, next_attempt_at, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      newId(),
      orgId,
      s.id,
      id,
      nowIso(ctx),
      nowIso(ctx),
    );
  }
  return id;
}

export function listEvents(
  ctx: Ctx,
  orgId: string,
  limit = 50,
): Array<{ id: string; type: string; subject_id: string | null; created_at: string }> {
  return ctx.db.all(
    'SELECT id, type, subject_id, created_at FROM domain_events WHERE org_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
    orgId,
    limit,
  );
}
