// GET /daily, GET /products/{id}/daily, MCP get_daily_series: per-day series of chosen metrics
// from mart.total_day (all), mart.account_day (one marketplace) or mart.product_day (product).
import { z } from 'zod';

import { type Ctx, type Envelope, envelope, QueryError, wrap } from './common.ts';
import type { Db } from './db.ts';
import { DAY_METRICS, type DayMetric, isRatio, metricAggSql } from './metrics.ts';
import { periodFields, periodRefine, resolvePeriod } from './period.ts';
import { addDays, dayOf, intParam, listParam, num } from './util.ts';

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
  })
  .meta({ id: 'DailyPoint' });

export const DailyData = z
  .object({
    metrics: z.array(z.string()),
    product_id: z.number().int().nullable(),
    series: z.array(Point),
    previous: z.array(Point).nullable().meta({ description: 'Previous period, same length (compare=true)' }),
  })
  .meta({ id: 'DailyData' });
export type DailyData = z.infer<typeof DailyData>;
export const DailyResponse = envelope(DailyData).meta({ id: 'DailyResponse' });

type Point = z.infer<typeof Point>;

const NULLABLE_COUNTS = new Set<DayMetric>(['views', 'add_to_cart']);

async function series(
  db: Db,
  from: string,
  to: string,
  metrics: readonly DayMetric[],
  src: { kind: 'product'; id: number } | { kind: 'all' } | { kind: 'mp'; mp: 'wb' | 'ozon' },
): Promise<Point[]> {
  const cols = metrics.map((m) => `${metricAggSql(m)} as ${m}`).join(', ');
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
  const out: Point[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = byDay.get(d);
    const values: Record<string, number | null> = {};
    for (const m of metrics) {
      const v = r?.[m];
      if (r) values[m] = v instanceof Date ? null : num(v);
      // A product without a mart row that day had no activity: sums are 0. A missing
      // total/account row means the day was not computed: null.
      else values[m] = src.kind === 'product' && !isRatio(m) && !NULLABLE_COUNTS.has(m) ? 0 : null;
    }
    out.push({ day: d, values });
  }
  return out;
}

/** Does the product exist (and belong to `marketplace`, when one is given and not 'all')? */
export async function productExists(db: Db, id: number, marketplace: 'all' | 'wb' | 'ozon' = 'all'): Promise<boolean> {
  const r = await db<{ id: string }[]>`
    select id from core.product where id = ${id} and (${marketplace} = 'all' or marketplace::text = ${marketplace})`;
  return r.length > 0;
}

export async function getDaily(db: Db, input: DailyInput, ctx: Ctx): Promise<Envelope<DailyData>> {
  const p = resolvePeriod(input, input.compare, ctx.now);
  const productId = input.product_id ?? null;
  const src =
    productId !== null
      ? ({ kind: 'product', id: productId } as const)
      : input.marketplace === 'all'
        ? ({ kind: 'all' } as const)
        : ({ kind: 'mp', mp: input.marketplace } as const);
  // The check goes first: a missing product (or one of another marketplace than the
  // filter) is a 404 even when the mart is slow or times out for it.
  if (productId !== null && !(await productExists(db, productId, input.marketplace))) {
    throw new QueryError('not_found', 'product not found');
  }
  // Then both periods are independent reads: one round trip, not two.
  const [cur, prev] = await Promise.all([
    series(db, p.from, p.to, input.metrics, src),
    p.compare ? series(db, p.compare.from, p.compare.to, input.metrics, src) : Promise.resolve(null),
  ]);
  return wrap(db, p, { metrics: [...input.metrics], product_id: productId, series: cur, previous: prev }, ctx);
}

export async function getProductDaily(
  db: Db,
  id: number,
  input: ProductDailyInput,
  ctx: Ctx,
): Promise<Envelope<DailyData>> {
  return getDaily(db, { ...input, product_id: id }, ctx);
}
