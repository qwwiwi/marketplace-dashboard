// Value parsing for Ozon answers. Money stays exact (kopecks, src/money.ts): Ozon sends prices
// as strings ("1000.0000") or JSON numbers; Performance reports may use a decimal comma and
// spaces as thousand separators (ozon-performance.md 5). Floats never reach the database.
import { WorkerError } from '../../errors.ts';
import type { OzMoneyValue } from './schemas.ts';
import { fromCents, toCents } from '../../money.ts';

/** Normalised decimal string or null for null/undefined/"". Throws bad_response on garbage. */
function decimal(v: number | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new WorkerError('bad_response');
    // toFixed(6) avoids exponent notation of tiny/huge numbers; 6 places > kopecks precision.
    return v.toFixed(6);
  }
  const s = v.replace(/[\s  ]/g, '').replace(',', '.');
  if (s === '') return null;
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new WorkerError('bad_response');
  return s;
}

/** Money as cents (bigint) or null. */
export function ozCents(v: number | string | null | undefined): bigint | null {
  const d = decimal(v);
  return d === null ? null : toCents(d);
}

/** Money as a numeric(14,2) string or null. */
export function ozMoney(v: number | string | null | undefined): string | null {
  const c = ozCents(v);
  return c === null ? null : fromCents(c);
}

/** Integer counter (views, clicks, orders) or null; "1 234" and 1234.0 are accepted. */
export function ozInt(v: number | string | null | undefined): number | null {
  const d = decimal(v);
  if (d === null) return null;
  const n = Number(d);
  if (!Number.isFinite(n)) throw new WorkerError('bad_response');
  return Math.round(n);
}

/** 'DD.MM.YYYY' or 'YYYY-MM-DD[...]' -> 'YYYY-MM-DD' (report dates of Performance). */
export function ozDate(s: string): string {
  const ru = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(s.trim());
  if (ru) return `${ru[3]}-${ru[2]}-${ru[1]}`;
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s.trim());
  if (iso?.[1]) return iso[1];
  throw new WorkerError('bad_response');
}

/**
 * Money in RUB as cents: a number/string, or {amount|value, currency|currency_code}.
 * A currency other than RUB fails the answer (bad_response) – the ledger is in roubles only.
 * A value without a currency is taken as RUB (ASSUMED, to confirm on the first live run).
 */
export function ozRub(v: OzMoneyValue | null | undefined): bigint | null {
  if (isForeign(v)) throw new WorkerError('bad_response');
  return amountOf(v);
}

/**
 * What a buyer pays. It comes in the BUYER's currency (an order from abroad beside the ones in
 * RUB in one answer): then the price in roubles is unknown (null), and the rest of the order is not.
 * Never for the seller's own money: that is ozRub.
 */
export function ozBuyerRub(v: OzMoneyValue | null | undefined): bigint | null {
  return isForeign(v) ? null : amountOf(v);
}

function amountOf(v: OzMoneyValue | null | undefined): bigint | null {
  return typeof v === 'object' && v !== null ? ozCents(v.amount ?? v.value) : ozCents(v);
}

function isForeign(v: OzMoneyValue | null | undefined): boolean {
  if (typeof v !== 'object' || v === null) return false;
  const cur = (v.currency ?? v.currency_code ?? '').trim().toUpperCase();
  return cur !== '' && cur !== 'RUB';
}
