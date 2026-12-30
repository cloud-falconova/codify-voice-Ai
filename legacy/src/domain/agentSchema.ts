import { arrayOf, bool, int, obj, oneOf, parse, str } from '../lib/validate.ts';

export const SUPPORTED_LOCALES = ['te-IN', 'en-IN'] as const;
/** Planned locales: accepted in drafts but flagged as not evaluated. */
export const PLANNED_LOCALES = ['hi-IN', 'ta-IN', 'kn-IN'] as const;
export const ALL_LOCALES = [...SUPPORTED_LOCALES, ...PLANNED_LOCALES] as const;
export type LocaleCode = (typeof ALL_LOCALES)[number];

export const LOCALE_LABELS: Record<LocaleCode, string> = {
  'te-IN': 'Telugu',
  'en-IN': 'English (India)',
  'hi-IN': 'Hindi (planned)',
  'ta-IN': 'Tamil (planned)',
  'kn-IN': 'Kannada (planned)',
};

export const TOOL_KEYS = [
  'calendar.check_availability',
  'calendar.book_appointment',
  'messaging.send_whatsapp_confirmation',
  'handoff.take_message',
] as const;
export type ToolKey = (typeof TOOL_KEYS)[number];

export const PURPOSES = ['inbound_receptionist', 'instant_lead', 'campaign'] as const;
export type Purpose = (typeof PURPOSES)[number];

export interface Fact {
  id: string;
  topic: string;
  question: string;
  answer: string;
  status: 'draft' | 'approved';
}

export interface Rule {
  id: string;
  text: string;
  status: 'draft' | 'approved';
}

export interface Variable {
  name: string;
  type: 'string' | 'number' | 'date' | 'phone';
  required: boolean;
  source: 'business' | 'caller' | 'lead';
  defaultValue: string;
  sensitivity: 'normal' | 'sensitive';
}

export interface OutcomeField {
  key: string;
  type: 'string' | 'boolean' | 'enum' | 'datetime';
  description: string;
  required: boolean;
  options: string[];
  sensitivity: 'normal' | 'sensitive';
}

export interface ToolBinding {
  key: ToolKey;
  required: boolean;
  confirmation: 'caller_confirm' | 'none';
}

export interface AgentDraft {
  identity: {
    displayName: string;
    businessName: string;
    persona: string;
    tone: 'warm' | 'formal' | 'concise';
  };
  modes: { inbound: boolean; instant: boolean };
  locales: Array<{ code: LocaleCode; greeting: string }>;
  defaultLocale: LocaleCode;
  instructions: string;
  facts: Fact[];
  rules: Rule[];
  variables: Variable[];
  outcomes: OutcomeField[];
  tools: ToolBinding[];
  escalation: { mode: 'take_message' | 'human_transfer' | 'none'; target: string };
  voice: { profileId: string; model: 'deterministic-test' };
  settings: {
    timezone: string;
    maxDurationSec: number;
    silenceTimeoutSec: number;
    recording: 'off' | 'with_notice';
    disclosure: string;
  };
}

const NAME = /^[a-z][a-z0-9_]{0,39}$/;

export const draftValidator = obj({
  identity: obj({
    displayName: str({ max: 60, optional: true }),
    businessName: str({ max: 80, optional: true }),
    persona: str({ max: 400, optional: true }),
    tone: oneOf(['warm', 'formal', 'concise'] as const),
  }),
  modes: obj({ inbound: bool(), instant: bool() }),
  locales: arrayOf(obj({ code: oneOf(ALL_LOCALES), greeting: str({ max: 400, optional: true }) }), {
    max: 5,
  }),
  defaultLocale: oneOf(ALL_LOCALES),
  instructions: str({ max: 6000, optional: true }),
  facts: arrayOf(
    obj({
      id: str({ max: 40 }),
      topic: str({ max: 60, optional: true }),
      question: str({ max: 300, optional: true }),
      answer: str({ max: 1000, optional: true }),
      status: oneOf(['draft', 'approved'] as const),
    }),
    { max: 200 },
  ),
  rules: arrayOf(
    obj({
      id: str({ max: 40 }),
      text: str({ max: 500, optional: true }),
      status: oneOf(['draft', 'approved'] as const),
    }),
    { max: 100 },
  ),
  variables: arrayOf(
    obj({
      name: str({ max: 40, pattern: NAME }),
      type: oneOf(['string', 'number', 'date', 'phone'] as const),
      required: bool(),
      source: oneOf(['business', 'caller', 'lead'] as const),
      defaultValue: str({ max: 200, optional: true }),
      sensitivity: oneOf(['normal', 'sensitive'] as const),
    }),
    { max: 50 },
  ),
  outcomes: arrayOf(
    obj({
      key: str({ max: 40, pattern: NAME }),
      type: oneOf(['string', 'boolean', 'enum', 'datetime'] as const),
      description: str({ max: 300, optional: true }),
      required: bool(),
      options: arrayOf(str({ max: 40 }), { max: 20 }),
      sensitivity: oneOf(['normal', 'sensitive'] as const),
    }),
    { max: 40 },
  ),
  tools: arrayOf(
    obj({
      key: oneOf(TOOL_KEYS),
      required: bool(),
      confirmation: oneOf(['caller_confirm', 'none'] as const),
    }),
    { max: 10 },
  ),
  escalation: obj({
    mode: oneOf(['take_message', 'human_transfer', 'none'] as const),
    target: str({ max: 80, optional: true }),
  }),
  voice: obj({ profileId: str({ max: 40 }), model: oneOf(['deterministic-test'] as const) }),
  settings: obj({
    timezone: str({ max: 64 }),
    maxDurationSec: int({ min: 30, max: 1800 }),
    silenceTimeoutSec: int({ min: 3, max: 60 }),
    recording: oneOf(['off', 'with_notice'] as const),
    disclosure: str({ max: 300, optional: true }),
  }),
});

/** Normalize parsed input: fill optional strings with '' so the draft shape is total. */
export function parseDraft(input: unknown): AgentDraft {
  const d = parse(draftValidator, input) as unknown as AgentDraft;
  const s = (v: string | undefined) => v ?? '';
  d.identity.displayName = s(d.identity.displayName);
  d.identity.businessName = s(d.identity.businessName);
  d.identity.persona = s(d.identity.persona);
  d.locales = d.locales.map((l) => ({ code: l.code, greeting: s(l.greeting) }));
  d.instructions = s(d.instructions);
  d.facts = d.facts.map((f) => ({
    ...f,
    topic: s(f.topic),
    question: s(f.question),
    answer: s(f.answer),
  }));
  d.rules = d.rules.map((r) => ({ ...r, text: s(r.text) }));
  d.variables = d.variables.map((v) => ({ ...v, defaultValue: s(v.defaultValue) }));
  d.outcomes = d.outcomes.map((o) => ({ ...o, description: s(o.description) }));
  d.escalation.target = s(d.escalation.target);
  d.settings.disclosure = s(d.settings.disclosure);
  return d;
}

/** Original synthetic starter for an appointment receptionist (sample business only). */
export function defaultDraft(
  purpose: Purpose,
  opts: { businessName: string; timezone: string; locales: LocaleCode[] },
): AgentDraft {
  const locales = opts.locales.length ? opts.locales : (['te-IN', 'en-IN'] as LocaleCode[]);
  const greetings: Record<string, string> = {
    'te-IN': 'నమస్కారం! {{business_name}} కి స్వాగతం. నేను మీకు ఎలా సహాయం చేయగలను?',
    'en-IN': 'Hello, thank you for calling {{business_name}}. How can I help you today?',
  };
  return {
    identity: {
      displayName: 'Reception assistant',
      businessName: opts.businessName,
      persona: 'A calm, helpful front-desk assistant who keeps answers short.',
      tone: 'warm',
    },
    modes: { inbound: purpose === 'inbound_receptionist', instant: purpose === 'instant_lead' },
    locales: locales.map((code) => ({ code, greeting: greetings[code] ?? '' })),
    defaultLocale: locales.includes('en-IN') ? 'en-IN' : locales[0],
    instructions:
      'Help callers book, check or understand appointments. Use only approved business facts. ' +
      'If you do not know an answer, say so and offer to take a message. Confirm the slot with the caller before booking.',
    facts: [],
    rules: [],
    variables: [
      {
        name: 'business_name',
        type: 'string',
        required: true,
        source: 'business',
        defaultValue: opts.businessName,
        sensitivity: 'normal',
      },
    ],
    outcomes: [
      {
        key: 'appointment_booked',
        type: 'boolean',
        description: 'True only when a booking receipt was received.',
        required: true,
        options: [],
        sensitivity: 'normal',
      },
      {
        key: 'appointment_time',
        type: 'datetime',
        description: 'Booked slot (business time zone).',
        required: false,
        options: [],
        sensitivity: 'normal',
      },
      {
        key: 'caller_name',
        type: 'string',
        description: 'Name the caller gave.',
        required: false,
        options: [],
        sensitivity: 'sensitive',
      },
      {
        key: 'callback_requested',
        type: 'boolean',
        description: 'Caller asked for a human callback.',
        required: false,
        options: [],
        sensitivity: 'normal',
      },
    ],
    tools: [
      { key: 'calendar.check_availability', required: true, confirmation: 'none' },
      { key: 'calendar.book_appointment', required: true, confirmation: 'caller_confirm' },
      { key: 'handoff.take_message', required: false, confirmation: 'none' },
    ],
    escalation: { mode: 'take_message', target: '' },
    voice: {
      profileId: locales[0] === 'te-IN' ? 'sim-te-f1' : 'sim-en-f1',
      model: 'deterministic-test',
    },
    settings: {
      timezone: opts.timezone,
      maxDurationSec: 300,
      silenceTimeoutSec: 8,
      recording: 'off',
      disclosure: 'This is an automated assistant. You can ask for a person at any time.',
    },
  };
}
