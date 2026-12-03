// Limit price of orders, REST side: the summary counts orders
// without a product like the mart does, a seller-price base with unpriced orders gives no
// ДРР and says so, the metric dictionary names only the endpoints that return a metric.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { z } from 'zod';

import { DailyResponse, SummaryResponse } from '@mpdash/queries';

import { closeDb, get, type Got, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

/** NOW is 2026-11-27 12:00 MSK (helpers.NOW): today 11-27, yesterday 11-26. */
async function seedReview(): Promise<void> {
  await seed(db.admin); // truncates, accounts 1 (wb) and 2 (ozon), products 1, 2 (wb) and 3 (ozon)
  await db.admin.unsafe(`
    truncate core.order_line, core.ad_stat_daily, mart.product_day, mart.account_day, mart.total_day;
    -- Two Ozon orders of 100 today, one without a product (unknown sku); its buyer price is unknown.
    -- WB today and yesterday – 1000 known, one feed-only order without any seller price.
    insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_seller, price_with_disc, price_buyer, status)
    values (2, 'ozon', 'o1', 3, '2026-11-27T06:00:00Z', 1, 100, null, 90, 'ordered'),
           (2, 'ozon', 'o2', null, '2026-11-27T07:00:00Z', 1, 100, null, null, 'ordered'),
           (1, 'wb', 'w1', 1, '2026-11-27T06:00:00Z', 1, null, 1000, 760, 'ordered'),
           (1, 'wb', 'w2', 1, '2026-11-27T07:00:00Z', 1, null, null, null, 'ordered'),
           (1, 'wb', 'y1', 1, '2026-11-26T06:00:00Z', 1, null, 1000, 760, 'ordered'),
           (1, 'wb', 'y2', 1, '2026-11-26T07:00:00Z', 1, null, null, null, 'ordered');
    -- The mart as mart.recompute writes it for these lines (worker test limit-price-review).
    insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, orders_sum_buyer, orders_unpriced_qty, ad_spend, drr)
    values ('2026-11-27', 2, 'ozon', 2, 200, null, 0, 20, 0.1),
           ('2026-11-27', 1, 'wb', 2, 1000, null, 1, 100, null),
           ('2026-11-26', 2, 'ozon', 0, 0, 0, 0, 0, null),
           ('2026-11-26', 1, 'wb', 2, 1000, null, 1, 100, null);
    insert into mart.total_day (day, orders_qty, orders_sum, orders_sum_buyer, orders_unpriced_qty, ad_spend, drr)
    values ('2026-11-27', 4, 1200, null, 1, 120, null), ('2026-11-26', 2, 1000, null, 1, 100, null);`);
}

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seedReview();
  key = (await seedKeys(db)).valid;
});
beforeEach(() => {
  if (db.skip) return;
  api = testApi(db);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

async function ok<S extends z.ZodType>(path: string, schema: S): Promise<z.infer<S>> {
  const r: Got = await get(api, path, { key });
  expect(r.status, r.text).toBe(200);
  return schema.parse(r.body);
}

describe.skipIf(inject('pg').skip)('limit price (REST)', () => {
  it('today, Ozon – the order without a product counts as in the cabinet: 200 ₽, ДРР 10%', async () => {
    const b = await ok('/api/v1/summary?period=today&marketplace=ozon&compare=false', SummaryResponse);
    expect(b.data.totals).toMatchObject({ orders_qty: 2, orders_sum: 200, drr: 0.1, orders_unpriced_qty: 0 });
  });

  it('today, WB – 1000 known + 1 unpriced: the sum is flagged, ДРР and the average check are null', async () => {
    const b = await ok('/api/v1/summary?period=today&marketplace=wb&compare=false', SummaryResponse);
    expect(b.data.totals).toMatchObject({ orders_qty: 2, orders_sum: 1000, orders_unpriced_qty: 1, ad_spend: 100, drr: null, avg_check: null });
  });

  it('a closed day from the mart (period_compare) and /daily: the same flag and no ДРР', async () => {
    const b = await ok('/api/v1/summary?period=day&marketplace=wb&compare=false', SummaryResponse);
    expect(b.period).toMatchObject({ from: '2026-11-26', to: '2026-11-26' });
    expect(b.data.totals).toMatchObject({ orders_sum: 1000, orders_unpriced_qty: 1, drr: null });
    const d = await ok('/api/v1/daily?period=day&marketplace=wb&compare=false&metrics=orders_sum,orders_unpriced_qty,drr,avg_check', DailyResponse);
    expect(d.data.series).toEqual([{ day: '2026-11-26', values: { orders_sum: 1000, orders_unpriced_qty: 1, drr: null, avg_check: null }, incomplete: true, orders_unpriced_qty: 1, orders_unpriced_share: 0.5, buyouts_incomplete: false, buyouts_unpriced_qty: 0, returns_unpriced_qty: 0 }]);
  });

  it('/ads totals and the change of orders_sum never use a partial base', async () => {
    const ads = await get(api, '/api/v1/ads/campaigns?period=day&marketplace=wb&compare=false', { key });
    expect(ads.status, ads.text).toBe(200);
    expect((ads.body as { data: { totals: unknown } }).data.totals).toMatchObject({ ad_spend: 100, orders_sum: 1000, drr: null });
    // Today and yesterday up to the same time both have an unpriced order: no change of the sum.
    const b = await ok('/api/v1/summary?period=today&marketplace=wb', SummaryResponse);
    expect(b.data.previous).toMatchObject({ orders_sum: 1000, orders_unpriced_qty: 1 });
    expect(b.data.change?.orders_sum).toEqual({ abs: null, pct: null });
    expect(b.data.change?.orders_qty).toEqual({ abs: 0, pct: 0 });
  });

  it('/metrics names «products» only for metrics the product endpoints return', async () => {
    const r = await get(api, '/api/v1/metrics', { key });
    const all = (r.body as { data: { name: string; scope: string[] }[] }).data;
    const scope = (n: string): string[] | undefined => all.find((m) => m.name === n)?.scope;
    expect(scope('drr_buyouts')).toEqual(['summary', 'daily']);
    expect(scope('orders_unpriced_qty')).toEqual(['summary', 'daily', 'products']);
    expect(scope('drr')).toEqual(['summary', 'daily', 'products']);
  });
});
