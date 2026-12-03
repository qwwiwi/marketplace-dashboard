// Which days of Ozon have known buyouts. They come from the sale accruals (worker, ozon.finance), so
// a cabinet day whose accruals are not loaded has unknown buyouts, while the marts hold 0 for it.
// The rule of the loaded days is the one of the financial fields: core.finance_day alone (0026,
// 0028), read on every answer – the marts need no recompute. WB buyouts come from the sales report
// and do not depend on it. The current Moscow day is never in core.finance_day.
import { z } from 'zod';

import type { Db } from './db.ts';
import { hasMarketplace, perMarketplace } from './marketplaces.ts';

/** Metrics that rest on the buyouts; cogs is the cost of the bought units, the margin needs it. */
export const BUYOUT_METRICS: ReadonlySet<string> = new Set([
  'buyouts_qty', 'buyouts_sum', 'buyouts_unpriced_qty', 'buyouts_unpriced_share', 'buyout_rate', 'drr_buyouts', 'cogs', 'margin', 'margin_pct',
]);

/** The metrics with the ones above unknown. */
export function withoutBuyouts<T extends Record<string, number | null>>(metrics: T): T {
  return Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, BUYOUT_METRICS.has(k) ? null : v])) as T;
}

export const BuyoutsIncomplete = z.boolean().meta({
  description: `${perMarketplace({ ozon: 'true – the sale accruals of Ozon are not loaded for some day of the period (accruals_loaded): its buyouts are unknown, so ' }) || 'Always false in this installation; true – '}buyouts_*, buyout_rate, drr_buyouts, cogs and margin are null, not the sum of the loaded days`,
});

/** The last run of days without a gap whose Ozon accruals are loaded in every cabinet. */
export const AccrualsLoaded = z.object({ from: z.string(), to: z.string() }).meta({
  id: 'AccrualsLoaded',
  description: perMarketplace({ ozon: 'The last days in a row with loaded sale accruals of Ozon: for a period inside them the buyouts are known' }) || 'Not used in this installation',
});
export type AccrualsLoaded = z.infer<typeof AccrualsLoaded>;

type Scope = 'all' | 'wb' | 'ozon';

/** true – some Ozon cabinet has no loaded accruals on some day of the period. */
export async function buyoutsUnknown(db: Db, from: string, to: string, mp: Scope): Promise<boolean> {
  if (mp === 'wb' || !hasMarketplace('ozon')) return false;
  const rows = await db<{ gap: boolean }[]>`
    select exists (
      select 1 from core.account a cross join generate_series(${from}::date, ${to}::date, interval '1 day') g(d)
      where a.marketplace = 'ozon'
        and not exists (select 1 from core.finance_day f where f.account_id = a.id and f.day = g.d::date)) as gap`;
  return rows[0]?.gap ?? false;
}

/** The loaded days an explanation names: of the cabinet of a product, else of all; null – none (or only WB is asked for). */
export async function getAccrualsLoaded(db: Db, mp: Scope, productId: number | null = null): Promise<AccrualsLoaded | null> {
  if (mp === 'wb' || !hasMarketplace('ozon')) return null;
  const rows = await db<{ from: string | null; to: string | null }[]>`
    with days as (
      select f.account_id, f.day, f.day - (row_number() over (partition by f.account_id order by f.day))::int as run
      from core.finance_day f),
    last as (
      select distinct on (account_id) account_id, min(day) as first, max(day) as last
      from days group by account_id, run order by account_id, max(day) desc)
    select case when count(*) = count(l.last) then max(l.first) end::text as "from",
           case when count(*) = count(l.last) then min(l.last) end::text as "to"
    from core.account a left join last l on l.account_id = a.id
    where a.marketplace = 'ozon' and (${productId}::bigint is null or a.id = (select p.account_id from core.product p where p.id = ${productId}::bigint))`;
  const r = rows[0];
  return r?.from && r.to && r.from <= r.to ? { from: r.from, to: r.to } : null;
}
