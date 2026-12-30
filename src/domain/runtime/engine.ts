import type { CalendarScenario, Slot } from '../../adapters/calendar.ts';
import type { AgentDraft, ToolKey } from '../agentSchema.ts';
import type { Ctx } from '../context.ts';
import { matchFact, searchChunks } from '../knowledge.ts';
import type { ConnectorStatus } from '../publishValidation.ts';
import { detectLanguage, requestedLanguage, type LanguageResult } from './language.ts';
import {
  bareName,
  classify,
  extractDate,
  extractName,
  extractTime,
  formatDate,
  formatTime,
  listJoin,
  say,
  type Intent,
  type Loc,
} from './testModel.ts';
import { executeTool, type ToolResult, type ToolStatus } from './tools.ts';

export interface RuntimeConfig {
  orgId: string;
  agentId: string;
  snapshot: AgentDraft;
  /** Knowledge documents (id+revision) visible to this version. */
  docs: Array<{ id: string; revision: number }>;
  connectors: ConnectorStatus;
  scenario: CalendarScenario;
  simulated: boolean;
  contextType: 'call' | 'rehearsal';
  contextId: string;
  variables: Record<string, string>;
  /** Set only when the workspace enabled caller memory and this caller has prior calls. */
  returningCaller?: { name: string | null; calls: number } | null;
}

export interface ConvState {
  locale: Loc;
  turn: number;
  silenceCount: number;
  awaiting: 'none' | 'day' | 'time' | 'name' | 'confirm_booking' | 'confirm_message';
  booking: { date?: string; time?: string; name?: string; service: string };
  offered: Slot[];
  bookingRef: string | null;
  outcome: Record<string, unknown>;
  unanswered: string[];
  ended: boolean;
  endReason: string | null;
  lastAgentText: string;
}

export interface TurnTrace {
  mode: 'simulated';
  language: LanguageResult | null;
  replyLocale: Loc;
  intent: Intent | 'greeting';
  knowledge: { source: 'fact' | 'document' | 'none'; id: string | null };
  actions: Array<{
    tool: ToolKey;
    status: ToolStatus;
    reason: string | null;
    simulated: boolean;
    executionId: string;
    reused: boolean;
  }>;
  interrupted: boolean;
  latencyMs: number;
  outcome: Record<string, unknown>;
  ended: boolean;
  endReason: string | null;
  note: string;
}

export interface TurnResult {
  reply: string;
  state: ConvState;
  trace: TurnTrace;
}

const MAX_TURNS = 24;

function locOf(code: string): Loc | null {
  return code === 'te-IN' || code === 'en-IN' ? code : null;
}

function interpolate(text: string, cfg: RuntimeConfig): string {
  const vars: Record<string, string> = {};
  for (const v of cfg.snapshot.variables) vars[v.name] = v.defaultValue;
  Object.assign(vars, cfg.variables);
  vars.business_name ??= cfg.snapshot.identity.businessName;
  return text.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/g, (_, k: string) => vars[k] ?? '');
}

function fallbackLocale(cfg: RuntimeConfig): Loc {
  return (
    locOf(cfg.snapshot.defaultLocale) ??
    (cfg.snapshot.locales.map((l) => locOf(l.code)).find(Boolean) as Loc | undefined) ??
    'en-IN'
  );
}

function enabled(cfg: RuntimeConfig, loc: Loc): boolean {
  return cfg.snapshot.locales.some((l) => l.code === loc);
}

function toolUsable(cfg: RuntimeConfig, key: ToolKey): boolean {
  const b = cfg.snapshot.tools.find((t) => t.key === key);
  if (!b) return false;
  if (key.startsWith('calendar.')) return cfg.connectors.calendar === 'verified';
  if (key.startsWith('messaging.')) return cfg.connectors.messaging === 'verified';
  return true;
}

function setOutcome(cfg: RuntimeConfig, state: ConvState, key: string, value: unknown): void {
  if (cfg.snapshot.outcomes.some((o) => o.key === key)) state.outcome[key] = value;
}

export function initialState(cfg: RuntimeConfig): ConvState {
  return {
    locale: fallbackLocale(cfg),
    turn: 0,
    silenceCount: 0,
    awaiting: 'none',
    booking: { service: 'Appointment' },
    offered: [],
    bookingRef: null,
    outcome: {},
    unanswered: [],
    ended: false,
    endReason: null,
    lastAgentText: '',
  };
}

/** Opening turn: disclosure + per-locale greeting with variables resolved. */
export function greet(cfg: RuntimeConfig): TurnResult {
  const state = initialState(cfg);
  const started = performance.now();
  const loc = state.locale;
  const g = cfg.snapshot.locales.find((l) => l.code === loc)?.greeting ?? '';
  const welcome = cfg.returningCaller
    ? say('welcomeBack', loc, {
        name: cfg.returningCaller.name ? `, ${cfg.returningCaller.name}` : '',
      })
    : '';
  const reply = [cfg.snapshot.settings.disclosure, welcome, interpolate(g, cfg)]
    .filter((s) => s.trim())
    .join(' ');
  state.lastAgentText = reply;
  return {
    reply,
    state,
    trace: baseTrace(state, 'greeting', null, started, 'Greeting from the selected version.'),
  };
}

function baseTrace(
  state: ConvState,
  intent: TurnTrace['intent'],
  language: LanguageResult | null,
  started: number,
  note: string,
): TurnTrace {
  return {
    mode: 'simulated',
    language,
    replyLocale: state.locale,
    intent,
    knowledge: { source: 'none', id: null },
    actions: [],
    interrupted: false,
    latencyMs: Math.round(performance.now() - started),
    outcome: { ...state.outcome },
    ended: state.ended,
    endReason: state.endReason,
    note,
  };
}

/**
 * Process one caller turn. Pure orchestration over the deterministic test model and the
 * policy-checked tool executor. Success is only spoken after a receipt is received.
 */
export async function handleTurn(
  ctx: Ctx,
  cfg: RuntimeConfig,
  prev: ConvState,
  textRaw: string,
  opts: { interrupted?: boolean } = {},
): Promise<TurnResult> {
  const started = performance.now();
  const state: ConvState = structuredClone(prev);
  const text = String(textRaw ?? '').slice(0, 1000);
  state.turn += 1;
  const actions: TurnTrace['actions'] = [];
  const knowledge: TurnTrace['knowledge'] = { source: 'none', id: null };
  let note = '';

  if (state.ended) {
    return {
      reply: '',
      state,
      trace: { ...baseTrace(state, 'silence', null, started, 'Conversation already ended.') },
    };
  }

  // Language: explicit request > detection (sticky). Only enabled locales are used.
  const lang = text.trim() ? detectLanguage(text) : null;
  const req = requestedLanguage(text);
  const want: Loc | null =
    req === 'te'
      ? 'te-IN'
      : req === 'en'
        ? 'en-IN'
        : lang?.detected === 'te'
          ? 'te-IN'
          : lang?.detected === 'en' && !lang.codeSwitch
            ? 'en-IN'
            : null;
  if (want && enabled(cfg, want)) state.locale = want;
  else if (want && !enabled(cfg, want))
    note = `Caller used ${want}, which is not enabled; replying in ${state.locale}.`;
  const L = state.locale;

  const run = async (
    tool: ToolKey,
    args: Record<string, unknown>,
    key: string,
  ): Promise<ToolResult> => {
    const r = await executeTool(
      ctx,
      {
        orgId: cfg.orgId,
        contextType: cfg.contextType,
        contextId: cfg.contextId,
        snapshot: cfg.snapshot,
        connectors: cfg.connectors,
        simulated: cfg.simulated,
        scenario: cfg.scenario,
      },
      tool,
      args,
      key,
    );
    actions.push({
      tool,
      status: r.status,
      reason: r.reason,
      simulated: r.simulated,
      executionId: r.executionId,
      reused: r.reused,
    });
    return r;
  };
  const ok = (r: ToolResult) => r.status === 'succeeded' || r.status === 'simulated';
  const canMessage =
    toolUsable(cfg, 'handoff.take_message') && cfg.snapshot.escalation.mode !== 'none';

  let intent = classify(text);
  if (state.awaiting === 'name' && intent === 'question') {
    const n = bareName(text);
    if (n) intent = 'give_name';
  }
  const replyParts: string[] = [];
  const reply = (s: string) => replyParts.push(s);

  if (opts.interrupted)
    note = (note ? note + ' ' : '') + 'Caller interrupted the previous reply; playback stopped.';

  if (state.turn > MAX_TURNS) {
    reply(say('maxDuration', L));
    state.ended = true;
    state.endReason = 'max_turns';
  } else if (intent === 'silence') {
    state.silenceCount += 1;
    if (state.silenceCount >= 2) {
      reply(say('silenceEnd', L));
      state.ended = true;
      state.endReason = 'silence_timeout';
    } else reply(say('silence', L));
  } else {
    state.silenceCount = 0;
    const name = extractName(text) ?? (state.awaiting === 'name' ? bareName(text) : null);
    if (name) {
      state.booking.name = name;
      setOutcome(cfg, state, 'caller_name', name);
    }
    const date = extractDate(text, ctx.clock.now(), cfg.snapshot.settings.timezone);
    const time = extractTime(text);
    if (date) state.booking.date = date;
    if (time && (state.awaiting !== 'none' || intent === 'book' || intent === 'availability'))
      state.booking.time = time;

    if (intent === 'opt_out') {
      setOutcome(cfg, state, 'opted_out', true);
      state.outcome.__opted_out = true;
      reply(say('optOut', L));
      state.ended = true;
      state.endReason = 'caller_opt_out';
    } else if (intent === 'bye') {
      reply(say('bye', L));
      state.ended = true;
      state.endReason = 'completed';
    } else if (intent === 'whatsapp') {
      if (toolUsable(cfg, 'messaging.send_whatsapp_confirmation') && state.bookingRef) {
        const r = await run(
          'messaging.send_whatsapp_confirmation',
          { ref: state.bookingRef },
          `${cfg.contextId}:wa:${state.bookingRef}`,
        );
        reply(ok(r) ? 'Sent.' : say('whatsappUnavailable', L));
      } else {
        reply(say('whatsappUnavailable', L));
        note = (note + ' WhatsApp not connected: refused to promise a message.').trim();
      }
      if (state.bookingRef) reply(say('noteReference', L, { ref: state.bookingRef }).trim());
    } else if (intent === 'human') {
      if (canMessage) {
        reply(say('humanOffer', L));
        state.awaiting = 'confirm_message';
      } else reply(say('unknownNoMessage', L));
    } else if (intent === 'deny') {
      if (state.awaiting === 'confirm_booking') reply(say('notBooked', L));
      else reply(say('anythingElse', L));
      state.awaiting = 'none';
    } else if (intent === 'confirm' && state.awaiting === 'confirm_message') {
      const r = await run(
        'handoff.take_message',
        { reason: state.unanswered.at(-1) ?? 'callback requested' },
        `${cfg.contextId}:msg:${state.turn}`,
      );
      if (ok(r)) {
        setOutcome(cfg, state, 'callback_requested', true);
        state.outcome.__callback = true;
        reply(say('messageTaken', L));
      } else reply(say('messageFailed', L));
      state.awaiting = 'none';
    } else if (intent === 'confirm' && state.awaiting === 'confirm_booking') {
      const b = state.booking;
      const key = `${cfg.contextId}:book:${b.date}:${b.time}`;
      const r = await run(
        'calendar.book_appointment',
        {
          slot: { date: b.date, time: b.time },
          name: b.name,
          service: b.service,
          callerConfirmed: true,
          offered: state.offered,
        },
        key,
      );
      state.awaiting = 'none';
      if (ok(r)) {
        const ref = (r.receipt as { bookingId?: string } | null)?.bookingId ?? 'n/a';
        state.bookingRef = ref;
        setOutcome(cfg, state, 'appointment_booked', true);
        setOutcome(cfg, state, 'appointment_time', `${b.date}T${b.time}`);
        state.outcome.__booking_ref = ref;
        reply(
          say('booked', L, { date: formatDate(b.date!, L), time: formatTime(b.time!, L), ref }),
        );
      } else if (r.status === 'unknown') {
        setOutcome(cfg, state, 'appointment_booked', false);
        setOutcome(cfg, state, 'callback_requested', true);
        state.outcome.__callback = true;
        reply(say('bookUnknown', L));
      } else if (r.status === 'denied') {
        setOutcome(cfg, state, 'appointment_booked', false);
        reply(say('bookDenied', L, { reason: r.reason ?? 'not allowed' }));
      } else {
        setOutcome(cfg, state, 'appointment_booked', false);
        reply(say('bookFailed', L));
        if (canMessage) state.awaiting = 'confirm_message';
      }
    } else if (
      intent === 'book' ||
      intent === 'availability' ||
      (state.awaiting !== 'none' && (date || time || name))
    ) {
      await bookingFlow();
    } else if (intent === 'confirm' || intent === 'give_name') {
      reply(say('anythingElse', L));
    } else {
      // Question: approved facts first, then indexed documents; never invent.
      const fact = matchFact(
        cfg.snapshot.facts.filter((f) => f.status === 'approved'),
        text,
      );
      const doc = fact ? null : searchChunks(ctx, cfg.orgId, cfg.docs, text);
      if (fact) {
        knowledge.source = 'fact';
        knowledge.id = fact.fact.id;
        reply(interpolate(fact.fact.answer, cfg));
      } else if (doc) {
        knowledge.source = 'document';
        knowledge.id = doc.documentId;
        reply(doc.text.length > 300 ? doc.text.slice(0, 297) + '…' : doc.text);
      } else {
        state.unanswered.push(text.slice(0, 200));
        setOutcome(cfg, state, 'unanswered_question', text.slice(0, 200));
        if (canMessage) {
          reply(say('unknown', L));
          state.awaiting = 'confirm_message';
        } else reply(say('unknownNoMessage', L));
        note = (note + ' No approved fact matched; answered "unknown" instead of guessing.').trim();
      }
    }
  }

  async function bookingFlow(): Promise<void> {
    if (
      !toolUsable(cfg, 'calendar.book_appointment') ||
      !toolUsable(cfg, 'calendar.check_availability')
    ) {
      reply(say('bookingUnavailable', L));
      if (canMessage) state.awaiting = 'confirm_message';
      note = (
        note + ' Booking action unavailable: offered a message instead of promising a booking.'
      ).trim();
      return;
    }
    const b = state.booking;
    if (!b.date) {
      reply(say('askDay', L));
      state.awaiting = 'day';
      return;
    }
    const avail = await run(
      'calendar.check_availability',
      { date: b.date },
      `${cfg.contextId}:avail:${b.date}:${state.turn}`,
    );
    if (!ok(avail)) {
      reply(say('availabilityFailed', L));
      state.awaiting = canMessage ? 'confirm_message' : 'none';
      state.offered = [];
      return;
    }
    const slots = ((avail.receipt as { slots?: Slot[] })?.slots ?? []) as Slot[];
    state.offered = slots;
    const list = listJoin(
      slots.map((s) => formatTime(s.time, L)),
      L,
    );
    if (slots.length === 0) {
      reply(say('noSlots', L, { date: formatDate(b.date, L) }));
      b.date = undefined;
      state.awaiting = 'day';
      return;
    }
    if (!b.time) {
      reply(say('offerSlots', L, { date: formatDate(b.date, L), list }));
      state.awaiting = 'time';
      return;
    }
    if (!slots.some((s) => s.time === b.time)) {
      reply(
        say('slotTaken', L, { time: formatTime(b.time, L), date: formatDate(b.date, L), list }),
      );
      b.time = undefined;
      state.awaiting = 'time';
      return;
    }
    if (!b.name) {
      reply(say('askName', L));
      state.awaiting = 'name';
      return;
    }
    reply(
      say('confirmBooking', L, {
        date: formatDate(b.date, L),
        time: formatTime(b.time, L),
        name: b.name,
      }),
    );
    state.awaiting = 'confirm_booking';
  }

  if (opts.interrupted && replyParts.length === 0) reply(say('interrupted', L));
  const finalReply = replyParts.join(' ');
  state.lastAgentText = finalReply;
  const trace = baseTrace(
    state,
    intent,
    lang,
    started,
    note || 'Deterministic test model; no ASR/TTS/LLM provider involved.',
  );
  trace.knowledge = knowledge;
  trace.actions = actions;
  trace.interrupted = !!opts.interrupted;
  return { reply: finalReply, state, trace };
}
