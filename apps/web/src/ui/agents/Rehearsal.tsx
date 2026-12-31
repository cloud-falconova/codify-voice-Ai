'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { END_REASON, SCENARIO_LABEL } from '@/lib/agents';
import { formatDateTime, formatInt, formatPaise } from '@/lib/format';
import { reach } from '@/lib/reach';
import {
  evaluationAction,
  rehearsalTurnAction,
  startRehearsalAction,
} from '@/server/actions/agents';
import type { Schemas } from '@/server/api';

type Rehearsal = Schemas['RehearsalOut'];
type Turn = Schemas['RehearsalTurnOut'];
type Trace = Schemas['TraceOut'];
type Evaluation = Schemas['EvaluationOut'];
type Scenario = Rehearsal['scenario'];

interface Recognition {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const SPEECH_ERROR: Record<string, string> = {
  'not-allowed':
    'Microphone access was blocked. Allow it in your browser settings, or type instead.',
  'no-speech': 'No speech was heard. Try again, or type instead.',
  'audio-capture': 'No microphone was found. Type instead.',
  network: 'The browser could not reach its speech service. Type instead.',
};

const STATUS_LABEL: Record<string, string> = {
  simulated: 'Simulated receipt',
  succeeded: 'Succeeded',
  failed: 'Failed',
  unknown: 'Unknown outcome',
  denied: 'Denied by policy',
};

export function RehearsalStudio({
  agentId,
  catalog,
  versions,
  csrf,
  canRun,
  latestEvaluation,
}: {
  agentId: string;
  catalog: Schemas['AgentCatalogOut'];
  versions: Schemas['VersionOut'][];
  csrf: string;
  canRun: boolean;
  latestEvaluation: Evaluation | null;
}) {
  const live = versions.find((v) => v.is_active) ?? null;
  const [source, setSource] = useState<'draft' | 'version'>('draft');
  const [versionId, setVersionId] = useState<string>(live?.id ?? versions[0]?.id ?? '');
  const [scenario, setScenario] = useState<Scenario>('normal');
  const [channel, setChannel] = useState<'text' | 'voice_sim'>('text');
  const [rehearsal, setRehearsal] = useState<Rehearsal | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [said, setSaid] = useState('');
  const [interrupt, setInterrupt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [evaluation, setEvaluation] = useState<Evaluation | null>(latestEvaluation);
  const [evaluating, setEvaluating] = useState(false);
  const [listening, setListening] = useState(false);
  const [speechNote, setSpeechNote] = useState<string | null>(null);
  // A stable box, so the unmount cleanup reads the latest recogniser without touching ref.current.
  const recognition = useRef<{ rec: Recognition | null }>({ rec: null });
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const endedNote = useRef<HTMLParagraphElement>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    const box = recognition.current;
    return () => {
      box.rec?.stop();
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    };
  }, []);

  const speak = (text: string, locale: string | null) => {
    if (channel !== 'voice_sim' || !text || !('speechSynthesis' in window)) return;
    const synth = window.speechSynthesis;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = locale ?? 'en-IN';
    const voice = synth.getVoices().find((v) => v.lang === u.lang);
    if (voice) u.voice = voice;
    else if (u.lang === 'te-IN')
      setSpeechNote('No Telugu voice is installed in this browser; it may read Telugu poorly.');
    synth.speak(u);
  };

  const start = async () => {
    if (starting || !canRun) return;
    setStarting(true);
    setError(null);
    const r = await reach(() =>
      startRehearsalAction(
        agentId,
        { source, versionId: source === 'version' ? versionId : null, channel, scenario },
        csrf,
      ),
    );
    setStarting(false);
    if (!r.ok) {
      setError(r.message);
      return;
    }
    setRehearsal(r.data);
    setSelected(r.data.turns.at(-1)?.ordinal ?? null);
    const greeting = r.data.turns.at(-1);
    if (greeting) speak(greeting.text, greeting.locale);
    window.setTimeout(() => input.current?.focus(), 0);
  };

  const send = async (text: string, interrupted = interrupt) => {
    if (!rehearsal || busy || !canRun) return;
    setBusy(true);
    setError(null);
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    const id = rehearsal.id;
    const r = await reach(() => rehearsalTurnAction(id, text, interrupted, csrf));
    setBusy(false);
    if (!r.ok) {
      setError(r.message);
      return;
    }
    setSaid('');
    setInterrupt(false);
    setRehearsal({
      ...rehearsal,
      turns: [...rehearsal.turns, ...r.data.turns],
      usage_paise: r.data.usage_paise,
      status: r.data.status,
      outcome: r.data.outcome,
    });
    const agentTurn = r.data.turns.find((t) => t.speaker === 'agent');
    if (agentTurn) {
      setSelected(agentTurn.ordinal);
      speak(agentTurn.text, agentTurn.locale);
    }
    // Keep keyboard users in the conversation: back to the input, or to the note when it ended.
    window.setTimeout(() => (r.data.ended ? endedNote.current : input.current)?.focus(), 0);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(said);
  };

  const listen = () => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      setSpeechNote('Speech recognition is not available in this browser. Type instead.');
      return;
    }
    if (listening) {
      recognition.current.rec?.stop();
      return;
    }
    // Speaking while the agent talks is a barge-in: stop playback and flag the next turn.
    const speaking = 'speechSynthesis' in window && window.speechSynthesis.speaking;
    if (speaking) window.speechSynthesis.cancel();
    const rec = new Ctor();
    rec.lang = rehearsal?.turns.at(-1)?.locale ?? 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      const text = e.results[0]?.[0]?.transcript ?? '';
      if (text) void send(text, speaking || interrupt);
    };
    rec.onerror = (e) =>
      setSpeechNote(SPEECH_ERROR[e.error] ?? 'Speech recognition stopped. Type instead.');
    rec.onend = () => setListening(false);
    recognition.current.rec = rec;
    setListening(true);
    rec.start();
  };

  const runSuite = async () => {
    setEvaluating(true);
    setError(null);
    const r = await reach(() => evaluationAction(agentId, csrf));
    setEvaluating(false);
    if (!r.ok) {
      setError(r.message);
      return;
    }
    setEvaluation(r.data);
  };

  const selectedTurn = rehearsal?.turns.find((t) => t.ordinal === selected) ?? null;
  const callerTurns = rehearsal?.turns.filter((t) => t.speaker === 'caller').length ?? 0;
  const ended = rehearsal?.status === 'ended';

  return (
    <div className="stack">
      {error ? (
        <p role="alert" className="alert alert-danger">
          {error}
        </p>
      ) : null}
      {!canRun ? (
        <p className="alert alert-info">Your role can read rehearsals but not run them.</p>
      ) : null}
      <section className="card stack" aria-labelledby="setup-h">
        <h2 id="setup-h">Start a rehearsal</h2>
        <p className="hint">
          Rehearsals use the deterministic test model and a simulated calendar. Nothing is booked,
          sent or charged, and live data is untouched.
        </p>
        <div className="rehearsal-setup">
          <fieldset className="field">
            <legend>Talk to</legend>
            <div className="field-check">
              <input
                id="src-draft"
                type="radio"
                name="source"
                checked={source === 'draft'}
                onChange={() => setSource('draft')}
              />
              <label htmlFor="src-draft">The current draft (approved facts only)</label>
            </div>
            <div className="field-check">
              <input
                id="src-version"
                type="radio"
                name="source"
                checked={source === 'version'}
                disabled={versions.length === 0}
                onChange={() => setSource('version')}
              />
              <label htmlFor="src-version">
                A published version{versions.length === 0 ? ' (none yet)' : ''}
              </label>
            </div>
            {source === 'version' ? (
              <select
                aria-label="Version"
                className="input"
                value={versionId}
                onChange={(e) => setVersionId(e.target.value)}
              >
                {versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    Version {v.version_number}
                    {v.is_active ? ' (live)' : ''}
                  </option>
                ))}
              </select>
            ) : null}
          </fieldset>
          <div className="field">
            <label htmlFor="scenario">Calendar scenario</label>
            <select
              id="scenario"
              value={scenario}
              onChange={(e) => setScenario(e.target.value as Scenario)}
            >
              {catalog.scenarios.map((s) => (
                <option key={s} value={s}>
                  {SCENARIO_LABEL[s]}
                </option>
              ))}
            </select>
          </div>
          <fieldset className="field">
            <legend>Channel</legend>
            <div className="field-check">
              <input
                id="ch-text"
                type="radio"
                name="channel"
                checked={channel === 'text'}
                onChange={() => setChannel('text')}
              />
              <label htmlFor="ch-text">Text</label>
            </div>
            <div className="field-check">
              <input
                id="ch-voice"
                type="radio"
                name="channel"
                checked={channel === 'voice_sim'}
                onChange={() => setChannel('voice_sim')}
              />
              <label htmlFor="ch-voice">Simulated voice (your browser speaks and listens)</label>
            </div>
          </fieldset>
        </div>
        <button
          type="button"
          className="btn"
          onClick={start}
          aria-disabled={!canRun || starting}
          data-pending={starting}
        >
          {starting ? 'Starting…' : rehearsal ? 'Start again' : 'Start rehearsal'}
        </button>
        {channel === 'voice_sim' ? (
          <p className="hint">
            Browser speech may send audio to your browser vendor for recognition. Use synthetic test
            phrases, not real caller data.
          </p>
        ) : null}
      </section>

      {rehearsal ? (
        <div className="rehearsal">
          <section className="card stack" aria-labelledby="convo-h">
            <div className="row">
              <h2 id="convo-h">Conversation</h2>
              <span className="badge badge-info">Simulated</span>
              <span className="muted">
                {rehearsal.source === 'version' ? `Version ${rehearsal.version_number}` : 'Draft'} ·{' '}
                {SCENARIO_LABEL[rehearsal.scenario]}
              </span>
            </div>
            <ol className="transcript" aria-live="polite" aria-relevant="additions">
              {rehearsal.turns.map((t) => (
                <TurnBubble
                  key={t.ordinal}
                  turn={t}
                  selected={t.ordinal === selected}
                  onSelect={() => setSelected(t.ordinal)}
                />
              ))}
            </ol>
            {ended ? (
              <p className="alert alert-info" role="status" ref={endedNote} tabIndex={-1}>
                The conversation ended because{' '}
                {END_REASON[rehearsal.turns.at(-1)?.trace.end_reason ?? ''] ??
                  'the conversation finished'}
                . Start again to try another path.
              </p>
            ) : (
              <form className="composer stack" onSubmit={submit} aria-label="Caller turn">
                <div className="field">
                  <label htmlFor={inputId}>What the caller says</label>
                  <input
                    id={inputId}
                    ref={input}
                    value={said}
                    maxLength={1000}
                    autoComplete="off"
                    onChange={(e) => setSaid(e.target.value)}
                  />
                </div>
                <div className="field-check">
                  <input
                    id="interrupt"
                    type="checkbox"
                    checked={interrupt}
                    onChange={(e) => setInterrupt(e.target.checked)}
                  />
                  <label htmlFor="interrupt">The caller interrupts the agent</label>
                </div>
                <div className="row">
                  <button
                    type="submit"
                    className="btn"
                    aria-disabled={busy || !canRun}
                    data-pending={busy}
                  >
                    {busy ? 'Waiting…' : said.trim() ? 'Send' : 'Send silence'}
                  </button>
                  {channel === 'voice_sim' ? (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => !busy && canRun && listen()}
                      aria-disabled={busy || !canRun}
                    >
                      {listening ? 'Stop listening' : 'Speak'}
                    </button>
                  ) : null}
                </div>
                {speechNote ? (
                  <p className="hint" role="status">
                    {speechNote}
                  </p>
                ) : null}
                <div className="chips" role="group" aria-label="Sample caller lines">
                  {catalog.sample_inputs.map((s) => (
                    <button
                      key={s.label}
                      type="button"
                      className="chip"
                      onClick={() => void send(s.text, false)}
                      aria-disabled={busy || !canRun}
                    >
                      {s.label}
                      <span className="visually-hidden">
                        {': '}
                        <span lang={/[\u0C00-\u0C7F]/.test(s.text) ? 'te' : undefined}>
                          {s.text}
                        </span>
                        {` (${s.note})`}
                      </span>
                    </button>
                  ))}
                </div>
              </form>
            )}
            <p className="muted">
              Test usage (illustrative rate, never charged): {formatPaise(rehearsal.usage_paise)}{' '}
              for {formatInt(callerTurns)} turn{callerTurns === 1 ? '' : 's'}.
            </p>
          </section>
          <section className="card stack" aria-labelledby="trace-h">
            <h2 id="trace-h">Trace</h2>
            {selectedTurn && selectedTurn.speaker === 'agent' ? (
              <TraceView trace={selectedTurn.trace} />
            ) : (
              <p className="muted">Select an agent reply to see why it said that.</p>
            )}
            <h3>Outcome so far</h3>
            <Outcome outcome={rehearsal.outcome} />
          </section>
        </div>
      ) : null}

      <section className="card stack" aria-labelledby="eval-h">
        <h2 id="eval-h">Evaluation suite</h2>
        <p className="hint">
          Scripted conversations with pass or fail checks, run against the current draft. Telugu
          cases also need review by a native speaker: an automatic check confirms the script and the
          flow, not that the wording is natural.
        </p>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={runSuite}
          disabled={!canRun || evaluating}
          aria-disabled={!canRun || evaluating}
        >
          {evaluating ? 'Running…' : 'Run the evaluation suite'}
        </button>
        {evaluation ? <EvaluationResults evaluation={evaluation} /> : null}
      </section>
    </div>
  );
}

function TurnBubble({
  turn,
  selected,
  onSelect,
}: {
  turn: Turn;
  selected: boolean;
  onSelect: () => void;
}) {
  const agent = turn.speaker === 'agent';
  return (
    <li className="bubble" data-speaker={turn.speaker} data-selected={selected}>
      <span className="bubble-who">{agent ? 'Agent' : 'Caller'}</span>
      <p lang={turn.locale ?? undefined}>{turn.text || <em className="muted">(silence)</em>}</p>
      {agent ? (
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={onSelect}
          aria-pressed={selected}
        >
          Trace<span className="visually-hidden"> for reply {turn.ordinal}</span>
        </button>
      ) : null}
    </li>
  );
}

function TraceView({ trace }: { trace: Trace }) {
  const actions = trace.actions ?? [];
  return (
    <dl className="trace">
      <dt>Intent</dt>
      <dd>{trace.intent ?? '—'}</dd>
      <dt>Reply language</dt>
      <dd>{trace.reply_locale ?? '—'}</dd>
      {trace.language ? (
        <>
          <dt>Detected</dt>
          <dd>
            {trace.language.detected}
            {trace.language.code_switch ? ' · code-switching' : ''}
            {trace.language.script_telugu ? ' · Telugu script' : ''}
          </dd>
        </>
      ) : null}
      <dt>Knowledge</dt>
      <dd>
        {trace.knowledge && trace.knowledge.source !== 'none'
          ? `${trace.knowledge.source === 'fact' ? 'Approved fact' : 'Document'} ${trace.knowledge.id ?? ''}`
          : 'None used'}
      </dd>
      <dt>Actions</dt>
      <dd>
        {actions.length === 0 ? (
          'None'
        ) : (
          <ul className="trace-actions">
            {actions.map((a) => (
              <li key={a.execution_id}>
                <code>{a.tool}</code>: {STATUS_LABEL[a.status] ?? a.status}
                {a.reused ? ' (replayed, not repeated)' : ''}
                {a.reason ? ` · ${a.reason}` : ''}
              </li>
            ))}
          </ul>
        )}
      </dd>
      {trace.ended ? (
        <>
          <dt>Ended</dt>
          <dd>{trace.end_reason}</dd>
        </>
      ) : null}
      <dt>Note</dt>
      <dd>{trace.note ?? '—'}</dd>
      <dt>Processing time</dt>
      <dd>{trace.latency_ms ?? 0} ms (server only; no speech or network time)</dd>
    </dl>
  );
}

function Outcome({ outcome }: { outcome: Record<string, unknown> }) {
  const entries = Object.entries(outcome);
  if (entries.length === 0) return <p className="muted">Nothing captured yet.</p>;
  return (
    <dl className="trace">
      {entries.map(([k, v]) => (
        <div key={k} className="trace-row">
          <dt>
            <code>{k}</code>
          </dt>
          <dd>{typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

function EvaluationResults({ evaluation }: { evaluation: Evaluation }) {
  return (
    <div className="stack">
      <p role="status">
        <strong>
          {formatInt(evaluation.passed)} passed · {formatInt(evaluation.failed)} failed ·{' '}
          {formatInt(evaluation.needs_review)} need native review
        </strong>{' '}
        <span className="muted">
          (draft revision {evaluation.source_draft_revision},{' '}
          <time dateTime={evaluation.created_at} suppressHydrationWarning>
            {formatDateTime(evaluation.created_at)}
          </time>
          )
        </span>
      </p>
      <ul className="list">
        {evaluation.results.map((r) => (
          <li key={r.id} className="eval-case">
            <details>
              <summary>
                <span
                  className={
                    r.skipped
                      ? 'badge badge-neutral'
                      : r.passed
                        ? 'badge badge-ok'
                        : 'badge badge-warn'
                  }
                >
                  {r.skipped ? 'Skipped' : r.passed ? 'Passed' : 'Failed'}
                </span>{' '}
                {r.title}
                {r.needs_native_review && !r.skipped ? (
                  <span className="badge badge-info">Needs native review</span>
                ) : null}
              </summary>
              {r.skipped ? <p className="muted">{r.skipped}</p> : null}
              {r.failures.length ? (
                <ul className="field-problems">
                  {r.failures.map((f) => (
                    <li key={f} className="field-error">
                      {f}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="hint">Checks: {r.rubric.join(' · ')}</p>
              <ol className="transcript transcript-compact">
                {r.transcript.map((line, i) => (
                  <li key={i} className="stack">
                    <span>
                      <span className="bubble-who">Caller</span> {line.caller}
                    </span>
                    <span lang={line.locale}>
                      <span className="bubble-who">Agent</span> {line.agent}
                    </span>
                  </li>
                ))}
              </ol>
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}
