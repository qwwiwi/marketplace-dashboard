// Which days of Ozon have a known ad spend. The marts hold 0 on a day without ad statistics. That
// is right while the worker asks Ozon itself (0 = nothing was spent), but a collector on the
// seller's computer may send everything except the ad reports (docs/ozon-ingest.md): then the
// spend, ДРР and the margin of those days are unknown, and no answer may show the 0.
import type { Db } from './db.ts';
import { hasMarketplace } from './marketplaces.ts';

interface Days {
  from: string;
  to: string;
}

/** Days of the period and of the one it is compared with whose Ozon spend is not known (migration 0031). */
export async function ozonAdsUnknown(db: Db, p: Days, compare: Days | null = null): Promise<ReadonlySet<string>> {
  if (!hasMarketplace('ozon')) return new Set();
  const rows = await db<{ day: string }[]>`
    select d::text as day from ops.ozon_ads_unknown(${p.from}::date, ${p.to}::date) d
    union select d::text from ops.ozon_ads_unknown(${compare?.from ?? p.from}::date, ${compare?.to ?? p.to}::date) d`;
  return new Set(rows.map((r) => r.day));
}

/** True when the Ozon spend of some day of the period is not known: a part of the spend is not the spend. */
export function adsUnknown(unknownDays: ReadonlySet<string>, p: Days): boolean {
  return [...unknownDays].some((d) => d >= p.from && d <= p.to);
}

/** Metrics that rest on the ad spend or on the ad orders. */
export const AD_METRICS: ReadonlySet<string> = new Set(['ad_spend', 'ad_orders', 'ad_orders_sum', 'drr', 'drr_buyouts', 'margin', 'margin_pct']);

/** The same metrics with the ones above unknown. */
export function withoutAds<T extends Record<string, number | null>>(metrics: T): T {
  return Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, AD_METRICS.has(k) ? null : v])) as T;
}
