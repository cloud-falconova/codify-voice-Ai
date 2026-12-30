/** Result of a server action rendered back into its form (input is preserved, never passwords). */
export interface FormState {
  error?: string;
  fields?: Record<string, string>;
  values?: Record<string, string>;
  notice?: string;
  /** One-time values to show once (API key token, recovery codes, TOTP secret). */
  reveal?: Record<string, string | string[]>;
}

export const initialState: FormState = {};

const NEVER_ECHO = new Set(['password', 'new_password', 'code', 'recovery_code', 'csrf', 'token']);

export function echo(form: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) {
    if (typeof v === 'string' && !NEVER_ECHO.has(k) && !k.startsWith('$')) out[k] = v.slice(0, 500);
  }
  return out;
}

export function text(form: FormData, name: string): string {
  const v = form.get(name);
  return typeof v === 'string' ? v : '';
}

/** Map API field names to form field names where they differ. */
export function fieldErrors(
  fields: Record<string, string> | undefined,
  rename: Record<string, string> = {},
): Record<string, string> | undefined {
  if (!fields) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) out[rename[k] ?? k] = v;
  return out;
}

/** Only same-site relative paths are ever used as redirect targets (no open redirects). */
export function safeNext(value: string | null | undefined, fallback = '/app'): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\'))
    return fallback;
  return value;
}
