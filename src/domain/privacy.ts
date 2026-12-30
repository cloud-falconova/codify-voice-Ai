import { badRequest } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { normalizePhone } from '../lib/phone.ts';
import { obj, oneOf, parse, str } from '../lib/validate.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { consumePreviewToken, issuePreviewToken } from './previews.ts';
import { require } from './rbac.ts';

export const deletionSchema = obj({
  subjectType: oneOf(['phone', 'workspace'] as const),
  subject: str({ min: 1, max: 80 }),
  notes: str({ max: 500, optional: true }),
});

/** Preview what a deletion request covers. It does not delete anything automatically. */
export function deletionPreview(
  ctx: Ctx,
  actor: Actor,
  input: unknown,
): { previewToken: string; effect: string[]; counts: Record<string, number> } {
  require(actor, 'privacy.request');
  const d = parse(deletionSchema, input);
  const counts: Record<string, number> = {};
  if (d.subjectType === 'phone') {
    const e164 = normalizePhone(d.subject);
    if (!e164) throw badRequest('Enter a valid phone number.', { subject: 'Invalid number.' });
    counts.contacts = ctx.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM contacts WHERE org_id = ? AND phone_e164 = ?',
      actor.orgId,
      e164,
    )!.n;
    counts.calls = ctx.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM call_sessions WHERE org_id = ? AND (from_e164 = ? OR to_e164 = ?)',
      actor.orgId,
      e164,
      e164,
    )!.n;
  } else {
    counts.calls = ctx.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM call_sessions WHERE org_id = ?',
      actor.orgId,
    )!.n;
    counts.agents = ctx.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM agents WHERE org_id = ?',
      actor.orgId,
    )!.n;
  }
  return {
    previewToken: issuePreviewToken(ctx, actor, 'privacy.deletion', d, 'v1'),
    counts,
    effect: [
      'Creates a deletion request for manual review. Nothing is deleted immediately and this cannot be undone once processed.',
      'Ledger entries and audit events are retained for financial and security integrity; personal fields in them are minimised.',
      'Backups expire on their own schedule; deleted data may persist in backups until then (see runbook).',
      'Legal/regulatory retention requirements have not been verified for this deployment.',
    ],
  };
}

export function createDeletionRequest(
  ctx: Ctx,
  actor: Actor,
  input: { confirm?: unknown; previewToken?: unknown; ownerConfirmPhrase?: unknown } & Record<
    string,
    unknown
  >,
): string {
  require(actor, 'privacy.request');
  const d = parse(deletionSchema, input);
  if (input.confirm !== true)
    throw badRequest('Confirmation required.', { confirm: 'Must be true.' });
  if (input.ownerConfirmPhrase !== 'REQUEST DELETION')
    throw badRequest('Type REQUEST DELETION to confirm.', {
      ownerConfirmPhrase: 'Type REQUEST DELETION.',
    });
  consumePreviewToken(ctx, actor, 'privacy.deletion', d, input.previewToken);
  const id = newId();
  ctx.db.run(
    `INSERT INTO compliance_requests (id, org_id, kind, subject, status, notes, requested_by, created_at, updated_at) VALUES (?, ?, 'deletion', ?, 'received', ?, ?, ?, ?)`,
    id,
    actor.orgId,
    `${d.subjectType}:${d.subjectType === 'phone' ? normalizePhone(d.subject) : actor.orgId}`,
    d.notes ?? null,
    actor.userId,
    nowIso(ctx),
    nowIso(ctx),
  );
  audit(ctx, actor, 'privacy.deletion_requested', { type: 'compliance_request', id });
  return id;
}

export function listComplianceRequests(
  ctx: Ctx,
  actor: Actor,
): Array<{ id: string; kind: string; subject: string; status: string; created_at: string }> {
  require(actor, 'settings.manage');
  return ctx.db.all(
    'SELECT id, kind, subject, status, created_at FROM compliance_requests WHERE org_id = ? ORDER BY created_at DESC',
    actor.orgId,
  );
}
