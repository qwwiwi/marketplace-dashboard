// Russian number and date formatting. Group separators are non-breaking, so a number never
// wraps inside itself. A missing value is an en dash, never 0.
const RUB = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const RUB2 = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const INT = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const DEC1 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const PCT = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export const DASH = '–';
const NBSP = ' ';

/** The one minus sign of the cabinet. */
export const MINUS = '−';

/**
 * A number as shown with `digits` after the comma: what rounds to zero is 0, never «-0», and a
 * negative one has the typographic minus, not a hyphen.
 */
export function signed(fmt: Intl.NumberFormat, v: number, digits: number): string {
  const p = 10 ** digits;
  const r = Math.round(Math.abs(v) * p) / p;
  return r === 0 ? fmt.format(0) : v < 0 ? `${MINUS}${fmt.format(r)}` : fmt.format(r);
}

/** toLocaleString('ru-RU') with the same rules, for the screens that format in place. */
export function ruNumber(v: number, maxDigits = 0, minDigits = 0): string {
  return signed(new Intl.NumberFormat('ru-RU', { minimumFractionDigits: minDigits, maximumFractionDigits: maxDigits }), v, maxDigits);
}

export function rub(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : `${signed(RUB, v, 0)}${NBSP}₽`;
}

export function rub2(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : `${signed(RUB2, v, 2)}${NBSP}₽`;
}

export function int(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : signed(INT, v, 0);
}

export function stockDays(v: number | null | undefined): string {
  return v != null && v > 365 ? 'больше года' : int(v);
}

export function dec1(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : signed(DEC1, v, 1);
}

/** Ratio 0.123 -> "12,3 %". */
export function pct(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : `${signed(PCT, v * 100, 1)}${NBSP}%`;
}

/** A finance field the marketplace sent no line of for the period. */
export const NO_DATA = 'нет данных';

/** A finance field whose report is loaded for only part of the period (finance_incomplete). */
export const FIN_PARTIAL = 'неполные данные';

/** Money of a finance field: «нет данных» (or «неполные данные» for a partial report) when missing, never 0 ₽. */
export function fin(v: number | null | undefined, incomplete = false): string {
  if (v === null || v === undefined) return incomplete ? FIN_PARTIAL : NO_DATA;
  return rub(v);
}

/** Signed relative change 0.123 -> "+12,3 %", −0.05 -> "−5,0 %". */
export function signedPct(v: number | null | undefined): string {
  if (v === null || v === undefined) return DASH;
  const s = signed(PCT, Math.abs(v) * 100, 1);
  const zero = Math.round(Math.abs(v) * 1000) === 0;
  return `${zero ? '' : v > 0 ? '+' : MINUS}${s}${NBSP}%`;
}

/** Signed change of a percentage metric in percentage points. */
export function signedPp(v: number | null | undefined): string {
  if (v === null || v === undefined) return DASH;
  const s = signed(PCT, Math.abs(v) * 100, 1);
  const zero = Math.round(Math.abs(v) * 1000) === 0;
  return `${zero ? '' : v > 0 ? '+' : MINUS}${s}${NBSP}п.${NBSP}п.`;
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

/** A sync or journal time with its zone: "27.11, 14:05 МСК". */
export function mskDateTimeMsk(iso: string | null | undefined): string {
  return iso ? `${mskDateTime(iso)}${NBSP}МСК` : DASH;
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

export function cabinetName(marketplace: string, name: string): string {
  return name.trim().toLowerCase() === mpName(marketplace).toLowerCase() ? '' : name;
}

export function mpName(m: string): string {
  return m === 'wb' ? 'WB' : m === 'ozon' ? 'Ozon' : m === 'ozon_perf' ? 'Ozon Реклама' : m;
}
