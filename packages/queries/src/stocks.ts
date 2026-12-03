// GET /stocks, MCP get_stocks: last stock snapshot per product and warehouse, demand over the
// last 14 full days (mart.product_day), days of cover and flags (docs/architecture.md 4.3).
// The warehouses of the marketplace and the seller's own ones (FBS, migration 0032) add up.
import { z } from 'zod';

import { type Ctx, type Envelope, envelope, Page, scopeOf, wrap } from './common.ts';
import type { Db } from './db.ts';
import { MarketplaceFilter, pageFields } from './period.ts';
import { addDays, boolParam, intParam, Marketplace, mskDate, num, num0 } from './util.ts';

export const DEMAND_DAYS = 14;

/**
 * Rows of the last snapshot of one product (an SQL expression), of each kind of warehouses by its own
 * last day: two jobs load them, and one may stand a day behind the other. An index probe per kind
 * (stock_snapshot_kind_idx), not a scan of the history.
 */
export const lastStock = (product: string): string => `(
    select s.* from (values (false), (true)) k(own)
    cross join lateral (select max(m.snapshot_date) as d from core.stock_snapshot m
                        where m.product_id = ${product} and m.seller_warehouse = k.own) l
    join core.stock_snapshot s on s.product_id = ${product} and s.seller_warehouse = k.own and s.snapshot_date = l.d)`;

export const SellerWarehouse = z.boolean().meta({
  description: "true: a warehouse of the seller (FBS, goods at the seller's own place); false: a warehouse of the marketplace",
});

export const StocksInput = z.object({
  marketplace: MarketplaceFilter.default('all'),
  ...pageFields,
  low_only: boolParam().default(false).meta({ description: 'Only products that run out within days_threshold or are out of stock with demand' }),
  days_threshold: intParam(1, 365).default(14).meta({ description: 'Days of cover below which stock is low' }),
});
export type StocksInput = z.infer<typeof StocksInput>;

const Warehouse = z
  .object({
    warehouse: z.string(),
    seller_warehouse: SellerWarehouse,
    available: z.number().int(),
    in_way_to_client: z.number().int().nullable(),
    in_way_from_client: z.number().int().nullable(),
  })
  .meta({ id: 'StockWarehouse' });

const StockItem = z
  .object({
    product_id: z.number().int(),
    marketplace: Marketplace,
    title: z.string().nullable(),
    offer_id: z.string().nullable(),
    snapshot_date: z.string().meta({ description: 'Day of the snapshot; of the older one when the two kinds of warehouses with goods stand at different days' }),
    snapshot_at: z.string(),
    available: z.number().int().meta({ description: "Units to sell on all warehouses, the marketplace's and the seller's own" }),
    in_way_to_client: z.number().int(),
    in_way_from_client: z.number().int(),
    avg_daily_orders_14d: z.number(),
    days_of_stock: z.number().nullable().meta({ description: 'available / avg_daily_orders_14d; null without demand' }),
    low: z.boolean().meta({ description: 'days_of_stock < days_threshold' }),
    out_of_stock_with_demand: z.boolean().meta({ description: 'available = 0 while there were orders in 14 days' }),
    warehouses: z.array(Warehouse),
  })
  .meta({ id: 'StockItem' });

export const StocksData = z
  .object({
    demand_window: z.object({ from: z.string(), to: z.string() }),
    items: z.array(StockItem),
    page: Page,
    totals: z.array(
      z.object({
        marketplace: Marketplace,
        products: z.number().int(),
        available: z.number().int(),
        low: z.number().int(),
        out_of_stock_with_demand: z.number().int(),
        snapshot_at: z.string().meta({ description: 'When the stock of the marketplace was read last (ISO 8601): the older of the two kinds of warehouses that have goods' }),
      }),
    ),
  })
  .meta({ id: 'StocksData' });
export type StocksData = z.infer<typeof StocksData>;
export const StocksResponse = envelope(StocksData).meta({ id: 'StocksResponse' });

interface Row {
  product_id: string;
  marketplace: 'wb' | 'ozon';
  title: string | null;
  offer_id: string | null;
  snapshot_date: string;
  snapshot_at: Date;
  available: string;
  to_client: string;
  from_client: string;
  per_day: string;
  days_of_stock: string | null;
  low: boolean;
  oos: boolean;
  warehouses: { warehouse: string; seller_warehouse: boolean; available: number; in_way_to_client: number | null; in_way_from_client: number | null }[];
  total_rows: string;
}

const BASE = `
  with st as (
    -- The age of the figure is the age of its oldest part that has goods.
    select s.product_id,
           coalesce(min(s.snapshot_date) filter (where s.available > 0), max(s.snapshot_date)) as snapshot_date,
           coalesce(min(s.kind_at) filter (where s.available > 0), max(s.kind_at)) as snapshot_at,
           max(s.kind_at) filter (where s.available > 0 and not s.seller_warehouse) as mp_at,
           max(s.kind_at) filter (where s.available > 0 and s.seller_warehouse) as own_at,
           sum(s.available)::bigint as available,
           coalesce(sum(s.in_way_to_client), 0)::bigint as to_client,
           coalesce(sum(s.in_way_from_client), 0)::bigint as from_client,
           jsonb_agg(jsonb_build_object('warehouse', s.warehouse, 'seller_warehouse', s.seller_warehouse, 'available', s.available,
             'in_way_to_client', s.in_way_to_client, 'in_way_from_client', s.in_way_from_client)
             order by s.available desc, s.warehouse, s.seller_warehouse) as warehouses
    from (select r.*, max(r.snapshot_at) over (partition by r.product_id, r.seller_warehouse) as kind_at
          from core.product p cross join lateral ${lastStock('p.id')} r) s
    group by s.product_id),
  dm as (
    select m.product_id, sum(m.orders_qty)::numeric / ${DEMAND_DAYS} as per_day
    from mart.product_day m where m.day between $1::date and $2::date group by m.product_id),
  x as (
    select st.product_id, p.marketplace::text as marketplace, p.title, p.offer_id, st.snapshot_date::text as snapshot_date,
           st.snapshot_at, st.available, st.to_client, st.from_client, round(coalesce(dm.per_day, 0), 2) as per_day,
           round(st.available / nullif(dm.per_day, 0), 1) as days_of_stock,
           coalesce(st.available / nullif(dm.per_day, 0) < $3, false) as low,
           (st.available = 0 and coalesce(dm.per_day, 0) > 0) as oos,
           st.warehouses, st.mp_at, st.own_at
    from st join core.product p on p.id = st.product_id
    left join dm on dm.product_id = st.product_id
    where ($4 = 'all' or p.marketplace::text = $4))`;

export async function getStocks(db: Db, input: StocksInput, ctx: Ctx): Promise<Envelope<StocksData>> {
  const yesterday = addDays(mskDate(ctx.now), -1);
  const from = addDays(yesterday, -(DEMAND_DAYS - 1));
  const params = [from, yesterday, input.days_threshold, scopeOf(input.marketplace)];
  // The page and the per-marketplace totals are independent reads of the same CTE.
  const pageQuery = db.unsafe<Row[]>(
    `${BASE}
     select x.*, count(*) over () as total_rows from x
     where not $5::boolean or x.low or x.oos
     order by x.days_of_stock asc nulls last, x.available desc, x.product_id
     limit $6 offset $7`,
    [...params, input.low_only, input.limit, input.offset],
  );
  const totalsQuery = db.unsafe<{ marketplace: 'wb' | 'ozon'; products: string; available: string; low: string; oos: string; snapshot_at: Date }[]>(
    `${BASE}
     select x.marketplace, count(*) as products, coalesce(sum(x.available), 0) as available,
            count(*) filter (where x.low) as low, count(*) filter (where x.oos) as oos,
            coalesce(least(max(x.mp_at), max(x.own_at)), max(x.snapshot_at)) as snapshot_at
     from x group by x.marketplace order by x.marketplace`,
    params,
  );
  const [rows, totals] = await Promise.all([pageQuery, totalsQuery]);
  let total = rows[0] ? num0(rows[0].total_rows) : 0;
  if (!rows[0] && input.offset > 0) {
    const t = await db.unsafe<{ n: string }[]>(`${BASE} select count(*) as n from x where not $5::boolean or x.low or x.oos`, [
      ...params,
      input.low_only,
    ]);
    total = num0(t[0]?.n);
  }
  return wrap(
    db,
    null,
    {
      demand_window: { from, to: yesterday },
      items: rows.map((r) => ({
        product_id: Number(r.product_id),
        marketplace: r.marketplace,
        title: r.title,
        offer_id: r.offer_id,
        snapshot_date: r.snapshot_date,
        snapshot_at: r.snapshot_at.toISOString(),
        available: num0(r.available),
        in_way_to_client: num0(r.to_client),
        in_way_from_client: num0(r.from_client),
        avg_daily_orders_14d: num0(r.per_day),
        days_of_stock: num(r.days_of_stock),
        low: r.low,
        out_of_stock_with_demand: r.oos,
        warehouses: r.warehouses,
      })),
      page: { limit: input.limit, offset: input.offset, total },
      totals: totals.map((t) => ({
        marketplace: t.marketplace,
        products: num0(t.products),
        available: num0(t.available),
        low: num0(t.low),
        out_of_stock_with_demand: num0(t.oos),
        snapshot_at: t.snapshot_at.toISOString(),
      })),
    },
    ctx,
  );
}
