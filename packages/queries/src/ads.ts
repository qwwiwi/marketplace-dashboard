// GET /ads/campaigns and /ads/campaigns/{marketplace}/{campaign_id}, MCP list_campaigns /
// get_campaign: campaigns with metrics from core.ad_stat_daily (conversion_type direct, as
// in mart), totals and unallocated spend from mart.account_day.
//
// Campaign ДРР is counted from orders at the limit price. Only the ad
// report ties an order to a campaign (core.order_line has no campaign), and its money is in the
// ad cabinet's own price. So the base is the report's order count × the limit price of one unit
// of the advertised product (pricedAds).
import { z } from 'zod';

import { Change, change, type Ctx, type Envelope, envelope, Page, QueryError, scopeOf, wrap } from './common.ts';
import type { Db } from './db.ts';
import { perMarketplace } from './marketplaces.ts';
import { martOrdersSum, martUnpriced } from './metrics.ts';
import { adsUnknown, ozonAdsUnknown } from './ozon-ads.ts';
import { pageFields, periodFields, periodRefine, resolvePeriod } from './period.ts';
import { hidesBase, knownAmount, knownAmountSql, unpricedShare } from './unpriced.ts';
import { addDays, intParam, Marketplace, num, num0, orNull, sameShape } from './util.ts';

export const CampaignsInput = z
  .object({
    ...periodFields,
    ...pageFields,
    status: z.enum(['active', 'paused', 'finished', 'other']).optional().meta({ description: 'Campaign status filter' }),
  })
  .superRefine(periodRefine);
export type CampaignsInput = z.infer<typeof CampaignsInput>;

export const CampaignInput = z
  .object({
    ...periodFields,
    account_id: intParam(1, 32_767)
      .optional()
      .meta({ description: 'Cabinet (core.account id); required only when the campaign id exists in several cabinets of the marketplace' }),
  })
  .superRefine(periodRefine);
export type CampaignInput = z.infer<typeof CampaignInput>;

export const CampaignPath = z.object({
  marketplace: Marketplace,
  campaign_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .meta({ description: 'Campaign id of the marketplace', param: { name: 'campaign_id', in: 'path' } }),
});
export type CampaignPath = z.infer<typeof CampaignPath>;

const AdStats = z
  .object({
    spend: z.number(),
    views: z.number().nullable(),
    clicks: z.number().nullable(),
    add_to_cart: z.number().nullable(),
    orders: z.number().nullable(),
    orders_amount: z.number().nullable().meta({
      description: 'Money of the orders as the ad cabinet reports it, in its own price; informational, not the base of drr',
    }),
    orders_sum: z.number().nullable().meta({
      description:
        'Base of drr, an estimate at the limit price (предельная цена): orders of the ad report × the limit price of one unit of the product – the average of its priced order lines of the same day, else of the whole period; the known part while orders_unpriced_qty > 0, null while no order has a price',
    }),
    orders_unpriced_qty: z.number().int().nullable().meta({
      description:
        'Orders of the ad report without a known limit price (no product, or no priced order of it on the day and in the period); above 0 – orders_sum is the known part',
    }),
    orders_unpriced_share: z.number().nullable().meta({ description: 'orders_unpriced_qty / orders; from 0.02 drr is null' }),
    ctr: z.number().nullable().meta({ description: 'clicks / views' }),
    cpc: z.number().nullable().meta({ description: 'spend / clicks, RUB' }),
    drr: z.number().nullable().meta({ description: 'spend / orders_sum (priced orders at the limit price); null from orders_unpriced_share 0.02' }),
    cpm: z.number().nullable().meta({ description: 'spend / views × 1000, RUB' }),
    cr: z.number().nullable().meta({ description: 'orders / clicks' }),
    cart_rate: z.number().nullable().meta({ description: `add_to_cart / clicks, over the rows that report carts${perMarketplace({ wb: ' (WB)', ozon: '; null for Ozon' })}` }),
    cost_per_cart: z.number().nullable().meta({ description: 'spend / add_to_cart over the rows that report carts, RUB' }),
    cost_per_order: z.number().nullable().meta({ description: 'spend / orders, RUB' }),
  })
  .meta({ id: 'AdStats' });
type AdStats = z.infer<typeof AdStats>;

const AD_CHANGE_KEYS = [
  'spend', 'views', 'clicks', 'add_to_cart', 'orders', 'orders_sum', 'ctr', 'cpc', 'cpm', 'cr', 'cart_rate', 'cost_per_cart',
  'cost_per_order', 'drr',
] as const;

const CampaignInfo = {
  marketplace: Marketplace,
  account_id: z.number().int(),
  campaign_id: z.string(),
  name: z.string().nullable(),
  type: z.string().nullable(),
  status: z.string().nullable(),
  payment_model: z.string().nullable(),
};

const CampaignRow = z
  .object({ ...CampaignInfo, stats: AdStats, previous: orNull(AdStats) })
  .meta({ id: 'CampaignRow' });

export const CampaignsData = z
  .object({
    items: z.array(CampaignRow),
    page: Page,
    totals: z.object({
      ad_spend: z.number().nullable().meta({ description: 'Sum of ad_spend in mart (all campaigns, unallocated included); null while the ad report is not loaded' }),
      ad_spend_unallocated: z.number().nullable().meta({ description: 'Spend without a product breakdown; null like ad_spend' }),
      orders_sum: z.number().nullable().meta({ description: 'Orders at the seller price; partial while orders_unpriced_qty > 0, null while no order has a price (unknown, not 0)' }),
      orders_unpriced_qty: z.number().int().meta({ description: 'Ordered units without a seller price; above 0 – orders_sum is the known part' }),
      orders_unpriced_share: z.number().nullable().meta({ description: 'orders_unpriced_qty / ordered units; from 0.02 drr is null' }),
      drr: z.number().nullable().meta({ description: 'ad_spend / orders_sum of the period; null from orders_unpriced_share 0.02' }),
    }),
  })
  .meta({ id: 'CampaignsData' });
export type CampaignsData = z.infer<typeof CampaignsData>;
export const CampaignsResponse = envelope(CampaignsData).meta({ id: 'CampaignsResponse' });

export const CampaignData = z
  .object({
    campaign: z.object(CampaignInfo),
    stats: AdStats,
    previous: orNull(AdStats),
    daily: z.array(
      AdStats.extend({
        day: z.string(),
        collected: z.boolean().meta({ description: 'The cabinet has statistics on this day (day >= history_from)' }),
        spend: z.number().nullable().meta({ description: 'null on a day not collected yet; 0 – a collected day without spend' }),
      }),
    ),
    history_from: z.string().nullable().meta({ description: 'First day with collected ad statistics of the cabinet' }),
    current_partial: z.boolean().meta({ description: 'The period starts before history_from' }),
    previous_partial: z.boolean().meta({ description: 'The previous period starts before history_from: no change is computed' }),
    change: orNull(z.object(sameShape(AD_CHANGE_KEYS, Change))).meta({
      description: 'Change against the previous period; null without comparison or when a period is not covered by the collected history',
    }),
    products: z.array(
      AdStats.extend({
        product_id: z.number().int().nullable().meta({ description: 'null – spend without a product breakdown' }),
        title: z.string().nullable(),
      }),
    ),
  })
  .meta({ id: 'CampaignData' });
export type CampaignData = z.infer<typeof CampaignData>;
export const CampaignResponse = envelope(CampaignData).meta({ id: 'CampaignResponse' });

interface StatRow {
  spend: string | null;
  views: string | null;
  clicks: string | null;
  add_to_cart: string | null;
  orders: string | null;
  orders_amount: string | null;
  orders_sum: string | null;
  orders_unpriced_qty: string | null;
  cart_clicks: string | null;
  cart_spend: string | null;
}

const AD_UNPRICED = 'coalesce(sum(s.orders) filter (where s.limit_sum is null), 0)';
/** The base of campaign ДРР over the rows of pricedAds; null without rows or without any price. */
export const AD_BASE_COLS = `case when count(*) > 0 then ${knownAmountSql('round(coalesce(sum(s.limit_sum), 0), 2)', AD_UNPRICED, 'sum(s.orders)')} end as orders_sum,
  case when count(*) > 0 then ${AD_UNPRICED} end as orders_unpriced_qty`;

/** Clicks and spend of the rows that report carts: the only base of the cart ratios. */
export const AD_CART_COLS = `sum(s.clicks) filter (where s.add_to_cart is not null) as cart_clicks,
  sum(s.spend) filter (where s.add_to_cart is not null) as cart_spend`;

/** Aggregates over the rows of pricedAds; null without rows. */
const STAT_COLS = `sum(s.spend) as spend, sum(s.views) as views, sum(s.clicks) as clicks,
  sum(s.add_to_cart) as add_to_cart, sum(s.orders) as orders, sum(s.orders_amount) as orders_amount,
  ${AD_BASE_COLS}, ${AD_CART_COLS}`;

/**
 * Direct ad rows of [from, to] (alias s), each with limit_sum: its orders × the limit price of one
 * unit of the product – mart.product_day of that day (priced units only), else the product's
 * average over the range. Null – orders whose limit price is not known. from, to – SQL
 * placeholders of this file, never values.
 */
export const pricedAds = (from: string, to: string): string => `(
  select s.*,
         case when coalesce(s.orders, 0) = 0 then 0
              else coalesce(s.orders * ${martOrdersSum('d')} / nullif(d.orders_qty - ${martUnpriced('d')}, 0),
                            s.orders * r.amount / nullif(r.qty, 0)) end as limit_sum
  from core.ad_stat_daily s
  left join mart.product_day d
    on d.day = s.stat_date and d.account_id = s.account_id and d.product_id = s.product_id
  left join (
    select m.account_id, m.product_id, sum(${martOrdersSum('m')}) as amount,
           sum(m.orders_qty - ${martUnpriced('m')}) as qty
    from mart.product_day m where m.day between ${from}::date and ${to}::date
    group by m.account_id, m.product_id) r
    on r.account_id = s.account_id and r.product_id = s.product_id
  where s.conversion_type = 'direct' and s.stat_date between ${from}::date and ${to}::date) s`;

export function r4(a: number | null, b: number | null): number | null {
  return a === null || b === null || b === 0 ? null : Math.round((a / b) * 10_000) / 10_000;
}

export const r2 = (v: number): number => Math.round(v * 100) / 100;

/** Money per unit; null without the money or the units. */
export function per(money: number | null, units: number | null, times = 1): number | null {
  return money === null || !units ? null : r2((money * times) / units);
}

function stats(r: Partial<StatRow> | undefined): AdStats {
  const spend = num0(r?.spend);
  const views = num(r?.views);
  const clicks = num(r?.clicks);
  const base = num(r?.orders_sum);
  const unpriced = num(r?.orders_unpriced_qty);
  const orders = num(r?.orders);
  const carts = num(r?.add_to_cart);
  return {
    spend,
    views,
    clicks,
    add_to_cart: carts,
    orders,
    orders_amount: num(r?.orders_amount),
    orders_sum: base,
    orders_unpriced_qty: unpriced,
    orders_unpriced_share: unpricedShare(unpriced, orders),
    ctr: r4(clicks, views),
    cpc: clicks ? Math.round((spend / clicks) * 100) / 100 : null,
    // No ДРР from 2% of unpriced orders.
    drr: hidesBase(unpriced, orders) ? null : r4(spend, base),
    cpm: per(spend, views, 1000),
    cr: r4(orders, clicks),
    cart_rate: r4(carts, num(r?.cart_clicks)),
    cost_per_cart: per(num(r?.cart_spend), carts),
    cost_per_order: per(spend, orders),
  };
}

/** First day of the collected ad statistics per cabinet. */
export async function adHistory(db: Db): Promise<{ account_id: number; marketplace: 'wb' | 'ozon'; first: string | null }[]> {
  const rows = await db<{ account_id: number; marketplace: 'wb' | 'ozon'; first: string | null }[]>`
    select a.id as account_id, a.marketplace::text as marketplace, min(s.stat_date)::text as first
    from core.account a left join core.ad_stat_daily s on s.account_id = a.id and s.conversion_type = 'direct'
    group by a.id, a.marketplace`;
  return rows.map((r) => ({ account_id: Number(r.account_id), marketplace: r.marketplace, first: r.first }));
}

interface CampaignDbRow {
  marketplace: 'wb' | 'ozon';
  account_id: number;
  campaign_id: string;
  name: string | null;
  type: string | null;
  status: string | null;
  payment_model: string | null;
}

function infoOf(r: CampaignDbRow): z.infer<z.ZodObject<typeof CampaignInfo>> {
  return {
    marketplace: r.marketplace,
    account_id: Number(r.account_id),
    campaign_id: r.campaign_id,
    name: r.name,
    type: r.type,
    status: r.status,
    payment_model: r.payment_model,
  };
}

interface ListRow extends CampaignDbRow, StatRow {
  total_rows: string;
  p_spend: string | null;
  p_views: string | null;
  p_clicks: string | null;
  p_add_to_cart: string | null;
  p_orders: string | null;
  p_orders_amount: string | null;
  p_orders_sum: string | null;
  p_orders_unpriced_qty: string | null;
  p_cart_clicks: string | null;
  p_cart_spend: string | null;
}

// Campaigns shown: with direct stats in the period, or active ones. $3, $4 are null without a
// comparison: the previous period then has no rows.
const LIST_SQL = `
  with cur as (
    select s.account_id, s.campaign_id, ${STAT_COLS}
    from ${pricedAds('$1', '$2')}
    group by s.account_id, s.campaign_id),
  prv as (
    select s.account_id, s.campaign_id, ${STAT_COLS}
    from ${pricedAds('$3', '$4')}
    group by s.account_id, s.campaign_id),
  x as (
    select a.marketplace::text as marketplace, c.account_id, c.campaign_id, c.name, c.type, c.status, c.payment_model,
           cur.spend, cur.views, cur.clicks, cur.add_to_cart, cur.orders, cur.orders_amount, cur.orders_sum,
           cur.orders_unpriced_qty, cur.cart_clicks, cur.cart_spend,
           prv.spend as p_spend, prv.views as p_views, prv.clicks as p_clicks, prv.add_to_cart as p_add_to_cart,
           prv.orders as p_orders, prv.orders_amount as p_orders_amount, prv.orders_sum as p_orders_sum,
           prv.orders_unpriced_qty as p_orders_unpriced_qty, prv.cart_clicks as p_cart_clicks, prv.cart_spend as p_cart_spend
    from core.ad_campaign c
    join core.account a on a.id = c.account_id
    left join cur on cur.account_id = c.account_id and cur.campaign_id = c.campaign_id
    left join prv on prv.account_id = c.account_id and prv.campaign_id = c.campaign_id
    where ($5 = 'all' or a.marketplace::text = $5)
      and ($6::text is null or c.status = $6)
      and (cur.campaign_id is not null or c.status = 'active'))`;

export async function listCampaigns(db: Db, input: CampaignsInput, ctx: Ctx): Promise<Envelope<CampaignsData>> {
  const p = resolvePeriod(input, input.compare, ctx.now);
  const mp = scopeOf(input.marketplace);
  const params = [p.from, p.to, p.compare?.from ?? null, p.compare?.to ?? null, mp, input.status ?? null];
  // The page and the totals of the mart are independent reads.
  const [rows, tot, unknownDays] = await Promise.all([
    db.unsafe<ListRow[]>(
      `${LIST_SQL}
       select x.*, count(*) over () as total_rows from x
       order by coalesce(x.spend, 0) desc, x.account_id, x.campaign_id
       limit $7 offset $8`,
      [...params, input.limit, input.offset],
    ),
    // Seller-price sum and its unpriced units read null-safe (rows not recomputed since 0022).
    db<{ ad_spend: string; un: string; orders_sum: string; unpriced: string; qty: string }[]>`
      select coalesce(sum(m.orders_qty), 0) as qty, coalesce(sum(m.ad_spend), 0) as ad_spend, coalesce(sum(m.ad_spend_unallocated), 0) as un,
             coalesce(sum(${db.unsafe(martOrdersSum('m'))}), 0) as orders_sum, coalesce(sum(${db.unsafe(martUnpriced('m'))}), 0) as unpriced
      from mart.account_day m
      where m.day between ${p.from}::date and ${p.to}::date and (${mp} = 'all' or m.marketplace::text = ${mp})`,
    mp === 'wb' ? Promise.resolve(new Set<string>()) : ozonAdsUnknown(db, p),
  ]);
  let total = rows[0] ? num0(rows[0].total_rows) : 0;
  if (!rows[0] && input.offset > 0) {
    const t = await db.unsafe<{ n: string }[]>(`${LIST_SQL} select count(*) as n from x`, params);
    total = num0(t[0]?.n);
  }
  const noAds = adsUnknown(unknownDays, p);
  const adSpend = noAds ? null : num0(tot[0]?.ad_spend);
  const unpriced = num0(tot[0]?.unpriced);
  const qty = num0(tot[0]?.qty);
  const ordersSum = knownAmount(num0(tot[0]?.orders_sum), unpriced, qty);
  return wrap(
    db,
    p,
    {
      items: rows.map((r) => ({
        ...infoOf(r),
        stats: stats(r),
        previous: p.compare
          ? stats({
              spend: r.p_spend,
              views: r.p_views,
              clicks: r.p_clicks,
              add_to_cart: r.p_add_to_cart,
              orders: r.p_orders,
              orders_amount: r.p_orders_amount,
              orders_sum: r.p_orders_sum,
              orders_unpriced_qty: r.p_orders_unpriced_qty,
              cart_clicks: r.p_cart_clicks,
              cart_spend: r.p_cart_spend,
            })
          : null,
      })),
      page: { limit: input.limit, offset: input.offset, total },
      totals: {
        ad_spend: adSpend,
        ad_spend_unallocated: noAds ? null : num0(tot[0]?.un),
        orders_sum: ordersSum,
        orders_unpriced_qty: unpriced,
        orders_unpriced_share: unpricedShare(unpriced, qty),
        drr: hidesBase(unpriced, qty) ? null : r4(adSpend, ordersSum),
      },
    },
    ctx,
  );
}

export async function getCampaign(db: Db, path: CampaignPath, input: CampaignInput, ctx: Ctx): Promise<Envelope<CampaignData>> {
  const p = resolvePeriod(input, input.compare, ctx.now);
  // The campaign is named by its path; neither it nor the filter may be a marketplace not here.
  scopeOf(path.marketplace);
  scopeOf(input.marketplace);
  const found = await db<CampaignDbRow[]>`
    select a.marketplace::text as marketplace, c.account_id, c.campaign_id, c.name, c.type, c.status, c.payment_model
    from core.ad_campaign c join core.account a on a.id = c.account_id
    where a.marketplace::text = ${path.marketplace} and c.campaign_id = ${path.campaign_id}
      and (${input.account_id ?? null}::int is null or c.account_id = ${input.account_id ?? null}::int)
    order by c.account_id limit 2`;
  const c = found[0];
  if (!c) throw new QueryError('not_found', 'campaign not found');
  // Never pick one of several cabinets silently.
  if (found.length > 1) {
    throw new QueryError('invalid_params', 'campaign_id exists in several cabinets of this marketplace: pass account_id');
  }
  const base = `from ${pricedAds('$3', '$4')} where s.account_id = $1 and s.campaign_id = $2`;
  const total = async (from: string, to: string): Promise<AdStats> => {
    const r = await db.unsafe<StatRow[]>(`select ${STAT_COLS} ${base}`, [c.account_id, c.campaign_id, from, to]);
    return stats(r[0]);
  };
  // Totals of both periods, the days, the products and the start of the statistics are
  // independent reads: one round trip.
  const [current, previous, byDay, products, history] = await Promise.all([
    total(p.from, p.to),
    p.compare ? total(p.compare.from, p.compare.to) : Promise.resolve(null),
    db.unsafe<(StatRow & { day: string })[]>(`select s.stat_date::text as day, ${STAT_COLS} ${base} group by s.stat_date`, [
      c.account_id,
      c.campaign_id,
      p.from,
      p.to,
    ]),
    db.unsafe<(StatRow & { product_id: string | null; title: string | null })[]>(
      `select s.product_id, (select pr.title from core.product pr where pr.id = s.product_id) as title, ${STAT_COLS}
       ${base} group by s.product_id order by sum(s.spend) desc, s.product_id nulls last`,
      [c.account_id, c.campaign_id, p.from, p.to],
    ),
    adHistory(db),
  ]);
  const first = history.find((h) => h.account_id === Number(c.account_id))?.first ?? null;
  const dayMap = new Map(byDay.map((r) => [r.day, r]));
  const daily: CampaignData['daily'] = [];
  for (let d = p.from; d <= p.to; d = addDays(d, 1)) {
    // Before the cabinet's statistics start the spend is unknown, not 0.
    const collected = first !== null && d >= first;
    const s = stats(dayMap.get(d));
    daily.push({ day: d, ...s, collected, spend: collected ? s.spend : null });
  }
  const currentPartial = first === null || p.from < first;
  const previousPartial = p.compare !== null && (first === null || p.compare.from < first);
  let changed: CampaignData['change'] = null;
  if (previous && !previousPartial) {
    changed = {} as NonNullable<CampaignData['change']>;
    for (const k of AD_CHANGE_KEYS) {
      // From 2% of unpriced orders the change of the sum says nothing.
      const partial =
        k === 'orders_sum' && [current, previous].some((x) => hidesBase(x.orders_unpriced_qty, x.orders));
      changed[k] = partial ? change(null, null) : change(current[k], previous[k]);
    }
  }
  return wrap(
    db,
    p,
    {
      campaign: infoOf(c),
      stats: current,
      previous,
      history_from: first,
      current_partial: currentPartial,
      previous_partial: previousPartial,
      change: changed,
      daily,
      products: products.map((r) => ({
        product_id: r.product_id === null ? null : Number(r.product_id),
        title: r.title,
        ...stats(r),
      })),
    },
    ctx,
  );
}
