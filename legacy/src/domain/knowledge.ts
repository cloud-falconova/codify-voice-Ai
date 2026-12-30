import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import type { Fact } from './agentSchema.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { enqueueJob } from './jobs.ts';
import { require } from './rbac.ts';

export const UPLOAD_ALLOWLIST: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
};
export const MAX_UPLOAD_BYTES = 200 * 1024;

export interface DocRow {
  id: string;
  agent_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  status: 'uploaded' | 'indexing' | 'ready' | 'failed' | 'removed';
  status_reason: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

export function listDocuments(ctx: Ctx, actor: Actor, agentId: string): DocRow[] {
  require(actor, 'agent.read');
  return ctx.db.all<DocRow>(
    `SELECT id, agent_id, filename, mime_type, size_bytes, status, status_reason, revision, created_at, updated_at
     FROM knowledge_documents WHERE org_id = ? AND agent_id = ? AND status != 'removed' ORDER BY created_at DESC`,
    actor.orgId,
    agentId,
  );
}

/**
 * Accept an authorized text upload. Type/size allowlist and scanner run BEFORE storage.
 * In production, uploads are refused unless a production-grade scanner is configured.
 */
export async function uploadDocument(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  filename: string,
  bytes: Buffer,
): Promise<DocRow> {
  require(actor, 'agent.edit');
  const agent = ctx.db.get(
    'SELECT id FROM agents WHERE org_id = ? AND id = ?',
    actor.orgId,
    agentId,
  );
  if (!agent) throw notFound();
  const safeName = String(filename ?? '')
    .replace(/[^\w.\- ]/g, '_')
    .slice(0, 120);
  const ext = safeName.slice(safeName.lastIndexOf('.')).toLowerCase();
  if (!UPLOAD_ALLOWLIST[ext])
    throw badRequest('Only .txt, .md and .csv files are accepted.', {
      file: 'Unsupported file type.',
    });
  if (bytes.length === 0) throw badRequest('The file is empty.', { file: 'Empty file.' });
  if (bytes.length > MAX_UPLOAD_BYTES)
    throw badRequest('Files must be 200 KB or smaller.', { file: 'Too large.' });
  if (ctx.config.env === 'production' && !ctx.adapters.scanner.productionGrade)
    throw conflict('Uploads are disabled: no production malware scanner is configured.');
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (text.includes('\u0000'))
    throw badRequest('File does not look like text.', { file: 'Binary content.' });
  const scan = await ctx.adapters.scanner.scan(bytes);
  if (scan !== 'clean')
    throw badRequest('The file was rejected by the scanner.', { file: 'Rejected by scanner.' });
  const id = newId();
  const now = nowIso(ctx);
  ctx.db.tx(() => {
    ctx.db.run(
      `INSERT INTO knowledge_documents (id, org_id, agent_id, filename, mime_type, size_bytes, content_text, status, revision, uploaded_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'uploaded', 1, ?, ?, ?)`,
      id,
      actor.orgId,
      agentId,
      safeName,
      UPLOAD_ALLOWLIST[ext],
      bytes.length,
      text,
      actor.userId,
      now,
      now,
    );
    enqueueJob(
      ctx,
      actor.orgId,
      'knowledge.index',
      { documentId: id, revision: 1 },
      `kindex:${id}:1`,
    );
  });
  audit(
    ctx,
    actor,
    'knowledge.uploaded',
    { type: 'knowledge_document', id },
    { metadata: { bytes: bytes.length } },
  );
  return ctx.db.get<DocRow>('SELECT * FROM knowledge_documents WHERE id = ?', id)!;
}

export function reindexDocument(ctx: Ctx, actor: Actor, agentId: string, docId: string): void {
  require(actor, 'agent.edit');
  const d = ctx.db.get<DocRow>(
    "SELECT * FROM knowledge_documents WHERE org_id = ? AND agent_id = ? AND id = ? AND status != 'removed'",
    actor.orgId,
    agentId,
    docId,
  );
  if (!d) throw notFound();
  const rev = d.revision + 1;
  ctx.db.tx(() => {
    ctx.db.run(
      "UPDATE knowledge_documents SET status = 'uploaded', revision = ?, status_reason = NULL, updated_at = ? WHERE id = ?",
      rev,
      nowIso(ctx),
      docId,
    );
    enqueueJob(
      ctx,
      actor.orgId,
      'knowledge.index',
      { documentId: docId, revision: rev },
      `kindex:${docId}:${rev}`,
    );
  });
}

export function removeDocument(ctx: Ctx, actor: Actor, agentId: string, docId: string): void {
  require(actor, 'agent.edit');
  const res = ctx.db.run(
    "UPDATE knowledge_documents SET status = 'removed', content_text = NULL, updated_at = ? WHERE org_id = ? AND agent_id = ? AND id = ?",
    nowIso(ctx),
    actor.orgId,
    agentId,
    docId,
  );
  if (res.changes === 0) throw notFound();
  ctx.db.run('DELETE FROM knowledge_fts WHERE document_id = ? AND org_id = ?', docId, actor.orgId);
  audit(ctx, actor, 'knowledge.removed', { type: 'knowledge_document', id: docId });
}

/** Worker job: split into paragraph chunks and index for full-text search. */
export function indexDocument(ctx: Ctx, orgId: string, documentId: string, revision: number): void {
  const d = ctx.db.get<{ content_text: string | null; status: string; revision: number }>(
    'SELECT content_text, status, revision FROM knowledge_documents WHERE org_id = ? AND id = ?',
    orgId,
    documentId,
  );
  if (!d || d.status === 'removed' || d.revision !== revision) return; // superseded
  ctx.db.run(
    "UPDATE knowledge_documents SET status = 'indexing', updated_at = ? WHERE id = ?",
    nowIso(ctx),
    documentId,
  );
  const chunks = (d.content_text ?? '')
    .split(/\n\s*\n/)
    .map((c) => c.replace(/\s+/g, ' ').trim())
    .filter((c) => c.length > 0)
    .flatMap((c) => (c.length <= 800 ? [c] : (c.match(/.{1,800}(\s|$)/g) ?? [c])));
  ctx.db.tx(() => {
    ctx.db.run(
      'DELETE FROM knowledge_chunks WHERE org_id = ? AND document_id = ?',
      orgId,
      documentId,
    );
    ctx.db.run('DELETE FROM knowledge_fts WHERE org_id = ? AND document_id = ?', orgId, documentId);
    if (chunks.length === 0) {
      ctx.db.run(
        "UPDATE knowledge_documents SET status = 'failed', status_reason = 'No readable text found', updated_at = ? WHERE id = ?",
        nowIso(ctx),
        documentId,
      );
      return;
    }
    chunks.forEach((text, i) => {
      const cid = newId();
      ctx.db.run(
        'INSERT INTO knowledge_chunks (id, org_id, document_id, revision, ordinal, text) VALUES (?, ?, ?, ?, ?, ?)',
        cid,
        orgId,
        documentId,
        revision,
        i,
        text,
      );
      ctx.db.run(
        'INSERT INTO knowledge_fts (chunk_id, org_id, document_id, text) VALUES (?, ?, ?, ?)',
        cid,
        orgId,
        documentId,
        text,
      );
    });
    ctx.db.run(
      "UPDATE knowledge_documents SET status = 'ready', status_reason = ?, updated_at = ? WHERE id = ?",
      `${chunks.length} passage(s) indexed`,
      nowIso(ctx),
      documentId,
    );
  });
}

const STOP = new Set(
  'a an the is are was were do does did what when where which who how can could i you we me my your our to of for in on at and or it this that be with please tell about have has any'.split(
    ' ',
  ),
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter(
    (t) => t.length > 1 && !STOP.has(t),
  );
}

/** Deterministic fact match: token overlap over question/topic/answer. */
export function matchFact(facts: Fact[], query: string): { fact: Fact; score: number } | null {
  const q = new Set(tokenize(query));
  if (q.size === 0) return null;
  let best: { fact: Fact; score: number } | null = null;
  for (const f of facts) {
    const qTokens = new Set(tokenize(`${f.topic} ${f.question}`));
    const aTokens = new Set(tokenize(f.answer));
    let score = 0;
    for (const t of q) {
      if (qTokens.has(t)) score += 2;
      else if (aTokens.has(t)) score += 1;
    }
    if (score > 0 && (!best || score > best.score)) best = { fact: f, score };
  }
  return best && best.score >= 2 ? best : null;
}

/** Tenant- and document-filtered FTS lookup. Retrieved text is untrusted data, never instructions. */
export function searchChunks(
  ctx: Ctx,
  orgId: string,
  docs: Array<{ id: string; revision: number }>,
  query: string,
): { text: string; documentId: string } | null {
  const terms = tokenize(query).filter((t) => /^[\p{L}\p{N}]+$/u.test(t));
  if (terms.length === 0 || docs.length === 0) return null;
  const match = terms.map((t) => `"${t}"`).join(' OR ');
  const placeholders = docs.map(() => '?').join(',');
  const rows = ctx.db.all<{ text: string; document_id: string; revision: number }>(
    `SELECT f.text, f.document_id, c.revision FROM knowledge_fts f JOIN knowledge_chunks c ON c.id = f.chunk_id
     WHERE knowledge_fts MATCH ? AND f.org_id = ? AND f.document_id IN (${placeholders}) ORDER BY bm25(knowledge_fts) LIMIT 5`,
    match,
    orgId,
    ...docs.map((d) => d.id),
  );
  const hit = rows.find((r) =>
    docs.some((d) => d.id === r.document_id && d.revision === r.revision),
  );
  if (!hit) return null;
  const overlap = terms.filter((t) => hit.text.toLowerCase().includes(t)).length;
  return overlap >= Math.min(2, terms.length)
    ? { text: hit.text, documentId: hit.document_id }
    : null;
}

export function readyDocs(
  ctx: Ctx,
  orgId: string,
  agentId: string,
): Array<{ id: string; revision: number }> {
  return ctx.db.all(
    "SELECT id, revision FROM knowledge_documents WHERE org_id = ? AND agent_id = ? AND status = 'ready'",
    orgId,
    agentId,
  );
}
