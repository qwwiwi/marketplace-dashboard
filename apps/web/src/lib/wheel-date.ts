// Calendar rules of the date wheel (components/date-wheel.tsx): ISO days YYYY-MM-DD, nothing
// after today (Moscow, given by the server) and nothing before 2000, as the date fields of the
// other screens.
export const FIRST_YEAR = 2000;

export interface DayParts {
  y: number;
  m: number;
  d: number;
}

export const partsOf = (iso: string): DayParts => ({ y: Number(iso.slice(0, 4)), m: Number(iso.slice(5, 7)), d: Number(iso.slice(8, 10)) });

export const isoOf = ({ y, m, d }: DayParts): string => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

export const daysIn = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The nearest day that exists and may be chosen: 31 February is its last day, tomorrow is today. */
export function clampDay(parts: DayParts, today: string): string {
  const t = partsOf(today);
  const y = Math.max(FIRST_YEAR, Math.min(parts.y, t.y));
  const m = y === t.y ? Math.min(parts.m, t.m) : parts.m;
  const last = y === t.y && m === t.m ? t.d : daysIn(y, m);
  return isoOf({ y, m, d: Math.min(parts.d, last) });
}
