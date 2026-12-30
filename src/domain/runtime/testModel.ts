/**
 * Deterministic "test LLM": keyword intent + entity extraction and original reply templates.
 * It exists so the whole product can be exercised and tested without an external model.
 * It is NOT a language model and must be replaced (behind the same interface) for production.
 */
export type Intent =
  | 'opt_out'
  | 'human'
  | 'whatsapp'
  | 'confirm'
  | 'deny'
  | 'book'
  | 'availability'
  | 'bye'
  | 'give_name'
  | 'silence'
  | 'question';

const has = (t: string, patterns: RegExp[]) => patterns.some((p) => p.test(t));

export function classify(textRaw: string): Intent {
  const t = textRaw.toLowerCase().trim();
  if (!t) return 'silence';
  if (
    has(t, [
      /\b(do ?n[o']?t|stop|never)\s+call/,
      /call\s+cheya(k|kk)andi/,
      /కాల్ చేయకండి/,
      /\bunsubscribe\b/,
    ])
  )
    return 'opt_out';
  if (
    has(t, [
      /\b(human|real person|a person|manager|staff|someone|receptionist)\b/,
      /\bmanishi/,
      /మనిషి/,
      /\bspeak to\b/,
    ])
  )
    return 'human';
  if (has(t, [/whats\s?app/, /వాట్సాప్/])) return 'whatsapp';
  const bookWords = [/\b(book|booking|appointment|schedule|reserve)\b/, /అపాయింట్/, /బుక్/];
  if (t.split(/\s+/).length > 4 && has(t, bookWords)) return 'book';
  if (
    has(t, [
      /^(yes|yeah|yep|confirm|ok|okay|sure|correct|please do|go ahead)\b/,
      /^(avunu|sare|ok andi)\b/,
      /^(అవును|సరే|ఓకే)/,
    ])
  )
    return 'confirm';
  if (has(t, [/^(no|nope|don'?t|not now)\b/, /^(vaddu|kaadu|ledu)\b/, /^(వద్దు|కాదు|లేదు)/]))
    return 'deny';
  if (has(t, [/\b(my name is|i am|i'm|this is)\s+\p{L}/u, /\bnaa peru\b/, /నా పేరు/]))
    return 'give_name';
  if (
    has(t, [
      /\b(bye|goodbye|that'?s all|nothing else)\b/,
      /^(thanks|thank you)\W*$/,
      /dhanyavadalu/,
      /ధన్యవాదాలు/,
    ])
  )
    return 'bye';
  if (has(t, [/\b(book|booking|appointment|schedule|reserve)\b/, /అపాయింట్/, /బుక్/])) return 'book';
  // "available" alone is not enough ("is parking available?"); it must refer to time/slots.
  if (
    has(t, [/\b(free slots?|open slots?|slots?|availability)\b/, /ఖాళీ/]) ||
    (/\bavailable\b/.test(t) &&
      /\b(today|tomorrow|time|slot|appointment|morning|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(
        t,
      ))
  )
    return 'availability';
  return 'question';
}

export function extractName(textRaw: string): string | null {
  const m =
    /\b(?:my name is|i am|i'm|this is|naa peru)\s+([\p{L}][\p{L}\p{M}.'-]{1,30}(?:\s+[\p{L}][\p{L}\p{M}.'-]{1,30})?)/iu.exec(
      textRaw,
    ) ?? /నా పేరు\s+([\p{L}\p{M}]{2,30})/u.exec(textRaw);
  if (!m) return null;
  const name = m[1].replace(/\s+(andi|garu|here|speaking)$/i, '').trim();
  return name.length >= 2 ? name.slice(0, 40) : null;
}

/** Accept a bare name reply when the agent just asked for it. */
export function bareName(textRaw: string): string | null {
  const t = textRaw.trim().replace(/[.!]+$/, '');
  if (
    /^[\p{L}\p{M}][\p{L}\p{M}.'-]{1,30}(\s+[\p{L}\p{M}][\p{L}\p{M}.'-]{1,30})?$/u.test(t) &&
    !/\d/.test(t)
  ) {
    const lower = t.toLowerCase();
    if (
      ['yes', 'no', 'ok', 'okay', 'sure', 'avunu', 'sare', 'vaddu', 'hello', 'hi'].includes(lower)
    )
      return null;
    return t.slice(0, 40);
  }
  return null;
}

export function extractTime(textRaw: string): string | null {
  const t = textRaw.toLowerCase();
  const m = /\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/.exec(t);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  if (h > 23 || min > 59) return null;
  const pmHint = /(pm|p\.m\.|evening|afternoon|sayantram|madhyahnam|సాయంత్రం|మధ్యాహ్నం)/.test(t);
  const amHint = /(am|a\.m\.|morning|udayam|ఉదయం)/.test(t);
  if (m[3]?.startsWith('p') || (!m[3] && pmHint)) {
    if (h < 12) h += 12;
  } else if (m[3]?.startsWith('a') || amHint) {
    if (h === 12) h = 0;
  } else if (h >= 1 && h <= 7) {
    h += 12; // "at 3" during business hours most plausibly means 3 pm
  }
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

const WEEKDAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

/** Resolve a relative day to YYYY-MM-DD in the business time zone. */
export function extractDate(textRaw: string, now: Date, tz: string): string | null {
  const t = textRaw.toLowerCase();
  const localDate = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  const plusDays = (n: number) => localDate(new Date(now.getTime() + n * 86400000));
  if (/\b(today|ivala|ee roju|eroju)\b|ఈరోజు|ఇవాళ|ఈ రోజు/.test(t)) return plusDays(0);
  if (/\b(day after tomorrow|ellundi)\b|ఎల్లుండి/.test(t)) return plusDays(2);
  if (/\b(tomorrow|repu)\b|రేపు/.test(t)) return plusDays(1);
  const todayIdx = new Date(`${localDate(now)}T12:00:00Z`).getUTCDay();
  for (let i = 0; i < 7; i++) {
    if (new RegExp(`\\b${WEEKDAY_NAMES[i]}\\b`).test(t)) {
      const delta = (i - todayIdx + 7) % 7 || 7;
      return plusDays(delta);
    }
  }
  return null;
}

export type Loc = 'te-IN' | 'en-IN';

export function formatDate(date: string, loc: Loc): string {
  const d = new Date(`${date}T12:00:00Z`);
  return new Intl.DateTimeFormat(loc === 'te-IN' ? 'te-IN' : 'en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(d);
}

export function formatTime(hhmm: string, loc: Loc): string {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(Date.UTC(2000, 0, 1, h, m));
  return new Intl.DateTimeFormat(loc === 'te-IN' ? 'te-IN' : 'en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(d);
}

type Vars = Record<string, string>;
const T: Record<string, Record<Loc, string>> = {
  unknown: {
    'en-IN':
      "I don't have verified information about that. I can take a message so the team can call you back. Would you like that?",
    'te-IN': 'క్షమించండి, దాని గురించి నా దగ్గర ధృవీకరించిన సమాచారం లేదు. టీమ్ మీకు తిరిగి కాల్ చేసేలా మెసేజ్ తీసుకోనా?',
  },
  unknownNoMessage: {
    'en-IN':
      "I don't have verified information about that. Please call back during business hours to speak with the team.",
    'te-IN': 'క్షమించండి, దాని గురించి నా దగ్గర ధృవీకరించిన సమాచారం లేదు. దయచేసి పని వేళల్లో టీమ్‌తో మాట్లాడండి.',
  },
  askDay: { 'en-IN': 'Which day would you like the appointment?', 'te-IN': 'ఏ రోజు అపాయింట్‌మెంట్ కావాలి?' },
  offerSlots: {
    'en-IN': 'On {date}, open times are {list}. Which time suits you?',
    'te-IN': '{date} న ఖాళీ సమయాలు: {list}. మీకు ఏ సమయం సరిపోతుంది?',
  },
  noSlots: {
    'en-IN': 'There are no open times on {date}. Would another day work?',
    'te-IN': '{date} న ఖాళీ సమయాలు లేవు. వేరే రోజు చూడమంటారా?',
  },
  slotTaken: {
    'en-IN': "{time} isn't open on {date}. Open times are {list}.",
    'te-IN': '{date} న {time} ఖాళీ లేదు. ఖాళీ సమయాలు: {list}.',
  },
  askName: { 'en-IN': 'May I have your name for the booking?', 'te-IN': 'బుకింగ్ కోసం మీ పేరు చెప్తారా?' },
  confirmBooking: {
    'en-IN': 'To confirm: an appointment on {date} at {time} for {name}. Shall I book it?',
    'te-IN': 'నిర్ధారణ కోసం: {date} న {time} కి {name} పేరు మీద అపాయింట్‌మెంట్. బుక్ చేయమంటారా?',
  },
  booked: {
    'en-IN': 'Done. Your appointment is booked for {date} at {time}. Reference {ref}.',
    'te-IN': 'అయిపోయింది. మీ అపాయింట్‌మెంట్ {date} న {time} కి బుక్ అయింది. రిఫరెన్స్ {ref}.',
  },
  bookFailed: {
    'en-IN':
      "I couldn't complete the booking, so nothing is confirmed. I can take a message for the team. Would you like that?",
    'te-IN': 'బుకింగ్ పూర్తి కాలేదు, అందుకే ఏదీ నిర్ధారించలేదు. టీమ్ కోసం మెసేజ్ తీసుకోనా?',
  },
  bookDenied: {
    'en-IN':
      "I can't book that slot ({reason}), so nothing is confirmed. Would you like a different time?",
    'te-IN': 'ఆ సమయం బుక్ చేయలేను ({reason}), అందుకే ఏదీ నిర్ధారించలేదు. వేరే సమయం చూడమంటారా?',
  },
  bookUnknown: {
    'en-IN':
      "I didn't receive a confirmation from the calendar, so I can't confirm this booking. The team will check and call you back.",
    'te-IN': 'క్యాలెండర్ నుండి నిర్ధారణ రాలేదు, అందుకే ఈ బుకింగ్‌ను నేను నిర్ధారించలేను. టీమ్ చెక్ చేసి మీకు తిరిగి కాల్ చేస్తారు.',
  },
  availabilityFailed: {
    'en-IN':
      "I can't check availability right now, so I can't offer or confirm a time. I can take a message for the team. Would you like that?",
    'te-IN': 'ప్రస్తుతం ఖాళీ సమయాలు చూడలేకపోతున్నాను, అందుకే సమయం ఇవ్వలేను లేదా నిర్ధారించలేను. టీమ్ కోసం మెసేజ్ తీసుకోనా?',
  },
  bookingUnavailable: {
    'en-IN':
      "I can't book appointments on this line right now. I can take a message so the team can call you back. Would you like that?",
    'te-IN': 'ఈ లైన్‌లో ఇప్పుడు అపాయింట్‌మెంట్ బుక్ చేయలేను. టీమ్ మీకు కాల్ చేసేలా మెసేజ్ తీసుకోనా?',
  },
  whatsappUnavailable: {
    'en-IN': "I'm not able to send WhatsApp messages from here, so I won't promise one.",
    'te-IN': 'ఇక్కడి నుండి వాట్సాప్ మెసేజ్ పంపలేను, అందుకే పంపుతానని చెప్పలేను.',
  },
  noteReference: {
    'en-IN': ' Please note your reference {ref}.',
    'te-IN': ' దయచేసి మీ రిఫరెన్స్ {ref} గుర్తుంచుకోండి.',
  },
  notBooked: {
    'en-IN': "Okay, I haven't booked anything. Is there anything else?",
    'te-IN': 'సరే, ఏదీ బుక్ చేయలేదు. ఇంకేమైనా సహాయం కావాలా?',
  },
  messageTaken: {
    'en-IN': "I've noted your request. The team will call you back during business hours.",
    'te-IN': 'మీ అభ్యర్థనను నమోదు చేశాను. టీమ్ పని వేళల్లో మీకు తిరిగి కాల్ చేస్తారు.',
  },
  messageFailed: {
    'en-IN': "I couldn't save your message, so please call back during business hours.",
    'te-IN': 'మీ మెసేజ్ సేవ్ కాలేదు, దయచేసి పని వేళల్లో మళ్లీ కాల్ చేయండి.',
  },
  humanOffer: {
    'en-IN':
      "I can't transfer you right now, but I can ask a team member to call you back. Shall I do that?",
    'te-IN': 'ఇప్పుడు కనెక్ట్ చేయలేను, కానీ టీమ్ సభ్యులు మీకు తిరిగి కాల్ చేసేలా చేయగలను. చేయమంటారా?',
  },
  optOut: {
    'en-IN': "Understood. We won't call you again. Goodbye.",
    'te-IN': 'అర్థమైంది. మేము మీకు మళ్లీ కాల్ చేయము. నమస్కారం.',
  },
  bye: { 'en-IN': 'Thank you for calling. Goodbye.', 'te-IN': 'కాల్ చేసినందుకు ధన్యవాదాలు. నమస్కారం.' },
  silence: { 'en-IN': 'Are you still there?', 'te-IN': 'మీరు లైన్‌లో ఉన్నారా?' },
  silenceEnd: {
    'en-IN': "I'll end the call now. Please call again anytime.",
    'te-IN': 'ఇప్పుడు కాల్ ముగిస్తున్నాను. ఎప్పుడైనా మళ్లీ కాల్ చేయండి.',
  },
  anythingElse: { 'en-IN': 'Is there anything else I can help with?', 'te-IN': 'ఇంకేమైనా సహాయం కావాలా?' },
  maxDuration: {
    'en-IN':
      "We've reached the time limit for this call. The team can call you back if needed. Goodbye.",
    'te-IN': 'ఈ కాల్ సమయ పరిమితి ముగిసింది. అవసరమైతే టీమ్ మీకు తిరిగి కాల్ చేస్తారు. నమస్కారం.',
  },
  welcomeBack: { 'en-IN': 'Welcome back{name}.', 'te-IN': 'మళ్లీ కాల్ చేసినందుకు ధన్యవాదాలు{name}.' },
  interrupted: { 'en-IN': 'Sorry, go ahead.', 'te-IN': 'క్షమించండి, చెప్పండి.' },
};

export function say(key: keyof typeof T, loc: Loc, vars: Vars = {}): string {
  const tpl = T[key][loc];
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? '');
}

export const listJoin = (items: string[], loc: Loc) =>
  new Intl.ListFormat(loc === 'te-IN' ? 'te' : 'en-IN', { type: 'disjunction' }).format(items);
