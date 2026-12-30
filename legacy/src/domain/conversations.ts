import { json } from '../db/db.ts';
import { notFound } from '../lib/errors.ts';
import { maskPhone } from '../lib/phone.ts';
import type { Actor, Ctx } from './context.ts';
import { can, require } from './rbac.ts';
import type { SessionRow } from './calls.ts';

export interface ConversationFilters {
  direction?: string;
  outcome?: string;
  agent?: string;
  errors?: string;
  minDuration?: string;
  endReason?: string;
  from?: string;
  to?: string;
  sort?: string;
  order?: string;
  cursor?: string;
  limit?: number;
}

export interface ConversationListRow {
  id: string;
  direction: string;
  mode: string;
  agent_name: string;
  version_number: number;
  status: string;
  end_reason: string | null;
  connected: number;
  started_at: string;
  duration_sec: number | null;
  billed_paise: number | null;
  has_error: number;
  disposition: string | null;
  caller: string;
}

const SORTS: Record<string, string> = {
  started_at: 's.started_at',
  duration: 's.duration_sec',
  cost: 's.billed_paise',
};

/** Cursor-paginated, tenant-scoped list. Phone numbers are masked for viewers. */
export function listConversations(
  ctx: Ctx,
  actor: Actor,
  f: ConversationFilters = {},
): { rows: ConversationListRow[]; nextCursor: string | null } {
  require(actor, 'calls.read');
  const where: string[] = ['s.org_id = ?'];
  const args: Array<string | number> = [actor.orgId];
  if (f.direction === 'inbound' || f.direction === 'outbound') {
    where.push('s.direction = ?');
    args.push(f.direction);
  }
  if (f.outcome) {
    where.push('o.disposition = ?');
    args.push(f.outcome);
  }
  if (f.agent) {
    where.push('s.agent_id = ?');
    args.push(f.agent);
  }
  if (f.errors === '1') where.push('s.has_error = 1');
  if (f.from && /^\d{4}-\d{2}-\d{2}$/.test(f.from)) {
    where.push('s.started_at >= ?');
    args.push(`${f.from}T00:00:00.000Z`);
  }
  if (f.to && /^\d{4}-\d{2}-\d{2}$/.test(f.to)) {
    where.push('s.started_at <= ?');
    args.push(`${f.to}T23:59:59.999Z`);
  }
  const minD = Number(f.minDuration);
  if (Number.isFinite(minD) && minD > 0) {
    where.push('s.duration_sec >= ?');
    args.push(minD);
  }
  if (f.endReason && /^[a-z_]{2,40}$/.test(f.endReason)) {
    where.push('s.end_reason = ?');
    args.push(f.endReason);
  }
  const sortCol = SORTS[f.sort ?? ''] ?? 's.started_at';
  const dir = f.order === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.min(Math.max(Number(f.limit) || 25, 1), 100);
  const offset = Math.max(0, Number(f.cursor ?? 0) || 0);
  const rows = ctx.db.all<
    ConversationListRow & { from_e164: string | null; to_e164: string | null }
  >(
    `SELECT s.id, s.direction, s.mode, a.name AS agent_name, v.version_number, s.status, s.end_reason, s.connected, s.started_at,
            s.duration_sec, s.billed_paise, s.has_error, o.disposition, s.from_e164, s.to_e164
     FROM call_sessions s JOIN agents a ON a.id = s.agent_id JOIN agent_versions v ON v.id = s.agent_version_id
     LEFT JOIN outcomes o ON o.session_id = s.id WHERE ${where.join(' AND ')}
     ORDER BY ${sortCol} ${dir}, s.id ${dir} LIMIT ? OFFSET ?`,
    ...args,
    limit + 1,
    offset,
  );
  const full = can(actor.role, 'contacts.view_full');
  const mapped = rows.slice(0, limit).map((r) => {
    const num = r.direction === 'inbound' ? r.from_e164 : r.to_e164;
    const { from_e164: _f, to_e164: _t, ...rest } = r;
    return { ...rest, caller: full ? (num ?? '—') : maskPhone(num) };
  });
  return { rows: mapped, nextCursor: rows.length > limit ? String(offset + limit) : null };
}

export interface ConversationDetail {
  session: SessionRow & { agent_name: string; version_number: number; caller: string };
  turns: Array<{
    ordinal: number;
    speaker: string;
    locale: string | null;
    text: string;
    latency_ms: number | null;
    redacted: number;
    created_at: string;
  }>;
  events: Array<{
    type: string;
    provider_event_id: string;
    processing_result: string;
    received_at: string;
  }>;
  tools: Array<{
    id: string;
    tool_key: string;
    status: string;
    status_reason: string | null;
    receipt_json: string | null;
    is_simulated: number;
    created_at: string;
  }>;
  outcome: {
    disposition: string;
    values: Record<string, unknown>;
    evidence: unknown;
    reviewed_by: string | null;
    reviewed_at: string | null;
  } | null;
  usage: Array<{
    kind: string;
    mode: string;
    quantity: number;
    unit: string;
    amount_paise: number;
    rate_version_id: string;
  }>;
  ledger: Array<{ kind: string; amount_paise: number; description: string; created_at: string }>;
  timeline: Array<{ at: string; label: string }>;
}

export function getConversation(ctx: Ctx, actor: Actor, id: string): ConversationDetail {
  require(actor, 'calls.read');
  const s = ctx.db.get<SessionRow & { agent_name: string; version_number: number }>(
    `SELECT s.*, a.name AS agent_name, v.version_number FROM call_sessions s JOIN agents a ON a.id = s.agent_id
     JOIN agent_versions v ON v.id = s.agent_version_id WHERE s.org_id = ? AND s.id = ?`,
    actor.orgId,
    String(id),
  );
  if (!s) throw notFound();
  const num = s.direction === 'inbound' ? s.from_e164 : s.to_e164;
  const caller = can(actor.role, 'contacts.view_full') ? (num ?? '—') : maskPhone(num);
  const turns = ctx.db.all<ConversationDetail['turns'][number]>(
    'SELECT ordinal, speaker, locale, text, latency_ms, redacted, created_at FROM call_turns WHERE org_id = ? AND session_id = ? ORDER BY ordinal',
    actor.orgId,
    s.id,
  );
  const events = ctx.db.all<ConversationDetail['events'][number]>(
    'SELECT type, provider_event_id, processing_result, received_at FROM call_events WHERE org_id = ? AND session_id = ? ORDER BY received_at, rowid',
    actor.orgId,
    s.id,
  );
  const tools = ctx.db.all<ConversationDetail['tools'][number]>(
    "SELECT id, tool_key, status, status_reason, receipt_json, is_simulated, created_at FROM tool_executions WHERE org_id = ? AND context_type = 'call' AND context_id = ? ORDER BY created_at, rowid",
    actor.orgId,
    s.id,
  );
  const o = ctx.db.get<{
    disposition: string;
    values_json: string;
    evidence_json: string;
    reviewed_by: string | null;
    reviewed_at: string | null;
  }>('SELECT * FROM outcomes WHERE org_id = ? AND session_id = ?', actor.orgId, s.id);
  const usage = ctx.db.all<ConversationDetail['usage'][number]>(
    'SELECT kind, mode, quantity, unit, amount_paise, rate_version_id FROM usage_events WHERE org_id = ? AND context_id = ?',
    actor.orgId,
    s.id,
  );
  const ledger = ctx.db.all<ConversationDetail['ledger'][number]>(
    'SELECT kind, amount_paise, description, created_at FROM ledger_entries WHERE org_id = ? AND context_id = ?',
    actor.orgId,
    s.id,
  );
  const timeline = [
    {
      at: s.started_at,
      label: `${s.direction === 'inbound' ? 'Call received' : 'Dial requested'} (${s.mode})`,
    },
    ...(s.answered_at ? [{ at: s.answered_at, label: 'Answered' }] : []),
    ...tools.map((t) => ({ at: t.created_at, label: `Action ${t.tool_key}: ${t.status}` })),
    ...(s.ended_at ? [{ at: s.ended_at, label: `Ended: ${s.end_reason ?? 'unknown'}` }] : []),
  ].sort((a, b) => a.at.localeCompare(b.at));
  return {
    session: {
      ...s,
      caller,
      from_e164: can(actor.role, 'contacts.view_full') ? s.from_e164 : null,
      to_e164: can(actor.role, 'contacts.view_full') ? s.to_e164 : null,
    },
    turns,
    events,
    tools,
    outcome: o
      ? {
          disposition: o.disposition,
          values: json(o.values_json, {}),
          evidence: json(o.evidence_json, {}),
          reviewed_by: o.reviewed_by,
          reviewed_at: o.reviewed_at,
        }
      : null,
    usage,
    ledger,
    timeline,
  };
}

/** No recordings exist in P0 (simulation, recording off). Never fabricate a link. */
export function recordingLink(
  ctx: Ctx,
  actor: Actor,
  id: string,
): { available: false; reason: string } {
  require(actor, 'calls.read');
  const s = ctx.db.get<{ recording_status: string }>(
    'SELECT recording_status FROM call_sessions WHERE org_id = ? AND id = ?',
    actor.orgId,
    String(id),
  );
  if (!s) throw notFound();
  return {
    available: false,
    reason: 'No recording exists: simulated calls produce no audio and recording is off.',
  };
}

export function listCallbacks(
  ctx: Ctx,
  actor: Actor,
  status = 'open',
): Array<{
  id: string;
  session_id: string | null;
  phone: string;
  reason: string;
  status: string;
  created_at: string;
}> {
  require(actor, 'calls.read');
  const full = can(actor.role, 'contacts.view_full');
  return ctx.db
    .all<{
      id: string;
      session_id: string | null;
      phone_e164: string;
      reason: string;
      status: string;
      created_at: string;
    }>(
      'SELECT id, session_id, phone_e164, reason, status, created_at FROM callback_tasks WHERE org_id = ? AND status = ? ORDER BY created_at DESC LIMIT 100',
      actor.orgId,
      status,
    )
    .map((r) => ({
      id: r.id,
      session_id: r.session_id,
      phone: full ? r.phone_e164 : maskPhone(r.phone_e164),
      reason: r.reason,
      status: r.status,
      created_at: r.created_at,
    }));
}

export function closeCallback(
  ctx: Ctx,
  actor: Actor,
  id: string,
  status: 'done' | 'canceled',
): void {
  require(actor, 'leads.review');
  const r = ctx.db.run(
    "UPDATE callback_tasks SET status = ? WHERE org_id = ? AND id = ? AND status = 'open'",
    status,
    actor.orgId,
    id,
  );
  if (r.changes === 0) throw notFound();
}
