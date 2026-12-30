import { newId } from '../lib/ids.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';

export function audit(
  ctx: Ctx,
  actor: Actor | { orgId: string | null; userId: string | null; source: string },
  action: string,
  target: { type: string; id?: string | null },
  opts: { reason?: string; metadata?: Record<string, unknown> } = {},
): void {
  ctx.db.run(
    `INSERT INTO audit_events (id, org_id, actor_user_id, actor_source, action, target_type, target_id, reason, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId(),
    actor.orgId,
    actor.userId,
    actor.source,
    action,
    target.type,
    target.id ?? null,
    opts.reason ?? null,
    JSON.stringify(opts.metadata ?? {}),
    nowIso(ctx),
  );
}

export interface AuditRow {
  id: string;
  actor_user_id: string | null;
  actor_source: string;
  action: string;
  target_type: string;
  target_id: string | null;
  reason: string | null;
  metadata_json: string;
  created_at: string;
}

export function listAudit(ctx: Ctx, orgId: string, limit = 50, targetId?: string): AuditRow[] {
  if (targetId) {
    return ctx.db.all<AuditRow>(
      'SELECT * FROM audit_events WHERE org_id = ? AND target_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      orgId,
      targetId,
      limit,
    );
  }
  return ctx.db.all<AuditRow>(
    'SELECT * FROM audit_events WHERE org_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
    orgId,
    limit,
  );
}
