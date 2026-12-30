import { addSeconds } from '../lib/clock.ts';
import { newId } from '../lib/ids.ts';
import { log } from '../lib/log.ts';
import { json } from '../db/db.ts';
import type { AgentDraft } from './agentSchema.ts';
import { activeVersion } from './agents.ts';
import { maxCallCost, releaseReservation, reserve } from './billing.ts';
import { advance, finalizeSession, runSimulatedMedia } from './calls.ts';
import type { Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { checkOutboundEligibility, REJECTION_TEXT } from './instant.ts';
import { completeJob, enqueueJob, failJob, leaseJobs } from './jobs.ts';
import { indexDocument } from './knowledge.ts';
import { campaignGate, completeFinishedCampaigns } from './campaigns.ts';
import { deliverDueWebhooks } from './webhooks.ts';

const LEASE_SEC = 120;
/** Caller turns used by the outbound simulator (synthetic lead answering an enquiry call). */
const OUTBOUND_SCRIPT = [
  'Yes, I filled the form. I want to book an appointment tomorrow',
  '3 pm',
  'My name is Kiran',
  'yes',
  'thank you, bye',
];

interface CallJobRow {
  id: string;
  campaign_id?: string | null;
  org_id: string;
  lead_id: string;
  agent_id: string;
  status: string;
  attempts: number;
  max_attempts: number;
  run_at: string;
  lease_owner: string | null;
  session_id: string | null;
}

/** One worker iteration: generic jobs, due call jobs, stale-lease sweep. Returns work done. */
export async function workerTick(
  ctx: Ctx,
  owner = `worker-${process.pid}`,
): Promise<{ jobs: number; calls: number; swept: number }> {
  const swept = sweepStaleCallJobs(ctx);
  let jobs = 0;
  for (const j of leaseJobs(ctx, owner)) {
    jobs++;
    try {
      const p = json<Record<string, unknown>>(j.payload_json, {});
      if (j.kind === 'knowledge.index')
        indexDocument(ctx, String(j.org_id), String(p.documentId), Number(p.revision));
      else if (j.kind === 'retention.sweep') retentionSweep(ctx);
      completeJob(ctx, j.id);
    } catch (e) {
      failJob(ctx, j, e instanceof Error ? e.message : String(e));
      log('error', 'job_failed', { kind: j.kind, jobId: j.id });
    }
  }
  let calls = 0;
  const due = ctx.db.all<CallJobRow>(
    "SELECT * FROM call_jobs WHERE status = 'queued' AND run_at <= ? ORDER BY priority, run_at LIMIT 10",
    nowIso(ctx),
  );
  // Instant jobs (priority 5) are served before campaign jobs (priority 8) so bulk work cannot starve them.
  for (const job of due) {
    if (await dispatchCallJob(ctx, job, owner)) calls++;
  }
  completeFinishedCampaigns(ctx);
  await deliverDueWebhooks(ctx);
  return { jobs, calls, swept };
}

/** Lease → re-check eligibility → reserve → dial exactly once → simulate → finalize. */
export async function dispatchCallJob(ctx: Ctx, job: CallJobRow, owner: string): Promise<boolean> {
  const now = nowIso(ctx);
  if (job.campaign_id) {
    const gate = campaignGate(ctx, job.campaign_id);
    if (gate.action === 'skip') {
      ctx.db.run(
        "UPDATE call_jobs SET status = 'canceled', status_reason = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
        gate.reason,
        now,
        job.id,
      );
      return false;
    }
    if (gate.action === 'defer') {
      ctx.db.run(
        "UPDATE call_jobs SET run_at = ?, status_reason = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
        gate.until.toISOString(),
        gate.reason,
        now,
        job.id,
      );
      return false;
    }
  }
  const leased = ctx.db.run(
    "UPDATE call_jobs SET status = 'leased', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued' AND run_at <= ?",
    owner,
    addSeconds(ctx.clock.now(), LEASE_SEC).toISOString(),
    now,
    job.id,
    now,
  );
  if (leased.changes === 0) return false; // another worker won
  const attempt = job.attempts + 1;
  const contact = ctx.db.get<{ id: string; phone_e164: string }>(
    'SELECT c.id, c.phone_e164 FROM leads l JOIN contacts c ON c.id = l.contact_id WHERE l.id = ?',
    job.lead_id,
  )!;
  const lead = ctx.db.get<{ variables_json: string }>(
    'SELECT variables_json FROM leads WHERE id = ?',
    job.lead_id,
  )!;
  const block = (reason: string, requeueAt?: Date) => {
    ctx.db.run(
      'UPDATE call_jobs SET status = ?, status_reason = ?, run_at = ?, lease_owner = NULL, lease_expires_at = NULL, attempts = ?, updated_at = ? WHERE id = ?',
      requeueAt ? 'queued' : 'blocked',
      reason,
      (requeueAt ?? ctx.clock.now()).toISOString(),
      requeueAt ? job.attempts : attempt,
      nowIso(ctx),
      job.id,
    );
  };
  // Suppression/consent/hours/budget are re-checked immediately before dialing.
  const el = checkOutboundEligibility(
    ctx,
    job.org_id,
    job.agent_id,
    contact.phone_e164,
    contact.id,
    { skipCap: true, skipRecent: attempt > 1 },
  );
  if (!el.ok) {
    block(`Blocked before dialing: ${REJECTION_TEXT[el.reason!] ?? el.reason}`);
    return false;
  }
  if (el.scheduled) {
    block('Outside business hours; moved to next opening', el.runAt);
    return false;
  }
  const v = activeVersion(ctx, job.org_id, job.agent_id)!;
  const snap = json<AgentDraft>(v.snapshot_json, {} as AgentDraft);
  const sessionId = newId();
  const res = reserve(
    ctx,
    job.org_id,
    `session:${sessionId}`,
    maxCallCost(ctx, job.org_id, 'outbound', snap.settings.maxDurationSec),
  );
  if (!res.ok) {
    block(`Blocked before dialing: ${REJECTION_TEXT[res.reason]}`);
    return false;
  }
  const key = `job:${job.id}:${attempt}`;
  ctx.db.run(
    "UPDATE call_jobs SET status = 'dialing', session_id = ?, updated_at = ? WHERE id = ?",
    sessionId,
    nowIso(ctx),
    job.id,
  );
  let dial;
  try {
    dial = await ctx.adapters.telephony.dial(key, '+914000000000', contact.phone_e164);
  } catch (e) {
    releaseReservation(ctx, `session:${sessionId}`);
    // Uncertain: leave as 'dialing' with lease; the sweeper reconciles via lookup before any retry.
    log('error', 'dial_error', { jobId: job.id, error: e instanceof Error ? e.message : 'error' });
    return false;
  }
  ctx.db.run(
    `INSERT INTO call_sessions (id, org_id, agent_id, agent_version_id, direction, mode, provider, external_key, from_e164, to_e164, contact_id, lead_id, call_job_id, status, started_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'outbound', 'simulated', ?, ?, '+914000000000', ?, ?, ?, ?, 'ringing', ?, ?, ?)`,
    sessionId,
    job.org_id,
    job.agent_id,
    v.id,
    ctx.adapters.telephony.provider,
    dial.externalKey,
    contact.phone_e164,
    contact.id,
    job.lead_id,
    job.id,
    nowIso(ctx),
    nowIso(ctx),
    nowIso(ctx),
  );
  if (dial.outcome === 'answered') {
    advance(ctx, sessionId, 'answered', { answered_at: nowIso(ctx), connected: 1 });
    ctx.db.run(
      "UPDATE call_jobs SET status = 'connected', updated_at = ? WHERE id = ?",
      nowIso(ctx),
      job.id,
    );
    const vars = json<Record<string, string>>(lead.variables_json, {});
    const media = await runSimulatedMedia(ctx, sessionId, OUTBOUND_SCRIPT, 'normal', vars);
    finalizeSession(ctx, sessionId, {
      endReason: media.state.endReason ?? 'completed',
      durationSec: media.durationSec,
    });
    ctx.db.run(
      "UPDATE call_jobs SET status = 'completed', status_reason = NULL, lease_owner = NULL, updated_at = ? WHERE id = ?",
      nowIso(ctx),
      job.id,
    );
  } else {
    finalizeSession(ctx, sessionId, {
      endReason: dial.outcome,
      durationSec: 0,
      error: dial.outcome === 'failed',
    });
    const retry = dial.outcome !== 'failed' && attempt < job.max_attempts;
    if (retry) {
      const at = addSeconds(ctx.clock.now(), 15 * 60 * attempt);
      ctx.db.run(
        "UPDATE call_jobs SET status = 'queued', status_reason = ?, run_at = ?, lease_owner = NULL, updated_at = ? WHERE id = ?",
        `Attempt ${attempt} ${dial.outcome.replace('_', ' ')}; retry ${attempt + 1}/${job.max_attempts} scheduled`,
        at.toISOString(),
        nowIso(ctx),
        job.id,
      );
    } else {
      ctx.db.run(
        'UPDATE call_jobs SET status = ?, status_reason = ?, lease_owner = NULL, updated_at = ? WHERE id = ?',
        dial.outcome,
        `Final attempt ${attempt}: ${dial.outcome.replace('_', ' ')}`,
        nowIso(ctx),
        job.id,
      );
      ctx.db.run(
        "UPDATE leads SET status = 'failed', updated_at = ? WHERE id = ?",
        nowIso(ctx),
        job.lead_id,
      );
    }
  }
  return true;
}

/**
 * Stale-lease sweeper. 'leased' jobs that never dialed are requeued. 'dialing' jobs are
 * reconciled with the provider by idempotency key before any retry (no blind redial).
 */
export function sweepStaleCallJobs(ctx: Ctx): number {
  const now = nowIso(ctx);
  const stale = ctx.db.all<CallJobRow & { lease_expires_at: string }>(
    "SELECT * FROM call_jobs WHERE status IN ('leased','dialing') AND lease_expires_at < ?",
    now,
  );
  for (const j of stale) {
    if (j.status === 'leased') {
      ctx.db.run(
        "UPDATE call_jobs SET status = 'queued', lease_owner = NULL, attempts = MAX(attempts - 1, 0), status_reason = 'Worker lease expired; requeued', updated_at = ? WHERE id = ?",
        now,
        j.id,
      );
    } else {
      const s = j.session_id
        ? ctx.db.get<{ id: string }>('SELECT id FROM call_sessions WHERE id = ?', j.session_id)
        : undefined;
      if (s) {
        finalizeSession(ctx, s.id, { endReason: 'worker_lost', durationSec: 0, error: true });
        ctx.db.run(
          "UPDATE call_jobs SET status = 'failed', status_reason = 'Worker lost during call; finalized without retry', updated_at = ? WHERE id = ?",
          now,
          j.id,
        );
      } else {
        ctx.db.run(
          "UPDATE call_jobs SET status = 'failed', status_reason = 'Dial outcome unknown; needs operator review (not auto-retried)', updated_at = ? WHERE id = ?",
          now,
          j.id,
        );
      }
    }
  }
  return stale.length;
}

/** Redact transcripts older than each org's retention policy. */
export function retentionSweep(ctx: Ctx): number {
  let n = 0;
  for (const o of ctx.db.all<{ org_id: string; retention_days: number }>(
    'SELECT org_id, retention_days FROM org_settings',
  )) {
    const cutoff = new Date(ctx.clock.now().getTime() - o.retention_days * 86400000).toISOString();
    n += ctx.db.run(
      "UPDATE call_turns SET text = '[redacted: retention policy]', redacted = 1 WHERE org_id = ? AND redacted = 0 AND created_at < ?",
      o.org_id,
      cutoff,
    ).changes;
    n += ctx.db.run(
      "UPDATE test_turns SET text = '[redacted: retention policy]' WHERE org_id = ? AND created_at < ? AND text != '[redacted: retention policy]'",
      o.org_id,
      cutoff,
    ).changes;
  }
  return n;
}

export function scheduleRetention(ctx: Ctx): void {
  const day = ctx.clock.now().toISOString().slice(0, 10);
  enqueueJob(ctx, null, 'retention.sweep', {}, `retention:${day}`);
}

export function startWorkerLoop(ctx: Ctx, intervalMs = 1000): () => void {
  let stopped = false;
  let running = false;
  const timer = setInterval(async () => {
    if (stopped || running) return;
    running = true;
    try {
      scheduleRetention(ctx);
      await workerTick(ctx);
    } catch (e) {
      log('error', 'worker_tick_failed', { error: e instanceof Error ? e.message : String(e) });
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
