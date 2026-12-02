// Moscow time helpers. Day boundaries are Moscow days (architecture 2.1); WB sends dates in
// Moscow time without an offset (wildberries.md 0 "Время").
export const MSK_TZ = 'Europe/Moscow';

const partsFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: MSK_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
});

export interface MskParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday, like cron
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function mskParts(d: Date): MskParts {
  const p: Record<string, string> = {};
  for (const part of partsFmt.formatToParts(d)) p[part.type] = part.value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: WEEKDAYS[p.weekday ?? 'Sun'] ?? 0,
  };
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** Moscow calendar date of an instant, 'YYYY-MM-DD'. */
export function mskDate(d: Date): string {
  const p = mskParts(d);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

/** Moscow wall time of an instant without offset, 'YYYY-MM-DDTHH:MM:SS' (WB dateFrom format). */
export function mskDateTime(d: Date): string {
  const p = mskParts(d);
  return `${mskDate(d)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

/** Adds days to a 'YYYY-MM-DD' date (calendar arithmetic, no time zone involved). */
export function addDays(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** Inclusive number of days between two 'YYYY-MM-DD' dates. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

export function isIsoDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
}

/**
 * Parses a WB timestamp. A value without an offset is Moscow wall time (UTC+3, no DST since
 * 2014); a value with 'Z' or an offset is taken as is. Returns an ISO string in UTC.
 */
export function parseWbTime(s: string): string {
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(s);
  const iso = hasZone ? s : `${s.length === 10 ? `${s}T00:00:00` : s}+03:00`;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new RangeError('bad timestamp');
  return new Date(t).toISOString();
}

/** Start of a Moscow day as an instant. */
export function mskDayStart(date: string): Date {
  return new Date(Date.parse(`${date}T00:00:00+03:00`));
}
