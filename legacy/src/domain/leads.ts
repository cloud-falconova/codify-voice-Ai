import { json } from '../db/db.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import { maskPhone } from '../lib/phone.ts';
import { oneOf, obj, parse, str } from '../lib/validate.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { can, require } from './rbac.ts';

export const LEAD_STATUSES = [
  'new',
  'queued',
  'contacted',
  'qualified',
  'unqualified',
  'callback',
  'do_not_call',
  'failed',
] as const;

export interface LeadRow {
  id: string;
  contact_id: string;
  name: string;
  phone: string;
  status: string;
  priority: string;
  source_name: string | null;
  agent_name: string | null;
  last_session_id: string | null;
  callback_due_at: string | null;
  notes: string | null;
  consent_active: number;
  created_at: string;
  updated_at: string;
}

export function listLeads(
  ctx: Ctx,
  actor: Actor,
  f: { status?: string; q?: string; priority?: string } = {},
): LeadRow[] {
  require(actor, 'leads.read');
  const where = ['l.org_id = ?'];
  const args: string[] = [actor.orgId];
  if (f.status && (LEAD_STATUSES as readonly string[]).includes(f.status)) {
    where.push('l.status = ?');
    args.push(f.status);
  }
  if (f.priority && ['low', 'normal', 'high'].includes(f.priority)) {
    where.push('l.priority = ?');
    args.push(f.priority);
  }
  if (f.q) {
    where.push('c.name LIKE ?');
    args.push(`%${f.q.replace(/[%_]/g, '')}%`);
  }
  const full = can(actor.role, 'contacts.view_full');
  return ctx.db
    .all<LeadRow & { phone_e164: string }>(
      `SELECT l.*, c.name, c.phone_e164, COALESCE(s.name, (SELECT 'Campaign · ' || cp.name FROM call_jobs j JOIN campaigns cp ON cp.id = j.campaign_id WHERE j.lead_id = l.id LIMIT 1),
          CASE WHEN EXISTS (SELECT 1 FROM call_jobs j2 WHERE j2.lead_id = l.id) THEN 'Manual entry' ELSE NULL END) AS source_name, a.name AS agent_name,
        EXISTS(SELECT 1 FROM consent_records cr WHERE cr.contact_id = c.id AND cr.revoked_at IS NULL) AS consent_active
       FROM leads l JOIN contacts c ON c.id = l.contact_id LEFT JOIN lead_sources s ON s.id = l.source_id LEFT JOIN agents a ON a.id = l.agent_id
       WHERE ${where.join(' AND ')} ORDER BY l.updated_at DESC LIMIT 200`,
      ...args,
    )
    .map(({ phone_e164, ...r }) => ({ ...r, phone: full ? phone_e164 : maskPhone(phone_e164) }));
}

export function getLead(
  ctx: Ctx,
  actor: Actor,
  id: string,
): LeadRow & { variables: Record<string, string> } {
  require(actor, 'leads.read');
  const lead = listLeads(ctx, actor).find((l) => l.id === id);
  if (!lead) throw notFound();
  const v = ctx.db.get<{ variables_json: string }>(
    'SELECT variables_json FROM leads WHERE id = ?',
    id,
  )!;
  return { ...lead, variables: json(v.variables_json, {}) };
}

export const reviewSchema = obj({
  status: oneOf(LEAD_STATUSES),
  reason: str({ min: 5, max: 300 }),
  notes: str({ max: 1000, optional: true }),
});

/** Reviewed correction: original outcome stays; change and reason are audited. */
export function reviewLeadOutcome(ctx: Ctx, actor: Actor, id: string, input: unknown): void {
  require(actor, 'leads.review');
  const d = parse(reviewSchema, input);
  const lead = ctx.db.get<{ status: string; last_session_id: string | null }>(
    'SELECT status, last_session_id FROM leads WHERE org_id = ? AND id = ?',
    actor.orgId,
    id,
  );
  if (!lead) throw notFound();
  if (lead.status === 'do_not_call' && d.status !== 'do_not_call')
    throw badRequest(
      'Do-not-call leads cannot be reopened here. Remove the number from the DNC list first, with a reason.',
      { status: 'Locked by DNC.' },
    );
  ctx.db.tx(() => {
    ctx.db.run(
      'UPDATE leads SET status = ?, notes = COALESCE(?, notes), updated_at = ? WHERE id = ? AND org_id = ?',
      d.status,
      d.notes ?? null,
      nowIso(ctx),
      id,
      actor.orgId,
    );
    if (lead.last_session_id)
      ctx.db.run(
        'UPDATE outcomes SET reviewed_by = ?, reviewed_at = ? WHERE org_id = ? AND session_id = ?',
        actor.userId,
        nowIso(ctx),
        actor.orgId,
        lead.last_session_id,
      );
  });
  audit(
    ctx,
    actor,
    'lead.outcome_reviewed',
    { type: 'lead', id },
    { reason: d.reason, metadata: { from: lead.status, to: d.status } },
  );
}
