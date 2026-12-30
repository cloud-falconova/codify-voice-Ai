import { badRequest, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { normalizePhone } from '../lib/phone.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { require } from './rbac.ts';

export function isSuppressed(ctx: Ctx, orgId: string, e164: string): boolean {
  return !!ctx.db.get(
    'SELECT 1 FROM suppression_entries WHERE org_id = ? AND phone_e164 = ? AND (expires_at IS NULL OR expires_at > ?)',
    orgId,
    e164,
    nowIso(ctx),
  );
}

export function addSuppression(
  ctx: Ctx,
  orgId: string,
  e164: string,
  reason: string,
  createdBy: string,
): void {
  ctx.db.run(
    `INSERT INTO suppression_entries (id, org_id, phone_e164, scope, reason, created_by, created_at) VALUES (?, ?, ?, 'all', ?, ?, ?)
     ON CONFLICT(org_id, phone_e164, scope) DO NOTHING`,
    newId(),
    orgId,
    e164,
    reason.slice(0, 200),
    createdBy,
    nowIso(ctx),
  );
  // Revoke any active consent and cancel queued work for this number immediately.
  ctx.db.run(
    `UPDATE consent_records SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL AND contact_id IN (SELECT id FROM contacts WHERE org_id = ? AND phone_e164 = ?)`,
    nowIso(ctx),
    orgId,
    orgId,
    e164,
  );
  ctx.db.run(
    `UPDATE call_jobs SET status = 'canceled', status_reason = 'Number added to do-not-call list', updated_at = ?
     WHERE org_id = ? AND status IN ('queued','eligible','blocked') AND lead_id IN
       (SELECT l.id FROM leads l JOIN contacts c ON c.id = l.contact_id WHERE c.org_id = ? AND c.phone_e164 = ?)`,
    nowIso(ctx),
    orgId,
    orgId,
    e164,
  );
}

export function addSuppressionByUser(ctx: Ctx, actor: Actor, phone: string, reason: string): void {
  require(actor, 'settings.manage');
  const e164 = normalizePhone(phone);
  if (!e164) throw badRequest('Enter a valid phone number.', { phone: 'Invalid number.' });
  addSuppression(ctx, actor.orgId, e164, reason || 'Added manually', actor.userId);
  audit(ctx, actor, 'dnc.added', { type: 'suppression', id: null }, { reason });
}

export function removeSuppression(ctx: Ctx, actor: Actor, id: string, reason: string): void {
  require(actor, 'settings.manage');
  if (!reason || reason.trim().length < 5)
    throw badRequest('Give a reason for removing this entry.', {
      reason: 'At least 5 characters.',
    });
  const r = ctx.db.run(
    'DELETE FROM suppression_entries WHERE org_id = ? AND id = ?',
    actor.orgId,
    id,
  );
  if (r.changes === 0) throw notFound();
  audit(ctx, actor, 'dnc.removed', { type: 'suppression', id }, { reason });
}

export function listSuppressions(
  ctx: Ctx,
  orgId: string,
): Array<{
  id: string;
  phone_e164: string;
  reason: string;
  created_at: string;
  expires_at: string | null;
}> {
  return ctx.db.all(
    'SELECT id, phone_e164, reason, created_at, expires_at FROM suppression_entries WHERE org_id = ? ORDER BY created_at DESC',
    orgId,
  );
}

export function upsertContact(ctx: Ctx, orgId: string, e164: string, name: string): string {
  const existing = ctx.db.get<{ id: string }>(
    'SELECT id FROM contacts WHERE org_id = ? AND phone_e164 = ?',
    orgId,
    e164,
  );
  if (existing) return existing.id;
  const id = newId();
  ctx.db.run(
    'INSERT INTO contacts (id, org_id, name, phone_e164, created_at) VALUES (?, ?, ?, ?, ?)',
    id,
    orgId,
    name.slice(0, 80) || 'Unknown',
    e164,
    nowIso(ctx),
  );
  return id;
}

export interface ConsentInput {
  granted: boolean;
  method: string;
  text: string;
  capturedAt: string;
  evidenceRef: string;
}

const MAX_CONSENT_AGE_DAYS = 30;

/** Validate consent evidence. Returns a reason code when not acceptable. */
export function checkConsentInput(ctx: Ctx, c: Partial<ConsentInput> | undefined): string | null {
  if (!c || c.granted !== true) return 'no_consent';
  if (!c.text || String(c.text).trim().length < 10) return 'consent_text_missing';
  const t = Date.parse(String(c.capturedAt ?? ''));
  if (Number.isNaN(t)) return 'consent_time_missing';
  if (t > ctx.clock.now().getTime() + 5 * 60000) return 'consent_time_in_future';
  if (ctx.clock.now().getTime() - t > MAX_CONSENT_AGE_DAYS * 86400000) return 'consent_expired';
  return null;
}

export function recordConsent(
  ctx: Ctx,
  orgId: string,
  contactId: string,
  scope: string,
  source: string,
  c: ConsentInput,
): string {
  const id = newId();
  ctx.db.run(
    'INSERT INTO consent_records (id, org_id, contact_id, scope, source, evidence_ref, granted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    orgId,
    contactId,
    scope,
    `${source}:${c.method}`.slice(0, 80),
    c.evidenceRef.slice(0, 200),
    new Date(c.capturedAt).toISOString(),
    nowIso(ctx),
  );
  return id;
}

export function hasActiveConsent(
  ctx: Ctx,
  orgId: string,
  contactId: string,
  scope: string,
): boolean {
  return !!ctx.db.get(
    'SELECT 1 FROM consent_records WHERE org_id = ? AND contact_id = ? AND scope = ? AND revoked_at IS NULL',
    orgId,
    contactId,
    scope,
  );
}

export function revokeConsent(ctx: Ctx, actor: Actor, contactId: string, reason: string): void {
  require(actor, 'leads.review');
  const c = ctx.db.get<{ phone_e164: string }>(
    'SELECT phone_e164 FROM contacts WHERE org_id = ? AND id = ?',
    actor.orgId,
    contactId,
  );
  if (!c) throw notFound();
  ctx.db.run(
    'UPDATE consent_records SET revoked_at = ? WHERE org_id = ? AND contact_id = ? AND revoked_at IS NULL',
    nowIso(ctx),
    actor.orgId,
    contactId,
  );
  ctx.db.run(
    `UPDATE call_jobs SET status = 'canceled', status_reason = 'Consent revoked', updated_at = ?
     WHERE org_id = ? AND status IN ('queued','eligible','blocked') AND lead_id IN (SELECT id FROM leads WHERE org_id = ? AND contact_id = ?)`,
    nowIso(ctx),
    actor.orgId,
    actor.orgId,
    contactId,
  );
  audit(ctx, actor, 'consent.revoked', { type: 'contact', id: contactId }, { reason });
}
