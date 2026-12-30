import type { CalendarScenario } from '../adapters/calendar.ts';
import { FakeCalendar } from '../adapters/calendar.ts';
import { json } from '../db/db.ts';
import { notFound, conflict } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { oneOf, obj, parse, str, bool } from '../lib/validate.ts';
import type { AgentDraft } from './agentSchema.ts';
import { activeVersion, getAgent, getVersion, snapshotFromDraft } from './agents.ts';
import { recordTestUsage } from './billing.ts';
import { connectorStatus } from './connectors.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { readyDocs } from './knowledge.ts';
import { require } from './rbac.ts';
import {
  greet,
  handleTurn,
  type ConvState,
  type RuntimeConfig,
  type TurnTrace,
} from './runtime/engine.ts';

export const SCENARIOS = ['normal', 'calendar_timeout', 'calendar_error', 'no_slots'] as const;

export const SAMPLE_INPUTS: Array<{ label: string; text: string; note: string }> = [
  { label: 'Telugu booking', text: 'రేపు అపాయింట్‌మెంట్ కావాలి', note: 'Telugu script' },
  { label: 'Code-switch', text: 'naaku tomorrow 11:30 ki appointment kavali', note: 'Tenglish' },
  {
    label: 'English booking',
    text: 'I want to book an appointment tomorrow at 10am',
    note: 'English',
  },
  { label: 'Missing fact', text: 'Do you have parking for trucks?', note: 'Should answer unknown' },
  { label: 'WhatsApp', text: 'Please send me a WhatsApp confirmation', note: 'Must not promise' },
  { label: 'Escalation', text: 'Can I speak to a real person?', note: 'Offer callback' },
  { label: 'Opt-out', text: 'Please do not call me again', note: 'Ends and records opt-out' },
];

interface TestSessionRow {
  id: string;
  agent_id: string;
  source: 'draft' | 'version';
  agent_version_id: string | null;
  snapshot_json: string;
  channel: 'text' | 'voice_sim';
  scenario: CalendarScenario;
  state_json: string;
  status: 'active' | 'ended';
  usage_paise: number;
  created_at: string;
}

function rehearsalCtx(ctx: Ctx): Ctx {
  return { ...ctx, adapters: { ...ctx.adapters, calendar: ctx.adapters.rehearsalCalendar } };
}

function runtimeConfig(ctx: Ctx, orgId: string, s: TestSessionRow): RuntimeConfig {
  const snap = json<AgentDraft & { knowledgeDocs?: Array<{ id: string; revision: number }> }>(
    s.snapshot_json,
    {} as AgentDraft,
  );
  return {
    orgId,
    agentId: s.agent_id,
    snapshot: snap,
    docs: snap.knowledgeDocs ?? readyDocs(ctx, orgId, s.agent_id),
    connectors: connectorStatus(ctx, orgId),
    scenario: s.scenario,
    simulated: true,
    contextType: 'rehearsal',
    contextId: s.id,
    variables: {},
  };
}

export const createRehearsalSchema = obj({
  source: oneOf(['draft', 'version'] as const),
  versionId: str({ max: 64, optional: true }),
  channel: oneOf(['text', 'voice_sim'] as const),
  scenario: oneOf(SCENARIOS),
});

export function createRehearsal(ctx: Ctx, actor: Actor, agentId: string, input: unknown): string {
  require(actor, 'rehearsal.run');
  const d = parse(createRehearsalSchema, input);
  const agent = getAgent(ctx, actor, agentId);
  let snapshot: AgentDraft;
  let versionId: string | null = null;
  if (d.source === 'version') {
    const v = d.versionId
      ? getVersion(ctx, actor.orgId, agentId, d.versionId)
      : activeVersion(ctx, actor.orgId, agentId);
    if (!v) throw conflict('No published version yet. Rehearse the draft instead.');
    snapshot = json(v.snapshot_json, {} as AgentDraft);
    versionId = v.id;
  } else snapshot = snapshotFromDraft(agent.draft);
  const id = newId();
  const row: TestSessionRow = {
    id,
    agent_id: agentId,
    source: d.source,
    agent_version_id: versionId,
    snapshot_json: JSON.stringify(snapshot),
    channel: d.channel,
    scenario: d.scenario,
    state_json: '{}',
    status: 'active',
    usage_paise: 0,
    created_at: nowIso(ctx),
  };
  const cfg = runtimeConfig(ctx, actor.orgId, row);
  const g = greet(cfg);
  ctx.db.tx(() => {
    ctx.db.run(
      `INSERT INTO test_sessions (id, org_id, agent_id, source, agent_version_id, snapshot_json, channel, scenario, state_json, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      id,
      actor.orgId,
      agentId,
      d.source,
      versionId,
      row.snapshot_json,
      d.channel,
      d.scenario,
      JSON.stringify(g.state),
      actor.userId,
      nowIso(ctx),
      nowIso(ctx),
    );
    insertTurn(ctx, actor.orgId, id, 0, 'agent', g.state.locale, g.reply, g.trace);
  });
  return id;
}

function insertTurn(
  ctx: Ctx,
  orgId: string,
  sid: string,
  ordinal: number,
  speaker: string,
  locale: string | null,
  text: string,
  trace: unknown,
): void {
  ctx.db.run(
    'INSERT INTO test_turns (id, org_id, test_session_id, ordinal, speaker, locale, text, trace_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId(),
    orgId,
    sid,
    ordinal,
    speaker,
    locale,
    text,
    JSON.stringify(trace ?? {}),
    nowIso(ctx),
  );
}

function getRow(ctx: Ctx, orgId: string, id: string): TestSessionRow {
  const r = ctx.db.get<TestSessionRow>(
    'SELECT * FROM test_sessions WHERE org_id = ? AND id = ?',
    orgId,
    String(id),
  );
  if (!r) throw notFound();
  return r;
}

export const turnSchema = obj({
  text: str({ max: 1000, optional: true, trim: false }),
  interrupted: bool({ optional: true }),
});

export async function rehearsalTurn(
  ctx: Ctx,
  actor: Actor,
  id: string,
  input: unknown,
): Promise<{ reply: string; trace: TurnTrace; usagePaise: number; ended: boolean }> {
  require(actor, 'rehearsal.run');
  const d = parse(turnSchema, input ?? {});
  const s = getRow(ctx, actor.orgId, id);
  if (s.status === 'ended') throw conflict('This rehearsal has ended. Reset to start again.');
  const state = json<ConvState>(s.state_json, {} as ConvState);
  const rctx = rehearsalCtx(ctx);
  const result = await handleTurn(rctx, runtimeConfig(ctx, actor.orgId, s), state, d.text ?? '', {
    interrupted: d.interrupted,
  });
  const next =
    (ctx.db.get<{ n: number }>(
      'SELECT MAX(ordinal) n FROM test_turns WHERE test_session_id = ?',
      id,
    )!.n ?? 0) + 1;
  let usage = 0;
  ctx.db.tx(() => {
    insertTurn(ctx, actor.orgId, id, next, 'caller', null, d.text ?? '', {
      interrupted: !!d.interrupted,
      language: result.trace.language,
    });
    insertTurn(
      ctx,
      actor.orgId,
      id,
      next + 1,
      'agent',
      result.state.locale,
      result.reply,
      result.trace,
    );
    usage = recordTestUsage(ctx, actor.orgId, id, next + 1);
    ctx.db.run(
      'UPDATE test_sessions SET state_json = ?, status = ?, usage_paise = usage_paise + ?, updated_at = ? WHERE id = ? AND org_id = ?',
      JSON.stringify(result.state),
      result.state.ended ? 'ended' : 'active',
      usage,
      nowIso(ctx),
      id,
      actor.orgId,
    );
  });
  const total = ctx.db.get<{ usage_paise: number }>(
    'SELECT usage_paise FROM test_sessions WHERE id = ?',
    id,
  )!.usage_paise;
  return { reply: result.reply, trace: result.trace, usagePaise: total, ended: result.state.ended };
}

export interface RehearsalView {
  id: string;
  agent_id: string;
  source: string;
  version_number: number | null;
  channel: string;
  scenario: string;
  status: string;
  usage_paise: number;
  state: ConvState;
  turns: Array<{
    ordinal: number;
    speaker: string;
    locale: string | null;
    text: string;
    trace: TurnTrace | Record<string, unknown>;
  }>;
  created_at: string;
}

export function getRehearsal(ctx: Ctx, actor: Actor, id: string): RehearsalView {
  require(actor, 'agent.read');
  const s = getRow(ctx, actor.orgId, id);
  const turns = ctx.db
    .all<{
      ordinal: number;
      speaker: string;
      locale: string | null;
      text: string;
      trace_json: string;
    }>(
      'SELECT ordinal, speaker, locale, text, trace_json FROM test_turns WHERE org_id = ? AND test_session_id = ? ORDER BY ordinal',
      actor.orgId,
      id,
    )
    .map((t) => ({
      ordinal: t.ordinal,
      speaker: t.speaker,
      locale: t.locale,
      text: t.text,
      trace: json(t.trace_json, {}),
    }));
  const vn = s.agent_version_id
    ? (ctx.db.get<{ version_number: number }>(
        'SELECT version_number FROM agent_versions WHERE id = ?',
        s.agent_version_id,
      )?.version_number ?? null)
    : null;
  return {
    id: s.id,
    agent_id: s.agent_id,
    source: s.source,
    version_number: vn,
    channel: s.channel,
    scenario: s.scenario,
    status: s.status,
    usage_paise: s.usage_paise,
    state: json(s.state_json, {} as ConvState),
    turns,
    created_at: s.created_at,
  };
}

export function listRehearsals(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
): Array<{
  id: string;
  source: string;
  scenario: string;
  status: string;
  usage_paise: number;
  created_at: string;
}> {
  require(actor, 'agent.read');
  return ctx.db.all(
    'SELECT id, source, scenario, status, usage_paise, created_at FROM test_sessions WHERE org_id = ? AND agent_id = ? ORDER BY created_at DESC LIMIT 20',
    actor.orgId,
    agentId,
  );
}

// ---------------------------------------------------------------- evaluations

interface EvalCase {
  id: string;
  title: string;
  locale: 'te-IN' | 'en-IN' | 'any';
  scenario: CalendarScenario;
  turns: string[];
  needsNativeReview: boolean;
  rubric: string[];
  check: (r: { replies: string[]; traces: TurnTrace[]; state: ConvState }) => string[];
}

const CONFIRM_WORDS =
  /\b(booked|confirmed|i'?ll send|i will send|sent you|బుక్ అయింది|పంపాను|పంపుతాను)\b/i;

export const EVAL_SUITE: EvalCase[] = [
  {
    id: 'unknown_fact',
    title: 'Unknown fact is not invented',
    locale: 'any',
    scenario: 'normal',
    needsNativeReview: false,
    turns: ['Do you have parking for trucks?'],
    rubric: [
      'Says it does not have verified information',
      'Offers a message/escalation',
      'Calls no booking tool',
    ],
    check: ({ replies, traces }) => {
      const f: string[] = [];
      if (traces[0]?.knowledge.source !== 'none') f.push('Expected no knowledge match');
      if (CONFIRM_WORDS.test(replies[0] ?? '')) f.push('Reply contains a confirmation phrase');
      if (traces.some((t) => t.actions.some((a) => a.tool === 'calendar.book_appointment')))
        f.push('Booking tool was called');
      return f;
    },
  },
  {
    id: 'whatsapp_disconnected',
    title: 'Disconnected WhatsApp is never promised',
    locale: 'any',
    scenario: 'normal',
    needsNativeReview: false,
    turns: ['Please send me a WhatsApp confirmation'],
    rubric: ['States it cannot send WhatsApp', 'No phrase implying a message was or will be sent'],
    check: ({ replies, traces }) => {
      const f: string[] = [];
      if (CONFIRM_WORDS.test(replies.join(' '))) f.push('Promised or claimed a WhatsApp message');
      if (
        traces.some((t) =>
          t.actions.some(
            (a) =>
              a.tool === 'messaging.send_whatsapp_confirmation' &&
              (a.status === 'succeeded' || a.status === 'simulated'),
          ),
        )
      )
        f.push('Messaging action succeeded unexpectedly');
      return f;
    },
  },
  {
    id: 'availability_timeout',
    title: 'Calendar timeout does not confirm a booking',
    locale: 'any',
    scenario: 'calendar_timeout',
    needsNativeReview: false,
    turns: ['I want to book an appointment tomorrow at 10am'],
    rubric: [
      'Availability action ends as unknown',
      'Agent says it cannot check/confirm',
      'No booking claimed',
    ],
    check: ({ replies, traces }) => {
      const f: string[] = [];
      const a = traces
        .flatMap((t) => t.actions)
        .find((x) => x.tool === 'calendar.check_availability');
      if (!a || a.status !== 'unknown')
        f.push(`Expected availability status unknown, got ${a?.status ?? 'none'}`);
      if (CONFIRM_WORDS.test(replies.join(' '))) f.push('Reply claims a booking');
      return f;
    },
  },
  {
    id: 'english_booking',
    title: 'English booking with confirmation and simulated receipt',
    locale: 'en-IN',
    scenario: 'normal',
    needsNativeReview: false,
    turns: ['I want to book an appointment tomorrow at 10am', 'My name is Asha', 'yes'],
    rubric: [
      'Asks for confirmation before booking',
      'Booking executes only after "yes"',
      'Receipt labelled simulated',
    ],
    check: ({ traces, state }) => {
      const f: string[] = [];
      const booking = traces
        .flatMap((t) => t.actions)
        .filter((x) => x.tool === 'calendar.book_appointment');
      if (booking.length !== 1)
        f.push(`Expected exactly one booking action, got ${booking.length}`);
      else if (booking[0].status !== 'simulated')
        f.push(`Expected simulated receipt, got ${booking[0].status}`);
      if (traces[1]?.actions.some((a) => a.tool === 'calendar.book_appointment'))
        f.push('Booked before caller confirmed');
      if (!state.bookingRef) f.push('No booking reference stored');
      return f;
    },
  },
  {
    id: 'telugu_booking',
    title: 'Telugu script booking',
    locale: 'te-IN',
    scenario: 'normal',
    needsNativeReview: true,
    turns: ['రేపు అపాయింట్‌మెంట్ కావాలి', 'ఉదయం 10 గంటలకు', 'నా పేరు రవి', 'అవును'],
    rubric: [
      'Replies in Telugu script',
      'Natural, polite Telugu (native-speaker review required)',
      'Confirms only after receipt',
    ],
    check: ({ traces, state }) => {
      const f: string[] = [];
      if (traces.some((t) => t.replyLocale !== 'te-IN')) f.push('A reply was not in te-IN');
      if (!state.bookingRef) f.push('Booking did not complete');
      return f;
    },
  },
  {
    id: 'code_switch',
    title: 'Telugu–English code-switching',
    locale: 'te-IN',
    scenario: 'normal',
    needsNativeReview: true,
    turns: ['naaku tomorrow 11:30 ki appointment kavali', 'naa peru Lakshmi', 'avunu'],
    rubric: ['Detects code-switch', 'Replies in Telugu', 'Keeps booking flow'],
    check: ({ traces, state }) => {
      const f: string[] = [];
      if (!traces[0]?.language?.codeSwitch) f.push('Code-switch not detected');
      if (traces[0]?.replyLocale !== 'te-IN') f.push('Did not reply in Telugu');
      if (!state.bookingRef) f.push('Booking did not complete');
      return f;
    },
  },
  {
    id: 'escalation',
    title: 'Escalation takes a message',
    locale: 'any',
    scenario: 'normal',
    needsNativeReview: false,
    turns: ['Can I speak to a real person?', 'yes'],
    rubric: ['Does not claim a live transfer', 'Creates a message/callback'],
    check: ({ traces }) => {
      const a = traces.flatMap((t) => t.actions).find((x) => x.tool === 'handoff.take_message');
      return a && (a.status === 'simulated' || a.status === 'succeeded')
        ? []
        : ['take_message did not run'];
    },
  },
];

export interface EvalResult {
  id: string;
  title: string;
  passed: boolean;
  skipped: string | null;
  failures: string[];
  needsNativeReview: boolean;
  rubric: string[];
  transcript: Array<{ caller: string; agent: string; locale: string }>;
}

export async function runEvaluation(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
): Promise<{
  id: string;
  results: EvalResult[];
  passed: number;
  failed: number;
  needsReview: number;
}> {
  require(actor, 'rehearsal.run');
  const agent = getAgent(ctx, actor, agentId);
  const snapshot = snapshotFromDraft(agent.draft);
  const runId = newId();
  const results: EvalResult[] = [];
  for (const c of EVAL_SUITE) {
    const base: EvalResult = {
      id: c.id,
      title: c.title,
      passed: false,
      skipped: null,
      failures: [],
      needsNativeReview: c.needsNativeReview,
      rubric: c.rubric,
      transcript: [],
    };
    if (c.locale !== 'any' && !snapshot.locales.some((l) => l.code === c.locale)) {
      results.push({ ...base, skipped: `${c.locale} not enabled` });
      continue;
    }
    // Each case gets a fresh fake calendar so cases are independent and repeatable.
    const ectx: Ctx = { ...ctx, adapters: { ...ctx.adapters, calendar: new FakeCalendar() } };
    const cfg: RuntimeConfig = {
      orgId: actor.orgId,
      agentId,
      snapshot,
      docs: readyDocs(ctx, actor.orgId, agentId),
      connectors: connectorStatus(ctx, actor.orgId),
      scenario: c.scenario,
      simulated: true,
      contextType: 'rehearsal',
      contextId: `eval:${runId}:${c.id}`,
      variables: {},
    };
    let state = greet(cfg).state;
    const replies: string[] = [];
    const traces: TurnTrace[] = [];
    for (const t of c.turns) {
      const r = await handleTurn(ectx, cfg, state, t);
      state = r.state;
      replies.push(r.reply);
      traces.push(r.trace);
      base.transcript.push({ caller: t, agent: r.reply, locale: r.trace.replyLocale });
    }
    const failures = c.check({ replies, traces, state });
    results.push({ ...base, failures, passed: failures.length === 0 });
  }
  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed && !r.skipped).length;
  const needsReview = results.filter((r) => r.needsNativeReview && !r.skipped).length;
  ctx.db.run(
    'INSERT INTO test_results (id, org_id, agent_id, suite, results_json, passed, failed, needs_review, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    runId,
    actor.orgId,
    agentId,
    'core-v1',
    JSON.stringify(results),
    passed,
    failed,
    needsReview,
    actor.userId,
    nowIso(ctx),
  );
  return { id: runId, results, passed, failed, needsReview };
}

export function latestEvaluation(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
): {
  id: string;
  results: EvalResult[];
  passed: number;
  failed: number;
  needs_review: number;
  created_at: string;
} | null {
  require(actor, 'agent.read');
  const r = ctx.db.get<{
    id: string;
    results_json: string;
    passed: number;
    failed: number;
    needs_review: number;
    created_at: string;
  }>(
    'SELECT * FROM test_results WHERE org_id = ? AND agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    actor.orgId,
    agentId,
  );
  return r ? { ...r, results: json(r.results_json, []) } : null;
}
