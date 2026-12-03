// mart.product_day, mart.account_day, mart.total_day for a range of Moscow days
// (architecture 2.6). One transaction: rows of the range that no longer have a source are
// deleted, changed rows are upserted with an is-distinct check – a repeat writes nothing
// (rows_upserted = 0) and the result equals "delete range; insert select".
//
// Orders (docs/architecture.md 2.6): orders_sum and drr are at «предельная цена» – the seller's
// price before SPP and marketplace discounts (ORDER_SUMS), the only base of orders.
// orders_sum_buyer and drr_buyer (columns of 0022) are still written – null unless every order
// line of the group has the buyer price – but REST, MCP and the cabinet do not read them: the
// buyer price belongs to buyouts. orders_unpriced_qty counts
// the ordered units without any seller price (a WB feed order without sellerPrice and not yet in
// statistics, history before 0022): orders_sum is then the known part only and drr is null
// – no ДРР on a partial base.
//
// Buyouts and returns are at the buyer price. A unit without it (NO_BUYER_PRICE: WB answers
// finishedPrice 0 for a while) is counted in buyouts_unpriced_qty / returns_unpriced_qty (0024):
// the sum is then the known part, and drr_buyouts and margin_pct are null on unpriced buyouts.
//
// Signs: fee columns (commission, logistics, storage, penalties, acquiring, other_fees) are
// costs as positive numbers; payout is the signed sum of the ledger without 'advertising'.
//
// Finance coverage (0026, 0028): a cabinet day whose financial report is not loaded (no
// core.finance_day row, written by wb.finance and ozon.finance only once the whole walk ended;
// a ledger line or a non-null mart value proves nothing) has null fee columns, payout and so
// margin, not 0 («к перечислению 0 ₽» for a month WB has not reported). On a loaded day a
// product without lines of its own has 0 fees. total_day is null while any cabinet's day is.
import type { Db } from '../db/index.ts';
import type { JobContext, JobDef } from './types.ts';

const METRICS = [
  'orders_qty', 'orders_sum', 'orders_sum_buyer', 'orders_unpriced_qty', 'cancels_qty', 'buyouts_qty', 'buyouts_sum', 'buyouts_unpriced_qty',
  'returns_qty', 'returns_sum', 'returns_unpriced_qty',
  'views', 'add_to_cart', 'ad_spend', 'ad_orders', 'ad_orders_sum', 'drr', 'drr_buyer', 'drr_buyouts',
  'commission', 'logistics', 'storage', 'penalties', 'acquiring', 'other_fees', 'payout', 'cogs', 'margin', 'margin_pct',
] as const;

// Ratio for a numeric(12,4) column: null when the base is 0 or the value does not fit
// (a tiny base with a large spend would otherwise abort the whole recompute).
function ratio(a: string, b: string): string {
  return `(select case when abs(r) < 99999999 then round(r, 4) end from (select (${a}) / nullif(${b}, 0) as r) q)`;
}

const RATIOS = `
       case when orders_unpriced_qty = 0 then ${ratio('ad_spend', 'orders_sum')} end as drr,
       ${ratio('ad_spend', 'orders_sum_buyer')} as drr_buyer,
       case when buyouts_unpriced_qty = 0 then ${ratio('ad_spend', 'buyouts_sum')} end as drr_buyouts,
       (payout - ad_spend - cogs)::numeric(14,2) as margin,
       case when buyouts_unpriced_qty = 0 then ${ratio('payout - ad_spend - cogs', 'buyouts_sum')} end as margin_pct`;

// A row without a buyer price; a stored WB 0 (written before the fix) is one too.
const NO_PRICE = (col: 'price_buyer' | 'amount_buyer'): string => `(${col} is null or (marketplace = 'wb' and ${col} = 0))`;
const NO_BUYER_PRICE = NO_PRICE('amount_buyer');

// Seller price of an order line: WB sellerPrice of the order feed, else priceWithDisc of
// statistics; Ozon financial_data price x quantity. Never finishedPrice or totalPrice.
const ORDER_SUMS = `
         coalesce(sum(coalesce(price_seller, price_with_disc)), 0) as orders_sum,
         coalesce(sum(quantity) filter (where price_seller is null and price_with_disc is null), 0) as orders_unpriced_qty,
         case when count(*) = count(*) filter (where not ${NO_PRICE('price_buyer')}) then coalesce(sum(price_buyer), 0) end as orders_sum_buyer`;


const SALE_SUMS = `
         coalesce(sum(quantity) filter (where event_type = 'sale'), 0) as buyouts_qty,
         coalesce(sum(amount_buyer) filter (where event_type = 'sale'), 0) as buyouts_sum,
         coalesce(sum(quantity) filter (where event_type = 'sale' and ${NO_BUYER_PRICE}), 0) as buyouts_unpriced_qty,
         coalesce(sum(quantity) filter (where event_type = 'return'), 0) as returns_qty,
         coalesce(-sum(amount_buyer) filter (where event_type = 'return'), 0) as returns_sum,
         coalesce(sum(quantity) filter (where event_type = 'return' and ${NO_BUYER_PRICE}), 0) as returns_unpriced_qty`;

const MSK_FROM = `(($1::date)::timestamp at time zone 'Europe/Moscow')`;
const MSK_TO = `((($2::date) + 1)::timestamp at time zone 'Europe/Moscow')`;

// Advertising rule (architecture 2.6): ad_spend comes from ad statistics (WB fullstats, Ozon
// Performance); ledger lines of category 'advertising' never go to payout. The only ledger
// advertising added to ad_spend is Ozon promotion paid from accruals alone (source_type
// 'ozon_promo:…', src/jobs/ozon.ts): Performance has no statistics for it. WB ad charges
// (upd, promotion deductions) and Performance charges seen in Ozon accruals ('ozon_perf_dup:…')
// are already in the statistics and are not added again.
//
// Performance also has pay-per-order (CPO) campaigns. On a day when the cabinet has
// Performance CPO statistics with spend, a pay-per-order accrual ('ozon_cpo:…') may be the same
// money: it is not added (the cpo CTE below, joined as cpo.day). Other promotion
// ('ozon_promo:…', e.g. search promotion) has no Performance counterpart and is always added.
// The rule is per cabinet and day; the reconciliation of a closed week confirms it (2.6).
const AD_FROM_LEDGER = `
  -coalesce(sum(amount) filter (where category = 'advertising' and marketplace = 'ozon'
                                  and (source_type like 'ozon\\_promo:%'
                                       or (source_type like 'ozon\\_cpo:%' and cpo.day is null))), 0) as ad_ledger`;

/** Days with Performance CPO spend per cabinet. */
const CPO_DAYS = `
cpo as (
  select distinct s.account_id, s.stat_date as day
  from core.ad_stat_daily s
  join core.ad_campaign c on c.account_id = s.account_id and c.campaign_id = s.campaign_id
  where c.payment_model = 'cpo' and s.spend <> 0 and s.stat_date between $1::date and $2::date)`;

/**
 * Cabinet days whose financial report is loaded: core.finance_day alone (0026, 0028; a day
 * stored before them is unknown until it is loaded again). A ledger line proves nothing: the pages
 * of a walk that failed later are stored one by one.
 */
const FIN_DAYS = `
cov as (
  select account_id, day from core.finance_day where day between $1::date and $2::date)`;

/** Ledger columns of the marts: null on a cabinet day without a loaded report (FIN_DAYS). */
const FIN_COLS = ['commission', 'logistics', 'storage', 'penalties', 'acquiring', 'other_fees', 'payout'] as const;

/** A ledger column of a covered day: the parts (aliases) summed, a missing part is 0. */
function finCol(col: string, parts: readonly string[], as = col): string {
  const sum = parts.map((p) => `coalesce(${p}.${col}, 0)`).join(' + ');
  return `(case when cov.day is null then null else ${sum} end)::numeric(14,2) as ${as}`;
}

// Ledger categories -> mart columns.
const FEES = `
  -coalesce(sum(amount) filter (where category = 'commission'), 0) as commission,
  -coalesce(sum(amount) filter (where category in ('logistics', 'reverse_logistics')), 0) as logistics,
  -coalesce(sum(amount) filter (where category = 'storage'), 0) as storage,
  -coalesce(sum(amount) filter (where category = 'penalty'), 0) as penalties,
  -coalesce(sum(amount) filter (where category = 'acquiring'), 0) as acquiring,
  -coalesce(sum(amount) filter (where category in ('acceptance', 'deduction', 'compensation', 'other')), 0) as other_fees,
  coalesce(sum(amount) filter (where category <> 'advertising'), 0) as payout`;

const PRODUCT_DAY_SELECT = `
with
${CPO_DAYS},
${FIN_DAYS},
o as (
  select account_id, product_id, (ordered_at at time zone 'Europe/Moscow')::date as day,
         sum(quantity) as orders_qty, ${ORDER_SUMS},
         coalesce(sum(quantity) filter (where status = 'cancelled'), 0) as cancels_qty
  from core.order_line
  where product_id is not null and ordered_at >= ${MSK_FROM} and ordered_at < ${MSK_TO}
  group by 1, 2, 3),
s as (
  select account_id, product_id, (event_at at time zone 'Europe/Moscow')::date as day, ${SALE_SUMS}
  from core.sale_event
  where product_id is not null and event_at >= ${MSK_FROM} and event_at < ${MSK_TO}
  group by 1, 2, 3),
fu as (
  select account_id, product_id, stat_date as day, views, add_to_cart
  from core.funnel_daily where stat_date between $1::date and $2::date),
a as (
  select account_id, product_id, stat_date as day, sum(spend) as ad_spend,
         coalesce(sum(orders), 0) as ad_orders, coalesce(sum(orders_amount), 0) as ad_orders_sum
  from core.ad_stat_daily
  where conversion_type = 'direct' and product_id is not null and stat_date between $1::date and $2::date
  group by 1, 2, 3),
fl as (
  select f.account_id, f.product_id, f.operation_date as day, ${FEES}, ${AD_FROM_LEDGER}
  from core.finance_line f
  left join cpo on cpo.account_id = f.account_id and cpo.day = f.operation_date
  where f.product_id is not null and f.operation_date between $1::date and $2::date
  group by 1, 2, 3),
k as (
  select account_id, product_id, day from o union select account_id, product_id, day from s
  union select account_id, product_id, day from fu union select account_id, product_id, day from a
  union select account_id, product_id, day from fl),
x as (
  select k.day, k.account_id, k.product_id, p.marketplace,
         coalesce(o.orders_qty, 0)::int as orders_qty, coalesce(o.orders_sum, 0)::numeric(14,2) as orders_sum,
         (case when o.day is null then 0 else o.orders_sum_buyer end)::numeric(14,2) as orders_sum_buyer,
         coalesce(o.orders_unpriced_qty, 0)::int as orders_unpriced_qty,
         coalesce(o.cancels_qty, 0)::int as cancels_qty,
         coalesce(s.buyouts_qty, 0)::int as buyouts_qty, coalesce(s.buyouts_sum, 0)::numeric(14,2) as buyouts_sum,
         coalesce(s.returns_qty, 0)::int as returns_qty, coalesce(s.returns_sum, 0)::numeric(14,2) as returns_sum,
         coalesce(s.buyouts_unpriced_qty, 0)::int as buyouts_unpriced_qty,
         coalesce(s.returns_unpriced_qty, 0)::int as returns_unpriced_qty,
         fu.views, fu.add_to_cart,
         (coalesce(a.ad_spend, 0) + coalesce(fl.ad_ledger, 0))::numeric(14,2) as ad_spend,
         coalesce(a.ad_orders, 0)::int as ad_orders,
         coalesce(a.ad_orders_sum, 0)::numeric(14,2) as ad_orders_sum,
         ${FIN_COLS.map((c) => finCol(c, ['fl'])).join(',\n         ')},
         -- No units sold net: no cost of goods, even without a cost price.
         case when coalesce(s.buyouts_qty, 0) - coalesce(s.returns_qty, 0) = 0 then 0::numeric(14,2)
              else ((coalesce(s.buyouts_qty, 0) - coalesce(s.returns_qty, 0)) * uc.unit_cost)::numeric(14,2) end as cogs
  from k
  join core.product p on p.id = k.product_id
  left join o  on o.account_id = k.account_id and o.product_id = k.product_id and o.day = k.day
  left join s  on s.account_id = k.account_id and s.product_id = k.product_id and s.day = k.day
  left join fu on fu.account_id = k.account_id and fu.product_id = k.product_id and fu.day = k.day
  left join a  on a.account_id = k.account_id and a.product_id = k.product_id and a.day = k.day
  left join fl on fl.account_id = k.account_id and fl.product_id = k.product_id and fl.day = k.day
  left join cov on cov.account_id = k.account_id and cov.day = k.day
  left join lateral (
    select c.unit_cost from app.item_cost c
    where c.item_id = p.item_id and c.valid_from <= k.day order by c.valid_from desc limit 1) uc on true)
select x.*, ${RATIOS}
from x`;

const ACCOUNT_DAY_SELECT = `
with
${CPO_DAYS},
${FIN_DAYS},
d as (select g::date as day from generate_series($1::date, $2::date, interval '1 day') g),
pd as (
  select day, account_id,
         sum(orders_qty) as orders_qty, sum(orders_sum) as orders_sum, sum(cancels_qty) as cancels_qty,
         bool_or(orders_sum_buyer is null) as buyer_missing, sum(orders_sum_buyer) as orders_sum_buyer,
         sum(orders_unpriced_qty) as orders_unpriced_qty,
         sum(buyouts_qty) as buyouts_qty, sum(buyouts_sum) as buyouts_sum, sum(returns_qty) as returns_qty,
         sum(returns_sum) as returns_sum, sum(buyouts_unpriced_qty) as buyouts_unpriced_qty,
         sum(returns_unpriced_qty) as returns_unpriced_qty, sum(views) as views, sum(add_to_cart) as add_to_cart,
         sum(ad_spend) as ad_spend, sum(ad_orders) as ad_orders, sum(ad_orders_sum) as ad_orders_sum,
         sum(commission) as commission, sum(logistics) as logistics, sum(storage) as storage,
         sum(penalties) as penalties, sum(acquiring) as acquiring, sum(other_fees) as other_fees,
         sum(payout) as payout, bool_or(cogs is null) as cogs_missing, sum(cogs) as cogs
  from mart.product_day where day between $1::date and $2::date
  group by 1, 2),
un as (
  select f.account_id, f.operation_date as day, ${FEES}, ${AD_FROM_LEDGER}
  from core.finance_line f
  left join cpo on cpo.account_id = f.account_id and cpo.day = f.operation_date
  where f.product_id is null and f.operation_date between $1::date and $2::date
  group by 1, 2),
ua as (
  select account_id, stat_date as day, sum(spend) as spend,
         coalesce(sum(orders), 0) as orders, coalesce(sum(orders_amount), 0) as orders_amount
  from core.ad_stat_daily
  where conversion_type = 'direct' and product_id is null and stat_date between $1::date and $2::date
  group by 1, 2),
-- Orders and sale events without a product (an unknown sku) are the cabinet's
-- numbers too; they stay out of product_day but not out of account_day and total_day.
uo as (
  select account_id, (ordered_at at time zone 'Europe/Moscow')::date as day,
         sum(quantity) as orders_qty, ${ORDER_SUMS},
         coalesce(sum(quantity) filter (where status = 'cancelled'), 0) as cancels_qty
  from core.order_line
  where product_id is null and ordered_at >= ${MSK_FROM} and ordered_at < ${MSK_TO}
  group by 1, 2),
us as (
  select account_id, (event_at at time zone 'Europe/Moscow')::date as day, ${SALE_SUMS}
  from core.sale_event
  where product_id is null and event_at >= ${MSK_FROM} and event_at < ${MSK_TO}
  group by 1, 2),
x as (
  select d.day, ac.id as account_id, ac.marketplace,
         (coalesce(pd.orders_qty, 0) + coalesce(uo.orders_qty, 0))::int as orders_qty,
         (coalesce(pd.orders_sum, 0) + coalesce(uo.orders_sum, 0))::numeric(14,2) as orders_sum,
         case when coalesce(pd.buyer_missing, false) or (uo.day is not null and uo.orders_sum_buyer is null) then null
              else coalesce(pd.orders_sum_buyer, 0) + coalesce(uo.orders_sum_buyer, 0) end::numeric(14,2) as orders_sum_buyer,
         (coalesce(pd.orders_unpriced_qty, 0) + coalesce(uo.orders_unpriced_qty, 0))::int as orders_unpriced_qty,
         (coalesce(pd.cancels_qty, 0) + coalesce(uo.cancels_qty, 0))::int as cancels_qty,
         (coalesce(pd.buyouts_qty, 0) + coalesce(us.buyouts_qty, 0))::int as buyouts_qty,
         (coalesce(pd.buyouts_sum, 0) + coalesce(us.buyouts_sum, 0))::numeric(14,2) as buyouts_sum,
         (coalesce(pd.returns_qty, 0) + coalesce(us.returns_qty, 0))::int as returns_qty,
         (coalesce(pd.returns_sum, 0) + coalesce(us.returns_sum, 0))::numeric(14,2) as returns_sum,
         (coalesce(pd.buyouts_unpriced_qty, 0) + coalesce(us.buyouts_unpriced_qty, 0))::int as buyouts_unpriced_qty,
         (coalesce(pd.returns_unpriced_qty, 0) + coalesce(us.returns_unpriced_qty, 0))::int as returns_unpriced_qty,
         pd.views::bigint as views,
         pd.add_to_cart::bigint as add_to_cart,
         (coalesce(pd.ad_spend, 0) + coalesce(ua.spend, 0) + coalesce(un.ad_ledger, 0))::numeric(14,2) as ad_spend,
         (coalesce(pd.ad_orders, 0) + coalesce(ua.orders, 0))::int as ad_orders,
         (coalesce(pd.ad_orders_sum, 0) + coalesce(ua.orders_amount, 0))::numeric(14,2) as ad_orders_sum,
         ${FIN_COLS.map((c) => finCol(c, ['pd', 'un'])).join(',\n         ')},
         -- Units sold net without a product: their cost is not known (no confirmed split).
         case when coalesce(pd.cogs_missing, false) or coalesce(us.buyouts_qty, 0) - coalesce(us.returns_qty, 0) <> 0 then null
              else coalesce(pd.cogs, 0) end::numeric(14,2) as cogs,
         ${finCol('storage', ['un'], 'storage_unallocated')},
         (coalesce(ua.spend, 0) + coalesce(un.ad_ledger, 0))::numeric(14,2) as ad_spend_unallocated
  from d cross join core.account ac
  left join pd on pd.day = d.day and pd.account_id = ac.id
  left join un on un.day = d.day and un.account_id = ac.id
  left join ua on ua.day = d.day and ua.account_id = ac.id
  left join uo on uo.day = d.day and uo.account_id = ac.id
  left join us on us.day = d.day and us.account_id = ac.id
  left join cov on cov.day = d.day and cov.account_id = ac.id)
select x.*, ${RATIOS}
from x`;

const TOTAL_DAY_SELECT = `
with
d as (select g::date as day from generate_series($1::date, $2::date, interval '1 day') g),
x as (
  select d.day,
         coalesce(sum(a.orders_qty), 0)::int as orders_qty, coalesce(sum(a.orders_sum), 0)::numeric(14,2) as orders_sum,
         case when bool_or(a.day is not null and a.orders_sum_buyer is null) then null
              else coalesce(sum(a.orders_sum_buyer), 0) end::numeric(14,2) as orders_sum_buyer,
         coalesce(sum(a.orders_unpriced_qty), 0)::int as orders_unpriced_qty,
         coalesce(sum(a.cancels_qty), 0)::int as cancels_qty, coalesce(sum(a.buyouts_qty), 0)::int as buyouts_qty,
         coalesce(sum(a.buyouts_sum), 0)::numeric(14,2) as buyouts_sum, coalesce(sum(a.returns_qty), 0)::int as returns_qty,
         coalesce(sum(a.returns_sum), 0)::numeric(14,2) as returns_sum,
         coalesce(sum(a.buyouts_unpriced_qty), 0)::int as buyouts_unpriced_qty,
         coalesce(sum(a.returns_unpriced_qty), 0)::int as returns_unpriced_qty, sum(a.views)::bigint as views,
         sum(a.add_to_cart)::bigint as add_to_cart, coalesce(sum(a.ad_spend), 0)::numeric(14,2) as ad_spend,
         coalesce(sum(a.ad_orders), 0)::int as ad_orders, coalesce(sum(a.ad_orders_sum), 0)::numeric(14,2) as ad_orders_sum,
         ${FIN_COLS.map((c) => `case when bool_or(a.${c} is null) then null else coalesce(sum(a.${c}), 0) end::numeric(14,2) as ${c}`).join(',\n         ')},
         case when bool_or(a.cogs is null) then null else coalesce(sum(a.cogs), 0) end::numeric(14,2) as cogs
  from d left join mart.account_day a on a.day = d.day
  group by d.day)
select x.*, ${RATIOS}
from x`;

interface MartTable {
  table: string;
  key: readonly string[];
  cols: readonly string[];
  select: string;
}

const TABLES: MartTable[] = [
  { table: 'mart.product_day', key: ['day', 'account_id', 'product_id'], cols: ['marketplace', ...METRICS], select: PRODUCT_DAY_SELECT },
  {
    table: 'mart.account_day',
    key: ['day', 'account_id'],
    cols: ['marketplace', ...METRICS, 'storage_unallocated', 'ad_spend_unallocated'],
    select: ACCOUNT_DAY_SELECT,
  },
  { table: 'mart.total_day', key: ['day'], cols: [...METRICS], select: TOTAL_DAY_SELECT },
];

async function recomputeTable(db: Db, t: MartTable, from: string, to: string): Promise<number> {
  const all = [...t.key, ...t.cols].join(', ');
  const keyMatch = t.key.map((k) => `n.${k} = m.${k}`).join(' and ');
  // Rows of the range without a source any more.
  const del = await db.unsafe(
    `with n as (${t.select}) delete from ${t.table} m where m.day between $1::date and $2::date
     and not exists (select 1 from n where ${keyMatch})`,
    [from, to],
  );
  const set = [...t.cols.map((c) => `${c} = excluded.${c}`), 'computed_at = now()'].join(', ');
  const cmpOld = t.cols.map((c) => `m.${c}`).join(', ');
  const cmpNew = t.cols.map((c) => `excluded.${c}`).join(', ');
  const ins = await db.unsafe(
    `insert into ${t.table} as m (${all}) select ${all} from (${t.select}) n
     on conflict (${t.key.join(', ')}) do update set ${set}
     where (${cmpOld}) is distinct from (${cmpNew})`,
    [from, to],
  );
  return del.count + ins.count;
}

/** Recomputes the three marts for [from, to] in one transaction; returns rows changed. */
export async function recomputeMarts(ctx: Pick<JobContext, 'sql'>, from: string, to: string): Promise<number> {
  let n = 0;
  await ctx.sql.begin(async (tx) => {
    for (const t of TABLES) n += await recomputeTable(tx, t, from, to);
  });
  return n;
}

export const MART_JOB: JobDef = {
  name: 'mart.recompute',
  source: 'mart',
  defaultDays: { hourly: 3, nightly: 35, manual: 3, backfill: 35 },
  async run(ctx) {
    if (!ctx.from || !ctx.to) return;
    ctx.counters.rowsUpserted += await recomputeMarts(ctx, ctx.from, ctx.to);
  },
};
