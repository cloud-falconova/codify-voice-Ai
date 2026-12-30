import { randomToken, sha256 } from '../lib/crypto.ts';
import { addSeconds } from '../lib/clock.ts';
import { toCsv } from '../lib/csv.ts';
import { notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { oneOf, parse } from '../lib/validate.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { listConversations, type ConversationFilters } from './conversations.ts';
import { listLeads } from './leads.ts';
import { require } from './rbac.ts';

const TTL_SEC = 600;

/** Create an authorized export. Content is tenant-scoped and role-redacted; link expires in 10 min. */
export function createExport(
  ctx: Ctx,
  actor: Actor,
  kind: unknown,
  filters: Record<string, string> = {},
): { id: string; token: string; rows: number; expiresAt: string } {
  require(actor, 'exports.create');
  const k = parse(oneOf(['conversations', 'leads'] as const), kind);
  let csv: string;
  let rows = 0;
  if (k === 'conversations') {
    const all = [];
    let cursor: string | null = '0';
    while (cursor !== null && all.length < 5000) {
      const page = listConversations(ctx, actor, {
        ...(filters as ConversationFilters),
        cursor,
        limit: 100,
      });
      all.push(...page.rows);
      cursor = page.nextCursor;
    }
    rows = all.length;
    csv = toCsv(
      [
        'id',
        'started_at',
        'direction',
        'mode',
        'agent',
        'version',
        'caller',
        'status',
        'disposition',
        'duration_sec',
        'billed_paise',
        'end_reason',
      ],
      all.map((r) => [
        r.id,
        r.started_at,
        r.direction,
        r.mode,
        r.agent_name,
        r.version_number,
        r.caller,
        r.status,
        r.disposition,
        r.duration_sec,
        r.billed_paise,
        r.end_reason,
      ]),
    );
  } else {
    const all = listLeads(ctx, actor, filters);
    rows = all.length;
    csv = toCsv(
      [
        'id',
        'name',
        'phone',
        'status',
        'priority',
        'source',
        'agent',
        'consent_active',
        'updated_at',
      ],
      all.map((l) => [
        l.id,
        l.name,
        l.phone,
        l.status,
        l.priority,
        l.source_name,
        l.agent_name,
        l.consent_active ? 'yes' : 'no',
        l.updated_at,
      ]),
    );
  }
  const id = newId();
  const token = randomToken();
  const expiresAt = addSeconds(ctx.clock.now(), TTL_SEC).toISOString();
  ctx.db.run(
    `INSERT INTO export_jobs (id, org_id, kind, filters_json, status, content, row_count, download_token_hash, expires_at, requested_by, created_at)
     VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?)`,
    id,
    actor.orgId,
    k,
    JSON.stringify(filters),
    csv,
    rows,
    sha256(token),
    expiresAt,
    actor.userId,
    nowIso(ctx),
  );
  audit(ctx, actor, 'export.created', { type: 'export', id }, { metadata: { kind: k, rows } });
  return { id, token, rows, expiresAt };
}

export function downloadExport(
  ctx: Ctx,
  actor: Actor,
  id: string,
  token: string,
): { filename: string; content: string } {
  require(actor, 'exports.create');
  const e = ctx.db.get<{
    kind: string;
    content: string | null;
    download_token_hash: string;
    expires_at: string;
  }>(
    "SELECT kind, content, download_token_hash, expires_at FROM export_jobs WHERE org_id = ? AND id = ? AND status = 'ready'",
    actor.orgId,
    String(id),
  );
  if (
    !e ||
    !e.content ||
    e.download_token_hash !== sha256(String(token ?? '')) ||
    e.expires_at <= nowIso(ctx)
  )
    throw notFound();
  audit(ctx, actor, 'export.downloaded', { type: 'export', id });
  return { filename: `codify-${e.kind}-${id.slice(0, 8)}.csv`, content: e.content };
}

export function listExports(
  ctx: Ctx,
  actor: Actor,
): Array<{ id: string; kind: string; row_count: number; expires_at: string; created_at: string }> {
  require(actor, 'exports.create');
  return ctx.db.all(
    'SELECT id, kind, row_count, expires_at, created_at FROM export_jobs WHERE org_id = ? ORDER BY created_at DESC LIMIT 20',
    actor.orgId,
  );
}
