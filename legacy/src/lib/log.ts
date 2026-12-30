/**
 * Structured JSON logger with redaction. Never pass raw transcripts, secrets, tokens,
 * passwords or full phone numbers; the redactor is a safety net, not a licence.
 */
const SENSITIVE_KEYS =
  /pass(word)?|secret|token|authorization|cookie|signature|otp|api[_-]?key|transcript|text|phone|email/i;
const PHONE_RE = /\+?\d[\d\s-]{8,}\d/g;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/g;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[depth]';
  if (typeof value === 'string')
    return value.replace(PHONE_RE, '[phone]').replace(EMAIL_RE, '[email]');
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEYS.test(k) ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

type Level = 'debug' | 'info' | 'warn' | 'error';
let sink: (line: string) => void = (line) => process.stdout.write(line + '\n');
let quiet = process.env.NODE_ENV === 'test';

export function setLogSink(fn: (line: string) => void, enable = true): void {
  sink = fn;
  quiet = !enable;
}

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  if (quiet && level !== 'error') return;
  sink(JSON.stringify({ t: new Date().toISOString(), level, msg, ...(redact(fields) as object) }));
}
