import { json } from '../db/db.ts';
import { canonicalJson, hmac, safeEqual, sha256 } from '../lib/crypto.ts';
import { conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { normalizePhone } from '../lib/phone.ts';
import { isWithinHours, nextOpenAt } from '../lib/time.ts';
import { bool, obj, parse, str } from '../lib/validate.ts';
import type { AgentDraft } from './agentSchema.ts';
import { activeVersion } from './agents.ts';
import { audit } from './audit.ts';
import { balance, maxCallCost } from './billing.ts';
import {
  checkConsentInput,
  hasActiveConsent,
  isSuppressed,
  recordConsent,
  upsertContact,
  type ConsentInput,
} from './consent.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { getOrg } from './orgs.ts';
import { require } from './rbac.ts';
import { generateSigningSecret, readSecret, storeSecret } from './secrets.ts';

export const REJECTION_TEXT: Record<string, string> = {
  invalid_number: 'Phone number is not valid.',
  suppressed: 'Number is on the do-not-call list.',
  no_consent: 'No consent was provided.',
  consent_text_missing: 'Consent wording is missing.',
  consent_time_missing: 'Consent time is missing.',
  consent_time_in_future: 'Consent time is in the future.',
  consent_expired: 'Consent is older than 30 days.',
  consent_revoked: 'Consent was revoked.',
  agent_not_ready: 'Agent is not live for instant calls.',
  recent_contact: 'This number was contacted recently.',
  cap_reached: 'Daily outbound cap reached.',
  insufficient_balance: 'Not enough balance for the maximum call cost.',
  hard_limit_reached: 'Daily spend hard limit reached.',
  source_paused: 'Lead source is paused.',
  no_open_hours: 'No business hours are configured in the next week.',
};

export interface SourceRow {
  id: string;
  org_id: string;
  name: string;
  agent_id: string;
  secret_ref: string;
  status: 'active' | 'paused';
  test_mode: number;
  variable_map_json: string;
  created_at: string;
}

export function createLeadSource(
  ctx: Ctx,
  actor: Actor,
  input: unknown,
): { id: string; secret: string } {
  require(actor, 'sources.manage');
  const d = parse(obj({ name: str({ min: 2, max: 60 }), agentId: str({ max: 64 }) }), input);
  const agent = ctx.db.get<{ lifecycle: string }>(
    'SELECT lifecycle FROM agents WHERE org_id = ? AND id = ?',
    actor.orgId,
    d.agentId,
  );
  if (!agent) throw notFound();
  if (agent.lifecycle === 'archived') throw conflict('Archived agents cannot receive leads.');
  const secret = generateSigningSecret();
  const id = newId();
  ctx.db.run(
    `INSERT INTO lead_sources (id, org_id, name, agent_id, secret_ref, status, test_mode, created_at) VALUES (?, ?, ?, ?, ?, 'active', 1, ?)`,
    id,
    actor.orgId,
    d.name,
    d.agentId,
    storeSecret(ctx, actor.orgId, secret),
    nowIso(ctx),
  );
  audit(ctx, actor, 'source.created', { type: 'lead_source', id });
  return { id, secret };
}

export function listSources(
  ctx: Ctx,
  orgId: string,
): Array<SourceRow & { agent_name: string; events: number }> {
  return ctx.db.all(
    `SELECT s.*, a.name AS agent_name, (SELECT COUNT(*) FROM source_events e WHERE e.source_id = s.id) AS events
     FROM lead_sources s JOIN agents a ON a.id = s.agent_id WHERE s.org_id = ? ORDER BY s.created_at`,
    orgId,
  );
}

export function setSourceStatus(
  ctx: Ctx,
  actor: Actor,
  id: string,
  status: 'active' | 'paused',
): void {
  require(actor, 'sources.manage');
  const r = ctx.db.run(
    'UPDATE lead_sources SET status = ? WHERE org_id = ? AND id = ?',
    status,
    actor.orgId,
    id,
  );
  if (r.changes === 0) throw notFound();
  audit(ctx, actor, `source.${status}`, { type: 'lead_source', id });
}

export function rotateSourceSecret(ctx: Ctx, actor: Actor, id: string): { secret: string } {
  require(actor, 'sources.manage');
  const s = ctx.db.get<SourceRow>(
    'SELECT * FROM lead_sources WHERE org_id = ? AND id = ?',
    actor.orgId,
    id,
  );
  if (!s) throw notFound();
  const secret = generateSigningSecret();
  ctx.db.run(
    'UPDATE lead_sources SET secret_ref = ? WHERE id = ?',
    storeSecret(ctx, actor.orgId, secret, s.secret_ref),
    id,
  );
  audit(ctx, actor, 'source.secret_rotated', { type: 'lead_source', id });
  return { secret };
}

export function listSourceEvents(
  ctx: Ctx,
  orgId: string,
  limit = 50,
): Array<{
  id: string;
  source_id: string;
  external_id: string;
  result: string;
  result_detail: string | null;
  lead_id: string | null;
  received_at: string;
}> {
  return ctx.db.all(
    'SELECT id, source_id, external_id, result, result_detail, lead_id, received_at FROM source_events WHERE org_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ?',
    orgId,
    limit,
  );
}

export interface Eligibility {
  ok: boolean;
  reason: string | null;
  runAt: Date;
  scheduled: boolean;
}

/** Shared outbound eligibility rules (webhook, manual entry and pre-dial re-check). */
export function checkOutboundEligibility(
  ctx: Ctx,
  orgId: string,
  agentId: string,
  e164: string,
  contactId: string | null,
  opts: { skipCap?: boolean; skipRecent?: boolean } = {},
): Eligibility {
  const now = ctx.clock.now();
  const fail = (reason: string): Eligibility => ({
    ok: false,
    reason,
    runAt: now,
    scheduled: false,
  });
  if (isSuppressed(ctx, orgId, e164)) return fail('suppressed');
  if (contactId && !hasActiveConsent(ctx, orgId, contactId, 'instant_call'))
    return fail('consent_revoked');
  const agent = ctx.db.get<{ lifecycle: string }>(
    'SELECT lifecycle FROM agents WHERE org_id = ? AND id = ?',
    orgId,
    agentId,
  );
  const v = activeVersion(ctx, orgId, agentId);
  const snap = v ? json<AgentDraft>(v.snapshot_json, {} as AgentDraft) : null;
  if (!agent || agent.lifecycle !== 'active' || !snap?.modes.instant)
    return fail('agent_not_ready');
  const org = getOrg(ctx, orgId);
  if (!opts.skipRecent && org.outbound_recent_contact_hours > 0) {
    const since = new Date(
      now.getTime() - org.outbound_recent_contact_hours * 3600000,
    ).toISOString();
    const recent = ctx.db.get(
      "SELECT 1 FROM call_sessions WHERE org_id = ? AND direction = 'outbound' AND to_e164 = ? AND connected = 1 AND started_at >= ?",
      orgId,
      e164,
      since,
    );
    if (recent) return fail('recent_contact');
  }
  if (!opts.skipCap) {
    const dayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    ).toISOString();
    const today = ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM call_jobs WHERE org_id = ? AND created_at >= ? AND status NOT IN ('canceled','blocked')",
      orgId,
      dayStart,
    )!.n;
    if (today >= org.daily_outbound_cap) return fail('cap_reached');
  }
  const cost = maxCallCost(ctx, orgId, 'outbound', snap.settings.maxDurationSec);
  const b = balance(ctx, orgId);
  if (b.availablePaise < cost) return fail('insufficient_balance');
  if (b.spentTodayPaise + b.heldPaise + cost > org.hard_limit_paise)
    return fail('hard_limit_reached');
  if (!isWithinHours(now, snap.settings.timezone, org.businessHours)) {
    const next = nextOpenAt(now, snap.settings.timezone, org.businessHours);
    if (!next) return fail('no_open_hours');
    return { ok: true, reason: null, runAt: next, scheduled: true };
  }
  return { ok: true, reason: null, runAt: now, scheduled: false };
}

interface LeadInput {
  name: string;
  phone: string;
  consent: Partial<ConsentInput>;
  variables: Record<string, string>;
}

function intake(
  ctx: Ctx,
  orgId: string,
  agentId: string,
  sourceId: string | null,
  dedupeKey: string,
  input: LeadInput,
  evidenceRef: string,
  testMode: boolean,
): {
  result: string;
  reason: string | null;
  leadId: string | null;
  jobId: string | null;
  runAt: string | null;
} {
  const e164 = normalizePhone(input.phone);
  if (!e164)
    return { result: 'rejected', reason: 'invalid_number', leadId: null, jobId: null, runAt: null };
  if (isSuppressed(ctx, orgId, e164))
    return { result: 'rejected', reason: 'suppressed', leadId: null, jobId: null, runAt: null };
  const consentProblem = checkConsentInput(ctx, input.consent);
  if (consentProblem)
    return { result: 'rejected', reason: consentProblem, leadId: null, jobId: null, runAt: null };
  return ctx.db.tx(() => {
    const contactId = upsertContact(ctx, orgId, e164, input.name);
    recordConsent(
      ctx,
      orgId,
      contactId,
      'instant_call',
      sourceId ? `source:${sourceId}` : 'manual',
      {
        granted: true,
        method: String(input.consent.method ?? 'unspecified').slice(0, 40),
        text: String(input.consent.text),
        capturedAt: String(input.consent.capturedAt),
        evidenceRef,
      },
    );
    let lead = ctx.db.get<{ id: string }>(
      "SELECT id FROM leads WHERE org_id = ? AND contact_id = ? AND status IN ('new','queued','callback') ORDER BY created_at DESC LIMIT 1",
      orgId,
      contactId,
    );
    if (!lead) {
      const id = newId();
      ctx.db.run(
        `INSERT INTO leads (id, org_id, contact_id, source_id, agent_id, status, variables_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?)`,
        id,
        orgId,
        contactId,
        sourceId,
        agentId,
        JSON.stringify(input.variables ?? {}),
        nowIso(ctx),
        nowIso(ctx),
      );
      lead = { id };
    }
    const el = checkOutboundEligibility(ctx, orgId, agentId, e164, contactId);
    if (!el.ok) {
      ctx.db.run(
        "UPDATE leads SET status = 'failed', notes = ?, updated_at = ? WHERE id = ?",
        `Not called: ${REJECTION_TEXT[el.reason!] ?? el.reason}`,
        nowIso(ctx),
        lead.id,
      );
      return { result: 'rejected', reason: el.reason, leadId: lead.id, jobId: null, runAt: null };
    }
    const jobId = newId();
    const r = ctx.db.run(
      `INSERT OR IGNORE INTO call_jobs (id, org_id, lead_id, agent_id, dedupe_key, status, status_reason, run_at, test_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
      jobId,
      orgId,
      lead.id,
      agentId,
      dedupeKey,
      el.scheduled ? 'Scheduled for next business hours' : 'Waiting for worker',
      el.runAt.toISOString(),
      testMode ? 1 : 0,
      nowIso(ctx),
      nowIso(ctx),
    );
    if (r.changes === 0) {
      const ex = ctx.db.get<{ id: string; run_at: string }>(
        'SELECT id, run_at FROM call_jobs WHERE org_id = ? AND dedupe_key = ?',
        orgId,
        dedupeKey,
      )!;
      return { result: 'duplicate', reason: null, leadId: lead.id, jobId: ex.id, runAt: ex.run_at };
    }
    ctx.db.run(
      "UPDATE leads SET status = 'queued', updated_at = ? WHERE id = ?",
      nowIso(ctx),
      lead.id,
    );
    return {
      result: el.scheduled ? 'scheduled' : 'queued',
      reason: null,
      leadId: lead.id,
      jobId,
      runAt: el.runAt.toISOString(),
    };
  });
}

export interface SourcePayload {
  event_id: string;
  lead: { name: string; phone: string };
  consent: {
    granted: boolean;
    method: string;
    text: string;
    captured_at: string;
    evidence_ref?: string;
  };
  variables?: Record<string, string>;
}

const TOLERANCE_SEC = 300;

/** Verified source webhook: signature + timestamp, dedupe on event_id, receipt persisted first. */
export function handleSourceWebhook(
  ctx: Ctx,
  sourceId: string,
  rawBody: string,
  headers: Record<string, string | undefined>,
): { status: number; body: Record<string, unknown> } {
  const generic = {
    status: 401,
    body: { error: { code: 'invalid_signature', message: 'Signature verification failed.' } },
  };
  const src = ctx.db.get<SourceRow>('SELECT * FROM lead_sources WHERE id = ?', String(sourceId));
  if (!src) return generic;
  const ts = headers['x-codify-timestamp'] ?? '';
  const sig = headers['x-codify-signature'] ?? '';
  const secret = readSecret(ctx, src.org_id, src.secret_ref);
  const expected = signSourceBody(secret, ts, rawBody);
  if (!sig || !safeEqual(sig, expected)) return generic;
  if (Math.abs(ctx.clock.now().getTime() / 1000 - Number(ts)) > TOLERANCE_SEC)
    return {
      status: 401,
      body: {
        error: {
          code: 'stale_timestamp',
          message: 'Timestamp outside tolerance; possible replay.',
        },
      },
    };
  let p: SourcePayload;
  try {
    p = JSON.parse(rawBody) as SourcePayload;
  } catch {
    return { status: 400, body: { error: { code: 'bad_payload', message: 'Invalid JSON.' } } };
  }
  if (
    typeof p?.event_id !== 'string' ||
    !p.event_id ||
    p.event_id.length > 120 ||
    !p.lead ||
    typeof p.lead.phone !== 'string'
  )
    return {
      status: 400,
      body: { error: { code: 'bad_payload', message: 'event_id and lead.phone are required.' } },
    };
  const receiptId = newId();
  const ins = ctx.db.run(
    `INSERT OR IGNORE INTO source_events (id, org_id, source_id, external_id, payload_hash, result, received_at) VALUES (?, ?, ?, ?, ?, 'received', ?)`,
    receiptId,
    src.org_id,
    src.id,
    p.event_id,
    sha256(canonicalJson(p)),
    nowIso(ctx),
  );
  if (ins.changes === 0) {
    const prior = ctx.db.get<{
      id: string;
      result: string;
      result_detail: string | null;
      lead_id: string | null;
    }>(
      'SELECT id, result, result_detail, lead_id FROM source_events WHERE source_id = ? AND external_id = ?',
      src.id,
      p.event_id,
    )!;
    return {
      status: 200,
      body: {
        duplicate: true,
        receipt_id: prior.id,
        result: prior.result,
        reason: prior.result_detail,
        lead_id: prior.lead_id,
      },
    };
  }
  let out: ReturnType<typeof intake>;
  if (src.status !== 'active')
    out = { result: 'rejected', reason: 'source_paused', leadId: null, jobId: null, runAt: null };
  else
    out = intake(
      ctx,
      src.org_id,
      src.agent_id,
      src.id,
      `src:${src.id}:${p.event_id}`,
      {
        name: String(p.lead.name ?? '').slice(0, 80),
        phone: p.lead.phone,
        consent: {
          granted: p.consent?.granted === true,
          method: p.consent?.method,
          text: p.consent?.text,
          capturedAt: p.consent?.captured_at,
        },
        variables: sanitizeVars(p.variables),
      },
      p.consent?.evidence_ref ? String(p.consent.evidence_ref) : `source_event:${receiptId}`,
      !!src.test_mode,
    );
  ctx.db.run(
    'UPDATE source_events SET result = ?, result_detail = ?, lead_id = ? WHERE id = ?',
    out.result,
    out.reason,
    out.leadId,
    receiptId,
  );
  return {
    status: 202,
    body: {
      receipt_id: receiptId,
      result: out.result,
      reason: out.reason,
      reason_text: out.reason ? (REJECTION_TEXT[out.reason] ?? out.reason) : null,
      lead_id: out.leadId,
      job_id: out.jobId,
      run_at: out.runAt,
    },
  };
}

function sanitizeVars(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object') {
    for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
      if (/^[a-z][a-z0-9_]{0,39}$/.test(k) && (typeof val === 'string' || typeof val === 'number'))
        out[k] = String(val).slice(0, 200);
    }
  }
  return out;
}

export function signSourceBody(secret: string, ts: string, body: string): string {
  return hmac(secret, `${ts}.${body}`);
}

/** "Test webhook" button: builds a synthetic signed event and sends it through the real handler. */
export function sendSourceTestEvent(
  ctx: Ctx,
  actor: Actor,
  sourceId: string,
  input: unknown,
): { status: number; body: Record<string, unknown>; eventId: string } {
  require(actor, 'calls.manage_jobs');
  const d = parse(
    obj({
      name: str({ min: 1, max: 80 }),
      phone: str({ max: 20 }),
      consent: bool(),
      eventId: str({ max: 120, optional: true }),
    }),
    input,
  );
  const src = ctx.db.get<SourceRow>(
    'SELECT * FROM lead_sources WHERE org_id = ? AND id = ?',
    actor.orgId,
    sourceId,
  );
  if (!src) throw notFound();
  const eventId = d.eventId || `test-${newId().slice(0, 8)}`;
  const body = JSON.stringify({
    event_id: eventId,
    lead: { name: d.name, phone: d.phone },
    consent: d.consent
      ? {
          granted: true,
          method: 'web_form',
          text: 'I agree to receive a call about my enquiry (synthetic test).',
          captured_at: nowIso(ctx),
        }
      : { granted: false, method: 'web_form', text: '', captured_at: nowIso(ctx) },
    variables: {},
  } satisfies SourcePayload);
  const ts = String(Math.floor(ctx.clock.now().getTime() / 1000));
  const secret = readSecret(ctx, actor.orgId, src.secret_ref);
  const r = handleSourceWebhook(ctx, sourceId, body, {
    'x-codify-timestamp': ts,
    'x-codify-signature': signSourceBody(secret, ts, body),
  });
  return { ...r, eventId };
}

export const manualJobSchema = obj({
  agentId: str({ max: 64 }),
  name: str({ min: 1, max: 80 }),
  phone: str({ max: 20 }),
  consentConfirmed: bool(),
  consentText: str({ min: 10, max: 500 }),
  idempotencyKey: str({ min: 8, max: 80 }),
});

/** POST /api/call-jobs: authorized manual entry with recorded consent attestation. */
export function createManualCallJob(
  ctx: Ctx,
  actor: Actor,
  input: unknown,
): ReturnType<typeof intake> {
  require(actor, 'calls.manage_jobs');
  const d = parse(manualJobSchema, input);
  const agent = ctx.db.get(
    'SELECT 1 FROM agents WHERE org_id = ? AND id = ?',
    actor.orgId,
    d.agentId,
  );
  if (!agent) throw notFound();
  const out = intake(
    ctx,
    actor.orgId,
    d.agentId,
    null,
    `manual:${d.idempotencyKey}`,
    {
      name: d.name,
      phone: d.phone,
      consent: {
        granted: d.consentConfirmed,
        method: 'operator_attestation',
        text: d.consentText,
        capturedAt: nowIso(ctx),
      },
      variables: {},
    },
    `attested_by:${actor.userId}`,
    true,
  );
  audit(
    ctx,
    actor,
    'call_job.manual_requested',
    { type: 'call_job', id: out.jobId },
    { metadata: { result: out.result, reason: out.reason } },
  );
  return out;
}

export interface JobView {
  id: string;
  lead_id: string;
  agent_id: string;
  agent_name: string;
  contact_name: string;
  phone_e164: string;
  status: string;
  status_reason: string | null;
  run_at: string;
  attempts: number;
  max_attempts: number;
  session_id: string | null;
  test_mode: number;
  created_at: string;
  updated_at: string;
}

export function listCallJobs(ctx: Ctx, actor: Actor, status?: string): JobView[] {
  require(actor, 'calls.read');
  const base = `SELECT j.*, a.name AS agent_name, c.name AS contact_name, c.phone_e164 FROM call_jobs j JOIN agents a ON a.id = j.agent_id
    JOIN leads l ON l.id = j.lead_id JOIN contacts c ON c.id = l.contact_id WHERE j.org_id = ?`;
  return status && status !== 'all'
    ? ctx.db.all<JobView>(
        `${base} AND j.status = ? ORDER BY j.created_at DESC LIMIT 200`,
        actor.orgId,
        status,
      )
    : ctx.db.all<JobView>(`${base} ORDER BY j.created_at DESC LIMIT 200`, actor.orgId);
}

export function getCallJob(ctx: Ctx, actor: Actor, id: string): JobView {
  require(actor, 'calls.read');
  const j =
    listCallJobs(ctx, actor).find((x) => x.id === id) ??
    ctx.db.get<JobView>(
      `SELECT j.*, a.name AS agent_name, c.name AS contact_name, c.phone_e164 FROM call_jobs j JOIN agents a ON a.id = j.agent_id
     JOIN leads l ON l.id = j.lead_id JOIN contacts c ON c.id = l.contact_id WHERE j.org_id = ? AND j.id = ?`,
      actor.orgId,
      String(id),
    );
  if (!j) throw notFound();
  return j;
}

/** Cancel is idempotent and only affects jobs that have not started dialing. */
export function cancelCallJob(ctx: Ctx, actor: Actor, id: string): { status: string } {
  require(actor, 'calls.manage_jobs');
  const j = getCallJob(ctx, actor, id);
  if (j.status === 'canceled') return { status: 'canceled' };
  const r = ctx.db.run(
    "UPDATE call_jobs SET status = 'canceled', status_reason = 'Canceled by operator', updated_at = ? WHERE org_id = ? AND id = ? AND status IN ('queued','eligible','blocked')",
    nowIso(ctx),
    actor.orgId,
    id,
  );
  if (r.changes === 0) throw conflict(`Cannot cancel a job that is ${j.status}.`);
  audit(ctx, actor, 'call_job.canceled', { type: 'call_job', id });
  return { status: 'canceled' };
}

const RETRYABLE = new Set(['no_answer', 'busy', 'failed', 'blocked']);

export function retryCallJob(ctx: Ctx, actor: Actor, id: string): { status: string } {
  require(actor, 'calls.manage_jobs');
  const j = getCallJob(ctx, actor, id);
  if (!RETRYABLE.has(j.status)) throw conflict(`Jobs that are ${j.status} cannot be retried.`);
  if (j.attempts >= j.max_attempts)
    throw conflict(`Retry limit reached (${j.attempts}/${j.max_attempts}).`);
  const contact = ctx.db.get<{ id: string; phone_e164: string }>(
    'SELECT c.id, c.phone_e164 FROM leads l JOIN contacts c ON c.id = l.contact_id WHERE l.id = ?',
    j.lead_id,
  )!;
  const el = checkOutboundEligibility(
    ctx,
    actor.orgId,
    j.agent_id,
    contact.phone_e164,
    contact.id,
    { skipCap: true },
  );
  if (!el.ok) throw conflict(`Not eligible: ${REJECTION_TEXT[el.reason!] ?? el.reason}`);
  ctx.db.run(
    "UPDATE call_jobs SET status = 'queued', status_reason = 'Retry requested by operator', run_at = ?, updated_at = ? WHERE id = ? AND org_id = ?",
    el.runAt.toISOString(),
    nowIso(ctx),
    id,
    actor.orgId,
  );
  audit(ctx, actor, 'call_job.retry', { type: 'call_job', id });
  return { status: 'queued' };
}
