/**
 * Locale-aware formatting (requirements v1.1 U11): en-IN digit grouping, Asia/Kolkata time zone,
 * rupees from integer paise. Never hand-format numbers or dates.
 */
export const TIME_ZONE = 'Asia/Kolkata';
const LOCALE = 'en-IN';

const integer = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });
const decimal1 = new Intl.NumberFormat(LOCALE, {
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});
const rupees = new Intl.NumberFormat(LOCALE, {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const dateTime = new Intl.DateTimeFormat(LOCALE, {
  timeZone: TIME_ZONE,
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const time = new Intl.DateTimeFormat(LOCALE, {
  timeZone: TIME_ZONE,
  hour: 'numeric',
  minute: '2-digit',
});
const day = new Intl.DateTimeFormat(LOCALE, {
  timeZone: TIME_ZONE,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});
const weekday = new Intl.DateTimeFormat(LOCALE, { timeZone: TIME_ZONE, weekday: 'short' });
const date = new Intl.DateTimeFormat(LOCALE, {
  timeZone: TIME_ZONE,
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

export const formatInt = (n: number): string => integer.format(n);
export const formatPercent = (n: number | null | undefined): string =>
  n === null || n === undefined ? '—' : `${decimal1.format(n)}%`;
/** Money is stored as integer paise; this is the only conversion point. */
export const formatPaise = (paise: number): string => rupees.format(paise / 100);
export const formatDateTime = (iso: string): string => dateTime.format(new Date(iso));
export const formatTime = (iso: string): string => time.format(new Date(iso));
export const formatDate = (iso: string): string => date.format(new Date(iso));
/** A calendar day string (YYYY-MM-DD, already in IST) rendered without shifting it by time zone. */
export const formatDay = (ymd: string): string => day.format(new Date(`${ymd}T12:00:00+05:30`));
/** Short weekday for a YYYY-MM-DD IST calendar day (chart axis labels). */
export const formatWeekday = (ymd: string): string =>
  weekday.format(new Date(`${ymd}T12:00:00+05:30`));
