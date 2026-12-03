// Incomplete seller-price base, REST side: every endpoint that
// returns orders money says when the seller-price base is incomplete (orders_unpriced_qty /
// incomplete), gives no ДРР and no change on it (no false 0 ₽ or −100%), and reads a mart row
// not recomputed since 0022 (counter null) as «без предельной цены».
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { z } from 'zod';

import { CampaignsResponse, DailyResponse, ProductCardResponse, ProductsResponse, SummaryResponse } from '@mpdash/queries';

import { closeDb, get, type Got, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

/**
 * helpers.seed per day: product 1 (WB) 2 pcs / 1 000 ₽ / ad 100; product 2 (WB) 1 pc / 300 ₽;
 * WB cabinet 3 pcs / 1 300 ₽ / ad 110; total 6 pcs / 2 800 ₽. Changes on 2026-11-26 («day»):
 */
async function seedReview2(): Promise<void> {
  await seed(db.admin);
  await db.admin.unsafe(`
    -- product 1: both orders without a seller price – no known part at all; 11-25 is complete.
    update mart.product_day set orders_sum = 0, orders_unpriced_qty = 2, drr = null where product_id = 1 and day = '2026-11-26';
    -- product 2, the WB cabinet and the total: rows of the old code, not recomputed since 0022
    -- (orders_sum is the old finishedPrice base).
    update mart.product_day set orders_unpriced_qty = null where product_id = 2 and day = '2026-11-26';
    update mart.account_day set orders_unpriced_qty = null where account_id = 1 and day = '2026-11-26';
    update mart.total_day set orders_unpriced_qty = null where day = '2026-11-26';`);
}

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seedReview2();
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

describe.skipIf(inject('pg').skip)('incomplete seller-price base in every endpoint (REST)', () => {
  it('/products: 2 unpriced pcs of 2 – the sum is unknown (null) and flagged, ДРР null, no −100% against the complete 1 000 ₽ of 11-25', async () => {
    const b = await ok('/api/v1/products?period=day&marketplace=wb&compare=true&sort=title&order=asc', ProductsResponse);
    const p1 = b.data.items.find((x) => x.id === 1);
    expect(p1?.metrics).toMatchObject({ orders_qty: 2, orders_sum: null, orders_unpriced_qty: 2, ad_spend: 100, drr: null });
    expect(p1?.previous).toMatchObject({ orders_sum: 1000, orders_unpriced_qty: 0, drr: 0.1 });
    expect(p1?.change?.orders_sum).toEqual({ abs: null, pct: null });
    expect(p1?.change?.drr).toEqual({ abs: null, pct: null });
    // Product 2: the old 300 ₽ (finishedPrice) is never shown as the seller price.
    const p2 = b.data.items.find((x) => x.id === 2);
    expect(p2?.metrics).toMatchObject({ orders_qty: 1, orders_sum: null, orders_unpriced_qty: 1, drr: null });
    expect(p2?.change?.orders_sum).toEqual({ abs: null, pct: null });
  });

  it('/products/{id}: the same flag and no change', async () => {
    const b = await ok('/api/v1/products/1?period=day&compare=true', ProductCardResponse);
    expect(b.data.metrics).toMatchObject({ orders_sum: null, orders_unpriced_qty: 2, drr: null });
    expect(b.data.change?.orders_sum).toEqual({ abs: null, pct: null });
  });

  it('/ads/campaigns: a WB cabinet row not recomputed since 0022 – 3 unpriced, sum and ДРР null (not 110 / 1 300)', async () => {
    const b = await ok('/api/v1/ads/campaigns?period=day&marketplace=wb&compare=false', CampaignsResponse);
    expect(b.data.totals).toEqual({ ad_spend: 110, ad_spend_unallocated: 10, orders_sum: null, orders_unpriced_qty: 3, orders_unpriced_share: 1, drr: null });
    const all = await ok('/api/v1/ads/campaigns?period=week&marketplace=ozon&compare=false', CampaignsResponse);
    expect(all.data.totals).toMatchObject({ orders_unpriced_qty: 0, drr: 0.1 });
  });

  it('/daily with the default metrics carries incomplete; drr null on it; a complete day is false', async () => {
    const d = await ok('/api/v1/daily?period=day&marketplace=wb&compare=false', DailyResponse);
    expect(d.data.series).toEqual([{ day: '2026-11-26', values: { orders_sum: null, buyouts_sum: 800, ad_spend: 110 }, incomplete: true, orders_unpriced_qty: 3, orders_unpriced_share: 1, buyouts_incomplete: false, buyouts_unpriced_qty: 0, returns_unpriced_qty: 0 }]);
    const t = await ok('/api/v1/daily?period=custom&from=2026-11-25&to=2026-11-26&metrics=orders_sum,drr', DailyResponse);
    expect(t.data.series).toEqual([
      { day: '2026-11-25', values: { orders_sum: 2800, drr: 0.0929 }, incomplete: false, orders_unpriced_qty: 0, orders_unpriced_share: 0, buyouts_incomplete: false, buyouts_unpriced_qty: 0, returns_unpriced_qty: 0 },
      { day: '2026-11-26', values: { orders_sum: null, drr: null }, incomplete: true, orders_unpriced_qty: 6, orders_unpriced_share: 1, buyouts_incomplete: false, buyouts_unpriced_qty: 0, returns_unpriced_qty: 0 },
    ]);
    const p = await ok('/api/v1/products/1/daily?period=custom&from=2026-11-25&to=2026-11-26&metrics=orders_sum,drr', DailyResponse);
    expect(p.data.series.map((x) => [x.values.drr, x.incomplete])).toEqual([[0.1, false], [null, true]]);
  });

  it('/summary of a day not recomputed since 0022: every unit unpriced, sum and ДРР null', async () => {
    const b = await ok('/api/v1/summary?period=day&marketplace=wb&compare=false', SummaryResponse);
    expect(b.data.totals).toMatchObject({ orders_qty: 3, orders_sum: null, orders_unpriced_qty: 3, drr: null, avg_check: null });
  });
});
