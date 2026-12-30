import { hashPassword, verifyPassword } from '../lib/crypto.ts';
import { toCsv } from '../lib/csv.ts';
import { badRequest } from '../lib/errors.ts';
import { maskPhone, normalizePhone } from '../lib/phone.ts';
import { obj, oneOf, parse, str, bool } from '../lib/validate.ts';
import { audit } from './audit.ts';
import { addSuppression } from './consent.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { can, require } from './rbac.ts';

export async function changePassword(
  ctx: Ctx,
  actor: Actor,
  sessionId: string,
  current: string,
  next: string,
): Promise<void> {
  const u = ctx.db.get<{ password_hash: string }>(
    'SELECT password_hash FROM users WHERE id = ?',
    actor.userId,
  )!;
  if (!(await verifyPassword(String(current ?? ''), u.password_hash)))
    throw badRequest('Current password is incorrect.', { currentPassword: 'Incorrect.' });
  if (typeof next !== 'string' || next.length < 10 || !/[a-zA-Z]/.test(next) || !/\d/.test(next))
    throw badRequest('Choose a stronger password.', {
      newPassword: 'At least 10 characters with letters and numbers.',
    });
  ctx.db.run(
    'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
    await hashPassword(next),
    nowIso(ctx),
    actor.userId,
  );
  ctx.db.run(
    'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL',
    nowIso(ctx),
    actor.userId,
    sessionId,
  );
  audit(
    ctx,
    actor,
    'user.password_changed',
    { type: 'user', id: actor.userId },
    { reason: 'Other sessions signed out' },
  );
}

/** Bulk DNC: one number per line or comma separated. Invalid entries are reported, not guessed. */
export function bulkAddSuppression(
  ctx: Ctx,
  actor: Actor,
  text: string,
  reason: string,
): { added: number; invalid: string[] } {
  require(actor, 'settings.manage');
  const parts = String(text ?? '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 2000);
  if (!parts.length) throw badRequest('Enter at least one number.', { numbers: 'Required.' });
  const invalid: string[] = [];
  let added = 0;
  ctx.db.tx(() => {
    for (const p of parts) {
      const e = normalizePhone(p);
      if (!e) {
        invalid.push(p.slice(0, 30));
        continue;
      }
      const before = ctx.db.get(
        'SELECT 1 FROM suppression_entries WHERE org_id = ? AND phone_e164 = ?',
        actor.orgId,
        e,
      );
      addSuppression(ctx, actor.orgId, e, reason || 'Bulk add', actor.userId);
      if (!before) added++;
    }
  });
  audit(
    ctx,
    actor,
    'dnc.bulk_added',
    { type: 'suppression', id: null },
    { reason, metadata: { added, invalid: invalid.length } },
  );
  return { added, invalid };
}

export const preferencesSchema = obj({
  callerMemory: bool(),
  defaultLocale: oneOf(['te-IN', 'en-IN'] as const),
  notifyNewResults: bool(),
});

export function updatePreferences(ctx: Ctx, actor: Actor, input: unknown): void {
  require(actor, 'settings.manage');
  const d = parse(preferencesSchema, input);
  ctx.db.run(
    'UPDATE org_settings SET caller_memory = ?, default_locale = ?, notify_new_results = ?, updated_at = ? WHERE org_id = ?',
    d.callerMemory ? 1 : 0,
    d.defaultLocale,
    d.notifyNewResults ? 1 : 0,
    nowIso(ctx),
    actor.orgId,
  );
  audit(
    ctx,
    actor,
    'settings.preferences_updated',
    { type: 'organization', id: actor.orgId },
    { metadata: d },
  );
}

/** Remembered callers: per-number history summary. Only used by agents when the workspace enables it. */
export function rememberedCallers(
  ctx: Ctx,
  actor: Actor,
): Array<{
  caller: string;
  calls: number;
  last_outcome: string | null;
  last_call: string;
  name: string | null;
}> {
  require(actor, 'calls.read');
  const full = can(actor.role, 'contacts.view_full');
  return ctx.db
    .all<{
      phone: string;
      calls: number;
      last_call: string;
      last_outcome: string | null;
      name: string | null;
    }>(
      `SELECT s.from_e164 phone, COUNT(*) calls, MAX(s.started_at) last_call,
         (SELECT o.disposition FROM call_sessions s2 LEFT JOIN outcomes o ON o.session_id = s2.id WHERE s2.org_id = s.org_id AND s2.from_e164 = s.from_e164 ORDER BY s2.started_at DESC LIMIT 1) last_outcome,
         (SELECT c.name FROM contacts c WHERE c.org_id = s.org_id AND c.phone_e164 = s.from_e164) name
       FROM call_sessions s WHERE s.org_id = ? AND s.direction = 'inbound' AND s.from_e164 IS NOT NULL GROUP BY s.from_e164 ORDER BY last_call DESC LIMIT 200`,
      actor.orgId,
    )
    .map((r) => ({
      caller: full ? r.phone : maskPhone(r.phone),
      calls: r.calls,
      last_outcome: r.last_outcome,
      last_call: r.last_call,
      name: r.name,
    }));
}

export function callerContext(
  ctx: Ctx,
  orgId: string,
  e164: string | null,
): { name: string | null; calls: number } | null {
  if (!e164) return null;
  const on = ctx.db.get<{ caller_memory: number }>(
    'SELECT caller_memory FROM org_settings WHERE org_id = ?',
    orgId,
  )?.caller_memory;
  if (!on) return null;
  const r = ctx.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM call_sessions WHERE org_id = ? AND from_e164 = ? AND connected = 1 AND status = 'finalized'",
    orgId,
    e164,
  )!;
  if (r.n === 0) return null;
  const c = ctx.db.get<{ name: string }>(
    'SELECT name FROM contacts WHERE org_id = ? AND phone_e164 = ?',
    orgId,
    e164,
  );
  return { name: c && c.name !== 'Caller' ? c.name : null, calls: r.n };
}

export const gstSchema = obj({
  legalName: str({ min: 2, max: 120 }),
  stateCode: str({ min: 2, max: 2, pattern: /^\d{2}$/ }),
  gstin: str({ max: 15, optional: true, pattern: /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/ }),
  address: str({ min: 10, max: 400 }),
});

/** GST profile for future invoices. Format is validated; registration is NOT verified with GSTN. */
export function saveBillingProfile(ctx: Ctx, actor: Actor, input: unknown): void {
  require(actor, 'billing.manage');
  const d = parse(gstSchema, {
    ...(input as object),
    gstin: String((input as Record<string, unknown>)?.gstin ?? '').toUpperCase() || undefined,
  });
  if (d.gstin && d.gstin.slice(0, 2) !== d.stateCode)
    throw badRequest('GSTIN state code does not match the selected state.', {
      gstin: 'First two digits must match the state code.',
    });
  ctx.db.run(
    `INSERT INTO billing_profiles (org_id, gstin, legal_name, state_code, address, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id) DO UPDATE SET gstin = excluded.gstin, legal_name = excluded.legal_name, state_code = excluded.state_code, address = excluded.address, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    actor.orgId,
    d.gstin ?? null,
    d.legalName,
    d.stateCode,
    d.address,
    actor.userId,
    nowIso(ctx),
  );
  audit(ctx, actor, 'billing.profile_saved', { type: 'organization', id: actor.orgId });
}

export function getBillingProfile(
  ctx: Ctx,
  orgId: string,
): { gstin: string | null; legal_name: string; state_code: string; address: string } | null {
  return (
    ctx.db.get(
      'SELECT gstin, legal_name, state_code, address FROM billing_profiles WHERE org_id = ?',
      orgId,
    ) ?? null
  );
}

export function statementCsv(ctx: Ctx, actor: Actor): string {
  require(actor, 'billing.read');
  const rows = ctx.db.all<{
    created_at: string;
    kind: string;
    amount_paise: number;
    description: string;
    context_id: string | null;
    rate_version_id: string | null;
  }>(
    'SELECT created_at, kind, amount_paise, description, context_id, rate_version_id FROM ledger_entries WHERE org_id = ? ORDER BY created_at, rowid',
    actor.orgId,
  );
  let running = 0;
  audit(ctx, actor, 'billing.statement_downloaded', { type: 'organization', id: actor.orgId });
  return toCsv(
    [
      'date_utc',
      'kind',
      'amount_paise',
      'amount_inr',
      'running_balance_paise',
      'description',
      'call_id',
      'rate_version',
    ],
    rows.map((r) => {
      running += r.amount_paise;
      return [
        r.created_at,
        r.kind,
        r.amount_paise,
        (r.amount_paise / 100).toFixed(2),
        running,
        r.description,
        r.context_id,
        r.rate_version_id,
      ];
    }),
  );
}

export function spendByAgent(
  ctx: Ctx,
  orgId: string,
): Array<{ agent: string; calls: number; paise: number }> {
  return ctx.db.all(
    `SELECT a.name agent, COUNT(DISTINCT s.id) calls, COALESCE(SUM(-l.amount_paise), 0) paise FROM call_sessions s JOIN agents a ON a.id = s.agent_id
     LEFT JOIN ledger_entries l ON l.context_id = s.id AND l.kind = 'charge' WHERE s.org_id = ? GROUP BY a.id ORDER BY paise DESC`,
    orgId,
  );
}

export function spentLast24h(ctx: Ctx, orgId: string): number {
  const since = new Date(ctx.clock.now().getTime() - 86400000).toISOString();
  return (
    ctx.db.get<{ s: number | null }>(
      "SELECT SUM(-amount_paise) s FROM ledger_entries WHERE org_id = ? AND kind = 'charge' AND created_at >= ?",
      orgId,
      since,
    )!.s ?? 0
  );
}
