// Ads dashboard, edge cases: a ranking share is of the total it is shown against; no 0 ₽ on the
// days before the statistics start; the change of a product sum follows the 2% rule of its own
// units; the rankings carry their unpriced orders; a campaign opens by its cabinet.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { AdsOverviewResponse, CampaignResponse, ProductCardResponse, ProductsResponse } from '@mpdash/queries';

import { closeDb, get, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

beforeAll(() => {
  db = testDb();
});
// Every test changes the fixture: a fresh one (and its keys) for each.
beforeEach(async () => {
  if (db.skip) return;
  api = testApi(db);
  await seed(db.admin);
  key = (await seedKeys(db)).valid;
});
afterAll(async () => {
  if (db) await closeDb(db);
});

async function body<T>(path: string, schema: { parse: (v: unknown) => T }): Promise<T> {
  const r = await get(api, path, { key });
  expect(r.status, r.text).toBe(200);
  return schema.parse(r.body);
}

/** NOW is 2026-11-27 12:00 MSK: week = 11-20..11-26, previous 11-13..11-19. */
describe.skipIf(inject('pg').skip)('ads dashboard: edge cases', () => {
  it('a campaign share is of the campaign statistics, a product share of the mart spend', async () => {
    // mart counts more than the statistics (Ozon promotion from accruals): 300 a day against 150.
    await db.admin`update mart.account_day set ad_spend = 300 where account_id = 2`;
    const more = await body('/api/v1/ads/overview?period=week', AdsOverviewResponse);
    expect(more.data.total.metrics).toMatchObject({ spend: 770 + 2100, spend_campaigns: 770 + 1050 });
    const c2 = more.data.campaigns.items.find((c) => c.campaign_id === 'c2');
    expect(c2?.share).toBeCloseTo(1050 / 1820, 4);
    // mart lags behind the statistics: 100 a day.
    await db.admin`update mart.account_day set ad_spend = 100 where account_id = 2`;
    const less = await body('/api/v1/ads/overview?period=week&marketplace=ozon', AdsOverviewResponse);
    expect(less.data.total.metrics.spend).toBe(700);
    const p3 = less.data.products.items.find((p) => p.product_id === 3);
    // Product 3 spends 150 a day in mart.product_day: a share over 1 is not a share.
    expect(p3?.share).toBeNull();
    await db.admin`update mart.account_day set ad_spend = 200 where account_id = 2`;
    const ok = await body('/api/v1/ads/overview?period=week', AdsOverviewResponse);
    expect(ok.data.products.items.find((p) => p.product_id === 3)?.share).toBeCloseTo(1050 / (770 + 1400), 4);
  });

  it('the days of a campaign before its cabinet has statistics have no spend, not 0', async () => {
    // Ozon statistics start 11-20; 11-17..19 are not collected.
    const b = await body('/api/v1/ads/campaigns/ozon/c2?period=custom&from=2026-11-17&to=2026-11-26', CampaignResponse);
    const day = (d: string) => b.data.daily.find((x) => x.day === d);
    expect(day('2026-11-17')).toMatchObject({ collected: false, spend: null });
    expect(day('2026-11-20')).toMatchObject({ collected: true, spend: 150 });
    // A collected day without rows of the campaign is a confirmed 0.
    const wb = await body('/api/v1/ads/campaigns/wb/c3?period=week', CampaignResponse);
    expect(wb.data.daily[0]).toMatchObject({ collected: true, spend: 0 });
  });

  it('1% of unpriced orders keeps the change of the orders sum; buyouts and returns by their own units', async () => {
    await db.admin`update mart.product_day set orders_qty = 100, orders_unpriced_qty = 1 where product_id = 1 and day = '2026-11-21'`;
    const card = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(card.data.metrics.orders_unpriced_qty).toBe(1);
    expect(card.data.change?.orders_sum.pct).not.toBeNull();
    const list = await body('/api/v1/products?period=week&limit=200', ProductsResponse);
    expect(list.data.items.find((p) => p.id === 1)?.change?.orders_sum.pct).not.toBeNull();
    // From 2% of the units: no change.
    await db.admin`update mart.product_day set orders_qty = 20, orders_unpriced_qty = 1 where product_id = 1 and day = '2026-11-21'`;
    const hidden = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(hidden.data.change?.orders_sum).toEqual({ abs: null, pct: null });
    // Buyouts: 1 of 7 units has no buyer price – hidden; of 100 – shown.
    await db.admin`update mart.product_day set buyouts_unpriced_qty = 1 where product_id = 1 and day = '2026-11-21'`;
    expect((await body('/api/v1/products/1?period=week', ProductCardResponse)).data.change?.buyouts_sum.pct).toBeNull();
    await db.admin`update mart.product_day set buyouts_qty = 100 where product_id = 1 and day = '2026-11-21'`;
    expect((await body('/api/v1/products/1?period=week', ProductCardResponse)).data.change?.buyouts_sum.pct).not.toBeNull();
  });

  it('both rankings carry the unpriced orders of their ДРР', async () => {
    await db.admin`update mart.product_day set orders_qty = 100, orders_unpriced_qty = 1 where product_id = 3 and day = '2026-11-21'`;
    const b = await body('/api/v1/ads/overview?period=week', AdsOverviewResponse);
    const p3 = b.data.products.items.find((p) => p.product_id === 3);
    expect(p3).toMatchObject({ orders_qty: 118, orders_unpriced_qty: 1, orders_unpriced_share: 0.008475 });
    expect(p3?.drr).not.toBeNull();
    const c2 = b.data.campaigns.items.find((c) => c.campaign_id === 'c2');
    expect(c2).toMatchObject({ orders: 14, orders_unpriced_qty: 0, orders_unpriced_share: 0 });
  });

  it('the same campaign id in two cabinets opens by account_id', async () => {
    await db.admin`insert into core.account (id, marketplace, name) values (3, 'wb', 'WB второй')`;
    await db.admin`
      insert into core.ad_campaign (account_id, marketplace, campaign_id, name, type, status, payment_model)
      values (3, 'wb', 'c1', 'Другой кабинет', 'search', 'active', 'cpm')`;
    const ambiguous = await get(api, '/api/v1/ads/campaigns/wb/c1?period=week', { key });
    expect(ambiguous.status).toBe(400);
    const b = await body('/api/v1/ads/campaigns/wb/c1?period=week&account_id=3', CampaignResponse);
    expect(b.data.campaign).toMatchObject({ account_id: 3, name: 'Другой кабинет' });
    const o = await body('/api/v1/ads/overview?period=week', AdsOverviewResponse);
    expect(o.data.campaigns.items.find((c) => c.campaign_id === 'c1')?.account_id).toBe(1);
  });
});

// A comparison with a window before the history, finance fields the marketplace never sent,
// a product without a stock snapshot.
describe.skipIf(inject('pg').skip)('products', () => {
  it('a previous window before the first day of orders gives no change, the history start is named', async () => {
    // mart starts 2026-11-13; 10 days from 11-17 compare with 11-07..11-16.
    const list = await body('/api/v1/products?period=custom&from=2026-11-17&to=2026-11-26&limit=200', ProductsResponse);
    expect(list.data.history_from).toEqual({ orders: { wb: '2026-11-13', ozon: '2026-11-13' }, ads: { wb: '2026-11-13', ozon: '2026-11-20' } });
    const p1 = list.data.items.find((p) => p.id === 1);
    expect(p1).toMatchObject({ previous_partial: true, change: null });
    const card = await body('/api/v1/products/1?period=custom&from=2026-11-10&to=2026-11-26', ProductCardResponse);
    expect(card.data).toMatchObject({ current_partial: true, previous_partial: true, change: null });
    // A week after the start: the change is there; the Ozon ads start later, so not for them.
    const oz = await body('/api/v1/products/3?period=week', ProductCardResponse);
    expect(oz.data).toMatchObject({ current_partial: false, previous_partial: false });
    expect(oz.data.change?.orders_sum.pct).not.toBeNull();
    expect(oz.data.change?.ad_spend).toEqual({ abs: null, pct: null });
    expect(oz.data.change?.drr).toEqual({ abs: null, pct: null });
  });

  it('without a loaded report a finance field is null, and so is the margin over a missing payout', async () => {
    // The Ozon cabinet has no loaded report of the week: its mart rows still hold numbers (written
    // before 0026), only core.finance_day says no (0028).
    await db.admin`delete from core.finance_day where account_id = 2`;
    const oz = await body('/api/v1/products/3?period=week', ProductCardResponse);
    expect(oz.data.metrics).toMatchObject({ commission: null, logistics: null, payout: null, margin: null, margin_pct: null });
    const wb = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(wb.data.metrics).toMatchObject({ commission: 350, logistics: 210 });
    // The previous WB week without its report: no commission there, so no change of it.
    await db.admin`delete from core.finance_day where account_id = 1 and day < '2026-11-20'`;
    const wb2 = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(wb2.data.metrics).toMatchObject({ commission: 350, logistics: 210 });
    expect(wb2.data.previous?.commission).toBeNull();
    expect(wb2.data.change?.commission).toEqual({ abs: null, pct: null });
    // No WB report at all: no payout, no margin – never 0 ₽ and never −ads.
    await db.admin`delete from core.finance_day where account_id = 1`;
    const none = await body('/api/v1/products?period=week&marketplace=wb&limit=200', ProductsResponse);
    expect(none.data.items.find((p) => p.id === 1)?.metrics).toMatchObject({ payout: null, margin: null, margin_pct: null, commission: null, logistics: null });
  });

  it('a second WB cabinet connected later changes nothing of the first one', async () => {
    // Cabinet 3 (WB): orders from 11-20, no finance lines at all.
    await db.admin`insert into core.account (id, marketplace, name) values (3, 'wb', 'WB второй')`;
    await db.admin`
      insert into core.product (id, account_id, marketplace, external_id, offer_id, title, brand)
      values (5, 3, 'wb', '5005', 'CUP-5', 'Чашка', 'DemoBrand')`;
    await db.admin`
      insert into mart.product_day (day, account_id, product_id, marketplace, orders_qty, orders_sum, orders_unpriced_qty, buyouts_qty, buyouts_sum,
        ad_spend, commission, logistics, payout)
      select d::date, 3, 5, 'wb', 1, 100, 0, 1, 100, 0, 0, 0, 0 from generate_series('2026-11-20'::date, '2026-11-26'::date, interval '1 day') d`;
    await db.admin`
      insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, orders_unpriced_qty, buyouts_qty, buyouts_sum, ad_spend, ad_spend_unallocated)
      select d::date, 3, 'wb', 1, 100, 0, 1, 100, 0, 0 from generate_series('2026-11-20'::date, '2026-11-26'::date, interval '1 day') d`;
    const list = await body('/api/v1/products?period=week&marketplace=wb&limit=200', ProductsResponse);
    // The notes name the latest start of the marketplace …
    expect(list.data.history_from.orders.wb).toBe('2026-11-20');
    const p1 = list.data.items.find((p) => p.id === 1);
    const p5 = list.data.items.find((p) => p.id === 5);
    // … but a product is compared by its own cabinet.
    expect(p1?.previous_partial).toBe(false);
    expect(p1?.change?.orders_sum.pct).not.toBeNull();
    expect(p5).toMatchObject({ previous_partial: true, change: null });
    // Finance by cabinet: the first one has its lines, the second none.
    expect(p1?.metrics).toMatchObject({ commission: 350, logistics: 210 });
    expect(p5?.metrics).toMatchObject({ commission: null, logistics: null, payout: null, margin: null });
  });

  it('a product without a stock snapshot has no stock total, not 0', async () => {
    const card = await body('/api/v1/products/4?period=week', ProductCardResponse);
    expect(card.data.stocks).toMatchObject({ snapshot_date: null, total_available: null, warehouses: [] });
    const zero = await body('/api/v1/products/2?period=week', ProductCardResponse);
    expect(zero.data.stocks.total_available).toBe(0);
  });
});
