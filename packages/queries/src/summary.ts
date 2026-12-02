// GET /summary, MCP get_summary: totals of the period with the marketplace breakdown and
// the comparison. Sums and cost coverage come from mart.period_compare (0010, 0013).
import { z } from 'zod';

import { change, Change, type Ctx, type Envelope, envelope, wrap } from './common.ts';
import type { Db } from './db.ts';
import { periodFields, periodRefine, type ResolvedPeriod, resolvePeriod } from './period.ts';
import { Marketplace, num, sameShape, orNull } from './util.ts';

export const SummaryInput = z.object(periodFields).superRefine(periodRefine);
export type SummaryInput = z.infer<typeof SummaryInput>;

export const SUMMARY_KEYS = [
  'orders_qty', 'orders_sum', 'cancels_qty', 'buyouts_qty', 'buyouts_sum', 'returns_qty', 'returns_sum',
  'ad_spend', 'ad_orders', 'drr', 'drr_buyouts', 'payout', 'cogs', 'margin', 'margin_pct', 'buyout_rate', 'avg_check',
] as const;
type SummaryKey = (typeof SUMMARY_KEYS)[number];

export const Totals = z
  .object(sameShape(SUMMARY_KEYS, z.number().nullable()))
  .meta({ id: 'Totals', description: 'Metrics of GET /metrics; cogs and margin are null without full cost price coverage' });
export type Totals = z.infer<typeof Totals>;

const ChangeSet = z.object(sameShape(SUMMARY_KEYS, Change)).meta({ id: 'TotalsChange' });

const Block = z.object({
  totals: Totals,
  previous: orNull(Totals).meta({ description: 'Previous period (compare=true); for a period ending today only orders are filled, up to the same time of day' }),
  change: orNull(ChangeSet),
});

export const SummaryData = Block.extend({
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

function totalsOf(r: PcRow): Totals {
  const ordersQty = num(r.orders_qty);
  const ordersSum = num(r.orders_sum);
  return {
    orders_qty: ordersQty,
    orders_sum: ordersSum,
    cancels_qty: num(r.cancels_qty),
    buyouts_qty: num(r.buyouts_qty),
    buyouts_sum: num(r.buyouts_sum),
    returns_qty: num(r.returns_qty),
    returns_sum: num(r.returns_sum),
    ad_spend: num(r.ad_spend),
    ad_orders: num(r.ad_orders),
    drr: num(r.drr),
    drr_buyouts: num(r.drr_buyouts),
    payout: num(r.payout),
    cogs: num(r.cogs),
    margin: num(r.margin),
    margin_pct: num(r.margin_pct),
    buyout_rate: ordersQty ? Math.round(((num(r.buyouts_qty) ?? 0) / ordersQty) * 10_000) / 10_000 : null,
    avg_check: ordersQty ? Math.round(((ordersSum ?? 0) / ordersQty) * 100) / 100 : null,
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
  return out;
}

/** Orders of core.order_line in [from 00:00 Moscow, until), as mart.product_day counts them. */
async function ordersUntil(db: Db, from: string, until: Date, mp: 'all' | 'wb' | 'ozon'): Promise<{ qty: number | null; sum: number | null }> {
  const o = await db<{ q: string; s: string }[]>`
    select coalesce(sum(quantity), 0) as q, coalesce(sum(price_buyer), 0) as s
    from core.order_line
    where ordered_at >= ((${from}::date)::timestamp at time zone 'Europe/Moscow')
      and ordered_at < ${until}
      and product_id is not null -- as in mart.product_day
      and (${mp} = 'all' or marketplace::text = ${mp})`;
  return { qty: num(o[0]?.q), sum: num(o[0]?.s) };
}

const r2 = (a: number | null, b: number | null): number | null => (a === null || !b ? null : Math.round((a / b) * 100) / 100);
const r4 = (a: number | null, b: number | null): number | null => (a === null || !b ? null : Math.round((a / b) * 10_000) / 10_000);

/** Totals with orders replaced by a live count and the ratios over orders recomputed. */
function withOrders(t: Totals, o: { qty: number | null; sum: number | null }): Totals {
  return {
    ...t,
    orders_qty: o.qty,
    orders_sum: o.sum,
    avg_check: r2(o.sum, o.qty),
    buyout_rate: r4(t.buyouts_qty, o.qty),
    drr: r4(t.ad_spend, o.sum),
  };
}

async function block(db: Db, p: ResolvedPeriod, mp: 'all' | 'wb' | 'ozon'): Promise<z.infer<typeof Block>> {
  const cmp = p.compare;
  // The mart read and the live order counts do not depend on each other: one round trip.
  const [rows, liveCur, livePrev] = await Promise.all([
    db<PcRow[]>`select * from mart.period_compare(${p.from}::date, ${p.to}::date, ${mp}) order by period`,
    // A range ending today: orders of both sides come from one source, core.order_line, each up
    // to the same time of day. mart is recomputed hourly and would lag behind
    // the same-time count of the previous range.
    p.partial ? ordersUntil(db, p.from, p.asOf, mp) : Promise.resolve(null),
    // Orders only (4.2): mart has whole days, the other metrics cannot be cut at a time.
    cmp?.until ? ordersUntil(db, cmp.from, cmp.until, mp) : Promise.resolve(null),
  ]);
  const cur = rows.find((r) => r.period === 'current');
  const prevRow = rows.find((r) => r.period === 'previous');
  let totals = cur ? totalsOf(cur) : emptyTotals();
  if (liveCur) totals = withOrders(totals, liveCur);
  if (!cmp) return { totals, previous: null, change: null };
  const previous: Totals = livePrev ? withOrders(emptyTotals(), livePrev) : prevRow ? totalsOf(prevRow) : emptyTotals();
  return { totals, previous, change: changeSet(totals, previous) };
}

export async function getSummary(db: Db, input: SummaryInput, ctx: Ctx): Promise<Envelope<SummaryData>> {
  const p = resolvePeriod(input, input.compare, ctx.now, { sameTimeCompare: true });
  // The total and the marketplace split are independent: every block runs at once.
  const split = async (): Promise<SummaryData['by_marketplace']> => {
    if (input.marketplace !== 'all') return [];
    const mps = await db<{ marketplace: 'wb' | 'ozon' }[]>`
      select distinct marketplace::text as marketplace from core.account order by 1`;
    return Promise.all(mps.map(async (m) => ({ marketplace: m.marketplace, ...(await block(db, p, m.marketplace)) })));
  };
  const [main, byMarketplace] = await Promise.all([block(db, p, input.marketplace), split()]);
  return wrap(db, p, { ...main, by_marketplace: byMarketplace }, ctx);
}
