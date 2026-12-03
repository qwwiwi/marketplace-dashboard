// Every endpoint of docs/architecture.md 5.4 on the fixture database (helpers.seed), as mpdash_read
// through the real HTTP layer; each body is also checked against its Zod response schema, the
// same schema the committed openapi.yaml is generated from.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { z } from 'zod';

import {
  CampaignResponse,
  CampaignsResponse,
  DailyResponse,
  FinanceResponse,
  ProductCardResponse,
  ProductsResponse,
  ReviewsResponse,
  StocksResponse,
  SummaryResponse,
  SyncStatusResponse,
} from '@mpdash/queries';

import { ROUTES } from '../src/app.ts';
import { closeDb, get, type Got, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  key = (await seedKeys(db)).valid;
});
// A fresh API per test: the per-key limit (60 a minute on the fixed clock) is not shared.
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

describe.skipIf(inject('pg').skip)('REST API endpoints (fixture DB)', () => {
  it('GET /summary: week totals, comparison, breakdown, partial cost coverage gives null margin', async () => {
    const b = await ok('/api/v1/summary', SummaryResponse);
    expect(b.period).toMatchObject({ kind: 'week', from: '2026-11-20', to: '2026-11-26', days: 7, partial: false });
    expect(b.compare_period).toEqual({ from: '2026-11-13', to: '2026-11-19', until: null });
    expect(b.currency).toBe('RUB');
    expect(b.data_fresh_at).toBe('2026-11-27T08:01:00.000Z');
    const t = b.data.totals;
    expect(t).toMatchObject({ orders_qty: 42, orders_sum: 19600, buyouts_qty: 28, buyouts_sum: 12600, ad_spend: 1820, payout: 10150 });
    expect(t.drr).toBe(0.0929);
    expect(t.avg_check).toBe(466.67);
    // Product 2 has no cost price this week: no margin for WB and for the total.
    expect(t.cogs).toBeNull();
    expect(t.margin).toBeNull();
    expect(b.data.previous).toMatchObject({ orders_qty: 35, orders_sum: 17500, cogs: 4200, margin: 2380 });
    expect(b.data.change?.orders_qty).toEqual({ abs: 7, pct: 0.2 });
    const byMp = Object.fromEntries(b.data.by_marketplace.map((m) => [m.marketplace, m]));
    expect(byMp.ozon?.totals).toMatchObject({ orders_qty: 21, cogs: 2800, margin: 1750 });
    expect(byMp.wb?.totals.cogs).toBeNull();
  });

  it('GET /summary?period=today: partial day, yesterday compared up to the same time, orders only', async () => {
    const b = await ok('/api/v1/summary?period=today', SummaryResponse);
    expect(b.period).toMatchObject({ kind: 'today', from: '2026-11-27', to: '2026-11-27', partial: true });
    expect(b.compare_period).toEqual({ from: '2026-11-26', to: '2026-11-26', until: '2026-11-26T09:00:00.000Z' });
    // Both sides from core.order_line up to the same time of day: t4 came after
    // the last mart recompute (mart says 6 pcs) and counts, t5 is after NOW and does not.
    expect(b.data.totals).toMatchObject({ orders_qty: 7, orders_sum: 3200, avg_check: 457.14 });
    expect(b.data.totals.drr).toBeCloseTo(260 / 3200, 4);
    expect(b.data.previous).toMatchObject({ orders_qty: 2, orders_sum: 1200, payout: null, cogs: null });
    expect(b.data.change?.orders_qty).toEqual({ abs: 5, pct: 2.5 });
    const byMp = Object.fromEntries(b.data.by_marketplace.map((m) => [m.marketplace, m]));
    expect(byMp.wb?.totals).toMatchObject({ orders_qty: 4, orders_sum: 1700 });
    expect(byMp.wb?.previous).toMatchObject({ orders_qty: 1, orders_sum: 500 });
    expect(byMp.ozon?.totals).toMatchObject({ orders_qty: 3, orders_sum: 1500 });
    const noCmp = await ok('/api/v1/summary?period=today&compare=false', SummaryResponse);
    expect(noCmp.data.totals.orders_qty).toBe(7);
    expect(noCmp.compare_period).toBeNull();
  });

  it('a custom period ending today is partial: same-time comparison in /summary, none elsewhere; a future end is 400', async () => {
    const one = await ok('/api/v1/summary?period=custom&from=2026-11-27&to=2026-11-27', SummaryResponse);
    expect(one.period).toMatchObject({ kind: 'custom', from: '2026-11-27', to: '2026-11-27', days: 1, partial: true });
    expect(one.compare_period).toEqual({ from: '2026-11-26', to: '2026-11-26', until: '2026-11-26T09:00:00.000Z' });
    expect(one.data.totals.orders_qty).toBe(7);
    expect(one.data.previous).toMatchObject({ orders_qty: 2, orders_sum: 1200, payout: null });

    const week = await ok('/api/v1/summary?period=custom&from=2026-11-21&to=2026-11-27', SummaryResponse);
    expect(week.period).toMatchObject({ days: 7, partial: true });
    // The previous 7 days end on 11-20 at the same time of day as now.
    expect(week.compare_period).toEqual({ from: '2026-11-14', to: '2026-11-20', until: '2026-11-20T09:00:00.000Z' });
    expect(week.data.previous).toMatchObject({ orders_qty: 1, orders_sum: 450, buyouts_qty: null, payout: null });

    for (const path of [
      '/api/v1/daily?period=custom&from=2026-11-21&to=2026-11-27',
      '/api/v1/products?period=custom&from=2026-11-27&to=2026-11-27',
      '/api/v1/ads/campaigns?period=custom&from=2026-11-21&to=2026-11-27',
      '/api/v1/finance/breakdown?period=custom&from=2026-11-21&to=2026-11-27',
    ]) {
      const r = await get(api, path, { key });
      expect(r.status, path).toBe(200);
      const body = r.body as { period: { partial: boolean }; compare_period: unknown };
      expect(body.period.partial, path).toBe(true);
      expect(body.compare_period, path).toBeNull();
    }
    const d = await ok('/api/v1/daily?period=custom&from=2026-11-21&to=2026-11-27', DailyResponse);
    expect(d.data.previous).toBeNull();

    const full = await ok('/api/v1/summary?period=custom&from=2026-11-20&to=2026-11-26', SummaryResponse);
    expect(full.period?.partial).toBe(false);
    expect(full.compare_period).toEqual({ from: '2026-11-13', to: '2026-11-19', until: null });

    const future = await get(api, '/api/v1/summary?period=custom&from=2026-11-21&to=2026-12-05', { key });
    expect(future.status).toBe(400);
    expect((future.body as { error: { code: string; message: string } }).error).toEqual({
      code: 'invalid_params',
      message: 'to must not be later than today (2026-11-27, Moscow)',
    });
  });

  it('period=today outside /summary: no comparison (mart has whole days only), not a false drop', async () => {
    const p = await ok('/api/v1/products?period=today', ProductsResponse);
    expect(p.period).toMatchObject({ kind: 'today', partial: true });
    expect(p.compare_period).toBeNull();
    expect(p.data.items[0]?.previous).toBeNull();
    const d = await ok('/api/v1/daily?period=today', DailyResponse);
    expect(d.compare_period).toBeNull();
    expect(d.data.previous).toBeNull();
    const f = await ok('/api/v1/finance/breakdown?period=today', FinanceResponse);
    expect(f.data.previous_totals).toBeNull();
    const a = await ok('/api/v1/ads/campaigns?period=today', CampaignsResponse);
    expect(a.compare_period).toBeNull();
  });

  it('GET /summary: marketplace filter, compare=false, custom period', async () => {
    const b = await ok('/api/v1/summary?marketplace=ozon&compare=false&period=custom&from=2026-11-13&to=2026-11-14', SummaryResponse);
    expect(b.period).toMatchObject({ from: '2026-11-13', to: '2026-11-14', days: 2 });
    expect(b.compare_period).toBeNull();
    expect(b.data.previous).toBeNull();
    expect(b.data.by_marketplace).toEqual([]);
    expect(b.data.totals).toMatchObject({ orders_qty: 6, orders_sum: 3000, cogs: 800 });
  });

  it('GET /daily: series per day for one marketplace, previous period, ratio recomputed from sums', async () => {
    const b = await ok('/api/v1/daily?marketplace=wb&metrics=orders_sum,drr', DailyResponse);
    expect(b.data.metrics).toEqual(['orders_sum', 'drr']);
    expect(b.data.series).toHaveLength(7);
    expect(b.data.series[0]).toEqual({ day: '2026-11-20', values: { orders_sum: 1300, drr: 0.0846 }, incomplete: false, orders_unpriced_qty: 0, orders_unpriced_share: 0, buyouts_incomplete: false, buyouts_unpriced_qty: 0, returns_unpriced_qty: 0 });
    expect(b.data.previous?.[0]).toEqual({ day: '2026-11-13', values: { orders_sum: 1000, drr: 0.11 }, incomplete: false, orders_unpriced_qty: 0, orders_unpriced_share: 0, buyouts_incomplete: false, buyouts_unpriced_qty: 0, returns_unpriced_qty: 0 });
  });

  it('GET /daily?product_id: product series, days without a mart row are 0 (ratios null); unknown product 404', async () => {
    const b = await ok('/api/v1/daily?product_id=2&period=custom&from=2026-11-18&to=2026-11-21&compare=false&metrics=orders_sum,drr', DailyResponse);
    expect(b.data.product_id).toBe(2);
    expect(b.data.series.map((p) => p.values.orders_sum)).toEqual([0, 0, 300, 300]);
    expect(b.data.series[0]?.values.drr).toBeNull();
    const r = await get(api, '/api/v1/daily?product_id=999', { key });
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: { code: 'not_found', message: 'product not found' } });
  });

  it('a product of another marketplace is 404 with a marketplace filter (/daily, /products/{id}, /products/{id}/daily)', async () => {
    for (const path of [
      '/api/v1/daily?product_id=3&marketplace=wb',
      '/api/v1/products/3?marketplace=wb',
      '/api/v1/products/3/daily?marketplace=wb',
      '/api/v1/products/1?marketplace=ozon',
    ]) {
      const r = await get(api, path, { key });
      expect(r.status, path).toBe(404);
      expect(r.body, path).toEqual({ error: { code: 'not_found', message: 'product not found' } });
    }
    expect((await ok('/api/v1/daily?product_id=3&marketplace=ozon', DailyResponse)).data.product_id).toBe(3);
    expect((await ok('/api/v1/products/3?marketplace=ozon', ProductCardResponse)).data.product.id).toBe(3);
    expect((await ok('/api/v1/products/3?marketplace=all', ProductCardResponse)).data.product.id).toBe(3);
  });

  it('a campaign id in two cabinets of one marketplace: 400 without account_id, the chosen cabinet with it', async () => {
    await db.admin`insert into core.account (id, marketplace, name) values (5, 'wb', 'WB второй')`;
    await db.admin`insert into core.ad_campaign (account_id, marketplace, campaign_id, name, status) values (5, 'wb', 'c1', 'Чужая c1', 'active')`;
    try {
      const amb = await get(api, '/api/v1/ads/campaigns/wb/c1', { key });
      expect(amb.status).toBe(400);
      expect((amb.body as { error: { code: string; message: string } }).error).toMatchObject({ code: 'invalid_params' });
      expect((amb.body as { error: { message: string } }).error.message).toMatch(/account_id/);
      const one = await ok('/api/v1/ads/campaigns/wb/c1?account_id=1', CampaignResponse);
      expect(one.data.campaign).toMatchObject({ account_id: 1, name: 'Кружки поиск' });
      expect(one.data.stats.spend).toBe(770);
      const five = await ok('/api/v1/ads/campaigns/wb/c1?account_id=5', CampaignResponse);
      expect(five.data.campaign).toMatchObject({ account_id: 5, name: 'Чужая c1' });
      expect(five.data.stats.spend).toBe(0);
      expect((await get(api, '/api/v1/ads/campaigns/wb/c1?account_id=2', { key })).status).toBe(404);
    } finally {
      await db.admin`delete from core.ad_campaign where account_id = 5`;
      await db.admin`delete from core.account where id = 5`;
    }
    expect((await ok('/api/v1/ads/campaigns/wb/c1', CampaignResponse)).data.campaign.account_id).toBe(1);
  });

  it('ids up to Number.MAX_SAFE_INTEGER (16 digits) are accepted as the spec says; larger ones are 400', async () => {
    expect((await get(api, '/api/v1/products/9007199254740991', { key })).status).toBe(404);
    expect((await get(api, '/api/v1/daily?product_id=1234567890123456', { key })).status).toBe(404);
    expect((await get(api, '/api/v1/products/9007199254740992', { key })).status).toBe(400);
    expect((await get(api, '/api/v1/products/12345678901234567', { key })).status).toBe(400);
  });

  it('ratios of integer counts keep their fraction: buyout_rate 0.5 in /daily and /products, not 0', async () => {
    const d = await ok('/api/v1/daily?product_id=1&period=day&compare=false&metrics=buyout_rate,avg_check', DailyResponse);
    expect(d.data.series).toEqual([{ day: '2026-11-26', values: { buyout_rate: 0.5, avg_check: 500 }, incomplete: false, orders_unpriced_qty: 0, orders_unpriced_share: 0, buyouts_incomplete: false, buyouts_unpriced_qty: 0, returns_unpriced_qty: 0 }]);
    const all = await ok('/api/v1/daily?period=day&compare=false&metrics=buyout_rate', DailyResponse);
    // total 2026-11-26: buyouts 1+1+2 = 4 of orders 2+1+3 = 6.
    expect(all.data.series[0]?.values.buyout_rate).toBe(0.6667);
    const p = await ok('/api/v1/products?sort=buyout_rate&order=asc', ProductsResponse);
    expect(p.data.items.map((i) => [i.id, i.metrics.buyout_rate])).toEqual([
      [1, 0.5],
      [3, 0.6667],
      [2, 1],
    ]);
  });

  it('GET /products: sorted table with stock and days of cover, archived product without sales hidden', async () => {
    const b = await ok('/api/v1/products', ProductsResponse);
    expect(b.data.items.map((p) => p.id)).toEqual([3, 1, 2]);
    expect(b.data.page).toEqual({ limit: 50, offset: 0, total: 3 });
    const p1 = b.data.items[1];
    expect(p1).toMatchObject({ id: 1, marketplace: 'wb', offer_id: 'MUG-1', stock_available: 5, days_of_stock: 2.5 });
    expect(p1?.metrics).toMatchObject({ orders_qty: 14, orders_sum: 7000, views: 700, cogs: 1400, margin: 700, drr: 0.1 });
    const p2 = b.data.items[2];
    expect(p2?.metrics.cogs).toBeNull();
    expect(p2?.previous).toMatchObject({ orders_qty: 0, orders_sum: 0 });
    expect(p2?.change?.orders_qty).toEqual({ abs: 7, pct: null });
  });

  it('GET /products: q, sort, order, limit and offset', async () => {
    const q = await ok('/api/v1/products?q=mug', ProductsResponse);
    expect(q.data.items.map((p) => p.id)).toEqual([3, 1]);
    const ext = await ok('/api/v1/products?q=1002', ProductsResponse);
    expect(ext.data.items.map((p) => p.id)).toEqual([2]);
    const title = await ok('/api/v1/products?sort=title&order=asc', ProductsResponse);
    expect(title.data.items.map((p) => p.id)).toEqual([1, 3, 2]);
    const page = await ok('/api/v1/products?limit=1&offset=1', ProductsResponse);
    expect(page.data.items.map((p) => p.id)).toEqual([1]);
    expect(page.data.page).toEqual({ limit: 1, offset: 1, total: 3 });
    const past = await ok('/api/v1/products?limit=1&offset=10', ProductsResponse);
    expect(past.data.items).toEqual([]);
    expect(past.data.page.total).toBe(3);
  });

  it('GET /products/{id}: metrics, funnel, stocks, campaigns, finance, untrusted reviews; 404', async () => {
    const b = await ok('/api/v1/products/1', ProductCardResponse);
    expect(b.data.product).toMatchObject({ id: 1, title: 'Кружка белая', external_id: '1001' });
    expect(b.data.funnel).toEqual({ views: 700, add_to_cart: 70, orders_qty: 14, buyouts_qty: 7, cart_rate: 0.1, order_rate: 0.2, buyout_rate: 0.5 });
    expect(b.data.stocks.snapshot_date).toBe('2026-11-27');
    expect(b.data.stocks.total_available).toBe(5);
    expect(b.data.stocks.warehouses.map((w) => w.warehouse)).toEqual(['Коледино', 'Казань']);
    expect(b.data.campaigns).toEqual([
      { marketplace: 'wb', campaign_id: 'c1', name: 'Кружки поиск', status: 'active', spend: 700, views: 7000, clicks: 140, orders: 7, orders_amount: 3500, orders_sum: 3500, orders_unpriced_qty: 0 },
    ]);
    expect(b.data.finance).toEqual([
      { category: 'commission', amount: -100 },
      { category: 'logistics', amount: -50 },
      { category: 'sale', amount: 1000 },
    ]);
    expect(b.data.reviews.count).toBe(3);
    expect(b.data.reviews.avg_rating).toBe(2.67);
    expect(b.data.reviews.latest[0]).toMatchObject({ review_id: 'r2', text_untrusted: true });
    const r = await get(api, '/api/v1/products/999', { key });
    expect(r.status).toBe(404);
  });

  it('GET /products/{id}/daily: series of the product; bad id 400', async () => {
    const b = await ok('/api/v1/products/3/daily?metrics=orders_qty&compare=false', DailyResponse);
    expect(b.data.product_id).toBe(3);
    expect(b.data.series.every((p) => p.values.orders_qty === 3)).toBe(true);
    expect(b.data.previous).toBeNull();
    const r = await get(api, '/api/v1/products/abc/daily', { key });
    expect(r.status).toBe(400);
    expect((r.body as { error: { code: string } }).error.code).toBe('invalid_params');
  });

  it('GET /ads/campaigns: campaigns with direct stats or active, totals with unallocated spend; status filter', async () => {
    const b = await ok('/api/v1/ads/campaigns', CampaignsResponse);
    expect(b.data.items.map((c) => c.campaign_id)).toEqual(['c2', 'c1']);
    const c1 = b.data.items[1];
    expect(c1?.stats).toEqual({ spend: 770, views: 7700, clicks: 154, add_to_cart: 35, orders: 7, orders_amount: 3500, orders_sum: 3500, orders_unpriced_qty: 0, orders_unpriced_share: 0, ctr: 0.02, cpc: 5, drr: 0.22, cpm: 100, cr: 0.0455, cart_rate: 0.2273, cost_per_cart: 22, cost_per_order: 110 });
    expect(c1?.previous?.spend).toBe(700);
    expect(b.data.totals).toEqual({ ad_spend: 1820, ad_spend_unallocated: 70, orders_sum: 19600, orders_unpriced_qty: 0, orders_unpriced_share: 0, drr: 0.0929 });
    const paused = await ok('/api/v1/ads/campaigns?status=paused', CampaignsResponse);
    expect(paused.data.items.map((c) => c.campaign_id)).toEqual(['c2']);
    const wb = await ok('/api/v1/ads/campaigns?marketplace=wb', CampaignsResponse);
    expect(wb.data.items.map((c) => c.campaign_id)).toEqual(['c1']);
  });

  it('GET /ads/campaigns/{marketplace}/{campaign_id}: by day and by product; 404 for another marketplace', async () => {
    const b = await ok('/api/v1/ads/campaigns/wb/c1', CampaignResponse);
    expect(b.data.campaign).toMatchObject({ campaign_id: 'c1', marketplace: 'wb', status: 'active' });
    expect(b.data.daily).toHaveLength(7);
    expect(b.data.daily[0]).toMatchObject({ day: '2026-11-20', spend: 110 });
    expect(b.data.products.map((p) => [p.product_id, p.spend])).toEqual([
      [1, 700],
      [null, 70],
    ]);
    expect((await get(api, '/api/v1/ads/campaigns/ozon/c1', { key })).status).toBe(404);
    expect((await get(api, '/api/v1/ads/campaigns/xx/c1', { key })).status).toBe(400);
  });

  it('GET /stocks: last snapshot, 14-day demand, low and out-of-stock flags, low_only, days_threshold', async () => {
    const b = await ok('/api/v1/stocks', StocksResponse);
    expect(b.period).toBeNull();
    expect(b.data.demand_window).toEqual({ from: '2026-11-13', to: '2026-11-26' });
    expect(b.data.items.map((i) => [i.product_id, i.available, i.days_of_stock, i.low, i.out_of_stock_with_demand])).toEqual([
      [2, 0, 0, true, true],
      [1, 5, 2.5, true, false],
      [3, 100, 33.3, false, false],
    ]);
    expect(b.data.items[1]?.avg_daily_orders_14d).toBe(2);
    expect(b.data.totals).toEqual([
      { marketplace: 'ozon', products: 1, available: 100, low: 0, out_of_stock_with_demand: 0, snapshot_at: '2026-11-27T07:00:00.000Z' },
      { marketplace: 'wb', products: 2, available: 5, low: 2, out_of_stock_with_demand: 1, snapshot_at: '2026-11-27T08:00:00.000Z' },
    ]);
    const low = await ok('/api/v1/stocks?low_only=true', StocksResponse);
    expect(low.data.items.map((i) => i.product_id)).toEqual([2, 1]);
    const wide = await ok('/api/v1/stocks?low_only=true&days_threshold=40', StocksResponse);
    expect(wide.data.items.map((i) => i.product_id)).toEqual([2, 1, 3]);
  });

  it('GET /finance/breakdown: categories with seller sign, payout without advertising, previous period', async () => {
    const b = await ok('/api/v1/finance/breakdown', FinanceResponse);
    const byCat = Object.fromEntries(b.data.categories.map((c) => [c.category, c]));
    expect(byCat.sale).toMatchObject({ amount: 3000, lines: 2, previous_amount: 600, change: { abs: 2400, pct: 4 } });
    expect(byCat.advertising?.amount).toBe(-30);
    expect(b.data.totals).toEqual({ accruals: 3000, deductions: -180, net: 2820, payout: 2850 });
    expect(b.data.previous_totals).toEqual({ accruals: 600, deductions: 0, net: 600, payout: 600 });
    const oz = await ok('/api/v1/finance/breakdown?marketplace=ozon&compare=false', FinanceResponse);
    expect(oz.data.categories.map((c) => [c.category, c.amount])).toEqual([['sale', 2000]]);
  });

  it('GET /reviews: period, product_id, rating_max; every text marked untrusted', async () => {
    const b = await ok('/api/v1/reviews', ReviewsResponse);
    expect(b.data.items.map((r) => r.review_id)).toEqual(['r3', 'r2', 'r1']);
    expect(b.data.items.every((r) => r.text_untrusted === true)).toBe(true);
    expect(b.data.note).toMatch(/untrusted/);
    expect(b.compare_period).toBeNull();
    expect((await ok('/api/v1/reviews?rating_max=2', ReviewsResponse)).data.items.map((r) => r.review_id)).toEqual(['r2']);
    expect((await ok('/api/v1/reviews?product_id=3', ReviewsResponse)).data.items.map((r) => r.review_id)).toEqual(['r3']);
  });

  it('GET /sync/status: freshness per source, failing job with its code and message, key expiry', async () => {
    const b = await ok('/api/v1/sync/status', SyncStatusResponse);
    const wb = b.data.sources.find((s) => s.source === 'wb');
    expect(wb).toEqual({ source: 'wb', last_success_at: '2026-11-27T08:01:00.000Z', stale: false, failing_jobs: 1 });
    const fin = b.data.jobs.find((j) => j.job === 'wb.finance');
    expect(fin).toMatchObject({
      status: 'error',
      error_code: 'http_error',
      error_message: 'маркетплейс ответил ошибкой (HTTP 500)',
      last_success_at: '2026-11-26T00:31:00.000Z',
    });
    expect(b.data.keys).toEqual([
      { source: 'ozon', expires_at: '2026-12-05T00:00:00.000Z', checked_at: '2026-11-27T00:00:00.000Z', days_left: 7, warning: true },
      { source: 'wb', expires_at: '2027-06-30T00:00:00.000Z', checked_at: '2026-11-27T00:00:00.000Z', days_left: 214, warning: false },
    ]);
  });

  it('GET /metrics: dictionary with formula and unit', async () => {
    const r = await get(api, '/api/v1/metrics', { key });
    expect(r.status).toBe(200);
    const b = r.body as { data: { name: string; unit: string; formula: string }[]; period: unknown };
    expect(b.period).toBeNull();
    const drr = b.data.find((m) => m.name === 'drr');
    expect(drr).toMatchObject({ unit: 'ratio' });
    expect(drr?.formula).toContain('ad_spend / orders_sum');
    expect(b.data.length).toBeGreaterThanOrEqual(26);
  });

  it('every documented route is covered above', () => {
    expect(Object.values(ROUTES).map((r) => r.path).sort()).toEqual([
      '/api/v1/ads/campaigns',
      '/api/v1/ads/campaigns/{marketplace}/{campaign_id}',
      '/api/v1/ads/overview',
      '/api/v1/daily',
      '/api/v1/finance/breakdown',
      '/api/v1/metrics',
      '/api/v1/products',
      '/api/v1/products/{id}',
      '/api/v1/products/{id}/daily',
      '/api/v1/reviews',
      '/api/v1/stocks',
      '/api/v1/summary',
      '/api/v1/sync/status',
      '/api/v1/whoami',
    ]);
  });

  it('period parameters are validated (5.3)', async () => {
    const cases: [string, RegExp][] = [
      ['/api/v1/summary?period=custom', /needs from and to/],
      ['/api/v1/summary?period=custom&from=2025-01-01&to=2026-11-01', /366 days/],
      ['/api/v1/summary?period=custom&from=2026-11-10&to=2026-11-01', /not be earlier/],
      ['/api/v1/summary?from=2026-11-10', /only with period=custom/],
      ['/api/v1/summary?period=custom&from=2026-02-30&to=2026-03-01', /calendar date/],
      ['/api/v1/products?limit=201', /limit/],
      ['/api/v1/summary?marketplace=amazon', /marketplace/],
      ['/api/v1/daily?metrics=orders_sum,secret', /metrics/],
      ['/api/v1/summary?compare=maybe', /compare/],
      ['/api/v1/summary?period=custom&from=0000-01-01&to=0000-01-02', /between 2000 and 2099/],
    ];
    for (const [path, msg] of cases) {
      const r = await get(api, path, { key });
      expect(r.status, path).toBe(400);
      const e = (r.body as { error: { code: string; message: string } }).error;
      expect(e.code).toBe('invalid_params');
      expect(e.message, path).toMatch(msg);
      expect(r.text).not.toMatch(/\bat\s+\S+\s+\(|stack|node_modules/);
    }
  });
});
