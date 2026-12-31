'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { formatDateTime } from '@/lib/format';
import { reach } from '@/lib/reach';
import { restoreAction, rollbackAction, rollbackPreviewAction } from '@/server/actions/agents';
import type { Schemas } from '@/server/api';
import { DiffTable } from '@/ui/agents/Builder';
import { Dialog } from '@/ui/Dialog';

type Version = Schemas['VersionOut'];
type Deployment = Schemas['DeploymentOut'];
type RollbackPreview = Schemas['RollbackPreviewOut'] & { versionId: string };
type Notice = { ok: boolean; text: string };

function who(ref: string): string {
  return ref.startsWith('key:') ? 'API key' : 'Member';
}

export function History({
  agentId,
  versions,
  deployments,
  csrf,
  canPublish,
  canEdit,
}: {
  agentId: string;
  versions: Version[];
  deployments: Deployment[];
  csrf: string;
  canPublish: boolean;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [preview, setPreview] = useState<RollbackPreview | null>(null);
  const [restoring, setRestoring] = useState<Version | null>(null);
  const [comparing, setComparing] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);

  // The button that opened a dialog may be gone after the change: put focus on the result.
  const announce = (next: Notice) => {
    setNotice(next);
    window.setTimeout(() => noticeRef.current?.focus(), 0);
  };

  const openRollback = async (v: Version) => {
    if (comparing || busy) return;
    setNotice(null);
    setComparing(v.id);
    const r = await reach(() => rollbackPreviewAction(agentId, v.id, csrf));
    setComparing(null);
    if (!r.ok) {
      announce({ ok: false, text: r.message });
      return;
    }
    setReason('');
    setPreview({ ...r.data, versionId: v.id });
  };

  const confirmRollback = async () => {
    if (!preview?.preview_token) return;
    setBusy(true);
    const { versionId, preview_token: token } = preview;
    const r = await reach(() => rollbackAction(agentId, versionId, token, reason, csrf));
    setBusy(false);
    setPreview(null);
    if (!r.ok) {
      announce({ ok: false, text: r.message });
      return;
    }
    announce({
      ok: true,
      text: `Version ${r.data.version_number} is live again. The draft is unchanged.`,
    });
    router.refresh();
  };

  const restore = async () => {
    const v = restoring;
    if (!v) return;
    setRestoring(null);
    setNotice(null);
    setBusy(true);
    const r = await reach(() => restoreAction(agentId, v.id, csrf));
    setBusy(false);
    if (!r.ok) {
      announce({ ok: false, text: r.message });
      return;
    }
    announce({
      ok: true,
      text: `Version ${v.version_number} copied into the draft (revision ${r.data.revision}). Nothing was published.`,
    });
    router.refresh();
  };

  return (
    <div className="stack">
      {notice ? (
        <p
          ref={noticeRef}
          tabIndex={-1}
          role={notice.ok ? 'status' : 'alert'}
          className={notice.ok ? 'alert alert-ok' : 'alert alert-danger'}
        >
          {notice.text}
        </p>
      ) : null}
      <section className="card" aria-labelledby="versions-h">
        <h2 id="versions-h">Versions</h2>
        <p className="hint">
          Versions never change. Rolling back points new conversations at an older version;
          restoring copies a version into the draft without publishing it.
        </p>
        {versions.length === 0 ? (
          <p className="muted">Nothing is published yet.</p>
        ) : (
          <ul className="list">
            {versions.map((v) => (
              <li key={v.id}>
                <span>
                  <strong>Version {v.version_number}</strong>{' '}
                  {v.is_active ? <span className="badge badge-ok">Live</span> : null}
                  <br />
                  <span className="muted">
                    Published{' '}
                    <time dateTime={v.created_at} suppressHydrationWarning>
                      {formatDateTime(v.created_at)}
                    </time>{' '}
                    by {who(v.published_by)} · from draft revision {v.source_draft_revision} ·{' '}
                    {v.knowledge_documents} document(s)
                    {v.note ? ` · “${v.note}”` : ''}
                  </span>
                </span>
                <span className="row">
                  {canPublish && !v.is_active ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      aria-disabled={busy || comparing !== null}
                      data-pending={comparing === v.id}
                      onClick={() => void openRollback(v)}
                    >
                      {comparing === v.id ? 'Comparing…' : 'Compare and roll back'}
                      <span className="visually-hidden"> to version {v.version_number}</span>
                    </button>
                  ) : null}
                  {canEdit ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-small"
                      aria-disabled={busy}
                      onClick={() => !busy && setRestoring(v)}
                    >
                      Restore to draft
                      <span className="visually-hidden"> from version {v.version_number}</span>
                    </button>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card" aria-labelledby="deploys-h">
        <h2 id="deploys-h">Deployments</h2>
        {deployments.length === 0 ? (
          <p className="muted">No deployments yet.</p>
        ) : (
          <ol className="feed">
            {deployments.map((d) => (
              <li key={d.id}>
                <span>
                  {d.kind === 'rollback' ? 'Rolled back to' : 'Published'} version{' '}
                  {d.version_number}
                  <span className="muted"> · {who(d.created_by)}</span>
                  {d.reason ? <span className="muted"> · {d.reason}</span> : null}
                </span>
                <time dateTime={d.created_at} suppressHydrationWarning>
                  {formatDateTime(d.created_at)}
                </time>
              </li>
            ))}
          </ol>
        )}
      </section>
      <Dialog
        open={restoring !== null}
        onClose={() => setRestoring(null)}
        title={
          restoring ? `Replace the draft with version ${restoring.version_number}?` : 'Restore'
        }
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setRestoring(null)}>
              Keep the current draft
            </button>
            <button type="button" className="btn" onClick={() => void restore()}>
              Replace the draft
            </button>
          </>
        }
      >
        <p>
          The draft becomes a copy of this version. Facts and rules that are still unapproved in the
          draft are kept; everything else in the draft is replaced. Nothing is published.
        </p>
      </Dialog>
      <Dialog
        open={preview !== null}
        onClose={() => setPreview(null)}
        title={preview ? `Roll back to version ${preview.target_version}?` : 'Roll back'}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setPreview(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn"
              onClick={confirmRollback}
              disabled={busy || !preview?.can_rollback}
              aria-disabled={busy || !preview?.can_rollback}
            >
              {busy ? 'Rolling back…' : 'Roll back'}
            </button>
          </>
        }
      >
        {preview ? (
          <div className="stack">
            <p>{preview.effect}</p>
            {preview.issues.length ? (
              <div className="alert alert-danger" role="alert">
                <span>
                  This version cannot go live with the current connections:{' '}
                  {preview.issues.map((i) => i.message).join(' ')}
                </span>
              </div>
            ) : null}
            <DiffTable changes={preview.changes} />
            <div className="field">
              <label htmlFor="rollback-reason">Reason (kept in the audit trail)</label>
              <input
                id="rollback-reason"
                value={reason}
                maxLength={200}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}
