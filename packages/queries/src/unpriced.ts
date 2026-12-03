// The one rule of a base with unpriced units: while the units without
// a price are under 2% of the units of the window, a value is computed on the priced ones and
// shown with «без цены N заказов (X%)»; from 2% it is hidden («неполные данные»). No imports:
// the browser bundle of the cabinet takes this file too.

export const UNPRICED_LIMIT = 0.02;

/** true – too many units have no price: no ratio, share or change over this base. */
export function hidesBase(unpriced: number | null | undefined, units: number | null | undefined): boolean {
  if (!unpriced) return false;
  return !units || unpriced / units >= UNPRICED_LIMIT;
}

/**
 * The one rule of an amount over a base with unpriced units: while no unit has a price nothing is
 * known – null, never 0 ₽. One priced unit makes it the known part; without units it is the 0 it is.
 * Summing days or cabinets: sum the amounts and the counters first, then apply the rule.
 */
export function knownAmount(amount: number | null, unpriced: number | null | undefined, units: number | null | undefined): number | null {
  return unpriced && unpriced >= (units ?? 0) ? null : amount;
}

/** The same rule over SQL aggregates. */
export const knownAmountSql = (amount: string, unpriced: string, units: string): string =>
  `(case when coalesce(${unpriced}, 0) > 0 and (${unpriced}) >= coalesce(${units}, 0) then null else ${amount} end)`;

/** What the API says about such an amount. */
export const UNKNOWN_AMOUNT = 'null while every unit has no price (*_unpriced_qty = *_qty): unknown, not 0; 0 without units';

/** Share of the units without a price (0.01 = 1%), 6 digits; null without units. */
export function unpricedShare(unpriced: number | null | undefined, units: number | null | undefined): number | null {
  if (unpriced === null || unpriced === undefined || !units) return null;
  return Math.round((unpriced / units) * 1_000_000) / 1_000_000;
}

/** The same rule as an SQL condition: true while a value over the base may be shown. */
export const shownBaseSql = (unpriced: string, units: string): string =>
  `(coalesce(${unpriced}, 0) = 0 or (${unpriced})::numeric < ${UNPRICED_LIMIT} * (${units}))`;
