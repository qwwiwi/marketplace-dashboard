// Russian number and date formatting. Group separators are non-breaking, so a number never
// wraps inside itself. A missing value is an en dash, never 0.
const RUB = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const RUB2 = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const INT = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const DEC1 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const PCT = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export const DASH = '–';
const NBSP = ' ';

export function rub(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : `${RUB.format(v)}${NBSP}₽`;
}

export function rub2(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : `${RUB2.format(v)}${NBSP}₽`;
}

export function int(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : INT.format(v);
}

export function dec1(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : DEC1.format(v);
}

/** Ratio 0.123 -> "12,3 %". */
export function pct(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : `${PCT.format(v * 100)}${NBSP}%`;
}

/** Signed relative change 0.123 -> "+12,3 %", −0.05 -> "−5,0 %". */
export function signedPct(v: number | null | undefined): string {
  if (v === null || v === undefined) return DASH;
  const s = PCT.format(Math.abs(v) * 100);
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${s}${NBSP}%`;
}

/** Signed change of a percentage metric in percentage points. */
export function signedPp(v: number | null | undefined): string {
  if (v === null || v === undefined) return DASH;
  const s = PCT.format(Math.abs(v) * 100);
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${s}${NBSP}п.${NBSP}п.`;
}

const MSK_TIME = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
const MSK_DATETIME = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

/** ISO instant -> "14:05" Moscow time. */
export function mskTime(iso: string | null | undefined): string {
  return iso ? MSK_TIME.format(new Date(iso)) : DASH;
}

/** ISO instant -> "27.11, 14:05" Moscow time. */
export function mskDateTime(iso: string | null | undefined): string {
  return iso ? MSK_DATETIME.format(new Date(iso)) : DASH;
}

/** YYYY-MM-DD -> "27.11.2026". */
export function day(d: string | null | undefined): string {
  if (!d) return DASH;
  const [y, m, dd] = d.slice(0, 10).split('-');
  return `${dd}.${m}.${y}`;
}

/** YYYY-MM-DD -> "27.11". */
export function dayShort(d: string): string {
  const [, m, dd] = d.slice(0, 10).split('-');
  return `${dd}.${m}`;
}

export function mpName(m: string): string {
  return m === 'wb' ? 'WB' : m === 'ozon' ? 'Ozon' : m === 'ozon_perf' ? 'Ozon Реклама' : m;
}
