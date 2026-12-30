import { json } from '../db/db.ts';
import { hmac, safeEqual, subkey } from '../lib/crypto.ts';
import { addSeconds } from '../lib/clock.ts';
import { AppError } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import type { CalendarScenario } from '../adapters/calendar.ts';
import type { AgentDraft } from './agentSchema.ts';
import { finalizeCallCharge, releaseReservation } from './billing.ts';
import { addSuppression, upsertContact } from './consent.ts';
import { connectorStatus } from './connectors.ts';
import type { Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { greet, handleTurn, type ConvState, type RuntimeConfig } from './runtime/engine.ts';
import { emitEvent } from './events.ts';
import { callerContext } from './account.ts';

export const SESSION_ORDER = [
  'initializing',
  'ringing',
  'answered',
  'conversation',
  'terminated',
  'finalizing',
  'finalized',
] as const;
export type SessionStatus = (typeof SESSION_ORDER)[number];

export interface SessionRow {
  id: string;
  org_id: string;
  agent_id: string;
  agent_version_id: string;
  direction: 'inbound' | 'outbound';
  mode: 'simulated' | 'live';
  provider: string;
  external_key: string;
  from_e164: string | null;
  to_e164: string | null;
  contact_id: string | null;
  lead_id: string | null;
  call_job_id: string | null;
  status: SessionStatus;
  end_reason: string | null;
  connected: number;
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  duration_sec: number | null;
  billed_paise: number | null;
  recording_status: string;
  has_error: number;
}

/** Forward-only state transition; stale/out-of-order events never regress status. */
export function advance(
  ctx: Ctx,
  sessionId: string,
  to: SessionStatus,
  extra: Record<string, string | number | null> = {},
): boolean {
  const s = ctx.db.get<{ status: SessionStatus }>(
    'SELECT status FROM call_sessions WHERE id = ?',
    sessionId,
  );
  if (!s) return false;
  if (SESSION_ORDER.indexOf(to) <= SESSION_ORDER.indexOf(s.status)) return false;
  const cols = Object.keys(extra);
  ctx.db.run(
    `UPDATE call_sessions SET status = ?, updated_at = ?${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ? AND status = ?`,
    to,
    nowIso(ctx),
    ...cols.map((c) => extra[c]),
    sessionId,
    s.status,
  );
  return true;
}

export function acquireLease(
  ctx: Ctx,
  orgId: string,
  scope: string,
  holder: string,
  max: number,
  ttlSec: number,
): boolean {
  return ctx.db.tx(() => {
    const now = nowIso(ctx);
    const active = ctx.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM channel_leases WHERE org_id = ? AND scope = ? AND released_at IS NULL AND expires_at > ?',
      orgId,
      scope,
      now,
    )!.n;
    if (active >= max) return false;
    const r = ctx.db.run(
      'INSERT OR IGNORE INTO channel_leases (id, org_id, scope, holder, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      newId(),
      orgId,
      scope,
      holder,
      now,
      addSeconds(ctx.clock.now(), ttlSec).toISOString(),
    );
    return r.changes > 0;
  });
}

export function releaseLease(ctx: Ctx, holder: string): void {
  ctx.db.run(
    'UPDATE channel_leases SET released_at = ? WHERE holder = ? AND released_at IS NULL',
    nowIso(ctx),
    holder,
  );
}

export function activeLeases(ctx: Ctx, orgId: string): number {
  return ctx.db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM channel_leases WHERE org_id = ? AND released_at IS NULL AND expires_at > ?',
    orgId,
    nowIso(ctx),
  )!.n;
}

// ---- scoped media token: lets the media process write turns for ONE session only
export function issueMediaToken(ctx: Ctx, orgId: string, sessionId: string, ttlSec = 3600): string {
  const exp = Math.floor(ctx.clock.now().getTime() / 1000) + ttlSec;
  const body = `${orgId}.${sessionId}.${exp}`;
  return `${Buffer.from(body).toString('base64url')}.${hmac(subkey(ctx.config.secretKey, 'media'), body)}`;
}

export function verifyMediaToken(ctx: Ctx, token: string, sessionId: string): { orgId: string } {
  const [b, sig] = String(token ?? '').split('.', 2);
  const fail = new AppError(401, 'invalid_media_token', 'Invalid media token.');
  if (!b || !sig) throw fail;
  const body = Buffer.from(b, 'base64url').toString('utf8');
  if (!safeEqual(sig, hmac(subkey(ctx.config.secretKey, 'media'), body))) throw fail;
  const [orgId, sid, exp] = body.split('.');
  if (sid !== sessionId || Number(exp) * 1000 < ctx.clock.now().getTime()) throw fail;
  return { orgId };
}

export function appendTurnWithToken(
  ctx: Ctx,
  token: string,
  sessionId: string,
  turn: {
    speaker: 'caller' | 'agent' | 'system';
    text: string;
    locale: string | null;
    latencyMs: number | null;
  },
): void {
  const { orgId } = verifyMediaToken(ctx, token, sessionId);
  const s = ctx.db.get<{ status: SessionStatus }>(
    'SELECT status FROM call_sessions WHERE org_id = ? AND id = ?',
    orgId,
    sessionId,
  );
  if (!s || SESSION_ORDER.indexOf(s.status) >= SESSION_ORDER.indexOf('terminated'))
    throw new AppError(409, 'session_closed', 'Session is not accepting turns.');
  const next =
    (ctx.db.get<{ n: number | null }>(
      'SELECT MAX(ordinal) n FROM call_turns WHERE session_id = ?',
      sessionId,
    )!.n ?? -1) + 1;
  ctx.db.run(
    'INSERT INTO call_turns (id, org_id, session_id, ordinal, speaker, locale, text, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId(),
    orgId,
    sessionId,
    next,
    turn.speaker,
    turn.locale,
    turn.text.slice(0, 2000),
    turn.latencyMs,
    nowIso(ctx),
  );
  if (s.status === 'answered') advance(ctx, sessionId, 'conversation');
}

/** Deterministic simulated speaking time: ~0.4 s/word + 1.2 s turn overhead. */
export const simulatedSeconds = (text: string) =>
  Math.round(1.2 + 0.4 * (text.trim().split(/\s+/).filter(Boolean).length || 1));

/**
 * Simulated media plane. Receives an immutable version snapshot and a scoped token; it never
 * queries other tenants and writes only through the token-checked append path.
 */
export async function runSimulatedMedia(
  ctx: Ctx,
  sessionId: string,
  utterances: string[],
  scenario: CalendarScenario,
  variables: Record<string, string> = {},
): Promise<{ durationSec: number; state: ConvState }> {
  const s = ctx.db.get<SessionRow & { snapshot_json: string }>(
    'SELECT s.*, v.snapshot_json FROM call_sessions s JOIN agent_versions v ON v.id = s.agent_version_id WHERE s.id = ?',
    sessionId,
  )!;
  const token = issueMediaToken(ctx, s.org_id, sessionId);
  const snapshot = json<AgentDraft & { knowledgeDocs?: Array<{ id: string; revision: number }> }>(
    s.snapshot_json,
    {} as AgentDraft,
  );
  const cfg: RuntimeConfig = {
    orgId: s.org_id,
    agentId: s.agent_id,
    snapshot,
    docs: snapshot.knowledgeDocs ?? [],
    connectors: connectorStatus(ctx, s.org_id),
    scenario,
    simulated: true,
    contextType: 'call',
    contextId: sessionId,
    variables,
    returningCaller: s.direction === 'inbound' ? callerContext(ctx, s.org_id, s.from_e164) : null,
  };
  const g = greet(cfg);
  let state = g.state;
  let duration = simulatedSeconds(g.reply);
  appendTurnWithToken(ctx, token, sessionId, {
    speaker: 'agent',
    text: g.reply,
    locale: state.locale,
    latencyMs: g.trace.latencyMs,
  });
  for (const u of utterances) {
    if (state.ended) break;
    if (duration >= snapshot.settings.maxDurationSec) {
      state = { ...state, ended: true, endReason: 'max_duration' };
      break;
    }
    appendTurnWithToken(ctx, token, sessionId, {
      speaker: 'caller',
      text: u,
      locale: null,
      latencyMs: null,
    });
    const r = await handleTurn(ctx, cfg, state, u);
    state = r.state;
    duration += simulatedSeconds(u) + simulatedSeconds(r.reply);
    if (r.reply)
      appendTurnWithToken(ctx, token, sessionId, {
        speaker: 'agent',
        text: r.reply,
        locale: r.state.locale,
        latencyMs: r.trace.latencyMs,
      });
  }
  ctx.db.run(
    'UPDATE call_sessions SET media_state_json = ?, updated_at = ? WHERE id = ?',
    JSON.stringify({ outcome: state.outcome, endReason: state.endReason, locale: state.locale }),
    nowIso(ctx),
    sessionId,
  );
  return { durationSec: Math.min(duration, snapshot.settings.maxDurationSec), state };
}

function mediaState(
  ctx: Ctx,
  sessionId: string,
): { outcome: Record<string, unknown>; endReason: string | null } | null {
  const r = ctx.db.get<{ media_state_json: string | null }>(
    'SELECT media_state_json FROM call_sessions WHERE id = ?',
    sessionId,
  );
  return r?.media_state_json ? json(r.media_state_json, null) : null;
}

/**
 * Finalize exactly once: charge, outcome, callback task, opt-out suppression, lease and
 * reservation release, lead update. Safe under duplicate/late terminal events.
 */
export function finalizeSession(
  ctx: Ctx,
  sessionId: string,
  input: { endReason: string; durationSec: number; error?: boolean },
): { finalized: boolean } {
  return ctx.db.tx(() => {
    const s = ctx.db.get<SessionRow>('SELECT * FROM call_sessions WHERE id = ?', sessionId);
    if (!s || s.status === 'finalized' || s.status === 'finalizing') return { finalized: false };
    const connected = s.connected === 1;
    const duration = connected ? Math.max(0, Math.floor(input.durationSec)) : 0;
    const ms = mediaState(ctx, sessionId);
    const endReason = ms?.endReason && connected ? ms.endReason : input.endReason;
    ctx.db.run(
      "UPDATE call_sessions SET status = 'finalizing', end_reason = ?, ended_at = ?, duration_sec = ?, has_error = ?, updated_at = ? WHERE id = ?",
      endReason,
      nowIso(ctx),
      duration,
      input.error ? 1 : s.has_error,
      nowIso(ctx),
      sessionId,
    );
    finalizeCallCharge(ctx, s.org_id, sessionId, s.direction, connected, duration, s.mode);
    releaseReservation(ctx, `session:${sessionId}`);
    releaseLease(ctx, `session:${sessionId}`);
    const outcome = ms?.outcome ?? {};
    const version = ctx.db.get<{ snapshot_json: string }>(
      'SELECT snapshot_json FROM agent_versions WHERE id = ?',
      s.agent_version_id,
    )!;
    const schema = json<AgentDraft>(version.snapshot_json, {} as AgentDraft).outcomes ?? [];
    const values: Record<string, unknown> = {};
    for (const f of schema) if (f.key in outcome) values[f.key] = outcome[f.key];
    const booked = outcome.appointment_booked === true;
    const disposition = !connected
      ? input.endReason || 'not_connected'
      : outcome.__opted_out
        ? 'opted_out'
        : booked
          ? 'booked'
          : outcome.__callback
            ? 'callback'
            : 'completed_no_outcome';
    const evidence = ctx.db.all<{ tool_key: string; status: string; id: string }>(
      "SELECT id, tool_key, status FROM tool_executions WHERE org_id = ? AND context_type = 'call' AND context_id = ?",
      s.org_id,
      sessionId,
    );
    ctx.db.run(
      `INSERT OR IGNORE INTO outcomes (id, org_id, session_id, agent_version_id, schema_json, values_json, evidence_json, disposition, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId(),
      s.org_id,
      sessionId,
      s.agent_version_id,
      JSON.stringify(schema),
      JSON.stringify(values),
      JSON.stringify({ toolExecutions: evidence, bookingRef: outcome.__booking_ref ?? null }),
      disposition,
      nowIso(ctx),
    );
    const phone = s.direction === 'inbound' ? s.from_e164 : s.to_e164;
    if (
      phone &&
      (outcome.__callback ||
        (!connected && s.direction === 'inbound' && input.endReason !== 'route_rejected'))
    ) {
      ctx.db.run(
        `INSERT OR IGNORE INTO callback_tasks (id, org_id, session_id, lead_id, phone_e164, reason, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
        newId(),
        s.org_id,
        sessionId,
        s.lead_id,
        phone,
        outcome.__callback ? 'Caller asked for a callback' : `Missed: ${input.endReason}`,
        nowIso(ctx),
      );
    }
    if (phone && outcome.__opted_out)
      addSuppression(ctx, s.org_id, phone, 'Caller asked not to be called (during call)', 'system');
    if (s.direction === 'inbound' && phone && connected && !s.lead_id) {
      const contactId = upsertContact(ctx, s.org_id, phone, String(values.caller_name ?? 'Caller'));
      const leadId = newId();
      ctx.db.run(
        `INSERT INTO leads (id, org_id, contact_id, agent_id, status, variables_json, last_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?)`,
        leadId,
        s.org_id,
        contactId,
        s.agent_id,
        outcome.__opted_out
          ? 'do_not_call'
          : booked
            ? 'qualified'
            : outcome.__callback
              ? 'callback'
              : 'contacted',
        sessionId,
        nowIso(ctx),
        nowIso(ctx),
      );
      ctx.db.run(
        'UPDATE call_sessions SET lead_id = ?, contact_id = ? WHERE id = ?',
        leadId,
        contactId,
        sessionId,
      );
    } else if (s.lead_id) {
      ctx.db.run(
        'UPDATE leads SET status = ?, last_session_id = ?, updated_at = ? WHERE id = ?',
        !connected
          ? 'queued'
          : outcome.__opted_out
            ? 'do_not_call'
            : booked
              ? 'qualified'
              : outcome.__callback
                ? 'callback'
                : 'contacted',
        sessionId,
        nowIso(ctx),
        s.lead_id,
      );
    }
    ctx.db.run(
      "UPDATE call_sessions SET status = 'finalized', updated_at = ? WHERE id = ?",
      nowIso(ctx),
      sessionId,
    );
    const fin = ctx.db.get<SessionRow>('SELECT * FROM call_sessions WHERE id = ?', sessionId)!;
    const payload = {
      call_id: sessionId,
      direction: s.direction,
      mode: s.mode,
      agent_id: s.agent_id,
      agent_version_id: s.agent_version_id,
      connected,
      duration_sec: duration,
      end_reason: endReason,
      disposition,
      outcome: values,
      billed_paise: fin.billed_paise,
      lead_id: fin.lead_id,
      simulated: s.mode === 'simulated',
    };
    const transcript = ctx.db.all<{ speaker: string; text: string; locale: string | null }>(
      'SELECT speaker, text, locale FROM call_turns WHERE session_id = ? ORDER BY ordinal',
      sessionId,
    );
    if (s.direction === 'inbound')
      emitEvent(
        ctx,
        s.org_id,
        connected ? 'call.inbound_answered' : 'call.inbound_missed',
        sessionId,
        payload,
        { agentId: s.agent_id },
      );
    emitEvent(
      ctx,
      s.org_id,
      connected ? 'call.completed' : 'call.not_connected',
      sessionId,
      payload,
      { agentId: s.agent_id, transcript },
    );
    if (fin.lead_id && !s.lead_id)
      emitEvent(
        ctx,
        s.org_id,
        'lead.created',
        fin.lead_id,
        { lead_id: fin.lead_id, call_id: sessionId, status: disposition },
        { agentId: s.agent_id },
      );
    return { finalized: true };
  });
}
