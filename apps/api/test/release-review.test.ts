// Campaign ДРР and unknown buyer prices, REST side. Rows go in as the worker writes them (core),
// the marts come from the worker's own recompute.
//   1. Campaign ДРР = spend / (orders of the ad report × limit price of the product), never the
//      money of the ad report.
//   2. A WB buyer price of 0 is unknown: buyouts_sum is flagged partial, drr_buyouts and
//      margin_pct are null.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { z } from 'zod';

import { CampaignResponse, CampaignsResponse, DailyResponse, ProductCardResponse, ProductsResponse, SummaryResponse } from '@mpdash/queries';

import { recomputeMarts } from '../../worker/src/jobs/mart.ts';
import { closeDb, get, type Got, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

/**
 * NOW is 2026-11-27 12:00 MSK. Product 1 (WB): limit price 1 000 per unit on 11-25 (2 pcs),
 * 1 200 on 11-26 (1 pc) – 3 200 / 3 pcs over the week; no order on 11-24. Product 2 (WB): no
 * order with a price at all. Buyouts of product 1: 11-25 500 paid; 11-26 800 paid and one the
 * source reported with finishedPrice 0 (stored as 0 by the code before this fix); one return of
 * product 3 (Ozon) without a price on 11-26.
 */
async function seedRelease(): Promise<void> {
  await seed(db.admin);
  await db.admin.unsafe(`
    truncate core.order_line, core.sale_event, core.ad_stat_daily, core.ad_campaign, core.finance_line,
      core.funnel_daily, mart.product_day, mart.account_day, mart.total_day;
    insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_seller, price_buyer, status)
    values (1, 'wb', 'o1', 1, '2026-11-25T09:00:00Z', 2, 2000, 1600, 'ordered'),
           (1, 'wb', 'o2', 1, '2026-11-26T09:00:00Z', 1, 1200, 960, 'ordered');
    insert into core.ad_campaign (account_id, marketplace, campaign_id, name, type, status, payment_model)
    values (1, 'wb', 'priced', 'priced', 'search', 'active', 'cpm'),
           (1, 'wb', 'otherday', 'otherday', 'search', 'active', 'cpm'),
           (1, 'wb', 'noprice', 'noprice', 'search', 'active', 'cpm'),
           (1, 'wb', 'noorders', 'noorders', 'search', 'active', 'cpm');
    insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, orders, orders_amount, spend)
    values (1, 'priced', '2026-11-25', '1001', 1, 1, 800, 100),
           (1, 'priced', '2026-11-26', '1001', 1, 2, 1500, 80),
           (1, 'otherday', '2026-11-24', '1001', 1, 1, 700, 100),
           (1, 'noprice', '2026-11-25', '1001', 1, 1, 800, 0),
           (1, 'noprice', '2026-11-23', '1002', 2, 3, 900, 50),
           (1, 'noprice', '2026-11-23', '', null, 1, 400, 10),
           (1, 'noorders', '2026-11-23', '1002', 2, 0, 0, 40);
    insert into app.item (id, name) values (900, 'mug');
    update core.product set item_id = 900 where id = 1;
    insert into app.item_cost (item_id, valid_from, unit_cost) values (900, '2026-01-01', 100);
    insert into core.sale_event (account_id, marketplace, event_key, event_type, product_id, event_at, quantity, amount_buyer)
    values (1, 'wb', 'S1', 'sale', 1, '2026-11-25T10:00:00Z', 1, 500),
           (1, 'wb', 'S2', 'sale', 1, '2026-11-26T10:00:00Z', 1, 800),
           (1, 'wb', 'S3', 'sale', 1, '2026-11-26T11:00:00Z', 1, 0),
           (2, 'ozon', 'R1', 'return', 3, '2026-11-26T11:00:00Z', 1, null);
    -- The financial reports of the seeded days are loaded (0026): without them the marts have
    -- no payout and so no margin, by design.
    insert into core.finance_day (account_id, day)
    select a, d::date from unnest(array[1, 2]) a, generate_series('2026-11-20'::date, '2026-11-26'::date, interval '1 day') d
    on conflict do nothing;`);
  await recomputeMarts({ sql: db.admin }, '2026-11-20', '2026-11-26');
}

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seedRelease();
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

describe.skipIf(inject('pg').skip)('campaign ДРР at the limit price', () => {
  it('stats, days and products divide by ad-report orders × the limit price of the product that day', async () => {
    const b = await ok('/api/v1/ads/campaigns/wb/priced?period=week&compare=false', CampaignResponse);
    // 1 × 1 000 + 2 × 1 200 = 3 400 (the ad report says 2 300); spend 100 + 80.
    expect(b.data.stats).toMatchObject({ spend: 180, orders: 3, orders_amount: 2300, orders_sum: 3400, orders_unpriced_qty: 0, drr: 0.0529 });
    const day = (d: string) => b.data.daily.find((x) => x.day === d);
    expect(day('2026-11-25')).toMatchObject({ orders_sum: 1000, drr: 0.1 });
    expect(day('2026-11-26')).toMatchObject({ orders_sum: 2400, drr: 0.0333 });
    expect(day('2026-11-20')).toMatchObject({ orders_sum: null, orders_unpriced_qty: null, drr: null });
    expect(b.data.products).toHaveLength(1);
    expect(b.data.products[0]).toMatchObject({ product_id: 1, orders_sum: 3400, drr: 0.0529 });
  });

  it('the list and the previous period use the same base', async () => {
    const b = await ok('/api/v1/ads/campaigns?period=day&compare=true', CampaignsResponse);
    const c = b.data.items.find((x) => x.campaign_id === 'priced');
    expect(c?.stats).toMatchObject({ spend: 80, orders_sum: 2400, orders_unpriced_qty: 0, drr: 0.0333 });
    expect(c?.previous).toMatchObject({ spend: 100, orders_sum: 1000, orders_unpriced_qty: 0, drr: 0.1 });
  });

  it('the campaigns of a product card carry the same base as the campaign itself', async () => {
    const b = await ok('/api/v1/products/1?period=week&compare=false', ProductCardResponse);
    const rows = new Map(b.data.campaigns.map((c) => [c.campaign_id, c]));
    expect(rows.get('priced')).toMatchObject({ orders: 3, orders_amount: 2300, orders_sum: 3400, orders_unpriced_qty: 0 });
    expect(rows.get('otherday')).toMatchObject({ orders_sum: 1066.67, orders_unpriced_qty: 0 });
  });

  it('a day without an order of the product takes its average limit price over the period', async () => {
    const b = await ok('/api/v1/ads/campaigns/wb/otherday?period=week&compare=false', CampaignResponse);
    // 3 200 / 3 pcs = 1 066,67; spend 100.
    expect(b.data.stats).toMatchObject({ orders_sum: 1066.67, orders_unpriced_qty: 0, drr: 0.0937 });
  });

  it('orders without a known limit price (no priced order, no product): the sum is the known part, no ДРР', async () => {
    const b = await ok('/api/v1/ads/campaigns/wb/noprice?period=week&compare=false', CampaignResponse);
    expect(b.data.stats).toMatchObject({ orders: 5, orders_sum: 1000, orders_unpriced_qty: 4, drr: null });
    const none = await ok('/api/v1/ads/campaigns/wb/noorders?period=week&compare=false', CampaignResponse);
    // No orders: a known base of 0 ₽.
    expect(none.data.stats).toMatchObject({ orders: 0, orders_sum: 0, orders_unpriced_qty: 0, drr: null });
  });
});

describe.skipIf(inject('pg').skip)('a buyer price of 0 is unknown, not 0 ₽', () => {
  it('/summary: buyouts_sum is the known part with a counter; no drr_buyouts, margin_pct or change on it', async () => {
    const b = await ok('/api/v1/summary?period=day&compare=true&marketplace=wb', SummaryResponse);
    expect(b.data.totals).toMatchObject({
      buyouts_qty: 2, buyouts_sum: 800, buyouts_unpriced_qty: 1, returns_unpriced_qty: 0, ad_spend: 80, drr_buyouts: null, margin_pct: null,
    });
    expect(b.data.totals.margin).not.toBeNull();
    expect(b.data.previous).toMatchObject({ buyouts_sum: 500, buyouts_unpriced_qty: 0, drr_buyouts: 0.2 });
    expect(b.data.previous?.margin_pct).not.toBeNull();
    expect(b.data.change?.buyouts_sum).toEqual({ abs: null, pct: null });
    expect(b.data.change?.drr_buyouts).toEqual({ abs: null, pct: null });
    const all = await ok('/api/v1/summary?period=week&compare=false', SummaryResponse);
    expect(all.data.totals).toMatchObject({ buyouts_unpriced_qty: 1, returns_unpriced_qty: 1, drr_buyouts: null });
    const oz = all.data.by_marketplace.find((m) => m.marketplace === 'ozon');
    expect(oz?.totals).toMatchObject({ buyouts_unpriced_qty: 0, returns_unpriced_qty: 1 });
  });

  it('/daily flags the day whatever metrics are asked for', async () => {
    const d = await ok('/api/v1/daily?period=week&compare=false&marketplace=wb&metrics=buyouts_sum,drr_buyouts,margin_pct', DailyResponse);
    const day = (x: string) => d.data.series.find((p) => p.day === x);
    expect(day('2026-11-26')).toMatchObject({ values: { buyouts_sum: 800, drr_buyouts: null, margin_pct: null }, buyouts_incomplete: true });
    expect(day('2026-11-25')).toMatchObject({ values: { buyouts_sum: 500, drr_buyouts: 0.2 }, buyouts_incomplete: false });
  });

  it('/products and the card: the same counter, no ratio, no change', async () => {
    const l = await ok('/api/v1/products?period=day&compare=true&marketplace=wb', ProductsResponse);
    const p = l.data.items.find((x) => x.id === 1);
    expect(p?.metrics).toMatchObject({ buyouts_sum: 800, buyouts_unpriced_qty: 1, margin_pct: null });
    expect(p?.change?.buyouts_sum).toEqual({ abs: null, pct: null });
    const c = await ok('/api/v1/products/1?period=day&compare=true', ProductCardResponse);
    expect(c.data.metrics).toMatchObject({ buyouts_sum: 800, buyouts_unpriced_qty: 1, margin_pct: null });
    expect(c.data.change?.buyouts_sum).toEqual({ abs: null, pct: null });
  });
});
