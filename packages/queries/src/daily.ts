// GET /daily, GET /products/{id}/daily, MCP get_daily_series: per-day series of chosen metrics
// from mart.total_day (all), mart.account_day (one marketplace) or mart.product_day (product).
import { z } from 'zod';

import { AccrualsLoaded, BUYOUT_METRICS, getAccrualsLoaded } from './buyouts.ts';
import { type Ctx, type Envelope, envelope, QueryError, scopeOf, wrap } from './common.ts';
import type { Db } from './db.ts';
import { hasMarketplace, perMarketplace } from './marketplaces.ts';
import { DAY_METRICS, type DayMetric, isRatio, metricAggSql } from './metrics.ts';
import { AD_METRICS, ozonAdsUnknown } from './ozon-ads.ts';
import { periodFields, periodRefine, resolvePeriod } from './period.ts';
import { addDays, dayOf, intParam, listParam, num, orNull } from './util.ts';

export const ProductId = intParam(1, Number.MAX_SAFE_INTEGER).meta({ description: 'core.product id (GET /products)' });

const metricsField = listParam(DAY_METRICS)
  .default(['orders_sum', 'buyouts_sum', 'ad_spend'])
  .meta({ description: 'Comma-separated metric names (GET /metrics), e.g. orders_sum,buyouts_sum,ad_spend' });

export const DailyInput = z
  .object({ ...periodFields, metrics: metricsField, product_id: ProductId.optional() })
  .superRefine(periodRefine);
export type DailyInput = z.infer<typeof DailyInput>;

export const ProductDailyInput = z.object({ ...periodFields, metrics: metricsField }).superRefine(periodRefine);
export type ProductDailyInput = z.infer<typeof ProductDailyInput>;

const Point = z
  .object({
    day: z.string(),
    values: z.record(z.string(), z.number().nullable()).meta({ description: 'Requested metric -> value' }),
    incomplete: z.boolean().nullable().meta({
      description:
        'true – some orders of the day have no seller price (orders_unpriced_qty > 0): orders_sum is the known part, null while no order of the day has one; drr and avg_check are null only from orders_unpriced_share 0.02; null – the day is not computed',
    }),
    orders_unpriced_qty: z.number().int().nullable().meta({ description: 'Ordered units of the day without a seller price' }),
    orders_unpriced_share: z.number().nullable().meta({ description: 'orders_unpriced_qty / orders_qty of the day (0.01 = 1%)' }),
    buyouts_incomplete: z.boolean().nullable().meta({
      description:
        'true – some buyouts or returns of the day have no buyer price (buyouts_unpriced_qty, returns_unpriced_qty): buyouts_sum / returns_sum is the known part, null while no unit of the day has one; drr_buyouts and margin_pct are null only from buyouts_unpriced_share 0.02; null – the day is not computed' +
        perMarketplace({ ozon: '. Also true, with buyouts_unpriced_qty null, when the sale accruals of Ozon are not loaded for the day (accruals_loaded): the buyouts are unknown and every metric over them is null' }),
    }),
    buyouts_unpriced_qty: z.number().int().nullable().meta({ description: 'Buyout units of the day without a buyer price; null – the day is not computed or its buyouts are unknown' }),
    returns_unpriced_qty: z.number().int().nullable().meta({ description: 'Return units of the day without a buyer price; null – the day is not computed' }),
  })
  .meta({ id: 'DailyPoint' });

export const DailyData = z
  .object({
    metrics: z.array(z.string()),
    product_id: z.number().int().nullable(),
    series: z.array(Point),
    previous: z.array(Point).nullable().meta({ description: 'Previous period, same length (compare=true)' }),
    accruals_loaded: orNull(AccrualsLoaded),
  })
  .meta({ id: 'DailyData' });
export type DailyData = z.infer<typeof DailyData>;
export const DailyResponse = envelope(DailyData).meta({ id: 'DailyResponse' });

type Point = z.infer<typeof Point>;

/** The buyouts of the day are unknown: no loaded accruals of Ozon (buyouts.ts). */
export const buyoutsUnknownOn = (p: Pick<Point, 'buyouts_incomplete' | 'buyouts_unpriced_qty'>): boolean => p.buyouts_incomplete === true && p.buyouts_unpriced_qty === null;

const NULLABLE_COUNTS = new Set<DayMetric>(['views', 'add_to_cart']);
/** Ledger metrics (0026): null on a cabinet day without a loaded financial report. */
const LEDGER = new Set<DayMetric>(['commission', 'logistics', 'storage', 'penalties', 'acquiring', 'other_fees', 'payout', 'margin', 'margin_pct']);

async function series(
  db: Db,
  from: string,
  to: string,
  metrics: readonly DayMetric[],
  // ozon: the series holds Ozon figures.
  src: ({ kind: 'product'; id: number } | { kind: 'all' } | { kind: 'mp'; mp: 'wb' | 'ozon' }) & { ozon: boolean },
): Promise<Point[]> {
  // The flag of a partial seller-price base comes with every series, asked for or not.
  const col = (m: DayMetric): string => metricAggSql(m, 'm', 'day');
  const cols = [
    ...metrics.map((m) => `${col(m)} as ${m}`),
    `${col('orders_unpriced_qty')} as unpriced_flag_`,
    `${col('orders_unpriced_share')} as unpriced_share_`,
    `${col('buyouts_unpriced_qty')} as unpriced_buyouts_`,
    `${col('returns_unpriced_qty')} as unpriced_returns_`,
  ].join(', ');
  let text: string;
  const params: (string | number)[] = [from, to];
  if (src.kind === 'product') {
    text = `select m.day, ${cols} from mart.product_day m where m.day between $1::date and $2::date and m.product_id = $3 group by m.day`;
    params.push(src.id);
  } else if (src.kind === 'mp') {
    text = `select m.day, ${cols} from mart.account_day m where m.day between $1::date and $2::date and m.marketplace::text = $3 group by m.day`;
    params.push(src.mp);
  } else {
    text = `select m.day, ${cols} from mart.total_day m where m.day between $1::date and $2::date group by m.day`;
  }
  const rows = await db.unsafe<Record<string, string | Date | null>[]>(text, params);
  const byDay = new Map<string, Record<string, string | Date | null>>();
  for (const r of rows) if (r.day) byDay.set(dayOf(r.day), r);
  // Days on which a cabinet of the series has no loaded report (core.finance_day only, 0028):
  // the ledger there is unknown, not 0 – whether or not a mart row exists, and whatever an old
  // mart row still holds.
  const unreported = new Set<string>();
  // The same days of an Ozon cabinet: its buyouts are unknown too (buyouts.ts).
  const noBuyouts = new Set<string>();
  const ozon = src.ozon && hasMarketplace('ozon');
  if (ozon || metrics.some((m) => LEDGER.has(m))) {
    const gaps = await db.unsafe<{ day: string | Date; ozon: boolean }[]>(
      `select g.d::date as day, bool_or(a.marketplace = 'ozon') as ozon
       from generate_series($1::date, $2::date, interval '1 day') g(d) cross join core.account a
       where ($3::text = 'all' or ($3 = 'mp' and a.marketplace::text = $4)
              or ($3 = 'product' and a.id = (select p.account_id from core.product p where p.id = $5::bigint)))
         and not exists (select 1 from core.finance_day f where f.account_id = a.id and f.day = g.d::date)
       group by 1`,
      [from, to, src.kind, src.kind === 'mp' ? src.mp : '', src.kind === 'product' ? src.id : 0],
    );
    for (const g of gaps) {
      unreported.add(dayOf(g.day));
      if (ozon && g.ozon) noBuyouts.add(dayOf(g.day));
    }
  }
  const noAds: ReadonlySet<string> = src.ozon && metrics.some((m) => AD_METRICS.has(m)) ? await ozonAdsUnknown(db, { from, to }) : new Set();
  const out: Point[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = byDay.get(d);
    const values: Record<string, number | null> = {};
    for (const m of metrics) {
      const v = r?.[m];
      if ((LEDGER.has(m) && unreported.has(d)) || (BUYOUT_METRICS.has(m) && noBuyouts.has(d)) || (AD_METRICS.has(m) && noAds.has(d))) values[m] = null;
      else if (r) values[m] = v instanceof Date ? null : num(v);
      // A product without a mart row that day had no activity: sums are 0. A missing
      // total/account row means the day was not computed: null.
      else values[m] = src.kind === 'product' && !isRatio(m) && !NULLABLE_COUNTS.has(m) ? 0 : null;
    }
    const count = (u: string | Date | null | undefined): number | null => (r ? (u instanceof Date ? null : num(u)) : src.kind === 'product' ? 0 : null);
    const computed = r !== undefined || src.kind === 'product';
    const orders = count(r?.unpriced_flag_);
    const unknown = noBuyouts.has(d);
    const buyouts = unknown ? null : count(r?.unpriced_buyouts_);
    const returns = count(r?.unpriced_returns_);
    out.push({
      day: d,
      values,
      incomplete: computed ? (orders ?? 0) > 0 : null,
      orders_unpriced_qty: orders,
      orders_unpriced_share: r && !(r.unpriced_share_ instanceof Date) ? num(r.unpriced_share_) : null,
      buyouts_incomplete: unknown ? true : computed ? (buyouts ?? 0) + (returns ?? 0) > 0 : null,
      buyouts_unpriced_qty: buyouts,
      returns_unpriced_qty: returns,
    });
  }
  return out;
}

/** Does the product exist (and belong to `marketplace`, when one is given and not 'all')? */
export async function productExists(db: Db, id: number, marketplace: 'all' | 'wb' | 'ozon' = 'all'): Promise<boolean> {
  const mp = scopeOf(marketplace);
  const r = await db<{ id: string }[]>`
    select id from core.product where id = ${id} and (${mp} = 'all' or marketplace::text = ${mp})`;
  return r.length > 0;
}

export async function getDaily(db: Db, input: DailyInput, ctx: Ctx): Promise<Envelope<DailyData>> {
  const p = resolvePeriod(input, input.compare, ctx.now);
  const productId = input.product_id ?? null;
  const mp = scopeOf(input.marketplace);
  // A product of another marketplace than the filter is not found.
  if (productId !== null && !(await productExists(db, productId, input.marketplace))) {
    throw new QueryError('not_found', 'product not found');
  }
  const src =
    productId !== null
      ? ({ kind: 'product', id: productId, ozon: hasMarketplace('ozon') && (await productExists(db, productId, 'ozon')) } as const)
      : mp === 'all'
        ? ({ kind: 'all', ozon: true } as const)
        : ({ kind: 'mp', mp, ozon: mp === 'ozon' } as const);
  // After the check both periods are independent reads: one round trip, not two. The check stays
  // first: a missing product is a 404 even when the mart is slow or times out for it.
  const [cur, prev, accruals] = await Promise.all([
    series(db, p.from, p.to, input.metrics, src),
    p.compare ? series(db, p.compare.from, p.compare.to, input.metrics, src) : Promise.resolve(null),
    src.ozon ? getAccrualsLoaded(db, 'ozon', productId) : Promise.resolve(null),
  ]);
  return wrap(db, p, { metrics: [...input.metrics], product_id: productId, series: cur, previous: prev, accruals_loaded: accruals }, ctx);
}

export async function getProductDaily(
  db: Db,
  id: number,
  input: ProductDailyInput,
  ctx: Ctx,
): Promise<Envelope<DailyData>> {
  return getDaily(db, { ...input, product_id: id }, ctx);
}
