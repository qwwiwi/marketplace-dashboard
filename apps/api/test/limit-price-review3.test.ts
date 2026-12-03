// Seller price of orders, REST side: a mart row not recomputed
// since 0022 (counter null) has no seller-price base – it reads as unpriced (orders_sum 0, drr
// null, flagged incomplete) until the recompute. Orders have no buyer-price base at all: the sum of such a day is never taken from finishedPrice.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { z } from 'zod';

import { DailyResponse, SummaryResponse } from '@mpdash/queries';

import { closeDb, get, type Got, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

/**
 * NOW is 2026-11-27 12:00 MSK. Rows as the code before 0022 left them (orders_sum = Σ finishedPrice,
 * the new columns null):
 *   11-26 WB: one order of product 1, finishedPrice 760, spend 100.
 *   11-25 WB: recomputed since 0022 – 1000 at the seller price, spend 80.
 *   11-26 Ozon: one order without any price.
 *   11-23 WB: spend only, no orders.
 *   11-22 WB: finishedPrice 500, spend 50 – the previous period of 11-23.
 * Lines at the Moscow day borders of 11-26 belong to 11-25 and 11-27 and never count on 11-26.
 */
async function seedReview3(): Promise<void> {
  await seed(db.admin); // accounts 1 (wb) and 2 (ozon), products 1, 2 (wb) and 3 (ozon)
  await db.admin.unsafe(`
    truncate core.order_line, core.ad_stat_daily, mart.product_day, mart.account_day, mart.total_day;
    insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_seller, price_with_disc, price_buyer, status)
    values (1, 'wb', 'd26', 1, '2026-11-26T06:00:00Z', 1, null, null, 760, 'ordered'),
           (1, 'wb', 'before', 1, '2026-11-25T20:59:59Z', 1, 1000, null, 800, 'ordered'),
           (1, 'wb', 'after', 1, '2026-11-26T21:00:00Z', 1, null, null, 5000, 'ordered'),
           (2, 'ozon', 'oz26', 3, '2026-11-26T06:00:00Z', 1, null, null, null, 'ordered'),
           (1, 'wb', 'd22', 1, '2026-11-22T06:00:00Z', 1, null, null, 500, 'ordered');
    insert into mart.product_day (day, account_id, product_id, marketplace, orders_qty, orders_sum, ad_spend)
    values ('2026-11-22', 1, 1, 'wb', 1, 500, 50);
    insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, ad_spend) values ('2026-11-22', 1, 'wb', 1, 500, 50);
    insert into mart.total_day (day, orders_qty, orders_sum, ad_spend) values ('2026-11-22', 1, 500, 50);
    insert into mart.product_day (day, account_id, product_id, marketplace, orders_qty, orders_sum, ad_spend, drr, orders_sum_buyer, orders_unpriced_qty)
    values ('2026-11-26', 1, 1, 'wb', 1, 760, 100, 0.1316, null, null),
           ('2026-11-25', 1, 1, 'wb', 1, 1000, 80, 0.08, 800, 0),
           ('2026-11-23', 1, 1, 'wb', 0, 0, 50, null, null, null),
           ('2026-11-26', 2, 3, 'ozon', 1, 0, 200, null, null, null);
    insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, ad_spend, drr, orders_sum_buyer, orders_unpriced_qty)
    values ('2026-11-26', 1, 'wb', 1, 760, 100, 0.1316, null, null),
           ('2026-11-25', 1, 'wb', 1, 1000, 80, 0.08, 800, 0),
           ('2026-11-23', 1, 'wb', 0, 0, 50, null, null, null),
           ('2026-11-26', 2, 'ozon', 1, 0, 200, null, null, null);
    insert into mart.total_day (day, orders_qty, orders_sum, ad_spend, drr, orders_sum_buyer, orders_unpriced_qty)
    values ('2026-11-26', 2, 760, 300, 0.3947, null, null),
           ('2026-11-25', 1, 1000, 80, 0.08, 800, 0),
           ('2026-11-23', 0, 0, 50, null, null, null);`);
}

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seedReview3();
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

const METRICS = 'metrics=orders_sum,orders_unpriced_qty,drr';
const range = (from: string, to: string) => `period=custom&from=${from}&to=${to}`;

describe.skipIf(inject('pg').skip)('limit price: days not recomputed since 0022', () => {
  it('/summary of the closed WB day: no seller-price base – sum and ДРР null, flagged, never the old finishedPrice sum', async () => {
    const b = await ok('/api/v1/summary?period=day&marketplace=wb&compare=true', SummaryResponse);
    expect(b.data.totals).toMatchObject({ orders_qty: 1, orders_sum: null, orders_unpriced_qty: 1, ad_spend: 100, drr: null, avg_check: null });
    expect(b.data.previous).toMatchObject({ orders_sum: 1000, orders_unpriced_qty: 0, drr: 0.08 });
    expect(b.data.change?.orders_sum).toEqual({ abs: null, pct: null });
  });

  it('/daily of a marketplace and of a product: the same reading, flagged incomplete', async () => {
    const wb = await ok(`/api/v1/daily?${range('2026-11-23', '2026-11-26')}&marketplace=wb&${METRICS}&compare=false`, DailyResponse);
    expect(wb.data.series.map((p) => [p.day, p.values.orders_sum, p.values.orders_unpriced_qty, p.values.drr])).toEqual([
      ['2026-11-23', 0, 0, null],
      ['2026-11-24', null, null, null], // no mart row: the day was not computed
      ['2026-11-25', 1000, 0, 0.08],
      ['2026-11-26', null, 1, null],
    ]);
    expect(wb.data.series.at(-1)?.incomplete).toBe(true);
    const p = await ok(`/api/v1/products/1/daily?${range('2026-11-26', '2026-11-26')}&${METRICS}&compare=false`, DailyResponse);
    expect(p.data.series[0]?.values).toEqual({ orders_sum: null, orders_unpriced_qty: 1, drr: null });
  });
});
