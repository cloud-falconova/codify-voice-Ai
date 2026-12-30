import { addSeconds } from '../lib/clock.ts';
import { newId } from '../lib/ids.ts';
import type { Ctx } from './context.ts';
import { nowIso } from './context.ts';

export interface JobRow {
  id: string;
  org_id: string | null;
  kind: string;
  payload_json: string;
  status: 'queued' | 'leased' | 'done' | 'failed' | 'dead';
  run_at: string;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  last_error: string | null;
  created_at: string;
}

/** Durable DB-backed queue. dedupe_key makes enqueue idempotent. */
export function enqueueJob(
  ctx: Ctx,
  orgId: string | null,
  kind: string,
  payload: unknown,
  dedupeKey?: string,
  runAt?: Date,
): void {
  ctx.db.run(
    `INSERT OR IGNORE INTO jobs (id, org_id, kind, payload_json, dedupe_key, status, run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
    newId(),
    orgId,
    kind,
    JSON.stringify(payload),
    dedupeKey ?? null,
    (runAt ?? ctx.clock.now()).toISOString(),
    nowIso(ctx),
    nowIso(ctx),
  );
}

/** Atomically lease up to `limit` due jobs for this worker. */
export function leaseJobs(ctx: Ctx, owner: string, limit = 10, leaseSec = 60): JobRow[] {
  return ctx.db.tx(() => {
    const now = nowIso(ctx);
    // stale lease sweeper: expired leases become eligible again
    ctx.db.run(
      "UPDATE jobs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE status = 'leased' AND lease_expires_at < ?",
      now,
      now,
    );
    const due = ctx.db.all<JobRow>(
      "SELECT * FROM jobs WHERE status = 'queued' AND run_at <= ? ORDER BY run_at LIMIT ?",
      now,
      limit,
    );
    const exp = addSeconds(ctx.clock.now(), leaseSec).toISOString();
    for (const j of due) {
      ctx.db.run(
        "UPDATE jobs SET status = 'leased', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'",
        owner,
        exp,
        now,
        j.id,
      );
    }
    return due.map((j) => ({ ...j, attempts: j.attempts + 1, status: 'leased' as const }));
  });
}

export function completeJob(ctx: Ctx, id: string): void {
  ctx.db.run(
    "UPDATE jobs SET status = 'done', lease_owner = NULL, updated_at = ? WHERE id = ?",
    nowIso(ctx),
    id,
  );
}

/** Bounded exponential backoff, then dead-letter for operator repair. */
export function failJob(ctx: Ctx, job: JobRow, error: string): void {
  const dead = job.attempts >= job.max_attempts;
  const backoff = Math.min(3600, 5 * 2 ** job.attempts);
  ctx.db.run(
    'UPDATE jobs SET status = ?, last_error = ?, run_at = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?',
    dead ? 'dead' : 'queued',
    error.slice(0, 500),
    addSeconds(ctx.clock.now(), backoff).toISOString(),
    nowIso(ctx),
    job.id,
  );
}

export function listJobs(ctx: Ctx, orgId: string, status?: string): JobRow[] {
  return status
    ? ctx.db.all<JobRow>(
        'SELECT * FROM jobs WHERE org_id = ? AND status = ? ORDER BY created_at DESC LIMIT 100',
        orgId,
        status,
      )
    : ctx.db.all<JobRow>(
        'SELECT * FROM jobs WHERE org_id = ? ORDER BY created_at DESC LIMIT 100',
        orgId,
      );
}

/** Operator repair: requeue a dead job (does not replay irreversible tools; handlers are idempotent). */
export function requeueDeadJob(ctx: Ctx, orgId: string, id: string): boolean {
  return (
    ctx.db.run(
      "UPDATE jobs SET status = 'queued', attempts = 0, run_at = ?, updated_at = ? WHERE org_id = ? AND id = ? AND status = 'dead'",
      nowIso(ctx),
      nowIso(ctx),
      orgId,
      id,
    ).changes > 0
  );
}
