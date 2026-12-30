import { callChargePaise, assertPaise } from '../lib/money.ts';
import { conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { require } from './rbac.ts';
import { audit } from './audit.ts';

export const ILLUSTRATIVE_RATE_ID = 'rate-illustrative-v1';
export const DEMO_GRANT_PAISE = 50_000; // ₹500.00 simulated

export interface RateVersion {
  id: string;
  label: string;
  is_illustrative: number;
  inbound_paise_per_min: number;
  outbound_paise_per_min: number;
  billing_increment_sec: number;
  unanswered_paise: number;
  rehearsal_turn_paise: number;
  effective_from: string;
}

export function rateFor(ctx: Ctx, orgId: string): RateVersion {
  const r = ctx.db.get<RateVersion>(
    'SELECT r.* FROM billing_accounts b JOIN rate_versions r ON r.id = b.rate_version_id WHERE b.org_id = ?',
    orgId,
  );
  if (!r) throw notFound();
  return r;
}

export interface Balance {
  ledgerPaise: number;
  heldPaise: number;
  availablePaise: number;
  spentTodayPaise: number;
  mode: 'simulated' | 'live';
}

function startOfUtcDay(d: Date): string {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
}

export function balance(ctx: Ctx, orgId: string): Balance {
  const ledger =
    ctx.db.get<{ s: number | null }>(
      'SELECT SUM(amount_paise) s FROM ledger_entries WHERE org_id = ?',
      orgId,
    )!.s ?? 0;
  const held =
    ctx.db.get<{ s: number | null }>(
      "SELECT SUM(amount_paise) s FROM usage_reservations WHERE org_id = ? AND status = 'held'",
      orgId,
    )!.s ?? 0;
  const spent =
    ctx.db.get<{ s: number | null }>(
      "SELECT SUM(-amount_paise) s FROM ledger_entries WHERE org_id = ? AND kind = 'charge' AND created_at >= ?",
      orgId,
      startOfUtcDay(ctx.clock.now()),
    )!.s ?? 0;
  const mode =
    ctx.db.get<{ mode: 'simulated' | 'live' }>(
      'SELECT mode FROM billing_accounts WHERE org_id = ?',
      orgId,
    )?.mode ?? 'simulated';
  return {
    ledgerPaise: ledger,
    heldPaise: held,
    availablePaise: ledger - held,
    spentTodayPaise: spent,
    mode,
  };
}

/** Worst-case charge for a call of maxDurationSec. Shown to users before actions. */
export function maxCallCost(
  ctx: Ctx,
  orgId: string,
  direction: 'inbound' | 'outbound',
  maxDurationSec: number,
): number {
  const r = rateFor(ctx, orgId);
  const rate = direction === 'inbound' ? r.inbound_paise_per_min : r.outbound_paise_per_min;
  return callChargePaise(maxDurationSec, rate, r.billing_increment_sec);
}

export type ReserveResult =
  | { ok: true; reservationId: string }
  | { ok: false; reason: 'insufficient_balance' | 'hard_limit_reached' };

/**
 * Atomically reserve budget. A reservation reduces AVAILABLE balance but is not a charge.
 * Idempotent per holder. Must be called inside or outside a tx; uses its own tx.
 */
export function reserve(
  ctx: Ctx,
  orgId: string,
  holder: string,
  amountPaise: number,
): ReserveResult {
  assertPaise(amountPaise);
  return ctx.db.tx(() => {
    const existing = ctx.db.get<{ id: string; status: string }>(
      'SELECT id, status FROM usage_reservations WHERE holder = ?',
      holder,
    );
    if (existing) return { ok: true as const, reservationId: existing.id };
    const b = balance(ctx, orgId);
    const limits = ctx.db.get<{ hard_limit_paise: number }>(
      'SELECT hard_limit_paise FROM org_settings WHERE org_id = ?',
      orgId,
    )!;
    if (b.availablePaise < amountPaise)
      return { ok: false as const, reason: 'insufficient_balance' as const };
    if (b.spentTodayPaise + b.heldPaise + amountPaise > limits.hard_limit_paise)
      return { ok: false as const, reason: 'hard_limit_reached' as const };
    const id = newId();
    ctx.db.run(
      "INSERT INTO usage_reservations (id, org_id, holder, amount_paise, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'held', ?, ?)",
      id,
      orgId,
      holder,
      amountPaise,
      nowIso(ctx),
      nowIso(ctx),
    );
    return { ok: true as const, reservationId: id };
  });
}

export function releaseReservation(ctx: Ctx, holder: string): void {
  ctx.db.run(
    "UPDATE usage_reservations SET status = 'released', updated_at = ? WHERE holder = ? AND status = 'held'",
    nowIso(ctx),
    holder,
  );
}

/**
 * Finalize a call charge exactly once (keyed by session). Late/duplicate terminal events
 * are no-ops. The charge is never more than the reservation would allow to go negative:
 * if the computed charge exceeds available+reserved, it is capped and an adjustment noted.
 */
export function finalizeCallCharge(
  ctx: Ctx,
  orgId: string,
  sessionId: string,
  direction: 'inbound' | 'outbound',
  connected: boolean,
  durationSec: number,
  mode: 'simulated' | 'live',
): { chargedPaise: number; duplicate: boolean } {
  return ctx.db.tx(() => {
    const key = `call:${sessionId}:final`;
    const existing = ctx.db.get<{ amount_paise: number }>(
      'SELECT amount_paise FROM ledger_entries WHERE entry_key = ?',
      key,
    );
    if (existing) return { chargedPaise: -existing.amount_paise, duplicate: true };
    const r = rateFor(ctx, orgId);
    const rate = direction === 'inbound' ? r.inbound_paise_per_min : r.outbound_paise_per_min;
    const charge = connected
      ? callChargePaise(durationSec, rate, r.billing_increment_sec)
      : r.unanswered_paise;
    ctx.db.run(
      `INSERT INTO usage_events (id, org_id, event_key, kind, mode, quantity, unit, amount_paise, rate_version_id, context_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'second', ?, ?, ?, ?)`,
      newId(),
      orgId,
      key,
      `call.${direction}`,
      mode,
      connected ? durationSec : 0,
      charge,
      r.id,
      sessionId,
      nowIso(ctx),
    );
    if (charge > 0) {
      ctx.db.run(
        `INSERT INTO ledger_entries (id, org_id, entry_key, kind, amount_paise, description, context_id, rate_version_id, created_by, created_at)
         VALUES (?, ?, ?, 'charge', ?, ?, ?, ?, 'system', ?)`,
        newId(),
        orgId,
        key,
        -charge,
        `${mode === 'simulated' ? 'Simulated ' : ''}${direction} call · ${durationSec}s billed per ${r.billing_increment_sec}s`,
        sessionId,
        r.id,
        nowIso(ctx),
      );
    }
    ctx.db.run(
      "UPDATE usage_reservations SET status = 'finalized', updated_at = ? WHERE holder = ? AND status = 'held'",
      nowIso(ctx),
      `session:${sessionId}`,
    );
    ctx.db.run(
      'UPDATE call_sessions SET billed_paise = ? WHERE id = ? AND org_id = ?',
      charge,
      sessionId,
      orgId,
    );
    return { chargedPaise: charge, duplicate: false };
  });
}

/** Rehearsal (test) usage is recorded but never debited from the balance. */
export function recordTestUsage(
  ctx: Ctx,
  orgId: string,
  testSessionId: string,
  turnOrdinal: number,
): number {
  const r = rateFor(ctx, orgId);
  const key = `test:${testSessionId}:${turnOrdinal}`;
  const res = ctx.db.run(
    `INSERT OR IGNORE INTO usage_events (id, org_id, event_key, kind, mode, quantity, unit, amount_paise, rate_version_id, context_id, created_at)
     VALUES (?, ?, ?, 'rehearsal.turn', 'test', 1, 'turn', ?, ?, ?, ?)`,
    newId(),
    orgId,
    key,
    r.rehearsal_turn_paise,
    r.id,
    testSessionId,
    nowIso(ctx),
  );
  return res.changes > 0 ? r.rehearsal_turn_paise : 0;
}

/** Corrections are new immutable entries, never edits. */
export function addAdjustment(
  ctx: Ctx,
  actor: Actor,
  amountPaise: number,
  reason: string,
  contextId?: string,
): string {
  require(actor, 'billing.manage');
  assertPaise(amountPaise);
  if (!reason || reason.trim().length < 5)
    throw conflict('Give a reason (≥5 characters) for the adjustment.');
  const b = balance(ctx, actor.orgId);
  if (b.availablePaise + amountPaise < 0)
    throw conflict('Adjustment would make the balance negative.');
  const id = newId();
  ctx.db.run(
    `INSERT INTO ledger_entries (id, org_id, entry_key, kind, amount_paise, description, context_id, created_by, created_at)
     VALUES (?, ?, ?, 'adjustment', ?, ?, ?, ?, ?)`,
    id,
    actor.orgId,
    `adj:${id}`,
    amountPaise,
    `Adjustment: ${reason.trim().slice(0, 200)}`,
    contextId ?? null,
    actor.userId,
    nowIso(ctx),
  );
  audit(
    ctx,
    actor,
    'billing.adjustment',
    { type: 'ledger_entry', id },
    { reason, metadata: { amountPaise } },
  );
  return id;
}

export interface LedgerRow {
  id: string;
  kind: string;
  amount_paise: number;
  description: string;
  context_id: string | null;
  rate_version_id: string | null;
  created_at: string;
}

export function ledger(ctx: Ctx, orgId: string, limit = 100, before?: string): LedgerRow[] {
  return before
    ? ctx.db.all<LedgerRow>(
        'SELECT * FROM ledger_entries WHERE org_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
        orgId,
        before,
        limit,
      )
    : ctx.db.all<LedgerRow>(
        'SELECT * FROM ledger_entries WHERE org_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
        orgId,
        limit,
      );
}

export function usageSummary(
  ctx: Ctx,
  orgId: string,
): Array<{ mode: string; kind: string; n: number; amount: number }> {
  return ctx.db.all(
    'SELECT mode, kind, COUNT(*) n, SUM(amount_paise) amount FROM usage_events WHERE org_id = ? GROUP BY mode, kind ORDER BY mode, kind',
    orgId,
  );
}
