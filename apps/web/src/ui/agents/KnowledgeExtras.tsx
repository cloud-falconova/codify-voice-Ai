'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { formatDateTime } from '@/lib/format';
import { reach } from '@/lib/reach';
import {
  applyTeachAction,
  removeDocumentAction,
  reindexDocumentAction,
  teachAction,
  uploadDocumentAction,
} from '@/server/actions/agents';
import type { Schemas } from '@/server/api';
import { Dialog } from '@/ui/Dialog';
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
  const [removing, setRemoving] = useState<Doc | null>(null);
  const forms = useRef<Map<string, HTMLFormElement>>(new Map());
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
                    srSubmit={d.filename}
                    className="inline"
                  />
                  <button
                    type="button"
                    className="btn btn-danger btn-small"
                    onClick={() => setRemoving(d)}
                  >
                    Remove<span className="visually-hidden"> {d.filename}</span>
                  </button>
                  <div
                    hidden
                    ref={(el) => {
                      const form = el?.querySelector('form');
                      if (form) forms.current.set(d.id, form);
                      else forms.current.delete(d.id);
                    }}
                  >
                    <ActionForm
                      action={removeDocumentAction}
                      csrf={csrf}
                      hidden={{ agent_id: agentId, document_id: d.id }}
                      submit="Remove"
                      srSubmit={d.filename}
                      className="inline"
                      danger
                    />
                  </div>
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
      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={removing ? `Remove ${removing.filename}?` : 'Remove document'}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setRemoving(null)}>
              Keep it
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                const target = removing ? forms.current.get(removing.id) : undefined;
                setRemoving(null);
                target?.requestSubmit();
              }}
            >
              Remove the document
            </button>
          </>
        }
      >
        <p>
          The stored file and its indexed passages are deleted. Future versions no longer use it;
          versions already published keep their record of it but find no text.
        </p>
      </Dialog>
    </section>
  );
}

export function Teach({
  agentId,
  csrf,
  beforeApply,
  afterApply,
}: {
  agentId: string;
  csrf: string;
  /** Saves pending edits first; returns false if that failed. */
  beforeApply: () => Promise<boolean>;
  /** Loads the updated draft (with the new items) into the builder. */
  afterApply: () => Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<'reading' | 'adding' | null>(null);
  const textId = useId();
  const notes = useRef<HTMLTextAreaElement>(null);
  const suggestions = useRef<HTMLFieldSetElement>(null);
  const short = value.trim().length < 6;

  const suggest = async () => {
    if (busy || short) return;
    setBusy('reading');
    setMessage(null);
    const r = await reach(() => teachAction(agentId, value, csrf));
    setBusy(null);
    if (!r.ok) {
      setMessage({ ok: false, text: r.fields?.text ?? r.message });
      return;
    }
    const all = [...r.data.proposal.facts, ...r.data.proposal.rules];
    setProposal(r.data);
    setPicked(new Set(all.map((x) => x.id)));
    setMessage({ ok: true, text: `${all.length} suggestion(s) ready for review below.` });
    window.setTimeout(() => suggestions.current?.focus(), 0);
  };

  const apply = async () => {
    if (!proposal || busy || picked.size === 0) return;
    setBusy('adding');
    if (!(await beforeApply())) {
      setBusy(null);
      setMessage({ ok: false, text: 'Save your other edits first, then add the suggestions.' });
      return;
    }
    const facts = proposal.proposal.facts.filter((f) => picked.has(f.id)).map((f) => f.id);
    const rules = proposal.proposal.rules.filter((x) => picked.has(x.id)).map((x) => x.id);
    const r = await reach(() => applyTeachAction(agentId, proposal.id, facts, rules, csrf));
    if (!r.ok) {
      setBusy(null);
      setMessage({ ok: false, text: r.message });
      return;
    }
    await afterApply();
    setBusy(null);
    setProposal(null);
    setValue('');
    setMessage({
      ok: true,
      text: `${r.data.added} suggestion(s) added as drafts. Review and approve them in the lists above.`,
    });
    notes.current?.focus();
  };

  const discard = () => {
    setProposal(null);
    setMessage(null);
    notes.current?.focus();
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
        <p id={`${textId}-hint`} className="hint">
          At least one full sentence (6 characters or more).
        </p>
        <textarea
          id={textId}
          ref={notes}
          rows={4}
          maxLength={8000}
          value={value}
          aria-describedby={`${textId}-hint`}
          onChange={(e) => setValue(e.target.value)}
        />
      </div>
      <button
        type="button"
        className="btn btn-secondary"
        onClick={suggest}
        aria-disabled={busy !== null || short}
        data-pending={busy === 'reading'}
      >
        {busy === 'reading' ? 'Reading…' : 'Suggest facts and rules'}
      </button>
      <p
        role="status"
        className={
          message ? (message.ok ? 'alert alert-ok' : 'alert alert-danger') : 'visually-hidden'
        }
      >
        {message?.text ?? ''}
      </p>
      {proposal ? (
        <fieldset className="item-card" ref={suggestions} tabIndex={-1}>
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
              aria-disabled={busy !== null || picked.size === 0}
              data-pending={busy === 'adding'}
            >
              {busy === 'adding' ? 'Adding…' : `Add ${picked.size} to the draft`}
            </button>
            <button type="button" className="btn btn-ghost" onClick={discard}>
              Discard suggestions
            </button>
          </div>
        </fieldset>
      ) : null}
    </section>
  );
}
