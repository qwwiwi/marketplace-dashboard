// The 2% rule of a partial base, exactly at its edge, in /summary, /daily and /ads/overview: 1 unit
// of 100 without a price – the figures are shown on the priced units; 2 of 100 – they are null.
// Plus every figure of /ads/overview, worked out by hand. Query level: the rows go in as the
// worker writes them, the marts come from its own recompute.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { AdsOverviewInput, DailyInput, getAdsOverview, getDaily, getSummary, SummaryInput } from '@mpdash/queries';

import { recomputeMarts } from '../../worker/src/jobs/mart.ts';
import { closeDb, NOW, seed, type TestDb, testDb } from './helpers.ts';

let db: TestDb;
const ctx = { now: NOW };
const day = (d: string, marketplace: 'all' | 'wb' | 'ozon' = 'wb') => ({ period: 'custom', from: d, to: d, marketplace }) as const;
const FULL = '2026-11-23';
const UNDER = '2026-11-24';
const EDGE = '2026-11-25';

/**
 * WB, every day: 100 ordered, 100 bought and 100 returned units, of which 0, 1 and 2 have no price
 * (1 000 ₽ ordered, 500 ₽ bought or returned each). Campaign w: the product (1 000 ₽ of spend) and
 * a row without a product (20 ₽) that brought as many orders as have no price.
 * Ozon on 24 and 25.11: 20 units for 40 000 ₽, campaign z with 300 ₽ and no carts; 50 ₽ of
 * promotion known from accruals only on 24.11.
 */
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
  for (const [d, none] of [[FULL, 0], [UNDER, 1], [EDGE, 2]] as const) {
    const at = `${d}T09:00:00Z`;
    const priced = 100 - none;
    await db.admin.unsafe(`
      insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_seller, status)
      select 1, 'wb', '${d}' || k, 1, '${at}', q, s, 'ordered'
      from (values ('a', ${priced}, ${priced * 1000}::numeric), ('b', ${none}, null)) x(k, q, s) where q > 0;
      insert into core.sale_event (account_id, marketplace, event_key, event_type, product_id, event_at, quantity, amount_buyer)
      select 1, 'wb', t || '${d}' || k, t, 1, '${at}', q, case t when 'sale' then s else -s end
      from (values ('a', ${priced}, ${priced * 500}::numeric), ('b', ${none}, null)) x(k, q, s), unnest(array['sale', 'return']) t where q > 0;
      insert into core.finance_line (account_id, marketplace, line_key, report_id, operation_date, category, source_type, product_id, amount)
      values (1, 'wb', '${d}', 1, '${d}', 'sale', 'retailAmount', 1, 60000);
      insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, views, clicks, add_to_cart, orders, orders_amount, spend)
      values (1, 'w', '${d}', '1001', 1, 10000, 200, 40, ${priced}, 1, 1000), (1, 'w', '${d}', '', null, 100, 4, 1, ${none}, 1, 20);`);
    if (d === FULL) continue;
    await db.admin.unsafe(`
      insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_seller, status)
      values (2, 'ozon', '${d}', 3, '${at}', 20, 40000, 'ordered');
      insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, views, clicks, add_to_cart, orders, orders_amount, spend)
      values (2, 'z', '${d}', '3003', 3, 5000, 100, null, 10, 1, 300);`);
  }
  await db.admin.unsafe(`
    insert into core.finance_line (account_id, marketplace, line_key, report_id, operation_date, category, source_type, product_id, amount)
    values (2, 'ozon', 'promo', null, '${UNDER}', 'advertising', 'ozon_promo:1', null, -50),
           (1, 'wb', 'upd', null, '${UNDER}', 'advertising', 'adv.upd', null, -450);`);
  await recomputeMarts({ sql: db.admin }, FULL, EDGE);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

const none = { abs: null, pct: null };

describe.skipIf(inject('pg').skip)('2% of units without a price', () => {
  const summary = async (d: string) => (await getSummary(db.read, SummaryInput.parse({ ...day(d), compare: true }), ctx)).data;

  it('/summary: 1 of 100 – ratios and changes on the priced units', async () => {
    const s = await summary(UNDER);
    expect(s.totals).toMatchObject({
      orders_qty: 100, orders_sum: 99000, orders_unpriced_qty: 1, orders_unpriced_share: 0.01, avg_check: 1000, drr: 0.0103,
      buyouts_sum: 49500, buyouts_unpriced_qty: 1, buyouts_unpriced_share: 0.01, drr_buyouts: 0.0206, margin_pct: 1.1915,
      returns_sum: 49500, returns_unpriced_qty: 1,
    });
    expect(s.change).toMatchObject({ orders_sum: { abs: -1000 }, buyouts_sum: { abs: -500 }, returns_sum: { abs: -500 } });
  });

  it('/summary: 2 of 100 – no ratio and no change; the known part of the sums stays', async () => {
    const s = await summary(EDGE);
    expect(s.totals).toMatchObject({
      orders_sum: 98000, orders_unpriced_share: 0.02, avg_check: null, drr: null,
      buyouts_sum: 49000, buyouts_unpriced_share: 0.02, drr_buyouts: null, margin_pct: null, margin: 58980,
    });
    expect(s.change).toMatchObject({ orders_sum: none, buyouts_sum: none, returns_sum: none, drr: none, orders_qty: { abs: 0 } });
  });

  it('/daily: the same days of the cabinet and of the product', async () => {
    const metrics = 'orders_sum,drr,avg_check,drr_buyouts,margin_pct';
    const series = async (extra: object) =>
      (await getDaily(db.read, DailyInput.parse({ ...day(UNDER), to: EDGE, compare: false, metrics, ...extra }), ctx)).data.series;
    const hidden = { drr: null, avg_check: null, drr_buyouts: null, margin_pct: null };
    expect(await series({})).toMatchObject([
      { day: UNDER, values: { orders_sum: 99000, drr: 0.0103, avg_check: 1000, drr_buyouts: 0.0206, margin_pct: 1.1915 }, incomplete: true, orders_unpriced_share: 0.01 },
      { day: EDGE, values: { orders_sum: 98000, ...hidden }, incomplete: true, orders_unpriced_share: 0.02 },
    ]);
    // Without the 20 ₽ of advertising that has no product.
    expect(await series({ product_id: 1 })).toMatchObject([
      { values: { drr: 0.0101, avg_check: 1000, drr_buyouts: 0.0202, margin_pct: 1.1919 } },
      { values: hidden },
    ]);
  });
});

describe.skipIf(inject('pg').skip)('getAdsOverview', () => {
  const overview = async (d: string, mp: 'all' | 'wb' | 'ozon', compare = false) =>
    (await getAdsOverview(db.read, AdsOverviewInput.parse({ ...day(d, mp), compare }), ctx)).data;

  const WB = {
    spend: 1020, spend_campaigns: 1020, views: 10100, clicks: 204, add_to_cart: 41, add_to_cart_partial: false, orders: 100,
    ctr: 0.0202, cpc: 5, cpm: 100.99, cr: 0.4902, cart_rate: 0.201, cost_per_cart: 24.88, cost_per_order: 10.2,
    orders_sum: 99000, orders_qty: 100, orders_unpriced_qty: 1, orders_unpriced_share: 0.01, drr: 0.0103,
    ad_orders_sum: 99000, ad_orders_unpriced_qty: 1, ad_orders_unpriced_share: 0.01, ad_drr: 0.0103, charged: 450,
  };
  const OZON = {
    spend: 350, spend_campaigns: 300, views: 5000, clicks: 100, add_to_cart: null, add_to_cart_partial: true, orders: 10,
    ctr: 0.02, cpc: 3, cpm: 60, cr: 0.1, cart_rate: null, cost_per_cart: null, cost_per_order: 30,
    orders_sum: 40000, orders_qty: 20, orders_unpriced_qty: 0, orders_unpriced_share: 0, drr: 0.0088,
    ad_orders_sum: 20000, ad_orders_unpriced_qty: 0, ad_orders_unpriced_share: 0, ad_drr: 0.015, charged: null,
  };
  const TOTAL = {
    spend: 1370, spend_campaigns: 1320, views: 15100, clicks: 304, add_to_cart: 41, add_to_cart_partial: true, orders: 110,
    ctr: 0.0201, cpc: 4.34, cpm: 87.42, cr: 0.3618, cart_rate: 0.201, cost_per_cart: 24.88, cost_per_order: 12,
    orders_sum: 139000, orders_qty: 120, orders_unpriced_qty: 1, orders_unpriced_share: 0.008333, drr: 0.0099,
    ad_orders_sum: 119000, ad_orders_unpriced_qty: 1, ad_orders_unpriced_share: 0.009091, ad_drr: 0.0111, charged: 450,
  };

  it('every figure of a day: the marketplaces, their total, the same in the series', async () => {
    const o = await overview(UNDER, 'all');
    expect(o.wb?.metrics).toEqual(WB);
    expect(o.ozon?.metrics).toEqual(OZON);
    expect(o.total.metrics).toEqual(TOTAL);
    expect(o.daily).toEqual([{ day: UNDER, total: TOTAL, wb: WB, ozon: OZON }]);
  });

  it('the rankings: spend, share of the matching total, ДРР at the limit price', async () => {
    const o = await overview(UNDER, 'all');
    expect(o.campaigns).toEqual({
      total: 2,
      items: [
        { marketplace: 'wb', account_id: 1, campaign_id: 'w', name: 'mugs', spend: 1020, share: 0.7727, orders: 100, orders_unpriced_qty: 1, orders_unpriced_share: 0.01, ad_drr: 0.0103 },
        { marketplace: 'ozon', account_id: 2, campaign_id: 'z', name: 'mugs', spend: 300, share: 0.2273, orders: 10, orders_unpriced_qty: 0, orders_unpriced_share: 0, ad_drr: 0.015 },
      ],
    });
    expect(o.products).toMatchObject({
      total: 2,
      unallocated_spend: 70,
      items: [
        { product_id: 1, spend: 1000, share: 0.7299, orders_qty: 100, orders_unpriced_qty: 1, orders_unpriced_share: 0.01, drr: 0.0101 },
        { product_id: 3, spend: 300, share: 0.219, orders_qty: 20, orders_unpriced_qty: 0, orders_unpriced_share: 0, drr: 0.0075 },
      ],
    });
  });

  it('2 of 100 without a price: no ДРР and no change of the sums, in the block and in the rankings', async () => {
    const o = await overview(EDGE, 'wb', true);
    expect(o.total.metrics).toEqual({
      ...WB, orders_sum: 98000, orders_unpriced_qty: 2, orders_unpriced_share: 0.02, drr: null,
      ad_orders_sum: 98000, ad_orders_unpriced_qty: 2, ad_orders_unpriced_share: 0.02, ad_drr: null, charged: null,
    });
    expect(o.total.previous).toEqual(WB);
    expect(o.total.change).toMatchObject({
      orders_sum: none, ad_orders_sum: none, drr: none, ad_drr: none, spend: { abs: 0, pct: 0 }, add_to_cart: { abs: 0, pct: 0 },
    });
    expect(o.campaigns.items[0]).toMatchObject({ ad_drr: null, orders_unpriced_share: 0.02 });
    expect(o.products.items[0]).toMatchObject({ drr: null, orders_unpriced_share: 0.02 });
  });

  it('1 of 100 against a fully priced day: the changes are on the priced orders', async () => {
    const o = await overview(UNDER, 'wb', true);
    expect(o.total.change).toMatchObject({ orders_sum: { abs: -1000, pct: -0.01 }, ad_orders_sum: { abs: -1000, pct: -0.01 } });
  });
});
