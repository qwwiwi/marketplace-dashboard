// An overall ads dashboard – every detailed metric, by day,
// WB / Ozon / total, change against the previous equal period, rankings; and the same metrics on
// a campaign. A product has a link to its public page.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { AdsOverviewResponse, CampaignResponse, DailyResponse, ProductCardResponse, ProductsResponse, SummaryResponse } from '@mpdash/queries';

import { closeDb, get, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  key = (await seedKeys(db)).valid;
  // WB charges of the cost history (wb.ad_costs), and the skus of the Ozon product.
  await db.admin`
    insert into core.finance_line (account_id, marketplace, line_key, operation_date, category, source_type, product_id, amount)
    values (1, 'wb', 'upd1', '2026-11-22', 'advertising', 'adv.upd', null, -700),
           (1, 'wb', 'upd2', '2026-11-15', 'advertising', 'adv.upd', null, -650)`;
  await db.admin`
    insert into core.product_ref (account_id, ref_type, ref_value, product_id)
    values (2, 'ozon_sku', '999999', 3), (2, 'ozon_sku', '1700000001', 3)
    on conflict do nothing`;
});
beforeEach(() => {
  if (db.skip) return;
  api = testApi(db);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

async function overview(query: string) {
  const r = await get(api, `/api/v1/ads/overview?${query}`, { key });
  expect(r.status, r.text).toBe(200);
  return AdsOverviewResponse.parse(r.body);
}

/** NOW is 2026-11-27 12:00 MSK: week = 11-20..11-26, previous 11-13..11-19. */
describe.skipIf(inject('pg').skip)('ads overview', () => {
  it('detailed metrics per marketplace from the ad statistics, spend and ДРР equal to /daily', async () => {
    const b = await overview('period=week');
    expect(b.period).toMatchObject({ from: '2026-11-20', to: '2026-11-26' });
    const wb = b.data.wb;
    expect(wb?.metrics).toMatchObject({
      spend_campaigns: 770,
      views: 7700,
      clicks: 154,
      add_to_cart: 35,
      add_to_cart_partial: false,
      orders: 7,
      ctr: 0.02,
      cpc: 5,
      cpm: 100,
      cr: 0.0455,
      cart_rate: 0.2273,
      cost_per_cart: 22,
      cost_per_order: 110,
      charged: 700,
    });
    for (const marketplace of ['wb', 'ozon', 'all'] as const) {
      const r = await get(api, `/api/v1/daily?period=week&marketplace=${marketplace}&metrics=ad_spend,orders_sum`, { key });
      const daily = DailyResponse.parse(r.body).data.series;
      const block = marketplace === 'all' ? b.data.total : b.data[marketplace];
      const spend = daily.reduce((s, d) => s + (d.values.ad_spend ?? 0), 0);
      const orders = daily.reduce((s, d) => s + (d.values.orders_sum ?? 0), 0);
      expect(block?.metrics.spend, marketplace).toBeCloseTo(spend, 2);
      expect(block?.metrics.orders_sum, marketplace).toBeCloseTo(orders, 2);
      expect(block?.metrics.drr, marketplace).toBeCloseTo(spend / orders, 3);
    }
    expect(b.data.daily).toHaveLength(7);
    expect(b.data.daily.reduce((s, d) => s + (d.total.views ?? 0), 0)).toBe(7700 + 14_000);
    // Ozon has no charges history: not 0.
    expect(b.data.ozon?.metrics.charged).toBeNull();
  });

  it('change only against a complete previous period: Ozon history starts later, so no change for it and the total', async () => {
    const b = await overview('period=week');
    expect(b.data.wb).toMatchObject({ history_from: '2026-11-13', previous_partial: false });
    expect(b.data.wb?.change?.views).toEqual({ abs: 700, pct: 0.1 });
    expect(b.data.wb?.change?.charged).toEqual({ abs: 50, pct: 0.0769 });
    expect(b.data.ozon).toMatchObject({ history_from: '2026-11-20', previous_partial: true, change: null });
    expect(b.data.total).toMatchObject({ previous_partial: true, change: null });
    const none = await overview('period=week&compare=false');
    expect(none.data.wb).toMatchObject({ previous: null, change: null });
  });

  it('a missing base is flagged, never invented: carts only on a part of the rows, unpriced orders without ДРР', async () => {
    await db.admin`update core.ad_stat_daily set add_to_cart = null where account_id = 2`;
    await db.admin`update mart.account_day set orders_unpriced_qty = 1 where account_id = 1 and day = '2026-11-21'`;
    try {
      const b = await overview('period=week');
      expect(b.data.ozon?.metrics).toMatchObject({ add_to_cart: null, add_to_cart_partial: true, cart_rate: null, cost_per_cart: null });
      // The total carts are the known (WB) part; their ratios are over the same rows only.
      expect(b.data.total.metrics).toMatchObject({ add_to_cart: 35, add_to_cart_partial: true, cart_rate: 0.2273, cost_per_cart: 22 });
      expect(b.data.wb?.metrics.orders_unpriced_qty).toBe(1);
      expect(b.data.wb?.metrics.drr).toBeNull();
      expect(b.data.total.metrics.drr).toBeNull();
      expect(b.data.daily.find((d) => d.day === '2026-11-21')?.total.drr).toBeNull();
      expect(b.data.daily.find((d) => d.day === '2026-11-22')?.total.drr).not.toBeNull();
    } finally {
      await db.admin`update core.ad_stat_daily set add_to_cart = 8 where account_id = 2`;
      await db.admin`update mart.account_day set orders_unpriced_qty = 0`;
    }
  });

  it('under 2% of unpriced orders the value is computed on the priced ones; from 2% it is null', async () => {
    // WB week: 1 unpriced of 100 (1%) and of 50 (2%, the limit itself).
    const week = async () => {
      const summary = SummaryResponse.parse((await get(api, '/api/v1/summary?period=week&marketplace=wb', { key })).body).data.totals;
      const daily = DailyResponse.parse((await get(api, '/api/v1/daily?period=week&marketplace=wb&metrics=drr,avg_check', { key })).body).data.series;
      const ads = (await overview('period=week&marketplace=wb')).data.total.metrics;
      return { summary, day: daily.find((d) => d.day === '2026-11-21'), ads };
    };
    const set = (qty: number) => db.admin`
      update mart.account_day set orders_qty = ${qty}, orders_unpriced_qty = case when day = '2026-11-21' then 1 else 0 end
      where account_id = 1 and day between '2026-11-20' and '2026-11-26'`;
    const total = (qty: number) => db.admin`
      update mart.total_day set orders_unpriced_qty = ${qty} where day = '2026-11-21'`;
    const before = await db.admin<{ day: string; orders_qty: number }[]>`
      select day::text as day, orders_qty from mart.account_day where account_id = 1 and day between '2026-11-20' and '2026-11-26'`;
    try {
      await set(100);
      await total(1);
      const under = await week();
      expect(under.summary).toMatchObject({ orders_unpriced_qty: 1, orders_unpriced_share: 0.001429 });
      expect(under.summary.drr).toBeCloseTo((under.summary.ad_spend ?? 0) / (under.summary.orders_sum ?? 1), 3);
      expect(under.summary.avg_check).toBeCloseTo((under.summary.orders_sum ?? 0) / 699, 1);
      expect(under.day).toMatchObject({ incomplete: true, orders_unpriced_qty: 1, orders_unpriced_share: 0.01 });
      expect(under.day?.values.drr).not.toBeNull();
      expect(under.ads.drr).not.toBeNull();
      await set(50);
      const limit = await week();
      expect(limit.day).toMatchObject({ orders_unpriced_share: 0.02, values: { drr: null, avg_check: null } });
      // The same unpriced order over the whole week is under the limit again.
      expect(limit.ads.drr).not.toBeNull();
      await set(7);
      const over = await week();
      expect(over.summary).toMatchObject({ orders_unpriced_share: 0.020408, drr: null, avg_check: null });
      expect(over.ads.drr).toBeNull();
    } finally {
      for (const r of before) {
        await db.admin`update mart.account_day set orders_qty = ${r.orders_qty}, orders_unpriced_qty = 0 where account_id = 1 and day = ${r.day}`;
      }
      await total(0);
    }
  });

  it('rankings: campaigns and products by spend with their share of the total spend', async () => {
    const b = await overview('period=week&top=1');
    const spend = b.data.total.metrics.spend ?? 0;
    expect(b.data.campaigns.total).toBe(2);
    expect(b.data.campaigns.items).toHaveLength(1);
    expect(b.data.campaigns.items[0]).toMatchObject({ marketplace: 'ozon', campaign_id: 'c2', spend: 1050 });
    expect(b.data.campaigns.items[0]?.share).toBeCloseTo(1050 / Math.max(spend, b.data.total.metrics.spend_campaigns ?? 0), 3);
    expect(b.data.products.items).toHaveLength(1);
    expect(b.data.products.total).toBeGreaterThanOrEqual(2);
    const wb = await overview('period=week&marketplace=wb');
    expect(wb.data.ozon).toBeNull();
    expect(wb.data.campaigns.items.map((c) => c.campaign_id)).toEqual(['c1']);
    // The product ranking has a filter of its own: no Ozon products under WB and the other way round.
    for (const mp of ['wb', 'ozon'] as const) {
      const one = await overview(`period=week&marketplace=${mp}`);
      expect([...new Set(one.data.products.items.map((x) => x.marketplace))]).toEqual([mp]);
      expect(one.data.products.total).toBe(one.data.products.items.length);
    }
  });

  it('a campaign carries the same detailed metrics, by day and with the change', async () => {
    const r = await get(api, '/api/v1/ads/campaigns/wb/c1?period=week', { key });
    const b = CampaignResponse.parse(r.body);
    expect(b.data.stats).toMatchObject({ spend: 770, cpm: 100, cr: 0.0455, cart_rate: 0.2273, cost_per_cart: 22, cost_per_order: 110 });
    expect(b.data.daily[0]).toMatchObject({ day: '2026-11-20', views: 1100, cpm: 100 });
    expect(b.data.previous_partial).toBe(false);
    expect(b.data.change?.views).toEqual({ abs: 700, pct: 0.1 });
    const oz = CampaignResponse.parse((await get(api, '/api/v1/ads/campaigns/ozon/c2?period=week', { key })).body);
    expect(oz.data).toMatchObject({ previous_partial: true, change: null });
  });
});

describe.skipIf(inject('pg').skip)('links to the public product page', () => {
  it('WB by nmID, Ozon by the longest sku (not by product_id); none without a sku', async () => {
    const r = await get(api, '/api/v1/products?period=week&limit=200', { key });
    const items = ProductsResponse.parse(r.body).data.items;
    const by = (id: number) => items.find((p) => p.id === id);
    expect(by(1)).toMatchObject({ ozon_sku: null, public_url: 'https://www.wildberries.ru/catalog/1001/detail.aspx' });
    expect(by(3)).toMatchObject({ ozon_sku: '1700000001', public_url: 'https://www.ozon.ru/product/1700000001/' });
    const card = ProductCardResponse.parse((await get(api, '/api/v1/products/3?period=week', { key })).body);
    expect(card.data.product.public_url).toBe('https://www.ozon.ru/product/1700000001/');
    await db.admin`delete from core.product_ref where product_id = 3 and ref_type = 'ozon_sku'`;
    const bare = ProductCardResponse.parse((await get(api, '/api/v1/products/3?period=week', { key })).body);
    expect(bare.data.product).toMatchObject({ ozon_sku: null, public_url: null });
  });
});
