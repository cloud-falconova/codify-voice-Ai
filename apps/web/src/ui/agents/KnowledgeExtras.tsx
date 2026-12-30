'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useState } from 'react';
import { formatDateTime } from '@/lib/format';
import {
  applyTeachAction,
  removeDocumentAction,
  reindexDocumentAction,
  teachAction,
  uploadDocumentAction,
} from '@/server/actions/agents';
import type { Schemas } from '@/server/api';
import { ActionForm } from '@/ui/forms';

type Doc = Schemas['DocumentOut'];
type Proposal = Schemas['TeachOut'];

const STATUS: Record<Doc['status'], { label: string; tone: string }> = {
  uploaded: { label: 'Waiting to index', tone: 'badge-info' },
  indexing: { label: 'Indexing', tone: 'badge-info' },
  ready: { label: 'Ready', tone: 'badge-ok' },
  failed: { label: 'Failed', tone: 'badge-warn' },
  removed: { label: 'Removed', tone: 'badge-neutral' },
};

export function Documents({
  agentId,
  documents,
  csrf,
  canEdit,
}: {
  agentId: string;
  documents: Doc[];
  csrf: string;
  canEdit: boolean;
}) {
  const router = useRouter();
  const busy = documents.some((d) => d.status === 'uploaded' || d.status === 'indexing');
  useEffect(() => {
    if (!busy) return;
    const t = window.setInterval(() => router.refresh(), 3000);
    return () => window.clearInterval(t);
  }, [busy, router]);
  const fileId = useId();
  return (
    <section className="stack" aria-labelledby="docs-h">
      <h3 id="docs-h">Documents</h3>
      <p className="hint">
        Text files (.txt, .md, .csv) up to 200 KB. Files are scanned before they are stored, then
        indexed in the background. Answers from documents name their source in rehearsal traces.
      </p>
      {canEdit ? (
        <ActionForm
          action={uploadDocumentAction}
          csrf={csrf}
          hidden={{ agent_id: agentId }}
          submit="Upload"
          label="Upload a document"
        >
          <div className="field">
            <label htmlFor={fileId}>File</label>
            <input id={fileId} type="file" name="file" accept=".txt,.md,.csv,text/plain" required />
          </div>
        </ActionForm>
      ) : null}
      {documents.length === 0 ? (
        <p className="muted">No documents yet.</p>
      ) : (
        <ul className="list">
          {documents.map((d) => (
            <li key={d.id}>
              <span>
                <strong>{d.filename}</strong>{' '}
                <span className={`badge ${STATUS[d.status].tone}`}>{STATUS[d.status].label}</span>
                <br />
                <span className="muted">
                  {Math.ceil(d.size_bytes / 1024)} KB · revision {d.revision} · updated{' '}
                  <time dateTime={d.updated_at} suppressHydrationWarning>
                    {formatDateTime(d.updated_at)}
                  </time>
                  {d.status_reason ? ` · ${d.status_reason}` : ''}
                </span>
              </span>
              {canEdit ? (
                <span className="row">
                  <ActionForm
                    action={reindexDocumentAction}
                    csrf={csrf}
                    hidden={{ agent_id: agentId, document_id: d.id }}
                    submit="Re-index"
                    label={`Re-index ${d.filename}`}
                    className="inline"
                  />
                  <ActionForm
                    action={removeDocumentAction}
                    csrf={csrf}
                    hidden={{ agent_id: agentId, document_id: d.id }}
                    submit="Remove"
                    label={`Remove ${d.filename}`}
                    className="inline"
                    danger
                  />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {busy ? (
        <p className="muted" role="status">
          Indexing… this list refreshes on its own.
        </p>
      ) : null}
    </section>
  );
}

export function Teach({
  agentId,
  csrf,
  beforeApply,
}: {
  agentId: string;
  csrf: string;
  /** Saves pending edits first; returns false if that failed. */
  beforeApply: () => Promise<boolean>;
}) {
  const router = useRouter();
  const [value, setValue] = useState('');
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const textId = useId();

  const suggest = async () => {
    setBusy(true);
    setMessage(null);
    const r = await teachAction(agentId, value, csrf);
    setBusy(false);
    if (!r.ok) {
      setMessage({ ok: false, text: r.fields?.text ?? r.message });
      return;
    }
    setProposal(r.data);
    setPicked(new Set([...r.data.proposal.facts, ...r.data.proposal.rules].map((x) => x.id)));
  };

  const apply = async () => {
    if (!proposal) return;
    setBusy(true);
    if (!(await beforeApply())) {
      setBusy(false);
      setMessage({ ok: false, text: 'Save your other edits first, then add the suggestions.' });
      return;
    }
    const facts = proposal.proposal.facts.filter((f) => picked.has(f.id)).map((f) => f.id);
    const rules = proposal.proposal.rules.filter((x) => picked.has(x.id)).map((x) => x.id);
    const r = await applyTeachAction(agentId, proposal.id, facts, rules, csrf);
    setBusy(false);
    if (!r.ok) {
      setMessage({ ok: false, text: r.message });
      return;
    }
    setProposal(null);
    setValue('');
    setMessage({
      ok: true,
      text: `${r.data.added} suggestion(s) added as drafts. Review and approve them above.`,
    });
    router.refresh();
  };

  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
  };

  return (
    <section className="stack" aria-labelledby="teach-h">
      <h3 id="teach-h">Teach from text</h3>
      <p className="hint">
        Paste notes such as opening hours, prices or policies. Suggestions are added as drafts for
        review; sentences that try to change the assistant&apos;s instructions are set aside.
      </p>
      <div className="field">
        <label htmlFor={textId}>Notes</label>
        <textarea
          id={textId}
          rows={4}
          maxLength={8000}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </div>
      <button
        type="button"
        className="btn btn-secondary"
        onClick={suggest}
        disabled={busy || value.trim().length < 6}
        aria-disabled={busy || value.trim().length < 6}
      >
        {busy && !proposal ? 'Reading…' : 'Suggest facts and rules'}
      </button>
      {message ? (
        <p
          role={message.ok ? 'status' : 'alert'}
          className={message.ok ? 'alert alert-ok' : 'alert alert-danger'}
        >
          {message.text}
        </p>
      ) : null}
      {proposal ? (
        <fieldset className="item-card">
          <legend>Suggestions</legend>
          {proposal.proposal.facts.map((f) => (
            <div className="field-check" key={f.id}>
              <input
                id={`teach-${f.id}`}
                type="checkbox"
                checked={picked.has(f.id)}
                onChange={(e) => toggle(f.id, e.target.checked)}
              />
              <label htmlFor={`teach-${f.id}`}>
                <strong>Fact ({f.topic}):</strong> {f.question} → {f.answer}
              </label>
            </div>
          ))}
          {proposal.proposal.rules.map((x) => (
            <div className="field-check" key={x.id}>
              <input
                id={`teach-${x.id}`}
                type="checkbox"
                checked={picked.has(x.id)}
                onChange={(e) => toggle(x.id, e.target.checked)}
              />
              <label htmlFor={`teach-${x.id}`}>
                <strong>Rule:</strong> {x.text}
              </label>
            </div>
          ))}
          {proposal.proposal.ignored.length ? (
            <div className="alert alert-warn">
              <span>
                Set aside (looked like instructions to the assistant):{' '}
                {proposal.proposal.ignored.join(' · ')}
              </span>
            </div>
          ) : null}
          <div className="row">
            <button
              type="button"
              className="btn"
              onClick={apply}
              disabled={busy || picked.size === 0}
              aria-disabled={busy || picked.size === 0}
            >
              Add {picked.size} to the draft
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setProposal(null)}>
              Discard suggestions
            </button>
          </div>
        </fieldset>
      ) : null}
    </section>
  );
}
