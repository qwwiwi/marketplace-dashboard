// GET /ads/overview, MCP get_ads_overview and the top of «Реклама»: every ad metric of the
// period per marketplace and in total, by day, the change against the previous equal period and
// the rankings by spend.
//
// Two sources of spend, both shown: mart.account_day.ad_spend (the figure of /summary, with the
// Ozon promotion that only accruals know) and the ad statistics (core.ad_stat_daily, direct),
// the only base of views, clicks, carts and orders – and so of CPC, CPM and the costs. ДРР =
// spend / all orders at the limit price (docs/architecture.md 2.6); ad_drr is the same for
// the orders of the ad report alone.
import { z } from 'zod';

import { AD_BASE_COLS, AD_CART_COLS, adHistory, per, pricedAds, r2, r4 } from './ads.ts';
import { Change, change, type Ctx, type Envelope, envelope, scopeOf, wrap } from './common.ts';
import type { Db } from './db.ts';
import { byMarketplace, MARKETPLACES, perMarketplace } from './marketplaces.ts';
import { martOrdersSum, martUnpriced } from './metrics.ts';
import { adsUnknown, ozonAdsUnknown } from './ozon-ads.ts';
import { periodFields, periodRefine, resolvePeriod } from './period.ts';
import { hidesBase, knownAmount, unpricedShare } from './unpriced.ts';
import { addDays, intParam, Marketplace, num, num0, orNull, sameShape } from './util.ts';

export const AdsOverviewInput = z
  .object({
    ...periodFields,
    top: intParam(1, 50).default(10).meta({ description: 'Rows of each ranking, 1..50' }),
  })
  .superRefine(periodRefine);
export type AdsOverviewInput = z.infer<typeof AdsOverviewInput>;

/** Metrics that carry a change against the previous period. */
export const AD_OVERVIEW_KEYS = [
  'spend', 'spend_campaigns', 'views', 'clicks', 'add_to_cart', 'orders', 'ctr', 'cpc', 'cpm', 'cr', 'cart_rate',
  'cost_per_cart', 'cost_per_order', 'orders_sum', 'drr', 'ad_orders_sum', 'ad_drr', 'charged',
] as const;
export type AdOverviewKey = (typeof AD_OVERVIEW_KEYS)[number];

const n = (description: string) => z.number().nullable().meta({ description });

const AdMetrics = z
  .object({
    spend: n(`Ad spend, RUB (mart: statistics${perMarketplace({ ozon: ' and Ozon promotion from accruals' })}); null without data`),
    spend_campaigns: n('Spend of the campaign statistics, RUB'),
    views: n('Impressions'),
    clicks: n('Clicks'),
    add_to_cart: n(`Carts of the ad report${perMarketplace({ wb: ' (WB only)' })}`),
    add_to_cart_partial: z.boolean().meta({ description: `Some rows report no carts${perMarketplace({ ozon: ' (Ozon)' })}: add_to_cart is the known part` }),
    orders: n('Orders of the ad report, pcs'),
    ctr: n('clicks / views'),
    cpc: n('spend_campaigns / clicks, RUB'),
    cpm: n('spend_campaigns / views × 1000, RUB'),
    cr: n('orders / clicks'),
    cart_rate: n('add_to_cart / clicks of the rows that report carts'),
    cost_per_cart: n('spend of the rows that report carts / add_to_cart, RUB'),
    cost_per_order: n('spend_campaigns / orders, RUB'),
    orders_sum: n('All orders at the limit price, RUB: base of drr; the known part while orders_unpriced_qty > 0, null while no order has a price'),
    orders_qty: n('All ordered units'),
    orders_unpriced_qty: z.number().int().meta({ description: 'Ordered units without a limit price' }),
    orders_unpriced_share: n('orders_unpriced_qty / orders_qty; from 0.02 drr is null'),
    drr: n('spend / orders_sum (priced orders); null from orders_unpriced_share 0.02'),
    ad_orders_sum: n('Orders of the ad report at the limit price, RUB; partial while ad_orders_unpriced_qty > 0, null while no order has a price'),
    ad_orders_unpriced_qty: z.number().int().meta({ description: 'Orders of the ad report without a known limit price' }),
    ad_orders_unpriced_share: n('ad_orders_unpriced_qty / orders; from 0.02 ad_drr is null'),
    ad_drr: n('spend_campaigns / ad_orders_sum (priced orders); null from ad_orders_unpriced_share 0.02'),
    charged: n(`Actual charges of the ${perMarketplace({ wb: 'WB ' })}cost history, RUB (informational); null ${perMarketplace({ ozon: 'for Ozon and ' })}without charges`),
  })
  .meta({ id: 'AdMetrics' });
export type AdMetrics = z.infer<typeof AdMetrics>;

const AdBlock = z
  .object({
    metrics: AdMetrics,
    previous: orNull(AdMetrics),
    change: orNull(z.object(sameShape(AD_OVERVIEW_KEYS, Change))).meta({
      description: 'Change against the previous period; null without comparison or while a period is not fully collected',
    }),
    history_from: z.string().nullable().meta({ description: 'First day with collected ad statistics (the latest start of the cabinets)' }),
    current_partial: z.boolean().meta({ description: 'The period starts before history_from, or there are no statistics' }),
    previous_partial: z.boolean().meta({ description: 'The previous period is not fully collected: no change' }),
  })
  .meta({ id: 'AdBlock' });
export type AdBlock = z.infer<typeof AdBlock>;

export const AdsOverviewData = z
  .object({
    total: AdBlock,
    ...byMarketplace(() => orNull(AdBlock)),
    daily: z.array(z.object({ day: z.string(), total: AdMetrics, ...byMarketplace(() => orNull(AdMetrics)) })),
    campaigns: z.object({
      total: z.number().int().meta({ description: 'Campaigns with statistics in the period' }),
      items: z.array(
        z.object({
          marketplace: Marketplace,
          account_id: z.number().int(),
          campaign_id: z.string(),
          name: z.string().nullable(),
          spend: z.number(),
          share: n('spend / spend_campaigns of the period (the campaign statistics); null above 1 while the sources disagree'),
          orders: n('Orders of the ad report'),
          orders_unpriced_qty: z.number().int().meta({ description: 'Orders of the ad report without a known limit price' }),
          orders_unpriced_share: n('orders_unpriced_qty / orders; from 0.02 ad_drr is null'),
          ad_drr: n('spend / orders of the campaign at the limit price; null from orders_unpriced_share 0.02'),
        }),
      ),
    }),
    products: z.object({
      total: z.number().int().meta({ description: 'Products with ad spend in the period' }),
      unallocated_spend: z.number().nullable().meta({ description: 'Spend without a product breakdown, RUB; null while the ad report is not loaded' }),
      items: z.array(
        z.object({
          product_id: z.number().int(),
          marketplace: Marketplace,
          title: z.string().nullable(),
          offer_id: z.string().nullable(),
          spend: z.number(),
          share: n('spend / spend of the period (mart, the same snapshot); null above 1 while the sources disagree'),
          orders_qty: n('All ordered units of the product'),
          orders_unpriced_qty: z.number().int().meta({ description: 'Ordered units of the product without a limit price' }),
          orders_unpriced_share: n('orders_unpriced_qty / orders_qty; from 0.02 drr is null'),
          drr: n('spend / orders of the product at the limit price; null from orders_unpriced_share 0.02'),
        }),
      ),
    }),
  })
  .meta({ id: 'AdsOverviewData' });
export type AdsOverviewData = z.infer<typeof AdsOverviewData>;
export const AdsOverviewResponse = envelope(AdsOverviewData).meta({ id: 'AdsOverviewResponse' });

const SUM_KEYS = [
  'spend', 'spend_c', 'views', 'clicks', 'orders', 'carts', 'no_cart_rows', 'cart_clicks', 'cart_spend', 'orders_sum',
  'orders_qty', 'unpriced', 'ad_sum', 'ad_unpriced', 'charged',
] as const;
/** Additive parts of a day of a marketplace; null – no source row. */
type Sums = Record<(typeof SUM_KEYS)[number], number | null>;

function add(list: readonly Sums[]): Sums {
  const out = {} as Sums;
  for (const k of SUM_KEYS) {
    let s: number | null = null;
    for (const x of list) if (x[k] !== null) s = (s ?? 0) + (x[k] ?? 0);
    out[k] = s;
  }
  return out;
}

const money = (v: number | null): number | null => (v === null ? null : r2(v));

function metricsOf(s: Sums): AdMetrics {
  const spend = money(s.spend);
  const spendC = money(s.spend_c);
  const unpriced = s.unpriced ?? 0;
  const adUnpriced = s.ad_unpriced ?? 0;
  const ordersSum = knownAmount(money(s.orders_sum), unpriced, s.orders_qty);
  const adSum = knownAmount(money(s.ad_sum), adUnpriced, s.orders);
  return {
    spend,
    spend_campaigns: spendC,
    views: s.views,
    clicks: s.clicks,
    add_to_cart: s.carts,
    add_to_cart_partial: (s.no_cart_rows ?? 0) > 0,
    orders: s.orders,
    ctr: r4(s.clicks, s.views),
    cpc: per(spendC, s.clicks),
    cpm: per(spendC, s.views, 1000),
    cr: r4(s.orders, s.clicks),
    cart_rate: r4(s.carts, s.cart_clicks),
    cost_per_cart: per(s.cart_spend, s.carts),
    cost_per_order: per(spendC, s.orders),
    orders_sum: ordersSum,
    orders_qty: s.orders_qty,
    orders_unpriced_qty: unpriced,
    orders_unpriced_share: unpricedShare(unpriced, s.orders_qty),
    // No ДРР from 2% of unpriced orders.
    drr: hidesBase(unpriced, s.orders_qty) ? null : r4(spend, ordersSum),
    ad_orders_sum: adSum,
    ad_orders_unpriced_qty: adUnpriced,
    ad_orders_unpriced_share: unpricedShare(adUnpriced, s.orders),
    ad_drr: hidesBase(adUnpriced, s.orders) ? null : r4(spendC, adSum),
    charged: money(s.charged),
  };
}

function changesOf(cur: AdMetrics, prev: AdMetrics): NonNullable<AdBlock['change']> {
  const out = {} as NonNullable<AdBlock['change']>;
  for (const k of AD_OVERVIEW_KEYS) {
    // A sum with a hidden base (or carts that miss rows) says nothing against another one.
    const partial =
      (k === 'orders_sum' && [cur, prev].some((x) => hidesBase(x.orders_unpriced_qty, x.orders_qty))) ||
      (k === 'ad_orders_sum' && [cur, prev].some((x) => hidesBase(x.ad_orders_unpriced_qty, x.orders))) ||
      (k === 'add_to_cart' && (cur.add_to_cart_partial || prev.add_to_cart_partial));
    out[k] = partial ? change(null, null) : change(cur[k], prev[k]);
  }
  return out;
}

type Mp = 'wb' | 'ozon';
type DaySums = Map<string, Sums>;
const dayKey = (day: string, mp: Mp): string => `${day}|${mp}`;

/** The sums of [from, to] by day and marketplace. */
async function readDays(db: Db, from: string, to: string, mp: string): Promise<DaySums> {
  const out: DaySums = new Map();
  const at = (day: string, m: Mp): Sums => {
    let s = out.get(dayKey(day, m));
    if (!s) {
      s = add([]);
      out.set(dayKey(day, m), s);
    }
    return s;
  };
  const stats = await db.unsafe<Record<string, string | null>[]>(
    `select s.stat_date::text as day, a.marketplace::text as marketplace, sum(s.spend) as spend_c, sum(s.views) as views,
            sum(s.clicks) as clicks, sum(s.orders) as orders, sum(s.add_to_cart) as carts,
            count(*) filter (where s.add_to_cart is null) as no_cart_rows, ${AD_CART_COLS}, ${AD_BASE_COLS}
     from ${pricedAds('$1', '$2')}
     join core.account a on a.id = s.account_id
     where $3 = 'all' or a.marketplace::text = $3
     group by 1, 2`,
    [from, to, mp],
  );
  for (const r of stats) {
    Object.assign(at(String(r.day), r.marketplace as Mp), {
      spend_c: num(r.spend_c), views: num(r.views), clicks: num(r.clicks), orders: num(r.orders), carts: num(r.carts),
      no_cart_rows: num(r.no_cart_rows), cart_clicks: num(r.cart_clicks), cart_spend: num(r.cart_spend),
      ad_sum: num(r.orders_sum), ad_unpriced: num(r.orders_unpriced_qty),
    });
  }
  const mart = await db.unsafe<Record<string, string | null>[]>(
    `select m.day::text as day, m.marketplace::text as marketplace, sum(m.ad_spend) as spend, sum(m.orders_qty) as orders_qty,
            sum(${martOrdersSum('m')}) as orders_sum, sum(${martUnpriced('m')}) as unpriced
     from mart.account_day m
     where m.day between $1::date and $2::date and ($3 = 'all' or m.marketplace::text = $3)
     group by 1, 2`,
    [from, to, mp],
  );
  for (const r of mart) {
    Object.assign(at(String(r.day), r.marketplace as Mp), {
      spend: num(r.spend), orders_qty: num(r.orders_qty), orders_sum: num(r.orders_sum), unpriced: num(r.unpriced),
    });
  }
  const charges = await db<{ day: string; charged: string }[]>`
    select operation_date::text as day, -sum(amount) as charged from core.finance_line
    where marketplace = 'wb' and source_type = 'adv.upd' and operation_date between ${from}::date and ${to}::date
      and ${mp} in ('all', 'wb')
    group by 1`;
  for (const r of charges) at(r.day, 'wb').charged = num(r.charged);
  return out;
}

function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** part / whole; null without a whole, and above 1 – the two sources are not in step. */
function shareOf(part: number, whole: number | null): number | null {
  const s = r4(part, whole);
  return s === null || s > 1 ? null : s;
}

/**
 * Every read of the overview comes from one snapshot: a sync between two of them
 * cannot make a share of one total shown against another. A caller's transaction is used as is.
 */
export async function getAdsOverview(db: Db, input: AdsOverviewInput, ctx: Ctx): Promise<Envelope<AdsOverviewData>> {
  if ('begin' in db) {
    // The cast: postgres.js types the result of a transaction as the unwrapped callback result.
    return (await db.begin('isolation level repeatable read read only', (tx) => readOverview(tx, input, ctx))) as Envelope<AdsOverviewData>;
  }
  return readOverview(db, input, ctx);
}

async function readOverview(db: Db, input: AdsOverviewInput, ctx: Ctx): Promise<Envelope<AdsOverviewData>> {
  const p = resolvePeriod(input, input.compare, ctx.now);
  const mp = scopeOf(input.marketplace);
  const markets: readonly Mp[] = mp === 'all' ? MARKETPLACES : [mp];
  const cur = await readDays(db, p.from, p.to, mp);
  const prev = p.compare ? await readDays(db, p.compare.from, p.compare.to, mp) : null;
  const history = await adHistory(db);
  const unknownDays: ReadonlySet<string> = markets.includes('ozon') ? await ozonAdsUnknown(db, p, p.compare) : new Set();

  /** The latest first day of the cabinets of a marketplace that have statistics. */
  const firstDay = (m: Mp): string | null =>
    history.reduce<string | null>((max, h) => (h.marketplace === m && h.first !== null && (max === null || h.first > max) ? h.first : max), null);
  const sumsOf = (src: DaySums, days: string[], list: readonly Mp[]): Sums => {
    const s = add(days.flatMap((d) => list.flatMap((m) => src.get(dayKey(d, m)) ?? [])));
    // A part of the spend is not the spend, and ДРР would rest on it.
    return list.includes('ozon') && days.some((d) => unknownDays.has(d)) ? { ...s, spend: null } : s;
  };
  const days = daysOf(p.from, p.to);
  const prevDays = p.compare ? daysOf(p.compare.from, p.compare.to) : [];

  const block = (list: readonly Mp[]): AdBlock => {
    const metrics = metricsOf(sumsOf(cur, days, list));
    const previous = prev ? metricsOf(sumsOf(prev, prevDays, list)) : null;
    // A marketplace that never advertised does not make the total partial.
    const firsts = list.map(firstDay).filter((f): f is string => f !== null);
    const from = firsts.length ? firsts.reduce((a, b) => (a > b ? a : b)) : null;
    const currentPartial = from === null || p.from < from;
    const previousPartial = p.compare !== null && (from === null || p.compare.from < from);
    return {
      metrics,
      previous,
      change: previous && !previousPartial ? changesOf(metrics, previous) : null,
      history_from: from,
      current_partial: currentPartial,
      previous_partial: previousPartial,
    };
  };
  const total = block(markets);
  const daily: AdsOverviewData['daily'] = days.map((day) => {
    const one = (m: Mp): AdMetrics | null => (markets.includes(m) ? metricsOf(sumsOf(cur, [day], [m])) : null);
    return { day, total: metricsOf(sumsOf(cur, [day], markets)), ...byMarketplace(one) };
  });

  // A campaign is a part of the campaign statistics, a product of the mart spend.
  const campaigns = await db.unsafe<Record<string, string | null>[]>(
    `with x as (
       select s.account_id, s.campaign_id, sum(s.spend) as spend, sum(s.orders) as orders, ${AD_BASE_COLS}
       from ${pricedAds('$1', '$2')}
       group by s.account_id, s.campaign_id)
     select x.*, a.marketplace::text as marketplace, c.name, count(*) over () as total_rows
     from x join core.account a on a.id = x.account_id
     left join core.ad_campaign c on c.account_id = x.account_id and c.campaign_id = x.campaign_id
     where $3 = 'all' or a.marketplace::text = $3
     order by x.spend desc, x.account_id, x.campaign_id
     limit $4`,
    [p.from, p.to, mp, input.top],
  );
  const products = await db.unsafe<Record<string, string | null>[]>(
    `with x as (
       select m.product_id, sum(m.ad_spend) as spend, sum(${martOrdersSum('m')}) as orders_sum, sum(m.orders_qty) as orders_qty,
              sum(${martUnpriced('m')}) as unpriced
       from mart.product_day m where m.day between $1::date and $2::date
       group by m.product_id having sum(m.ad_spend) > 0)
     select x.*, pr.marketplace::text as marketplace, pr.title, pr.offer_id, count(*) over () as total_rows
     from x join core.product pr on pr.id = x.product_id
     where $3 = 'all' or pr.marketplace::text = $3
     order by x.spend desc, x.product_id
     limit $4`,
    [p.from, p.to, mp, input.top],
  );
  const un = await db<{ un: string }[]>`
    select coalesce(sum(ad_spend_unallocated), 0) as un from mart.account_day
    where day between ${p.from}::date and ${p.to}::date and (${mp} = 'all' or marketplace::text = ${mp})`;

  return wrap(
    db,
    p,
    {
      total,
      ...byMarketplace((m) => (markets.includes(m) ? block([m]) : null)),
      daily,
      campaigns: {
        total: num0(campaigns[0]?.total_rows),
        items: campaigns.map((r) => {
          const spend = num0(r.spend);
          return {
            marketplace: r.marketplace as Mp,
            account_id: num0(r.account_id),
            campaign_id: String(r.campaign_id),
            name: r.name ?? null,
            spend,
            share: shareOf(spend, total.metrics.spend_campaigns),
            orders: num(r.orders),
            orders_unpriced_qty: num0(r.orders_unpriced_qty),
            orders_unpriced_share: unpricedShare(num0(r.orders_unpriced_qty), num(r.orders)),
            ad_drr: hidesBase(num(r.orders_unpriced_qty), num(r.orders)) ? null : r4(spend, num(r.orders_sum)),
          };
        }),
      },
      products: {
        total: num0(products[0]?.total_rows),
        unallocated_spend: adsUnknown(unknownDays, p) ? null : num0(un[0]?.un),
        items: products.map((r) => {
          const spend = num0(r.spend);
          return {
            product_id: num0(r.product_id),
            marketplace: r.marketplace as Mp,
            title: r.title ?? null,
            offer_id: r.offer_id ?? null,
            spend,
            share: shareOf(spend, total.metrics.spend),
            orders_qty: num(r.orders_qty),
            orders_unpriced_qty: num0(r.unpriced),
            orders_unpriced_share: unpricedShare(num0(r.unpriced), num(r.orders_qty)),
            drr: hidesBase(num(r.unpriced), num(r.orders_qty)) ? null : r4(spend, num(r.orders_sum)),
          };
        }),
      },
    },
    ctx,
  );
}
