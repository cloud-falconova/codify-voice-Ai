'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  TABS,
  apiFieldToPath,
  fieldId,
  formatValue,
  isTab,
  issuesForTab,
  sameDraft,
  setIn,
  tabForField,
  tabLabel,
  type Draft,
  type Issue,
  type TabId,
} from '@/lib/agents';
import { formatDateTime, formatInt } from '@/lib/format';
import { reach } from '@/lib/reach';
import {
  loadAgentAction,
  publishAction,
  publishPreviewAction,
  readinessAction,
  saveDraftAction,
  validationAction,
} from '@/server/actions/agents';
import type { Schemas } from '@/server/api';
import { FieldErrors, type Edit, type Path } from '@/ui/agents/fields';
import { Documents, Teach } from '@/ui/agents/KnowledgeExtras';
import {
  ActionsPanel,
  ConversationPanel,
  FactsAndRules,
  IdentityPanel,
  OutcomesPanel,
  SettingsPanel,
  VariablesPanel,
} from '@/ui/agents/panels';
import { Dialog } from '@/ui/Dialog';
import { Icon } from '@/ui/Icon';
import { LeaveDialog, useLeaveGuard } from '@/ui/useLeaveGuard';

type Agent = Schemas['AgentOut'];
type Preview = Schemas['PublishPreviewOut'];
type Readiness = Schemas['ReadinessOut'];
type Summary = Pick<Agent, 'active_version' | 'has_unpublished_changes' | 'lifecycle'>;
type Status =
  | { kind: 'saved'; at: string }
  | { kind: 'unsaved' }
  | { kind: 'saving' }
  | { kind: 'conflict'; message: string }
  | { kind: 'invalid'; message: string }
  | { kind: 'offline' }
  | { kind: 'error'; message: string };

const AUTOSAVE_MS = 1200;

const summaryOf = (a: Agent): Summary => ({
  active_version: a.active_version,
  has_unpublished_changes: a.has_unpublished_changes,
  lifecycle: a.lifecycle,
});

export function AgentBuilder({
  agent,
  catalog,
  validation,
  readiness: initialReadiness,
  documents,
  csrf,
  canEdit,
  canPublish,
  initialTab,
  simulatedKinds,
}: {
  agent: Agent;
  catalog: Schemas['AgentCatalogOut'];
  validation: Schemas['ValidationOut'];
  readiness: Readiness;
  documents: Schemas['DocumentOut'][];
  csrf: string;
  canEdit: boolean;
  canPublish: boolean;
  initialTab: TabId;
  /** Connection kinds served by a simulator (labelled as such, never as a real provider). */
  simulatedKinds: readonly string[];
}) {
  const router = useRouter();
  const root = useRef<HTMLDivElement>(null);
  const [summary, setSummary] = useState<Summary>(summaryOf(agent));
  const editable = canEdit && summary.lifecycle !== 'archived';
  // The URL is the source of truth for the open tab. After Back or Forward, the page can be restored
  // from an older server render whose initialTab no longer matches the address bar.
  const urlTab = useSearchParams().get('tab');
  const [tab, setTab] = useState<TabId>(isTab(urlTab) ? urlTab : initialTab);
  const [draft, setDraft] = useState<Draft>(agent.draft);
  const [name, setName] = useState(agent.name);
  const [saved, setSaved] = useState({ draft: agent.draft, name: agent.name });
  const [status, setStatus] = useState<Status>({ kind: 'saved', at: agent.draft_updated_at });
  const [issues, setIssues] = useState<Issue[]>(validation.issues);
  const [connectors, setConnectors] = useState(validation.connectors);
  const [readiness, setReadiness] = useState<Readiness>(initialReadiness);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [note, setNote] = useState('');
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const latest = useRef({ draft: agent.draft, name: agent.name, revision: agent.draft_revision });
  const savedRef = useRef({ draft: agent.draft, name: agent.name });
  const timer = useRef<number | undefined>(undefined);
  const inflight = useRef<Promise<boolean> | null>(null);
  const dirty = !sameDraft(draft, saved.draft) || name !== saved.name;
  const { pending, cancel, proceed } = useLeaveGuard(dirty, root);

  /** Take the server's draft as the new starting point (local edits are replaced). */
  function adopt(next: Agent) {
    window.clearTimeout(timer.current);
    latest.current = { draft: next.draft, name: next.name, revision: next.draft_revision };
    savedRef.current = { draft: next.draft, name: next.name };
    setDraft(next.draft);
    setName(next.name);
    setSaved(savedRef.current);
    setSummary(summaryOf(next));
    setFieldErrors({});
    setStatus({ kind: 'saved', at: next.draft_updated_at });
  }

  /** Re-read everything derived from the saved draft (checks, readiness, live comparison). */
  async function refreshChecks() {
    const [v, r, a] = await Promise.all([
      reach(() => validationAction(agent.id, csrf)),
      reach(() => readinessAction(agent.id, csrf)),
      reach(() => loadAgentAction(agent.id, csrf)),
    ]);
    if (v.ok) {
      setIssues(v.data.issues);
      setConnectors(v.data.connectors);
    }
    if (r.ok) setReadiness(r.data);
    if (a.ok) setSummary(summaryOf(a.data));
  }

  async function persist(): Promise<boolean> {
    if (!editable) return true;
    if (inflight.current) await inflight.current;
    const snap = latest.current;
    if (sameDraft(snap.draft, savedRef.current.draft) && snap.name === savedRef.current.name) {
      return true;
    }
    if (snap.name.trim().length < 2) {
      setStatus({ kind: 'invalid', message: 'The agent name needs at least 2 characters.' });
      return false;
    }
    setStatus({ kind: 'saving' });
    const task = (async () => {
      const r = await reach(() =>
        saveDraftAction(
          agent.id,
          { draft: snap.draft, revision: snap.revision, name: snap.name.trim() },
          csrf,
        ),
      );
      if (r.ok) {
        latest.current = { ...latest.current, revision: r.data.revision };
        savedRef.current = { draft: snap.draft, name: snap.name };
        setSaved({ draft: snap.draft, name: snap.name });
        setFieldErrors({});
        await refreshChecks();
        const stillDirty =
          !sameDraft(latest.current.draft, snap.draft) || latest.current.name !== snap.name;
        setStatus(
          stillDirty ? { kind: 'unsaved' } : { kind: 'saved', at: r.data.draft_updated_at },
        );
        if (stillDirty) schedule();
        return true;
      }
      if (r.code === 'draft_conflict') {
        setStatus({ kind: 'conflict', message: r.message });
      } else if (r.status === 400 && r.fields) {
        const mapped: Record<string, string> = {};
        for (const [k, v] of Object.entries(r.fields)) mapped[apiFieldToPath(k)] = v;
        setFieldErrors(mapped);
        setStatus({ kind: 'invalid', message: r.message });
      } else if (r.status === 0 || r.status >= 500 || !navigator.onLine) {
        setStatus({ kind: 'offline' });
      } else {
        setStatus({ kind: 'error', message: r.message });
      }
      return false;
    })();
    inflight.current = task;
    const ok = await task;
    inflight.current = null;
    return ok;
  }

  function schedule() {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void persist(), AUTOSAVE_MS);
  }

  const change = (nextDraft: Draft, nextName: string) => {
    latest.current = { ...latest.current, draft: nextDraft, name: nextName };
    setDraft(nextDraft);
    setName(nextName);
    setStatus({ kind: 'unsaved' });
    schedule();
  };
  const edit: Edit = (path: Path, value: unknown) =>
    change(setIn(latest.current.draft, path, value), latest.current.name);

  // Back/forward navigation can restore an older server payload: if the draft moved on since,
  // take the latest before anyone edits (and then conflicts with) a stale revision.
  useEffect(() => {
    let cancelled = false;
    void reach(() => loadAgentAction(agent.id, csrf)).then((a) => {
      if (cancelled || !a.ok) return;
      if (a.data.draft_revision !== latest.current.revision && !inflight.current) {
        adopt(a.data);
        void refreshChecks();
      } else {
        setSummary(summaryOf(a.data));
      }
    });
    return () => {
      cancelled = true;
    };
    // Runs once per agent: adopt and refreshChecks only use refs, setters and stable props.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id, csrf]);

  useEffect(() => {
    const retry = () => void persist();
    window.addEventListener('online', retry);
    return () => {
      window.removeEventListener('online', retry);
      window.clearTimeout(timer.current);
    };
    // persist reads only refs and stable props; subscribing once is intended.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectTab = (next: TabId, focus = true) => {
    setTab(next);
    const url = new URL(window.location.href);
    url.searchParams.set('tab', next);
    window.history.replaceState({ ...(window.history.state ?? {}) }, '', url.toString());
    if (focus) document.getElementById(`tab-${next}`)?.focus();
  };

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = TABS.findIndex((t) => t.id === tab);
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TABS.length - 1;
    const target = TABS[next];
    if (!target) return;
    e.preventDefault();
    selectTab(target.id);
  };

  const fix = (field: string) => {
    const target = tabForField(field);
    selectTab(target, false);
    window.setTimeout(() => {
      const el =
        document.getElementById(fieldId(field)) ?? document.getElementById(`panel-${target}`);
      el?.focus();
      el?.scrollIntoView({ block: 'center' });
    }, 0);
  };

  const blockers = issues.filter((i) => i.severity === 'blocker');
  const warnings = issues.filter((i) => i.severity === 'warning');

  const openPublish = async () => {
    if (previewing) return;
    setNotice(null);
    if (blockers.length > 0) {
      setNotice({ ok: false, text: 'Fix the blockers listed below before publishing.' });
      return;
    }
    setPreviewing(true);
    const ok = await persist();
    const r = ok ? await reach(() => publishPreviewAction(agent.id, csrf)) : null;
    setPreviewing(false);
    if (!ok || !r) {
      setNotice({ ok: false, text: 'Fix the save problem before publishing.' });
      return;
    }
    if (!r.ok) {
      setNotice({ ok: false, text: r.message });
      return;
    }
    setIssues(r.data.issues);
    setNote('');
    setPreview(r.data);
  };

  const confirmPublish = async () => {
    if (!preview?.preview_token) return;
    setPublishing(true);
    const token = preview.preview_token;
    const r = await reach(() => publishAction(agent.id, token, note, csrf));
    setPublishing(false);
    setPreview(null);
    if (!r.ok) {
      setNotice({ ok: false, text: r.message });
      return;
    }
    setNotice({
      ok: true,
      text: `Version ${r.data.version_number} is live for new conversations.`,
    });
    await refreshChecks();
    router.refresh();
  };

  const reloadLatest = async () => {
    setConfirmReload(false);
    const a = await reach(() => loadAgentAction(agent.id, csrf));
    if (!a.ok) {
      setNotice({ ok: false, text: a.message });
      return;
    }
    adopt(a.data);
    await refreshChecks();
  };

  /** After teaching: save pending edits first; then take the server draft with the new items. */
  const afterTeach = async () => {
    const a = await reach(() => loadAgentAction(agent.id, csrf));
    if (a.ok) {
      adopt(a.data);
      await refreshChecks();
    }
  };

  const panel = { draft, edit, issues, disabled: !editable, catalog };
  const problem =
    status.kind === 'conflict' || status.kind === 'invalid' || status.kind === 'error'
      ? status.message
      : status.kind === 'offline'
        ? 'Not saved: the service could not be reached. Your edits are kept on this page and saved when the connection returns.'
        : '';

  return (
    <div className="builder" ref={root}>
      <div className="builder-main">
        {summary.lifecycle === 'archived' ? (
          <p className="alert alert-warn">
            This agent is archived. It cannot be edited or published; versions and rehearsals are
            kept. Clone it to start again.
          </p>
        ) : !canEdit ? (
          <p className="alert alert-info">
            Read-only: your role can view agents but not edit them.
          </p>
        ) : null}
        <div className="tabs" role="tablist" aria-label="Builder sections">
          {TABS.map((t) => {
            const count = issuesForTab(blockers, t.id).length;
            return (
              <button
                key={t.id}
                id={`tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                aria-controls={tab === t.id ? `panel-${t.id}` : undefined}
                tabIndex={tab === t.id ? 0 : -1}
                className="tab"
                onClick={() => selectTab(t.id)}
                onKeyDown={onTabKey}
              >
                {t.label}
                {count ? (
                  <>
                    <span className="tab-count" aria-hidden="true">
                      {count}
                    </span>
                    <span className="visually-hidden">
                      {` (${count} blocker${count === 1 ? '' : 's'})`}
                    </span>
                  </>
                ) : null}
              </button>
            );
          })}
        </div>
        <div
          id={`panel-${tab}`}
          role="tabpanel"
          aria-labelledby={`tab-${tab}`}
          className="card tab-panel"
          tabIndex={-1}
        >
          <FieldErrors.Provider value={fieldErrors}>
            {tab === 'identity' ? (
              <IdentityPanel
                {...panel}
                name={name}
                onName={(v) => change(latest.current.draft, v)}
              />
            ) : null}
            {tab === 'conversation' ? <ConversationPanel {...panel} /> : null}
            {tab === 'knowledge' ? <FactsAndRules {...panel} /> : null}
            {tab === 'variables' ? <VariablesPanel {...panel} /> : null}
            {tab === 'outcomes' ? <OutcomesPanel {...panel} /> : null}
            {tab === 'actions' ? (
              <ActionsPanel {...panel} connectors={connectors} simulated={simulatedKinds} />
            ) : null}
            {tab === 'settings' ? <SettingsPanel {...panel} /> : null}
          </FieldErrors.Provider>
          {Object.keys(fieldErrors).length ? (
            <div className="alert alert-danger">
              <ul className="stack">
                {Object.entries(fieldErrors).map(([k, v]) => (
                  <li key={k}>
                    <button type="button" className="btn-link" onClick={() => fix(k)}>
                      {tabLabel(tabForField(k))}
                    </button>
                    : {v}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {/* Kept mounted so notes and suggestions survive switching tabs. */}
          <div className="stack" hidden={tab !== 'knowledge'}>
            {editable ? (
              <Teach agentId={agent.id} csrf={csrf} beforeApply={persist} afterApply={afterTeach} />
            ) : null}
            <Documents agentId={agent.id} documents={documents} csrf={csrf} canEdit={editable} />
          </div>
        </div>
        <div className="publish-bar" role="region" aria-label="Draft status">
          <p className="save-status">
            <SaveStatus status={status} editable={editable} />
          </p>
          <p className="visually-hidden" role="status">
            {problem}
          </p>
          {status.kind === 'conflict' ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => setConfirmReload(true)}
            >
              Discard my edits and load the latest
            </button>
          ) : null}
          {status.kind === 'offline' || status.kind === 'error' ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => void persist()}
            >
              Try saving again
            </button>
          ) : null}
        </div>
      </div>

      <aside className="inspector" aria-labelledby="inspector-h">
        <section className="card stack">
          <h2 id="inspector-h">Readiness</h2>
          <p>
            <span className={`badge ${readinessTone(readiness.state)}`}>{readiness.label}</span>
          </p>
          <p className="muted">
            Live:{' '}
            {summary.active_version
              ? `version ${summary.active_version.version_number}`
              : 'nothing published yet'}
            {summary.active_version && (summary.has_unpublished_changes || dirty)
              ? ' · the draft has unpublished changes'
              : ''}
          </p>
          <ul className="checklist checklist-light">
            {readiness.checklist.map((c) => (
              <li key={c.id} data-done={c.done}>
                <span className="check-state" aria-hidden="true">
                  {c.done ? <Icon name="check" /> : null}
                </span>
                <span>
                  {c.label}
                  <span className="visually-hidden">{c.done ? ' (done)' : ' (to do)'}</span>
                </span>
              </li>
            ))}
          </ul>
          <p className="hint">{readiness.note}</p>
          {notice ? (
            <p
              role={notice.ok ? 'status' : 'alert'}
              className={notice.ok ? 'alert alert-ok' : 'alert alert-danger'}
            >
              {notice.text}
            </p>
          ) : null}
          {canPublish && summary.lifecycle !== 'archived' ? (
            <button
              type="button"
              className="btn"
              onClick={openPublish}
              aria-disabled={blockers.length > 0 || previewing}
              aria-describedby={blockers.length > 0 ? 'issues-h' : undefined}
              data-pending={previewing}
            >
              {previewing ? 'Preparing preview…' : 'Review and publish'}
            </button>
          ) : null}
          <div className="row">
            <Link className="btn btn-secondary btn-small" href={`/app/agents/${agent.id}/rehearse`}>
              Rehearse
            </Link>
            <Link className="btn btn-secondary btn-small" href={`/app/agents/${agent.id}/history`}>
              History
            </Link>
          </div>
        </section>
        <section className="card stack" aria-labelledby="issues-h">
          <h2 id="issues-h">
            {blockers.length
              ? `${formatInt(blockers.length)} blocker${blockers.length === 1 ? '' : 's'}`
              : 'No blockers'}
            {warnings.length
              ? ` · ${formatInt(warnings.length)} warning${warnings.length === 1 ? '' : 's'}`
              : ''}
          </h2>
          {issues.length === 0 ? <p className="muted">Nothing to fix.</p> : null}
          <ul className="issues">
            {[...blockers, ...warnings].map((i) => (
              <li key={`${i.code}-${i.field}-${i.message}`} data-severity={i.severity}>
                <p>
                  <span
                    className={
                      i.severity === 'blocker' ? 'badge badge-warn' : 'badge badge-neutral'
                    }
                  >
                    {i.severity === 'blocker' ? 'Blocker' : 'Warning'}
                  </span>{' '}
                  {i.message}
                </p>
                <p className="hint">{i.fix}</p>
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  onClick={() => fix(i.field)}
                >
                  Go to field
                  <span className="visually-hidden"> in {tabLabel(tabForField(i.field))}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      </aside>

      <Dialog
        open={preview !== null}
        onClose={() => setPreview(null)}
        title={preview ? `Publish version ${preview.next_version}?` : 'Publish'}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setPreview(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn"
              onClick={confirmPublish}
              disabled={publishing || !preview?.can_publish}
              aria-disabled={publishing || !preview?.can_publish}
            >
              {publishing ? 'Publishing…' : `Publish version ${preview?.next_version ?? ''}`}
            </button>
          </>
        }
      >
        {preview ? (
          <div className="stack">
            <p>{preview.effect}</p>
            {!preview.can_publish ? (
              <div className="alert alert-danger">
                <span>
                  Blocked:{' '}
                  {preview.issues
                    .filter((i) => i.severity === 'blocker')
                    .map((i) => i.message)
                    .join(' ')}
                </span>
              </div>
            ) : null}
            <p className="muted">
              Deploys {formatInt(preview.deployed_facts)} approved fact(s),{' '}
              {formatInt(preview.deployed_rules)} rule(s) and{' '}
              {formatInt(preview.knowledge_documents)} ready document(s).
            </p>
            {preview.issues.some((i) => i.severity === 'warning') ? (
              <div className="alert alert-warn">
                <span>
                  Warnings do not block publishing:{' '}
                  {preview.issues
                    .filter((i) => i.severity === 'warning')
                    .map((i) => i.message)
                    .join(' ')}
                </span>
              </div>
            ) : null}
            <DiffTable changes={preview.changes} />
            <div className="field">
              <label htmlFor="publish-note">Note for the history (optional)</label>
              <input
                id="publish-note"
                value={note}
                maxLength={200}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={confirmReload}
        onClose={() => setConfirmReload(false)}
        title="Discard your edits?"
        footer={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setConfirmReload(false)}
            >
              Keep my edits
            </button>
            <button type="button" className="btn btn-danger" onClick={() => void reloadLatest()}>
              Discard and load the latest
            </button>
          </>
        }
      >
        <p>
          Someone else saved this draft after you started. Loading their version replaces the edits
          on this page that were not saved.
        </p>
      </Dialog>

      <LeaveDialog
        pending={pending}
        saving={status.kind === 'saving'}
        onCancel={cancel}
        onDiscard={() => {
          const target = pending;
          savedRef.current = { draft: latest.current.draft, name: latest.current.name };
          setSaved(savedRef.current);
          cancel();
          if (target) window.setTimeout(() => proceed(target), 0);
        }}
        onSave={async () => {
          const target = pending;
          window.clearTimeout(timer.current);
          const ok = await persist();
          cancel();
          if (ok && target) window.setTimeout(() => proceed(target), 0);
        }}
      />
    </div>
  );
}

function readinessTone(state: Readiness['state']): string {
  if (state === 'ready') return 'badge-ok';
  if (state === 'paused' || state === 'archived') return 'badge-neutral';
  return 'badge-warn';
}

function SaveStatus({ status, editable }: { status: Status; editable: boolean }) {
  if (!editable) return <>Read-only</>;
  switch (status.kind) {
    case 'saved':
      return (
        <>
          <Icon name="check" className="icon-accent" /> Draft saved{' '}
          <time dateTime={status.at} suppressHydrationWarning>
            {formatDateTime(status.at)}
          </time>
          . Live conversations change only when you publish.
        </>
      );
    case 'unsaved':
      return <>Unsaved changes. Saving shortly…</>;
    case 'saving':
      return <>Saving draft…</>;
    case 'conflict':
      return <>{status.message}</>;
    case 'invalid':
      return <>Not saved: {status.message}</>;
    case 'offline':
      return <>Not saved: the service could not be reached. Your edits are kept here.</>;
    case 'error':
      return <>Not saved: {status.message}</>;
  }
}

export function DiffTable({ changes }: { changes: Schemas['DiffEntryOut'][] }) {
  if (changes.length === 0) {
    return <p className="muted">No changes compared with what is live.</p>;
  }
  return (
    <div className="table-wrap">
      <table className="diff">
        <caption className="visually-hidden">Changes compared with what is live</caption>
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">Live</th>
            <th scope="col">After</th>
          </tr>
        </thead>
        <tbody>
          {changes.slice(0, 200).map((c) => (
            <tr key={c.path}>
              <th scope="row">
                <code>{c.path}</code>
              </th>
              <td>{formatValue(c.before)}</td>
              <td>{formatValue(c.after)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {changes.length > 200 ? (
        <p className="muted">{formatInt(changes.length - 200)} more changes not shown.</p>
      ) : null}
    </div>
  );
}
