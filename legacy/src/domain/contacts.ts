import { json } from '../db/db.ts';
import { parseCsv } from '../lib/csv.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { maskPhone, normalizePhone } from '../lib/phone.ts';
import { obj, oneOf, parse, str } from '../lib/validate.ts';
import { audit } from './audit.ts';
import { checkConsentInput, isSuppressed, recordConsent, upsertContact } from './consent.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { can, require } from './rbac.ts';

export interface PreviewRow {
  line: number;
  name: string;
  rawPhone: string;
  phone: string | null;
  status: 'accepted' | 'rejected' | 'duplicate';
  reason: string | null;
  consent: { text: string; capturedAt: string } | null;
  consentProblem: string | null;
  suppressed: boolean;
}

export function createList(ctx: Ctx, actor: Actor, name: string): string {
  require(actor, 'contacts.manage');
  const n = parse(str({ min: 2, max: 60 }), name);
  if (ctx.db.get('SELECT 1 FROM contact_lists WHERE org_id = ? AND name = ?', actor.orgId, n))
    throw conflict('A list with this name already exists.');
  const id = newId();
  ctx.db.run(
    'INSERT INTO contact_lists (id, org_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
    id,
    actor.orgId,
    n,
    actor.userId,
    nowIso(ctx),
  );
  audit(ctx, actor, 'list.created', { type: 'contact_list', id });
  return id;
}

export function listLists(
  ctx: Ctx,
  actor: Actor,
): Array<{ id: string; name: string; members: number; consented: number; created_at: string }> {
  require(actor, 'leads.read');
  return ctx.db.all(
    `SELECT l.id, l.name, l.created_at, COUNT(m.contact_id) members,
       SUM(CASE WHEN EXISTS (SELECT 1 FROM consent_records c WHERE c.contact_id = m.contact_id AND c.revoked_at IS NULL) THEN 1 ELSE 0 END) consented
     FROM contact_lists l LEFT JOIN contact_list_members m ON m.list_id = l.id WHERE l.org_id = ? GROUP BY l.id ORDER BY l.created_at DESC`,
    actor.orgId,
  );
}

export function getList(ctx: Ctx, actor: Actor, id: string): { id: string; name: string } {
  require(actor, 'leads.read');
  const l = ctx.db.get<{ id: string; name: string }>(
    'SELECT id, name FROM contact_lists WHERE org_id = ? AND id = ?',
    actor.orgId,
    String(id),
  );
  if (!l) throw notFound();
  return l;
}

export function listMembers(
  ctx: Ctx,
  actor: Actor,
  listId: string,
): Array<{
  id: string;
  name: string;
  phone: string;
  consent: boolean;
  suppressed: boolean;
  added_at: string;
}> {
  getList(ctx, actor, listId);
  const full = can(actor.role, 'contacts.view_full');
  return ctx.db
    .all<{ id: string; name: string; phone_e164: string; added_at: string; consent: number }>(
      `SELECT c.id, c.name, c.phone_e164, m.added_at, EXISTS(SELECT 1 FROM consent_records r WHERE r.contact_id = c.id AND r.revoked_at IS NULL) consent
       FROM contact_list_members m JOIN contacts c ON c.id = m.contact_id WHERE m.org_id = ? AND m.list_id = ? ORDER BY c.name LIMIT 1000`,
      actor.orgId,
      listId,
    )
    .map((r) => ({
      id: r.id,
      name: r.name,
      phone: full ? r.phone_e164 : maskPhone(r.phone_e164),
      consent: !!r.consent,
      suppressed: isSuppressed(ctx, actor.orgId, r.phone_e164),
      added_at: r.added_at,
    }));
}

const HEADER_ALIASES: Record<string, string> = {
  name: 'name',
  full_name: 'name',
  phone: 'phone',
  mobile: 'phone',
  number: 'phone',
  phone_number: 'phone',
  consent_text: 'consent_text',
  consent: 'consent_text',
  consent_captured_at: 'consent_captured_at',
  consent_at: 'consent_captured_at',
};

/** Parse CSV (with header) or pasted lines ("name, phone" or just phone) into staged rows. */
export function parseContactsText(
  text: string,
  source: 'csv' | 'paste',
): Array<{ line: number; name: string; phone: string; consentText: string; consentAt: string }> {
  const rows = parseCsv(text.replace(/^\uFEFF/, '')).filter((r) => r.some((c) => c.trim()));
  if (rows.length === 0) return [];
  let header: string[] | null = null;
  if (
    source === 'csv' ||
    rows[0].some((c) => HEADER_ALIASES[c.trim().toLowerCase().replace(/\s+/g, '_')])
  ) {
    header = rows[0].map((c) => HEADER_ALIASES[c.trim().toLowerCase().replace(/\s+/g, '_')] ?? '');
  }
  const body = header ? rows.slice(1) : rows;
  return body.slice(0, 5000).map((r, i) => {
    const get = (k: string) => (header ? (r[header.indexOf(k)] ?? '') : '').trim();
    if (header)
      return {
        line: i + 2,
        name: get('name'),
        phone: get('phone'),
        consentText: get('consent_text'),
        consentAt: get('consent_captured_at'),
      };
    const lineText = r
      .map((c) => c.trim())
      .filter(Boolean)
      .join(' ');
    const m = /\+?\d[\d\s().-]{6,18}\d/.exec(lineText);
    const phone = m ? m[0].trim() : '';
    const name = (m ? lineText.replace(m[0], ' ') : lineText)
      .replace(/[,;|\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return { line: i + 1, name, phone: phone || lineText, consentText: '', consentAt: '' };
  });
}

export const importSchema = obj({
  listId: str({ max: 64 }),
  source: oneOf(['csv', 'paste', 'single'] as const),
  text: str({ max: 2_000_000, trim: false }),
});

/** Stage an import: validate, normalize, dedupe (in file and in list), flag consent/DNC. Writes nothing to contacts. */
export function previewImport(
  ctx: Ctx,
  actor: Actor,
  input: unknown,
): {
  importId: string;
  rows: PreviewRow[];
  accepted: number;
  rejected: number;
  duplicates: number;
  withConsent: number;
} {
  require(actor, 'contacts.manage');
  const d = parse(importSchema, input);
  getList(ctx, actor, d.listId);
  const parsed = parseContactsText(d.text, d.source === 'csv' ? 'csv' : 'paste');
  if (parsed.length === 0)
    throw badRequest('No rows found. Use one contact per line, or a CSV with a "phone" column.', {
      text: 'No rows found.',
    });
  const existing = new Set(
    ctx.db
      .all<{ phone_e164: string }>(
        'SELECT c.phone_e164 FROM contact_list_members m JOIN contacts c ON c.id = m.contact_id WHERE m.list_id = ?',
        d.listId,
      )
      .map((r) => r.phone_e164),
  );
  const seen = new Set<string>();
  const rows: PreviewRow[] = parsed.map((p) => {
    const phone = normalizePhone(p.phone);
    const consent = p.consentText ? { text: p.consentText, capturedAt: p.consentAt } : null;
    const consentProblem = consent
      ? checkConsentInput(ctx, {
          granted: true,
          text: consent.text,
          capturedAt: consent.capturedAt,
        })
      : 'no_consent';
    const base = {
      line: p.line,
      name: p.name.slice(0, 80) || 'Unnamed',
      rawPhone: p.phone.slice(0, 30),
      phone,
      consent,
      consentProblem,
      suppressed: phone ? isSuppressed(ctx, actor.orgId, phone) : false,
    };
    if (!phone)
      return {
        ...base,
        status: 'rejected' as const,
        reason: p.phone ? 'Invalid phone number' : 'Missing phone number',
      };
    if (seen.has(phone))
      return { ...base, status: 'duplicate' as const, reason: 'Duplicate in this import' };
    seen.add(phone);
    if (existing.has(phone))
      return { ...base, status: 'duplicate' as const, reason: 'Already in this list' };
    return { ...base, status: 'accepted' as const, reason: null };
  });
  const id = newId();
  const count = (s: string) => rows.filter((r) => r.status === s).length;
  ctx.db.run(
    `INSERT INTO import_jobs (id, org_id, list_id, source, status, preview_json, accepted, rejected, duplicates, created_by, created_at) VALUES (?, ?, ?, ?, 'previewed', ?, ?, ?, ?, ?, ?)`,
    id,
    actor.orgId,
    d.listId,
    d.source,
    JSON.stringify(rows),
    count('accepted'),
    count('rejected'),
    count('duplicate'),
    actor.userId,
    nowIso(ctx),
  );
  return {
    importId: id,
    rows,
    accepted: count('accepted'),
    rejected: count('rejected'),
    duplicates: count('duplicate'),
    withConsent: rows.filter((r) => r.status === 'accepted' && !r.consentProblem).length,
  };
}

/** Commit a previewed import exactly once. */
export function commitImport(ctx: Ctx, actor: Actor, importId: string): { added: number } {
  require(actor, 'contacts.manage');
  const job = ctx.db.get<{ id: string; list_id: string; status: string; preview_json: string }>(
    'SELECT * FROM import_jobs WHERE org_id = ? AND id = ?',
    actor.orgId,
    String(importId),
  );
  if (!job) throw notFound();
  if (job.status !== 'previewed') throw conflict('This import was already committed or discarded.');
  const rows = json<PreviewRow[]>(job.preview_json, []);
  let added = 0;
  ctx.db.tx(() => {
    for (const r of rows) {
      if (r.status !== 'accepted' || !r.phone) continue;
      const cid = upsertContact(ctx, actor.orgId, r.phone, r.name);
      const ins = ctx.db.run(
        'INSERT OR IGNORE INTO contact_list_members (org_id, list_id, contact_id, added_at) VALUES (?, ?, ?, ?)',
        actor.orgId,
        job.list_id,
        cid,
        nowIso(ctx),
      );
      added += ins.changes;
      if (r.consent && !r.consentProblem)
        recordConsent(ctx, actor.orgId, cid, 'instant_call', `import:${job.id}`, {
          granted: true,
          method: 'import',
          text: r.consent.text,
          capturedAt: r.consent.capturedAt,
          evidenceRef: `import:${job.id}:line:${r.line}`,
        });
    }
    ctx.db.run(
      "UPDATE import_jobs SET status = 'committed', committed_at = ? WHERE id = ?",
      nowIso(ctx),
      job.id,
    );
  });
  audit(
    ctx,
    actor,
    'list.import_committed',
    { type: 'contact_list', id: job.list_id },
    { metadata: { added } },
  );
  return { added };
}

export function removeFromList(ctx: Ctx, actor: Actor, listId: string, contactId: string): void {
  require(actor, 'contacts.manage');
  getList(ctx, actor, listId);
  ctx.db.run(
    'DELETE FROM contact_list_members WHERE org_id = ? AND list_id = ? AND contact_id = ?',
    actor.orgId,
    listId,
    contactId,
  );
}
