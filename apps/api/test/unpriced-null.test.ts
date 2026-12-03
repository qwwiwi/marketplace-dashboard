// An amount whose units are all without a price is unknown: null with its counters, never 0 ₽.
// A window without any activity stays 0, a window with one known price stays a number. The same
// rule in every answer of the REST API and in what is derived from the amount. Rows go in as the
// worker writes them, the marts come from its own recompute.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { knownAmount, knownAmountSql } from '@mpdash/queries';

import { recomputeMarts } from '../../worker/src/jobs/mart.ts';
import { closeDb, get, NOW, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

const IDLE = '2026-11-22';
const FULL = '2026-11-23';
/** Every WB unit without a price; Ozon sells one unit for 900 ₽. */
const NONE = '2026-11-24';
/** WB: one unit of two with a price. */
const MIXED = '2026-11-25';
const TODAY = '2026-11-27';

let db: TestDb;
let api: ReturnType<typeof testApi>;
let key = '';

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  await db.admin.unsafe(`
    truncate core.order_line, core.sale_event, core.ad_stat_daily, core.ad_campaign, core.finance_line,
      core.funnel_daily, mart.product_day, mart.account_day, mart.total_day;
    insert into app.item (id, name) values (900, 'mug');
    update core.product set item_id = 900 where id in (1, 3);
    insert into app.item_cost (item_id, valid_from, unit_cost) values (900, '2026-01-01', 100);
    insert into core.ad_campaign (account_id, marketplace, campaign_id, name, type, status, payment_model)
    values (1, 'wb', 'w', 'mugs', 'search', 'active', 'cpm'), (2, 'ozon', 'z', 'mugs', 'sku', 'active', 'cpc');`);
  const rows: readonly (readonly [string, number, string, number, number | null])[] = [
    [FULL, 1, 'a', 1, 1000],
    [NONE, 1, 'b', 2, null],
    [NONE, 3, 'c', 1, 900],
    [MIXED, 1, 'd', 1, 1000],
    [MIXED, 1, 'e', 1, null],
    [TODAY, 1, 'f', 1, null],
  ];
  for (const [d, product, k, qty, price] of rows) {
    const acc = product === 3 ? "2, 'ozon'" : "1, 'wb'";
    const at = `${d}T05:00:00Z`;
    await db.admin.unsafe(`
      insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_seller, status)
      values (${acc}, '${k}', ${product}, '${at}', ${qty}, ${price}, 'ordered');
      insert into core.sale_event (account_id, marketplace, event_key, event_type, product_id, event_at, quantity, amount_buyer)
      values (${acc}, 's${k}', 'sale', ${product}, '${at}', ${qty}, ${price}),
             (${acc}, 'r${k}', 'return', ${product}, '${at}', ${qty}, ${price === null ? null : -price});`);
  }
  for (const d of [FULL, NONE, MIXED]) {
    await db.admin.unsafe(`
      insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, views, clicks, add_to_cart, orders, orders_amount, spend)
      values (1, 'w', '${d}', '1001', 1, 1000, 20, 4, 1, 1, 100);
      insert into core.finance_line (account_id, marketplace, line_key, report_id, operation_date, category, source_type, product_id, amount)
      values (1, 'wb', '${d}', 1, '${d}', 'sale', 'retailAmount', 1, 600);`);
  }
  await recomputeMarts({ sql: db.admin }, IDLE, TODAY);
  key = (await seedKeys(db)).valid;
  api = testApi(db, { now: () => NOW });
});
afterAll(async () => {
  if (db) await closeDb(db);
});

type Json = Record<string, unknown>;

async function data<T = Json>(path: string, from: string, to = from, extra = ''): Promise<T> {
  const r = await get(api, `/api/v1${path}?period=custom&from=${from}&to=${to}${extra}`, { key });
  expect(r.status, r.text).toBe(200);
  return (r.body as { data: T }).data;
}

const NULLS = { orders_sum: null, buyouts_sum: null, returns_sum: null, drr: null };
const COUNTS = { orders_qty: 2, orders_unpriced_qty: 2, buyouts_qty: 2, buyouts_unpriced_qty: 2, returns_qty: 2, returns_unpriced_qty: 2 };
const RATIOS = { avg_check: null, drr_buyouts: null, margin_pct: null };
const ZEROS = { orders_sum: 0, buyouts_sum: 0, returns_sum: 0, orders_qty: 0, buyouts_qty: 0 };
const none = { abs: null, pct: null };

describe('the rule', () => {
  it('null only when there are units and none of them has a price', () => {
    expect(knownAmount(0, 2, 2)).toBeNull();
    expect(knownAmount(500, 1, 2)).toBe(500);
    expect(knownAmount(0, 0, 2)).toBe(0);
    expect(knownAmount(0, 0, 0)).toBe(0);
    expect(knownAmount(0, null, null)).toBe(0);
    expect(knownAmount(null, 0, 0)).toBeNull();
  });
});

describe.skipIf(inject('pg').skip)('amounts without any known price', () => {
  it('the rule in SQL answers the same', async () => {
    const r = await db.admin.unsafe<{ s: string | null }[]>(`
      select ${knownAmountSql('s', 'u', 'q')} as s
      from (values (1, 0::numeric, 2, 2), (2, 500, 1, 2), (3, 0, 0, 2), (4, 0, 0, 0), (5, 0, null, null), (6, null, 0, 0)) x(n, s, u, q) order by n`);
    expect(r.map((x) => (x.s === null ? null : Number(x.s)))).toEqual([null, 500, 0, 0, 0, null]);
  });

  it('/summary: unknown totals, their split, and what is derived from them', async () => {
    const s = await data<{ totals: Json; by_marketplace: { marketplace: string; totals: Json }[] }>('/summary', NONE, NONE, '&marketplace=wb');
    expect(s.totals).toMatchObject({ ...NULLS, ...COUNTS, ...RATIOS, ad_spend: 100 });
    expect((await data<{ totals: Json }>('/summary', IDLE, IDLE, '&marketplace=wb')).totals).toMatchObject(ZEROS);
    // A window with an idle day next to it: still nothing is known.
    const idle = await data<{ totals: Json }>('/summary', '2026-11-26', TODAY, '&marketplace=wb');
    expect(idle.totals).toMatchObject({ orders_sum: null, buyouts_sum: null, returns_sum: null, buyouts_qty: 1 });
    const all = await data<{ totals: Json; by_marketplace: { marketplace: string; totals: Json }[] }>('/summary', NONE);
    expect(all.totals).toMatchObject({ orders_sum: 900, buyouts_sum: 900, returns_sum: 900, buyouts_qty: 3, buyouts_unpriced_qty: 2 });
    expect(all.by_marketplace).toMatchObject([
      { marketplace: 'ozon', totals: { buyouts_sum: 900, buyouts_unpriced_qty: 0 } },
      { marketplace: 'wb', totals: { ...NULLS, ...COUNTS } },
    ]);
    const mixed = await data<{ totals: Json }>('/summary', MIXED, MIXED, '&marketplace=wb');
    expect(mixed.totals).toMatchObject({ orders_sum: 1000, buyouts_sum: 1000, returns_sum: 1000, buyouts_unpriced_qty: 1 });
  });

  it('/summary: a comparison with an unknown side has no change, the other side keeps its amount', async () => {
    type S = { totals: Json; previous: Json; change: Json };
    const after = await data<S>('/summary', MIXED, MIXED, '&marketplace=wb&compare=true');
    expect(after.previous).toMatchObject({ ...NULLS, ...COUNTS, ...RATIOS });
    const now = await data<S>('/summary', NONE, NONE, '&marketplace=wb&compare=true');
    expect(now.previous).toMatchObject({ orders_sum: 1000, buyouts_sum: 1000 });
    for (const x of [after, now]) {
      expect(x.change).toMatchObject({ orders_sum: none, buyouts_sum: none, returns_sum: none, drr: none, avg_check: none, margin_pct: none });
    }
  });

  it('/summary of a period that ends today: the live orders by the same rule', async () => {
    const s = await data<{ totals: Json }>('/summary', TODAY, TODAY, '&marketplace=wb');
    expect(s.totals).toMatchObject({ orders_qty: 1, orders_unpriced_qty: 1, orders_sum: null, avg_check: null, drr: null });
    expect((await data<{ totals: Json }>('/summary', TODAY, TODAY, '&marketplace=ozon')).totals).toMatchObject({ orders_qty: 0, orders_sum: 0 });
  });

  it('/daily and /products/{id}/daily: null on the day without a price, 0 on the idle one', async () => {
    const q = '&metrics=orders_sum,buyouts_sum,returns_sum,buyouts_unpriced_qty,drr,drr_buyouts,avg_check';
    type D = { series: { day: string; values: Json; buyouts_incomplete: boolean }[] };
    const hidden = { orders_sum: null, buyouts_sum: null, returns_sum: null, drr: null, drr_buyouts: null, avg_check: null };
    for (const [path, extra] of [['/daily', '&marketplace=wb'], ['/daily', '&product_id=1'], ['/products/1/daily', '']] as const) {
      const { series } = await data<D>(path, IDLE, MIXED, extra + q);
      expect(series.map((x) => x.values)).toMatchObject([
        { orders_sum: 0, buyouts_sum: 0, returns_sum: 0 },
        { orders_sum: 1000, buyouts_sum: 1000, returns_sum: 1000 },
        { ...hidden, buyouts_unpriced_qty: 2 },
        { orders_sum: 1000, buyouts_sum: 1000, returns_sum: 1000, buyouts_unpriced_qty: 1 },
      ]);
      expect(series.map((x) => x.buyouts_incomplete)).toEqual([false, false, true, true]);
    }
    expect((await data<D>('/daily', NONE, NONE, q)).series[0]?.values).toMatchObject({ buyouts_sum: 900, buyouts_unpriced_qty: 2 });
  });

  it('/products and /products/{id}: the same, both periods on their own units', async () => {
    type Row = { id: number; metrics: Json; previous: Json; change: Json };
    const { items } = await data<{ items: Row[] }>('/products', NONE, NONE, '&compare=true');
    const row = items.find((x) => x.id === 1);
    expect(row?.metrics).toMatchObject({ ...NULLS, ...COUNTS, margin_pct: null });
    expect(row?.previous).toMatchObject({ orders_sum: 1000, buyouts_sum: 1000 });
    expect(items.find((x) => x.id === 2)?.metrics).toMatchObject(ZEROS);
    const card = await data<{ metrics: Json; previous: Json; change: Json }>('/products/1', MIXED, MIXED, '&compare=true');
    expect(card.metrics).toMatchObject({ orders_sum: 1000, buyouts_sum: 1000, buyouts_unpriced_qty: 1 });
    expect(card.previous).toMatchObject({ ...NULLS, ...COUNTS, margin_pct: null });
    expect(card.change).toMatchObject({ orders_sum: none, buyouts_sum: none, returns_sum: none, drr: none });
  });

  it('/products sorted by an amount: unknown ones last both ways, an idle product is a 0', async () => {
    const ids = async (sort: string, order: string): Promise<number[]> =>
      (await data<{ items: { id: number }[] }>('/products', NONE, NONE, `&sort=${sort}&order=${order}`)).items.map((x) => x.id);
    for (const sort of ['orders_sum', 'buyouts_sum', 'returns_sum']) {
      expect(await ids(sort, 'desc')).toEqual([3, 2, 1]);
      expect(await ids(sort, 'asc')).toEqual([2, 3, 1]);
    }
  });

  it('/ads: the base of ДРР by the same rule, in totals, campaigns, days and the product card', async () => {
    type M = { total: { metrics: Json; previous: Json; change: Json | null }; daily: { total: Json }[] };
    const o = await data<M>('/ads/overview', NONE, NONE, '&marketplace=wb&compare=true');
    expect(o.total.metrics).toMatchObject({ orders_sum: null, orders_unpriced_qty: 2, drr: null, ad_orders_sum: null, ad_orders_unpriced_qty: 1, ad_drr: null });
    expect(o.total.previous).toMatchObject({ orders_sum: 1000, ad_orders_sum: 1000 });
    expect(o.daily[0]?.total).toMatchObject({ orders_sum: null, ad_orders_sum: null });
    const list = await data<{ items: { stats: Json }[]; totals: Json }>('/ads/campaigns', NONE, NONE, '&marketplace=wb');
    expect(list.totals).toMatchObject({ orders_sum: null, orders_unpriced_qty: 2, drr: null });
    expect(list.items[0]?.stats).toMatchObject({ orders_sum: null, orders_unpriced_qty: 1, drr: null });
    expect((await data<{ totals: Json }>('/ads/campaigns', IDLE, IDLE, '&marketplace=wb')).totals).toMatchObject({ orders_sum: 0, drr: null });
    const card = await data<{ campaigns: Json[] }>('/products/1', NONE);
    expect(card.campaigns[0]).toMatchObject({ orders_sum: null, orders_unpriced_qty: 1 });
  });
});
