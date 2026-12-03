// GET /summary, MCP get_summary: totals of the period with the marketplace breakdown and
// the comparison. Sums and cost coverage come from mart.period_compare (0010, 0013).
import { z } from 'zod';

import { AccrualsLoaded, BuyoutsIncomplete, buyoutsUnknown, getAccrualsLoaded, withoutBuyouts } from './buyouts.ts';
import { change, Change, type Ctx, type Envelope, envelope, scopeOf, wrap } from './common.ts';
import type { Db } from './db.ts';
import { hasMarketplace, perMarketplace } from './marketplaces.ts';
import { martBuyoutsUnpriced, martReturnsUnpriced } from './metrics.ts';
import { adsUnknown, ozonAdsUnknown, withoutAds } from './ozon-ads.ts';
import { periodFields, periodRefine, type ResolvedPeriod, resolvePeriod } from './period.ts';
import { hidesBase, knownAmount, unpricedShare } from './unpriced.ts';
import { Marketplace, num, num0, sameShape, orNull } from './util.ts';

export const SummaryInput = z.object(periodFields).superRefine(periodRefine);
export type SummaryInput = z.infer<typeof SummaryInput>;

export const SUMMARY_KEYS = [
  'orders_qty', 'orders_sum', 'orders_unpriced_qty', 'orders_unpriced_share', 'cancels_qty', 'buyouts_qty', 'buyouts_sum', 'buyouts_unpriced_qty', 'buyouts_unpriced_share',
  'returns_qty', 'returns_sum', 'returns_unpriced_qty', 'ad_spend', 'ad_orders', 'drr', 'drr_buyouts', 'payout', 'cogs', 'margin', 'margin_pct', 'buyout_rate', 'avg_check',
] as const;
type SummaryKey = (typeof SUMMARY_KEYS)[number];

export const Totals = z
  .object(sameShape(SUMMARY_KEYS, z.number().nullable()))
  .meta({
    id: 'Totals',
    description:
      `Metrics of GET /metrics; orders_sum and drr at the seller price (предельная цена), the only base of orders; buyouts_sum at the buyer price${perMarketplace({ wb: ' (WB finishedPrice)' })}. *_unpriced_qty > 0 means the sum is the known part, null while every unit has no price (unknown, not 0; a window without units is 0); *_unpriced_share is that quantity / all units of the window. While the share is under 0.02, ratios (drr, avg_check, drr_buyouts, margin_pct) and changes are computed on the priced units; from 0.02 they are null; cogs and margin are null without full cost price coverage`,
  });
export type Totals = z.infer<typeof Totals>;

const ChangeSet = z.object(sameShape(SUMMARY_KEYS, Change)).meta({ id: 'TotalsChange' });

const Block = z.object({
  totals: Totals,
  buyouts_incomplete: BuyoutsIncomplete,
  previous: orNull(Totals).meta({ description: 'Previous period (compare=true); for a period ending today only orders are filled, up to the same time of day' }),
  change: orNull(ChangeSet),
});

export const SummaryData = Block.extend({
  accruals_loaded: orNull(AccrualsLoaded),
  by_marketplace: z.array(Block.extend({ marketplace: Marketplace })).meta({
    description: 'Per marketplace (only with marketplace=all)',
  }),
}).meta({ id: 'SummaryData' });
export type SummaryData = z.infer<typeof SummaryData>;

export const SummaryResponse = envelope(SummaryData).meta({ id: 'SummaryResponse' });

interface PcRow {
  period: string;
  orders_qty: string;
  orders_sum: string;
  orders_unpriced_qty: string;
  cancels_qty: string;
  buyouts_qty: string;
  buyouts_sum: string;
  returns_qty: string;
  returns_sum: string;
  ad_spend: string;
  ad_orders: string;
  drr: string | null;
  drr_buyouts: string | null;
  payout: string;
  cogs: string | null;
  margin: string | null;
  margin_pct: string | null;
}

/** Units of a period without a buyer price (mart counters of 0024; not in mart.period_compare). */
interface UnpricedBuyer {
  buyouts: number;
  returns: number;
}

async function unpricedBuyer(db: Db, from: string, to: string, mp: 'all' | 'wb' | 'ozon'): Promise<UnpricedBuyer> {
  const cols = db.unsafe(
    `coalesce(sum(${martBuyoutsUnpriced('m')}), 0) as b, coalesce(sum(${martReturnsUnpriced('m')}), 0) as r`,
  );
  // The same tables as mart.period_compare sums.
  const rows =
    mp === 'all'
      ? await db<{ b: string; r: string }[]>`
          select ${cols} from mart.total_day m where m.day between ${from}::date and ${to}::date`
      : await db<{ b: string; r: string }[]>`
          select ${cols} from mart.account_day m
          where m.day between ${from}::date and ${to}::date and m.marketplace::text = ${mp}`;
  return { buyouts: num0(rows[0]?.b), returns: num0(rows[0]?.r) };
}

function totalsOf(r: PcRow, u: UnpricedBuyer): Totals {
  const ordersQty = num(r.orders_qty);
  const unpriced = num(r.orders_unpriced_qty);
  const ordersSum = knownAmount(num(r.orders_sum), unpriced, ordersQty);
  const buyoutsQty = num(r.buyouts_qty);
  const adSpend = num(r.ad_spend);
  const hideOrders = hidesBase(unpriced, ordersQty);
  const hideBuyouts = hidesBase(u.buyouts, buyoutsQty);
  return {
    orders_qty: ordersQty,
    orders_sum: ordersSum,
    orders_unpriced_qty: unpriced,
    orders_unpriced_share: unpricedShare(unpriced, ordersQty),
    cancels_qty: num(r.cancels_qty),
    buyouts_qty: num(r.buyouts_qty),
    buyouts_sum: knownAmount(num(r.buyouts_sum), u.buyouts, buyoutsQty),
    buyouts_unpriced_qty: u.buyouts,
    buyouts_unpriced_share: unpricedShare(u.buyouts, buyoutsQty),
    returns_qty: num(r.returns_qty),
    returns_sum: knownAmount(num(r.returns_sum), u.returns, num(r.returns_qty)),
    returns_unpriced_qty: u.returns,
    ad_spend: num(r.ad_spend),
    ad_orders: num(r.ad_orders),
    // mart.period_compare hides ДРР at any unpriced order: the 2% rule is applied here.
    drr: hideOrders ? null : r4(adSpend, ordersSum),
    drr_buyouts: hideBuyouts ? null : num(r.drr_buyouts),
    payout: num(r.payout),
    cogs: num(r.cogs),
    margin: num(r.margin),
    margin_pct: hideBuyouts ? null : num(r.margin_pct),
    buyout_rate: ordersQty ? Math.round(((num(r.buyouts_qty) ?? 0) / ordersQty) * 10_000) / 10_000 : null,
    avg_check: hideOrders ? null : r2(ordersSum, (ordersQty ?? 0) - (unpriced ?? 0)),
  };
}

function emptyTotals(): Totals {
  const t = {} as Record<SummaryKey, number | null>;
  for (const k of SUMMARY_KEYS) t[k] = null;
  return t;
}

function changeSet(cur: Totals, prev: Totals): z.infer<typeof ChangeSet> {
  const out = {} as Record<SummaryKey, Change>;
  for (const k of SUMMARY_KEYS) out[k] = change(cur[k], prev[k]);
  // 2% of unpriced units or more on either side: the change of the sum says nothing.
  const hidden = (t: Totals) => ({
    orders_sum: hidesBase(t.orders_unpriced_qty, t.orders_qty),
    buyouts_sum: hidesBase(t.buyouts_unpriced_qty, t.buyouts_qty),
    returns_sum: hidesBase(t.returns_unpriced_qty, t.returns_qty),
  });
  const a = hidden(cur);
  const b = hidden(prev);
  for (const k of ['orders_sum', 'buyouts_sum', 'returns_sum'] as const) if (a[k] || b[k]) out[k] = change(null, null);
  return out;
}

interface LiveOrders {
  qty: number | null;
  /** At the seller price (mart orders_sum); null while no unit has one. */
  sum: number | null;
  /** Units without a seller price (mart orders_unpriced_qty): sum is partial when above 0. */
  unpriced: number | null;
}

/**
 * Orders of core.order_line in [from 00:00 Moscow, until), as mart.account_day and
 * mart.total_day count them: lines without a product included (mart.ts uo).
 */
async function ordersUntil(db: Db, from: string, until: Date, mp: 'all' | 'wb' | 'ozon'): Promise<LiveOrders> {
  const o = await db<{ q: string; s: string; u: string }[]>`
    select coalesce(sum(quantity), 0) as q, coalesce(sum(coalesce(price_seller, price_with_disc)), 0) as s,
           coalesce(sum(quantity) filter (where price_seller is null and price_with_disc is null), 0) as u
    from core.order_line
    where ordered_at >= ((${from}::date)::timestamp at time zone 'Europe/Moscow')
      and ordered_at < ${until}
      and (${mp} = 'all' or marketplace::text = ${mp})`;
  const qty = num(o[0]?.q);
  const unpriced = num(o[0]?.u);
  return { qty, sum: knownAmount(num(o[0]?.s), unpriced, qty), unpriced };
}

const r2 = (a: number | null, b: number | null): number | null => (a === null || !b ? null : Math.round((a / b) * 100) / 100);
const r4 = (a: number | null, b: number | null): number | null => (a === null || !b ? null : Math.round((a / b) * 10_000) / 10_000);

/** Totals with orders replaced by a live count and the ratios over orders recomputed. */
function withOrders(t: Totals, o: LiveOrders): Totals {
  // From 2% of unpriced orders no ratio over the base.
  const sum = hidesBase(o.unpriced, o.qty) ? null : o.sum;
  return {
    ...t,
    orders_qty: o.qty,
    orders_sum: o.sum,
    orders_unpriced_qty: o.unpriced,
    orders_unpriced_share: unpricedShare(o.unpriced, o.qty),
    avg_check: r2(sum, (o.qty ?? 0) - (o.unpriced ?? 0)),
    buyout_rate: r4(t.buyouts_qty, o.qty),
    drr: r4(t.ad_spend, sum),
  };
}

async function block(db: Db, p: ResolvedPeriod, mp: 'all' | 'wb' | 'ozon'): Promise<z.infer<typeof Block>> {
  const cmp = p.compare;
  // The mart read, its unpriced units and the live order counts do not depend on each other: one
  // round trip.
  const [rows, unknownDays, unpricedCur, unpricedPrev, liveCur, livePrev, noBuyouts, noPrevBuyouts] = await Promise.all([
    db<PcRow[]>`select * from mart.period_compare(${p.from}::date, ${p.to}::date, ${mp}) order by period`,
    mp === 'wb' ? Promise.resolve(new Set<string>()) : ozonAdsUnknown(db, p, cmp),
    unpricedBuyer(db, p.from, p.to, mp),
    cmp && !cmp.until ? unpricedBuyer(db, cmp.from, cmp.to, mp) : Promise.resolve(null),
    // A range ending today: orders of both sides come from one source, core.order_line, each up
    // to the same time of day. mart is recomputed hourly and would lag behind
    // the same-time count of the previous range.
    p.partial ? ordersUntil(db, p.from, p.asOf, mp) : Promise.resolve(null),
    // Orders only (4.2): mart has whole days, the other metrics cannot be cut at a time.
    cmp?.until ? ordersUntil(db, cmp.from, cmp.until, mp) : Promise.resolve(null),
    buyoutsUnknown(db, p.from, p.to, mp),
    cmp ? buyoutsUnknown(db, cmp.from, cmp.to, mp) : Promise.resolve(false),
  ]);
  const cur = rows.find((r) => r.period === 'current');
  const prevRow = rows.find((r) => r.period === 'previous');
  let totals = cur ? totalsOf(cur, unpricedCur) : emptyTotals();
  if (liveCur) totals = withOrders(totals, liveCur);
  if (adsUnknown(unknownDays, p)) totals = withoutAds(totals);
  if (noBuyouts) totals = withoutBuyouts(totals);
  if (!cmp) return { totals, buyouts_incomplete: noBuyouts, previous: null, change: null };
  let previous = emptyTotals();
  if (livePrev) previous = withOrders(previous, livePrev);
  else if (prevRow && unpricedPrev) previous = totalsOf(prevRow, unpricedPrev);
  if (adsUnknown(unknownDays, cmp)) previous = withoutAds(previous);
  if (noPrevBuyouts) previous = withoutBuyouts(previous);
  return { totals, buyouts_incomplete: noBuyouts, previous, change: changeSet(totals, previous) };
}

export async function getSummary(db: Db, input: SummaryInput, ctx: Ctx): Promise<Envelope<SummaryData>> {
  const p = resolvePeriod(input, input.compare, ctx.now, { sameTimeCompare: true });
  // The total and the marketplace split are independent: every block runs at once.
  const split = async (): Promise<SummaryData['by_marketplace']> => {
    if (input.marketplace !== 'all') return [];
    const mps = await db<{ marketplace: 'wb' | 'ozon' }[]>`
      select distinct marketplace::text as marketplace from core.account order by 1`;
    return Promise.all(mps.filter((m) => hasMarketplace(m.marketplace)).map(async (m) => ({ marketplace: m.marketplace, ...(await block(db, p, m.marketplace)) })));
  };
  const mp = scopeOf(input.marketplace);
  const [main, byMarketplace, accruals] = await Promise.all([block(db, p, mp), split(), getAccrualsLoaded(db, mp)]);
  return wrap(db, p, { ...main, accruals_loaded: accruals, by_marketplace: byMarketplace }, ctx);
}
