import type { Schemas } from '@/server/api';

/** Builder sections, in order (requirements: 7-tab builder). */
export const TABS = [
  { id: 'identity', label: 'Identity & modes' },
  { id: 'conversation', label: 'Conversation & languages' },
  { id: 'knowledge', label: 'Knowledge' },
  { id: 'variables', label: 'Variables' },
  { id: 'outcomes', label: 'Outcomes' },
  { id: 'actions', label: 'Actions' },
  { id: 'settings', label: 'Voice & settings' },
] as const;

export type TabId = (typeof TABS)[number]['id'];
export type Draft = Schemas['DraftModel'];
export type Issue = Schemas['IssueOut'];

export function isTab(value: string | undefined | null): value is TabId {
  return TABS.some((t) => t.id === value);
}

/** Which builder section holds a draft field path such as "locales[1].greeting". */
export function tabForField(path: string): TabId {
  const root = path.split(/[.[]/)[0] ?? '';
  if (root === 'identity' || root === 'modes' || root === 'name') return 'identity';
  if (['locales', 'default_locale', 'instructions', 'escalation'].includes(root)) {
    return 'conversation';
  }
  if (root === 'facts' || root === 'rules') return 'knowledge';
  if (root === 'variables') return 'variables';
  if (root === 'outcomes') return 'outcomes';
  if (root === 'tools') return 'actions';
  return 'settings';
}

/** A stable DOM id for the input that edits a field path ("locales[1].greeting" → "f-locales-1-greeting"). */
export function fieldId(path: string): string {
  return `f-${path.replace(/[[\].]+/g, '-').replace(/-+$/, '')}`;
}

/** API validation keys ("draft.locales.0.greeting") as draft paths ("locales[0].greeting"). */
export function apiFieldToPath(key: string): string {
  const parts = key.split('.');
  if (parts[0] === 'draft') parts.shift();
  return parts.reduce((acc, part) => {
    if (/^\d+$/.test(part)) return `${acc}[${part}]`;
    return acc ? `${acc}.${part}` : part;
  }, '');
}

export function issuesForTab(issues: readonly Issue[], tab: TabId): Issue[] {
  return issues.filter((i) => tabForField(i.field) === tab);
}

/** Issues that belong to one field or to anything under it ("tools[1]" matches "tools[1].confirmation"). */
export function issuesFor(issues: readonly Issue[], path: string): Issue[] {
  return issues.filter(
    (i) => i.field === path || i.field.startsWith(`${path}.`) || i.field.startsWith(`${path}[`),
  );
}

export const LIFECYCLE_LABEL: Record<Schemas['AgentOut']['lifecycle'], string> = {
  draft: 'Draft',
  active: 'Published',
  paused: 'Paused',
  archived: 'Archived',
};

export const PURPOSE_LABEL: Record<Schemas['AgentOut']['purpose'], string> = {
  inbound_receptionist: 'Inbound receptionist',
  instant_lead: 'Instant lead callback',
  campaign: 'Campaign',
};

export const SCENARIO_LABEL: Record<Schemas['RehearsalOut']['scenario'], string> = {
  normal: 'Normal calendar',
  calendar_timeout: 'Calendar does not answer',
  calendar_error: 'Calendar returns an error',
  no_slots: 'No open slots',
};

/** Short, readable rendering of a diff value. */
export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '(none)';
  if (typeof value === 'string') return value === '' ? '(empty)' : value;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.length === 0 ? '(empty list)' : JSON.stringify(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** A short random id for new facts and rules (matches the API's pattern). */
export function newItemId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Stable comparison of two drafts (key order independent). */
export function sameDraft(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Replace the value at a path in a draft, returning a new draft (inputs are never mutated). */
export function setIn<T>(root: T, path: readonly (string | number)[], value: unknown): T {
  if (path.length === 0) return value as T;
  const [head, ...rest] = path;
  if (Array.isArray(root)) {
    const copy = [...root] as unknown[];
    const index = Number(head);
    copy[index] = setIn(copy[index], rest, value);
    return copy as T;
  }
  const obj = (root ?? {}) as Record<string, unknown>;
  const key = String(head);
  return { ...obj, [key]: setIn(obj[key], rest, value) } as T;
}

/**
 * Connection states in plain words. A state is never shown as "connected" (requirements N4.4):
 * "verified" means a real provider answered a test request with recorded evidence.
 */
export const CONNECTION_LABEL: Record<string, string> = {
  verified: 'verified',
  unconfigured: 'not set up',
  revoked: 'disconnected',
  invalid: 'credentials rejected',
  validating: 'being checked',
};

export const LOCALE_NAME: Record<string, string> = {
  'te-IN': 'Telugu',
  'en-IN': 'English (India)',
  'hi-IN': 'Hindi',
  'ta-IN': 'Tamil',
  'kn-IN': 'Kannada',
};

/** Why a rehearsal ended, in plain words. */
export const END_REASON: Record<string, string> = {
  caller_opt_out: 'the caller asked not to be called again',
  completed: 'the caller said goodbye',
  silence_timeout: 'the caller stayed silent',
  max_turns: 'the conversation reached its length limit',
};

export function tabLabel(id: TabId): string {
  return TABS.find((t) => t.id === id)?.label ?? id;
}

/** Label for a connection, saying plainly when it is a simulator rather than a real provider. */
export function connectionLabel(status: string, simulated: boolean): string {
  if (simulated)
    return status === 'verified' ? 'simulated (rehearsals only)' : 'simulated, turned off';
  return CONNECTION_LABEL[status] ?? status;
}

/** Badge tone: green only for a verified real provider; simulators are informational. */
export function connectionTone(status: string, simulated: boolean): string {
  if (status !== 'verified') return 'badge-warn';
  return simulated ? 'badge-info' : 'badge-ok';
}
