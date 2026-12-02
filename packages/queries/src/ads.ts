// GET /ads/campaigns and /ads/campaigns/{marketplace}/{campaign_id}, MCP list_campaigns /
// get_campaign: campaigns with metrics from core.ad_stat_daily (conversion_type direct, as
// in mart), totals and unallocated spend from mart.account_day.
import { z } from 'zod';

import { type Ctx, type Envelope, envelope, Page, QueryError, wrap } from './common.ts';
import type { Db } from './db.ts';
import { pageFields, periodFields, periodRefine, resolvePeriod } from './period.ts';
import { addDays, intParam, Marketplace, num, num0, orNull } from './util.ts';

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
    orders_amount: z.number().nullable(),
    ctr: z.number().nullable().meta({ description: 'clicks / views' }),
    cpc: z.number().nullable().meta({ description: 'spend / clicks, RUB' }),
    drr: z.number().nullable().meta({ description: 'spend / orders_amount' }),
  })
  .meta({ id: 'AdStats' });
type AdStats = z.infer<typeof AdStats>;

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
      ad_spend: z.number().meta({ description: 'Sum of ad_spend in mart (all campaigns, unallocated included)' }),
      ad_spend_unallocated: z.number().meta({ description: 'Spend without a product breakdown' }),
      orders_sum: z.number(),
      drr: z.number().nullable().meta({ description: 'ad_spend / orders_sum of the period' }),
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
    daily: z.array(AdStats.extend({ day: z.string() })),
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
}

const STAT_COLS = `sum(s.spend) as spend, sum(s.views) as views, sum(s.clicks) as clicks,
  sum(s.add_to_cart) as add_to_cart, sum(s.orders) as orders, sum(s.orders_amount) as orders_amount`;

function r4(a: number | null, b: number | null): number | null {
  return a === null || b === null || b === 0 ? null : Math.round((a / b) * 10_000) / 10_000;
}

function stats(r: Partial<StatRow> | undefined): AdStats {
  const spend = num0(r?.spend);
  const views = num(r?.views);
  const clicks = num(r?.clicks);
  const amount = num(r?.orders_amount);
  return {
    spend,
    views,
    clicks,
    add_to_cart: num(r?.add_to_cart),
    orders: num(r?.orders),
    orders_amount: amount,
    ctr: r4(clicks, views),
    cpc: clicks ? Math.round((spend / clicks) * 100) / 100 : null,
    drr: r4(spend, amount),
  };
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
}

// Campaigns shown: with direct stats in the period, or active ones.
const LIST_SQL = `
  with cur as (
    select s.account_id, s.campaign_id, ${STAT_COLS}
    from core.ad_stat_daily s
    where s.conversion_type = 'direct' and s.stat_date between $1::date and $2::date
    group by s.account_id, s.campaign_id),
  prv as (
    select s.account_id, s.campaign_id, sum(s.spend) as p_spend, sum(s.views) as p_views, sum(s.clicks) as p_clicks,
           sum(s.add_to_cart) as p_add_to_cart, sum(s.orders) as p_orders, sum(s.orders_amount) as p_orders_amount
    from core.ad_stat_daily s
    where $3::date is not null and s.conversion_type = 'direct' and s.stat_date between $3::date and $4::date
    group by s.account_id, s.campaign_id),
  x as (
    select a.marketplace::text as marketplace, c.account_id, c.campaign_id, c.name, c.type, c.status, c.payment_model,
           cur.spend, cur.views, cur.clicks, cur.add_to_cart, cur.orders, cur.orders_amount,
           prv.p_spend, prv.p_views, prv.p_clicks, prv.p_add_to_cart, prv.p_orders, prv.p_orders_amount
    from core.ad_campaign c
    join core.account a on a.id = c.account_id
    left join cur on cur.account_id = c.account_id and cur.campaign_id = c.campaign_id
    left join prv on prv.account_id = c.account_id and prv.campaign_id = c.campaign_id
    where ($5 = 'all' or a.marketplace::text = $5)
      and ($6::text is null or c.status = $6)
      and (cur.campaign_id is not null or c.status = 'active'))`;

export async function listCampaigns(db: Db, input: CampaignsInput, ctx: Ctx): Promise<Envelope<CampaignsData>> {
  const p = resolvePeriod(input, input.compare, ctx.now);
  const mp = input.marketplace;
  const params = [p.from, p.to, p.compare?.from ?? null, p.compare?.to ?? null, mp, input.status ?? null];
  // The page and the totals of the mart are independent reads.
  const [rows, tot] = await Promise.all([
    db.unsafe<ListRow[]>(
      `${LIST_SQL}
       select x.*, count(*) over () as total_rows from x
       order by coalesce(x.spend, 0) desc, x.account_id, x.campaign_id
       limit $7 offset $8`,
      [...params, input.limit, input.offset],
    ),
    db<{ ad_spend: string; un: string; orders_sum: string }[]>`
      select coalesce(sum(ad_spend), 0) as ad_spend, coalesce(sum(ad_spend_unallocated), 0) as un,
             coalesce(sum(orders_sum), 0) as orders_sum
      from mart.account_day
      where day between ${p.from}::date and ${p.to}::date and (${mp} = 'all' or marketplace::text = ${mp})`,
  ]);
  let total = rows[0] ? num0(rows[0].total_rows) : 0;
  if (!rows[0] && input.offset > 0) {
    const t = await db.unsafe<{ n: string }[]>(`${LIST_SQL} select count(*) as n from x`, params);
    total = num0(t[0]?.n);
  }
  const adSpend = num0(tot[0]?.ad_spend);
  const ordersSum = num0(tot[0]?.orders_sum);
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
            })
          : null,
      })),
      page: { limit: input.limit, offset: input.offset, total },
      totals: {
        ad_spend: adSpend,
        ad_spend_unallocated: num0(tot[0]?.un),
        orders_sum: ordersSum,
        drr: r4(adSpend, ordersSum),
      },
    },
    ctx,
  );
}

export async function getCampaign(db: Db, path: CampaignPath, input: CampaignInput, ctx: Ctx): Promise<Envelope<CampaignData>> {
  const p = resolvePeriod(input, input.compare, ctx.now);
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
  const base = `from core.ad_stat_daily s
    where s.account_id = $1 and s.campaign_id = $2 and s.conversion_type = 'direct' and s.stat_date between $3::date and $4::date`;
  const total = async (from: string, to: string): Promise<AdStats> => {
    const r = await db.unsafe<StatRow[]>(`select ${STAT_COLS} ${base}`, [c.account_id, c.campaign_id, from, to]);
    return stats(r[0]);
  };
  // Totals of both periods, the days and the products are independent reads: one round trip.
  const [stat, previous, byDay, products] = await Promise.all([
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
  ]);
  const dayMap = new Map(byDay.map((r) => [r.day, r]));
  const daily: CampaignData['daily'] = [];
  for (let d = p.from; d <= p.to; d = addDays(d, 1)) daily.push({ day: d, ...stats(dayMap.get(d)) });
  return wrap(
    db,
    p,
    {
      campaign: infoOf(c),
      stats: stat,
      previous,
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
