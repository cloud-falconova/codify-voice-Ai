import { randomInt } from 'node:crypto';
import type { CalendarScenario } from '../adapters/calendar.ts';
import { json } from '../db/db.ts';
import { safeEqual } from '../lib/crypto.ts';
import { AppError, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { normalizePhone } from '../lib/phone.ts';
import { isWithinHours } from '../lib/time.ts';
import { bool, int, obj, oneOf, parse, str } from '../lib/validate.ts';
import type { AgentDraft } from './agentSchema.ts';
import { activeVersion } from './agents.ts';
import { audit } from './audit.ts';
import { balance, maxCallCost, reserve } from './billing.ts';
import {
  acquireLease,
  advance,
  finalizeSession,
  runSimulatedMedia,
  type SessionRow,
} from './calls.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { getOrg } from './orgs.ts';
import { require } from './rbac.ts';
import { readSecret } from './secrets.ts';

export interface NumberRow {
  id: string;
  e164: string;
  label: string;
  is_simulated: number;
  status: 'active' | 'disabled';
  created_at: string;
}

export interface RouteRow {
  id: string;
  phone_number_id: string;
  agent_id: string;
  enabled: number;
  respect_business_hours: number;
  fallback: 'take_message' | 'human_transfer' | 'reject';
  fallback_target: string | null;
  max_concurrent: number;
  e164: string;
  agent_name: string;
}

function fakeTelephonyConnection(
  ctx: Ctx,
  orgId: string,
): { id: string; status: string; secret_ref: string } {
  const c = ctx.db.get<{ id: string; status: string; secret_ref: string }>(
    "SELECT id, status, secret_ref FROM provider_connections WHERE org_id = ? AND kind = 'telephony' AND provider = 'fake'",
    orgId,
  );
  if (!c) throw notFound();
  return c;
}

/** Simulated numbers use a non-dialable synthetic range and are clearly labelled. */
export function addSimulatedNumber(ctx: Ctx, actor: Actor, label: string): NumberRow {
  require(actor, 'routes.manage');
  const conn = fakeTelephonyConnection(ctx, actor.orgId);
  const id = newId();
  for (let attempt = 0; attempt < 5; attempt++) {
    const e164 = `+9140000${String(randomInt(0, 100000)).padStart(5, '0')}`;
    const r = ctx.db.run(
      `INSERT OR IGNORE INTO phone_numbers (id, org_id, e164, label, provider_connection_id, is_simulated, status, created_at) VALUES (?, ?, ?, ?, ?, 1, 'active', ?)`,
      id,
      actor.orgId,
      e164,
      (label || 'Simulated line').slice(0, 60),
      conn.id,
      nowIso(ctx),
    );
    if (r.changes) break;
  }
  audit(ctx, actor, 'number.added_simulated', { type: 'phone_number', id });
  return ctx.db.get<NumberRow>('SELECT * FROM phone_numbers WHERE id = ?', id)!;
}

export function listNumbers(ctx: Ctx, orgId: string): NumberRow[] {
  return ctx.db.all<NumberRow>(
    'SELECT * FROM phone_numbers WHERE org_id = ? ORDER BY created_at',
    orgId,
  );
}

export const routeSchema = obj({
  phoneNumberId: str({ max: 64 }),
  agentId: str({ max: 64 }),
  enabled: bool(),
  respectBusinessHours: bool(),
  fallback: oneOf(['take_message', 'human_transfer', 'reject'] as const),
  maxConcurrent: int({ min: 1, max: 50 }),
});

export function upsertRoute(ctx: Ctx, actor: Actor, input: unknown): string {
  require(actor, 'routes.manage');
  const d = parse(routeSchema, input);
  const num = ctx.db.get(
    'SELECT id FROM phone_numbers WHERE org_id = ? AND id = ?',
    actor.orgId,
    d.phoneNumberId,
  );
  const agent = ctx.db.get<{ lifecycle: string }>(
    'SELECT lifecycle FROM agents WHERE org_id = ? AND id = ?',
    actor.orgId,
    d.agentId,
  );
  if (!num || !agent) throw notFound();
  if (agent.lifecycle === 'archived') throw conflict('Archived agents cannot receive calls.');
  const existing = ctx.db.get<{ id: string }>(
    'SELECT id FROM phone_routes WHERE org_id = ? AND phone_number_id = ?',
    actor.orgId,
    d.phoneNumberId,
  );
  const now = nowIso(ctx);
  let id: string;
  if (existing) {
    id = existing.id;
    ctx.db.run(
      'UPDATE phone_routes SET agent_id = ?, enabled = ?, respect_business_hours = ?, fallback = ?, max_concurrent = ?, updated_at = ? WHERE id = ?',
      d.agentId,
      d.enabled ? 1 : 0,
      d.respectBusinessHours ? 1 : 0,
      d.fallback,
      d.maxConcurrent,
      now,
      id,
    );
  } else {
    id = newId();
    ctx.db.run(
      `INSERT INTO phone_routes (id, org_id, phone_number_id, agent_id, enabled, respect_business_hours, fallback, max_concurrent, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actor.orgId,
      d.phoneNumberId,
      d.agentId,
      d.enabled ? 1 : 0,
      d.respectBusinessHours ? 1 : 0,
      d.fallback,
      d.maxConcurrent,
      now,
      now,
    );
  }
  audit(
    ctx,
    actor,
    'route.saved',
    { type: 'phone_route', id },
    { metadata: { enabled: d.enabled } },
  );
  return id;
}

export function listRoutes(ctx: Ctx, orgId: string): RouteRow[] {
  return ctx.db.all<RouteRow>(
    `SELECT r.*, n.e164, a.name AS agent_name FROM phone_routes r JOIN phone_numbers n ON n.id = r.phone_number_id
     JOIN agents a ON a.id = r.agent_id WHERE r.org_id = ? ORDER BY r.created_at`,
    orgId,
  );
}

export interface RouteStatus {
  routeId: string;
  e164: string;
  agentName: string;
  answering: boolean;
  withinHours: boolean;
  reasons: string[];
  fallback: string;
}

/** Honest readiness: lists every reason a route will not answer. */
export function inboundStatus(ctx: Ctx, orgId: string): { routes: RouteStatus[]; summary: string } {
  const org = getOrg(ctx, orgId);
  const conn = fakeTelephonyConnection(ctx, orgId);
  const routes = listRoutes(ctx, orgId).map((r) => {
    const reasons: string[] = [];
    const agent = ctx.db.get<{ lifecycle: string; draft_json: string }>(
      'SELECT lifecycle, draft_json FROM agents WHERE id = ?',
      r.agent_id,
    )!;
    const v = activeVersion(ctx, orgId, r.agent_id);
    const num = ctx.db.get<{ status: string }>(
      'SELECT status FROM phone_numbers WHERE id = ?',
      r.phone_number_id,
    )!;
    if (!r.enabled) reasons.push('Route is turned off.');
    if (num.status !== 'active') reasons.push('Number is disabled.');
    if (conn.status !== 'verified')
      reasons.push(`Simulated telephony connection is ${conn.status}.`);
    if (!v) reasons.push('Agent has no published version.');
    if (agent.lifecycle === 'paused') reasons.push('Agent is paused.');
    if (agent.lifecycle === 'archived') reasons.push('Agent is archived.');
    if (v && !json<AgentDraft>(v.snapshot_json, {} as AgentDraft).modes?.inbound)
      reasons.push('Published version does not have inbound reception enabled.');
    const tz = v
      ? json<AgentDraft>(v.snapshot_json, {} as AgentDraft).settings.timezone
      : org.timezone;
    const within =
      !r.respect_business_hours || isWithinHours(ctx.clock.now(), tz, org.businessHours);
    const cost = v
      ? maxCallCost(
          ctx,
          orgId,
          'inbound',
          json<AgentDraft>(v.snapshot_json, {} as AgentDraft).settings.maxDurationSec,
        )
      : 0;
    if (balance(ctx, orgId).availablePaise < cost)
      reasons.push('Balance is below the maximum cost of one call.');
    return {
      routeId: r.id,
      e164: r.e164,
      agentName: r.agent_name,
      answering: reasons.length === 0 && within,
      withinHours: within,
      reasons,
      fallback: r.fallback,
    };
  });
  const summary =
    routes.length === 0
      ? 'No number is routed to an agent yet.'
      : routes.some((r) => r.answering)
        ? 'At least one simulated line is answering.'
        : 'No line is answering right now. See reasons below.';
  return { routes, summary };
}

// ------------------------------------------------------------------ webhook

export interface TelephonyEvent {
  event_id: string;
  type: 'call.ringing' | 'call.answered' | 'call.completed' | 'call.failed';
  call_id: string;
  occurred_at: string;
  from: string;
  to: string;
  duration_sec?: number;
  end_reason?: string;
}

const SIG_TOLERANCE_SEC = 300;

/**
 * Verify, dedupe and persist the provider event receipt BEFORE processing, then apply it.
 * Same code path for HTTP and the in-process simulator.
 */
export function handleTelephonyWebhook(
  ctx: Ctx,
  provider: string,
  rawBody: string,
  headers: Record<string, string | undefined>,
): { status: number; body: Record<string, unknown> } {
  if (provider !== 'fake')
    return {
      status: 404,
      body: { error: { code: 'not_found', message: 'Provider not integrated.' } },
    };
  let ev: TelephonyEvent;
  try {
    ev = JSON.parse(rawBody) as TelephonyEvent;
  } catch {
    return { status: 400, body: { error: { code: 'bad_payload', message: 'Invalid JSON.' } } };
  }
  const to = normalizePhone(String(ev?.to ?? ''));
  const num = to
    ? ctx.db.get<{ id: string; org_id: string; status: string }>(
        'SELECT id, org_id, status FROM phone_numbers WHERE e164 = ?',
        to,
      )
    : undefined;
  // Unknown numbers and bad signatures get the same response (no existence leak).
  const reject = {
    status: 401,
    body: { error: { code: 'invalid_signature', message: 'Signature verification failed.' } },
  };
  if (!num) return reject;
  const conn = fakeTelephonyConnection(ctx, num.org_id);
  const ts = headers['x-codify-sim-timestamp'] ?? '';
  const sig = headers['x-codify-sim-signature'] ?? '';
  const secret = readSecret(ctx, num.org_id, conn.secret_ref);
  const expected = ctx.adapters.telephony.sign(secret, ts, rawBody);
  if (!sig || !safeEqual(sig, expected)) return reject;
  if (Math.abs(ctx.clock.now().getTime() / 1000 - Number(ts)) > SIG_TOLERANCE_SEC)
    return {
      status: 401,
      body: { error: { code: 'stale_timestamp', message: 'Timestamp outside tolerance.' } },
    };
  if (typeof ev.event_id !== 'string' || typeof ev.call_id !== 'string' || !ev.type)
    return { status: 400, body: { error: { code: 'bad_payload', message: 'Missing fields.' } } };

  const receiptId = newId();
  const ins = ctx.db.run(
    `INSERT OR IGNORE INTO call_events (id, org_id, provider, provider_event_id, type, occurred_at, received_at, processing_result) VALUES (?, ?, 'fake', ?, ?, ?, ?, 'received')`,
    receiptId,
    num.org_id,
    ev.event_id,
    ev.type,
    String(ev.occurred_at ?? nowIso(ctx)),
    nowIso(ctx),
  );
  if (ins.changes === 0) {
    const prior = ctx.db.get<{ id: string; processing_result: string }>(
      "SELECT id, processing_result FROM call_events WHERE provider = 'fake' AND provider_event_id = ?",
      ev.event_id,
    )!;
    return {
      status: 200,
      body: { duplicate: true, receipt_id: prior.id, result: prior.processing_result },
    };
  }
  const result = applyEvent(ctx, num.org_id, num.id, ev, to!);
  const session = ctx.db.get<{ id: string }>(
    "SELECT id FROM call_sessions WHERE provider = 'fake' AND external_key = ?",
    ev.call_id,
  );
  ctx.db.run(
    'UPDATE call_events SET processing_result = ?, session_id = ? WHERE id = ?',
    result.result,
    session?.id ?? null,
    receiptId,
  );
  return { status: 200, body: { receipt_id: receiptId, ...result } };
}

function applyEvent(
  ctx: Ctx,
  orgId: string,
  numberId: string,
  ev: TelephonyEvent,
  to: string,
): { result: string; action?: string; reason?: string } {
  const session = ctx.db.get<SessionRow>(
    "SELECT * FROM call_sessions WHERE provider = 'fake' AND external_key = ?",
    ev.call_id,
  );
  switch (ev.type) {
    case 'call.ringing': {
      if (session) return { result: 'ignored_duplicate_session' };
      const route = ctx.db.get<RouteRow>(
        'SELECT r.*, n.e164, a.name AS agent_name FROM phone_routes r JOIN phone_numbers n ON n.id = r.phone_number_id JOIN agents a ON a.id = r.agent_id WHERE r.phone_number_id = ?',
        numberId,
      );
      if (!route || !route.enabled)
        return { result: 'rejected', action: 'reject', reason: 'No enabled route for this number' };
      const agent = ctx.db.get<{ lifecycle: string }>(
        'SELECT lifecycle FROM agents WHERE id = ?',
        route.agent_id,
      )!;
      const v = activeVersion(ctx, orgId, route.agent_id);
      if (!v || agent.lifecycle === 'paused' || agent.lifecycle === 'archived')
        return { result: 'rejected', action: 'reject', reason: 'Agent is not live' };
      const snap = json<AgentDraft>(v.snapshot_json, {} as AgentDraft);
      if (!snap.modes.inbound)
        return {
          result: 'rejected',
          action: 'reject',
          reason: 'Inbound mode is off for the active version',
        };
      const sid = newId();
      const from = normalizePhone(String(ev.from ?? '')) ?? null;
      ctx.db.run(
        `INSERT INTO call_sessions (id, org_id, agent_id, agent_version_id, direction, mode, provider, external_key, from_e164, to_e164, status, started_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'inbound', 'simulated', 'fake', ?, ?, ?, 'ringing', ?, ?, ?)`,
        sid,
        orgId,
        route.agent_id,
        v.id,
        ev.call_id,
        from,
        to,
        nowIso(ctx),
        nowIso(ctx),
        nowIso(ctx),
      );
      const org = getOrg(ctx, orgId);
      const fallbackOf = (reason: string) => {
        finalizeSession(ctx, sid, { endReason: reason, durationSec: 0 });
        return {
          result: `fallback_${reason}`,
          action: route.fallback === 'reject' ? 'reject' : 'take_message',
          reason,
        };
      };
      if (
        route.respect_business_hours &&
        !isWithinHours(ctx.clock.now(), snap.settings.timezone, org.businessHours)
      )
        return fallbackOf('outside_hours');
      if (
        !acquireLease(
          ctx,
          orgId,
          `route:${route.id}`,
          `session:${sid}`,
          route.max_concurrent,
          snap.settings.maxDurationSec + 120,
        )
      )
        return fallbackOf('capacity_full');
      const res = reserve(
        ctx,
        orgId,
        `session:${sid}`,
        maxCallCost(ctx, orgId, 'inbound', snap.settings.maxDurationSec),
      );
      if (!res.ok) return fallbackOf(res.reason);
      return { result: 'session_created', action: 'answer' };
    }
    case 'call.answered': {
      if (!session) return { result: 'ignored_unknown_session' };
      return advance(ctx, session.id, 'answered', { answered_at: nowIso(ctx), connected: 1 })
        ? { result: 'answered' }
        : { result: 'ignored_stale' };
    }
    case 'call.completed':
    case 'call.failed': {
      if (!session) return { result: 'ignored_unknown_session' };
      const f = finalizeSession(ctx, session.id, {
        endReason:
          ev.type === 'call.failed'
            ? 'provider_failed'
            : String(ev.end_reason ?? 'completed').slice(0, 40),
        durationSec: Number(ev.duration_sec ?? 0) || 0,
        error: ev.type === 'call.failed',
      });
      return { result: f.finalized ? 'finalized' : 'ignored_already_final' };
    }
    default:
      return { result: 'ignored_unknown_type' };
  }
}

// ------------------------------------------------------------------ simulator

export const DEFAULT_SCRIPTS: Record<'te-IN' | 'en-IN', string[]> = {
  'te-IN': ['రేపు అపాయింట్‌మెంట్ కావాలి', 'ఉదయం 10 గంటలకు', 'నా పేరు రవి', 'అవును', 'ధన్యవాదాలు'],
  'en-IN': [
    "Hi, I'd like to book an appointment tomorrow",
    '11:30 am please',
    'My name is Priya',
    'yes',
    'thank you, bye',
  ],
};

export const simulateSchema = obj({
  routeId: str({ max: 64 }),
  delivery: oneOf(['normal', 'replay', 'late_events'] as const),
  language: oneOf(['te-IN', 'en-IN'] as const),
  calendarScenario: oneOf(['normal', 'calendar_timeout', 'calendar_error', 'no_slots'] as const),
  script: str({ max: 2000, optional: true, trim: false }),
});

export interface SimulationResult {
  sessionId: string | null;
  deliveries: Array<{ type: string; eventId: string; status: number; result: string }>;
  outcome: string;
}

/**
 * Drive a simulated inbound call through the real webhook path: sign events with the org's
 * fake-telephony secret, deliver (optionally replayed / late), run the simulated media plane,
 * and finalize. Places no real call.
 */
export async function simulateInboundCall(
  ctx: Ctx,
  actor: Actor,
  input: unknown,
): Promise<SimulationResult> {
  require(actor, 'calls.simulate');
  const d = parse(simulateSchema, input);
  const route = ctx.db.get<RouteRow>(
    'SELECT r.*, n.e164, a.name AS agent_name FROM phone_routes r JOIN phone_numbers n ON n.id = r.phone_number_id JOIN agents a ON a.id = r.agent_id WHERE r.org_id = ? AND r.id = ?',
    actor.orgId,
    d.routeId,
  );
  if (!route) throw notFound();
  const st = inboundStatus(ctx, actor.orgId).routes.find((r) => r.routeId === route.id)!;
  if (st.reasons.length > 0)
    throw new AppError(
      409,
      'route_not_ready',
      `This line will not answer: ${st.reasons.join(' ')}`,
      undefined,
      { reasons: st.reasons },
    );
  const conn = fakeTelephonyConnection(ctx, actor.orgId);
  const secret = readSecret(ctx, actor.orgId, conn.secret_ref);
  const callId = `SIM-IN-${newId().slice(0, 8)}`;
  const from = `+9190000${String(randomInt(0, 100000)).padStart(5, '0')}`;
  const deliveries: SimulationResult['deliveries'] = [];
  const send = (ev: TelephonyEvent) => {
    const body = JSON.stringify(ev);
    const ts = String(Math.floor(ctx.clock.now().getTime() / 1000));
    const r = handleTelephonyWebhook(ctx, 'fake', body, {
      'x-codify-sim-timestamp': ts,
      'x-codify-sim-signature': ctx.adapters.telephony.sign(secret, ts, body),
    });
    deliveries.push({
      type: ev.type,
      eventId: ev.event_id,
      status: r.status,
      result: r.body.duplicate ? 'duplicate' : String(r.body.result ?? 'error'),
    });
    return r;
  };
  const mk = (
    type: TelephonyEvent['type'],
    extra: Partial<TelephonyEvent> = {},
  ): TelephonyEvent => {
    const { event_id: suffix = '1', ...rest } = extra;
    return {
      event_id: `${callId}-${type}-${suffix}`,
      type,
      call_id: callId,
      occurred_at: nowIso(ctx),
      from,
      to: route.e164,
      ...rest,
    };
  };
  const ringing = mk('call.ringing');
  send(ringing);
  if (d.delivery === 'replay') send(ringing);
  const session = ctx.db.get<{ id: string; status: string }>(
    "SELECT id, status FROM call_sessions WHERE provider = 'fake' AND external_key = ?",
    callId,
  );
  if (!session || session.status === 'finalized') {
    return {
      sessionId: session?.id ?? null,
      deliveries,
      outcome: session ? 'Call went to fallback (see Missed).' : 'Call was rejected.',
    };
  }
  const answered = mk('call.answered');
  send(answered);
  if (d.delivery === 'replay') send(answered);
  const script = (d.script?.trim() ? d.script.split(/\r?\n/) : DEFAULT_SCRIPTS[d.language])
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 20);
  const media = await runSimulatedMedia(
    ctx,
    session.id,
    script,
    d.calendarScenario as CalendarScenario,
  );
  const completed = mk('call.completed', {
    duration_sec: media.durationSec,
    end_reason: media.state.endReason ?? 'completed',
  });
  send(completed);
  if (d.delivery === 'replay') send(completed);
  if (d.delivery === 'late_events') {
    send(mk('call.answered', { event_id: 'late' })); // stale event after finalization
    send(mk('call.completed', { event_id: 'late', duration_sec: media.durationSec + 60 })); // late duplicate terminal
  }
  audit(
    ctx,
    actor,
    'simulation.inbound_call',
    { type: 'call_session', id: session.id },
    { metadata: { delivery: d.delivery } },
  );
  return { sessionId: session.id, deliveries, outcome: 'Simulated call finalized.' };
}
