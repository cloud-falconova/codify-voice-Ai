export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** Business hours: per weekday list of [open, close] "HH:MM" pairs in the org timezone. */
export type BusinessHours = Record<Weekday, Array<[string, string]>>;

export function isValidTimeZone(tz: string): boolean {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const isHhmm = (v: string): boolean => HHMM.test(v);
const toMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

export function defaultBusinessHours(): BusinessHours {
  const day: Array<[string, string]> = [['09:00', '18:00']];
  return { mon: day, tue: day, wed: day, thu: day, fri: day, sat: [['10:00', '14:00']], sun: [] };
}

/** Local weekday + minutes-from-midnight for an instant in a timezone. */
export function localParts(at: Date, tz: string): { weekday: Weekday; minutes: number } {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(at);
  const wd = parts
    .find((p) => p.type === 'weekday')!
    .value.toLowerCase()
    .slice(0, 3) as Weekday;
  const hour = Number(parts.find((p) => p.type === 'hour')!.value);
  const minute = Number(parts.find((p) => p.type === 'minute')!.value);
  return { weekday: wd, minutes: hour * 60 + minute };
}

export function isWithinHours(at: Date, tz: string, hours: BusinessHours): boolean {
  const { weekday, minutes } = localParts(at, tz);
  return (hours[weekday] ?? []).some(([o, c]) => minutes >= toMinutes(o) && minutes < toMinutes(c));
}

/** Next instant (minute resolution, ≤ 8 days ahead) when hours are open, or null if never. */
export function nextOpenAt(from: Date, tz: string, hours: BusinessHours): Date | null {
  if (isWithinHours(from, tz, hours)) return from;
  const start = new Date(Math.ceil(from.getTime() / 60000) * 60000);
  for (let i = 0; i < 8 * 24 * 4; i++) {
    const t = new Date(start.getTime() + i * 15 * 60000);
    if (isWithinHours(t, tz, hours)) {
      // walk back minute-by-minute to the exact opening minute
      let exact = t;
      for (let j = 1; j <= 15; j++) {
        const prev = new Date(t.getTime() - j * 60000);
        if (prev < from || !isWithinHours(prev, tz, hours)) break;
        exact = prev;
      }
      return exact;
    }
  }
  return null;
}

export function validateBusinessHours(value: unknown): BusinessHours | string {
  if (!value || typeof value !== 'object') return 'Business hours must be an object.';
  const out = {} as BusinessHours;
  for (const d of WEEKDAYS) {
    const ranges = (value as Record<string, unknown>)[d] ?? [];
    if (!Array.isArray(ranges)) return `${d}: must be a list.`;
    const parsed: Array<[string, string]> = [];
    for (const r of ranges) {
      if (!Array.isArray(r) || r.length !== 2 || !isHhmm(r[0]) || !isHhmm(r[1]))
        return `${d}: use HH:MM-HH:MM.`;
      if (toMinutes(r[0]) >= toMinutes(r[1])) return `${d}: closing time must be after opening.`;
      parsed.push([r[0], r[1]]);
    }
    out[d] = parsed;
  }
  return out;
}

/** "mon 09:00-18:00" style text <-> structure for simple form editing. */
export function hoursToText(h: BusinessHours): string {
  return WEEKDAYS.map(
    (d) => `${d} ${h[d].map(([o, c]) => `${o}-${c}`).join(',') || 'closed'}`,
  ).join('\n');
}

export function hoursFromText(text: string): BusinessHours | string {
  const raw: Record<string, Array<[string, string]>> = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim().toLowerCase();
    if (!t) continue;
    const [day, spec = ''] = t.split(/\s+/, 2);
    if (!(WEEKDAYS as readonly string[]).includes(day)) return `Unknown day "${day}".`;
    raw[day] =
      spec === 'closed' || spec === ''
        ? []
        : spec.split(',').map((p) => p.split('-') as [string, string]);
  }
  return validateBusinessHours(raw);
}
