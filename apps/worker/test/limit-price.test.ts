// Orders and ДРР at «предельная цена»: the seller's price
// before SPP and marketplace discounts. WB – sellerPrice of the order feed, else priceWithDisc
// of statistics orders, never finishedPrice/totalPrice; Ozon – financial_data.products[].price
// × quantity, cancelled included. «Обычные» (what the buyer paid) is the second sum: WB
// finishedPrice, Ozon customer_price; null when any order line of the group lacks it.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { runJob } from '../src/runner.ts';
import { OZ, harness, orderFeedRefusal, resetDb, testDb, wbOnFixtures } from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

const STAT = 'statistics-api.wildberries.ru';
const FEED = 'seller-analytics-api.wildberries.ru/api/analytics/v1/order-feed';

/** A statistics order row: SPP makes finishedPrice lower than priceWithDisc. */
function wbOrder(srid: string, date: string, priceWithDisc: number, finishedPrice: number, isCancel = false): Record<string, unknown> {
  return {
    date,
    lastChangeDate: '2026-11-25T23:00:00',
    warehouseName: 'Коледино',
    warehouseType: 'Склад WB',
    regionName: 'Московская',
    supplierArticle: 'ART-1001',
    nmId: 1001,
    barcode: '2000000000011',
    totalPrice: 1250,
    discountPercent: 20,
    spp: 24,
    priceWithDisc,
    finishedPrice,
    isCancel,
    cancelDate: isCancel ? '2026-11-25T12:00:00' : '0001-01-01T00:00:00',
    srid,
  };
}

function feedOrder(srid: string, createdAt: string, sellerPrice: number): Record<string, unknown> {
  return { nmId: 1001, chrtId: 5001, srid, createdAt, updatedAt: createdAt, status: 'created', warehouseName: 'Коледино', sellerPrice };
}

async function wbProduct(): Promise<string> {
  const p = await db.admin<{ id: string }[]>`select id from core.product where marketplace = 'wb' and external_id = '1001'`;
  return p[0]?.id ?? '0';
}

async function adSpend(accountId: string | number, productId: string, day: string, spend: number): Promise<void> {
  await db.admin`insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, spend)
                 values (${accountId}, ${`c-${day}`}, ${day}, ${productId}, ${productId}, ${spend})`;
}

describe('WB orders at the seller price', () => {
  it('sellerPrice of the feed, else priceWithDisc; finishedPrice only in «Обычные»; ДРР over each base', async () => {
    const wb = wbOnFixtures();
    const rows = [
      wbOrder('w4', '2026-11-24T10:00:00', 500, 380),
      wbOrder('w1', '2026-11-25T10:00:00', 1000, 760),
      wbOrder('w2', '2026-11-25T11:00:00', 1000, 760, true),
    ];
    wb.on('GET', `${STAT}/api/v1/supplier/orders`, (c) => ((c.query.dateFrom ?? '') < '2026-11-25T23:00:00' ? { json: rows } : { json: [] }));
    const feed = {
      data: {
        snapshotTime: '2026-11-27T11:59:00+03:00',
        currency: 'RUB',
        // w1: the seller's price without the WB Club discount (1010 > priceWithDisc 1000);
        // w3: an order only the feed has (deferred payment), no buyer price.
        orders: [feedOrder('w1', '2026-11-25T10:00:00+03:00', 1010), feedOrder('w3', '2026-11-25T12:00:00+03:00', 990)],
      },
    };
    wb.on('POST', FEED, (c) => orderFeedRefusal(c.body) ?? { json: feed });
    const h = await harness(db, wb);
    const win = { from: '2026-11-24', to: '2026-11-25' };
    expect((await runJob(h.deps, 'wb.orders', 'manual', win)).status).toBe('ok');
    expect((await runJob(h.deps, 'wb.order_feed', 'manual', win)).status).toBe('ok');
    // A repeat of statistics keeps the feed's seller price (each source writes its own column).
    expect((await runJob(h.deps, 'wb.orders', 'manual', win)).rowsUpserted).toBe(0);
    expect((await runJob(h.deps, 'wb.order_feed', 'manual', win)).rowsUpserted).toBe(0);

    const lines = await db.admin<{ order_key: string; price_seller: string | null; price_with_disc: string | null; price_buyer: string | null }[]>`
      select order_key, price_seller, price_with_disc, price_buyer from core.order_line order by order_key`;
    expect(lines).toEqual([
      { order_key: 'w1', price_seller: '1010.00', price_with_disc: '1000.00', price_buyer: '760.00' },
      { order_key: 'w2', price_seller: null, price_with_disc: '1000.00', price_buyer: '760.00' },
      { order_key: 'w3', price_seller: '990.00', price_with_disc: null, price_buyer: null },
      { order_key: 'w4', price_seller: null, price_with_disc: '500.00', price_buyer: '380.00' },
    ]);

    const pid = await wbProduct();
    await adSpend(h.deps.accountId, pid, '2026-11-24', 100);
    await adSpend(h.deps.accountId, pid, '2026-11-25', 300);
    expect((await runJob(h.deps, 'mart.recompute', 'manual', win)).status).toBe('ok');
    const pd = await db.admin<Record<string, string | number | null>[]>`
      select day::text, orders_qty, orders_sum, orders_sum_buyer, ad_spend, drr, drr_buyer
      from mart.product_day where product_id = ${pid} order by day`;
    expect(pd).toEqual([
      // SPP day: 500 at the seller price, 380 paid by the buyer – ДРР 20% against 26,32%.
      { day: '2026-11-24', orders_qty: 1, orders_sum: '500.00', orders_sum_buyer: '380.00', ad_spend: '100.00', drr: '0.2000', drr_buyer: '0.2632' },
      // 1010 (feed) + 1000 (cancelled, priceWithDisc) + 990 (feed only); w3 has no buyer price.
      { day: '2026-11-25', orders_qty: 3, orders_sum: '3000.00', orders_sum_buyer: null, ad_spend: '300.00', drr: '0.1000', drr_buyer: null },
    ]);
    const acc = await db.admin<Record<string, string | null>[]>`
      select day::text, orders_sum, orders_sum_buyer, drr, drr_buyer from mart.account_day where account_id = ${h.deps.accountId} order by day`;
    expect(acc).toEqual([
      { day: '2026-11-24', orders_sum: '500.00', orders_sum_buyer: '380.00', drr: '0.2000', drr_buyer: '0.2632' },
      { day: '2026-11-25', orders_sum: '3000.00', orders_sum_buyer: null, drr: '0.1000', drr_buyer: null },
    ]);
    const tot = await db.admin<Record<string, string | null>[]>`
      select day::text, orders_sum, orders_sum_buyer, drr, drr_buyer from mart.total_day order by day`;
    expect(tot).toEqual(acc);
    const pc = await db.admin<Record<string, string | null>[]>`
      select period, orders_sum::text, orders_sum_buyer::text, drr::text, drr_buyer::text
      from mart.period_compare('2026-11-24', '2026-11-24', 'wb') order by period`;
    expect(pc.find((r) => r.period === 'current')).toEqual({
      period: 'current', orders_sum: '500.00', orders_sum_buyer: '380.00', drr: '0.2000', drr_buyer: '0.2632',
    });
    const pc2 = await db.admin<Record<string, string | null>[]>`
      select orders_sum::text, orders_sum_buyer::text, drr::text, drr_buyer::text
      from mart.period_compare('2026-11-24', '2026-11-25', 'all') where period = 'current'`;
    // Σ spend / Σ orders over the period; one day without the buyer price – «Обычные» null.
    expect(pc2[0]).toEqual({ orders_sum: '3500.00', orders_sum_buyer: null, drr: '0.1143', drr_buyer: null });
  });
});

describe('Ozon orders at the seller price', () => {
  it('financial_data.products[].price × quantity (number, string or {amount, currency}); customer_price for «Обычные»', async () => {
    const h = await harness(db);
    const fbo = {
      postings: [
        {
          posting_number: '3333-0001-1',
          status: 'delivered',
          created_at: '2026-11-25T09:00:00Z',
          // products[].price differs on purpose: only the financial_data price counts.
          products: [{ sku: 9001, offer_id: 'ART-1001', quantity: 2, price: '1200.0000' }],
          financial_data: { products: [{ product_id: 9001, price: { amount: '1100.00', currency: 'RUB' }, customer_price: '900.00' }] },
        },
        {
          posting_number: '3333-0002-1',
          status: 'cancelled',
          created_at: '2026-11-25T10:00:00Z',
          products: [{ sku: 9002, offer_id: 'ART-2002', quantity: 1, price: '800.0000' }],
          financial_data: { products: [{ product_id: 9002, price: 750, customer_price: { amount: 600, currency_code: 'RUB' } }] },
        },
      ],
      has_next: false,
    };
    const fbs = {
      postings: [
        {
          posting_number: '4444-0001-1',
          status: 'awaiting_deliver',
          in_process_at: '2026-11-26T09:00:00Z',
          products: [{ sku: 9001, offer_id: 'ART-1001', quantity: 1, price: '1150.00' }],
          financial_data: { products: [{ product_id: 9001, price: '1150.00' }] }, // no customer_price
        },
      ],
      has_next: false,
    };
    h.oz.on('POST', `${OZ.seller}/v3/posting/fbo/list`, { json: fbo });
    h.oz.on('POST', `${OZ.seller}/v4/posting/fbs/list`, { json: fbs });
    await runJob(h.deps, 'ozon.products', 'nightly');
    const win = { from: '2026-11-25', to: '2026-11-26' };
    expect((await runJob(h.deps, 'ozon.postings_fbo', 'manual', win)).status).toBe('ok');
    expect((await runJob(h.deps, 'ozon.postings_fbs', 'manual', win)).status).toBe('ok');
    const lines = await db.admin<{ order_key: string; quantity: number; price_seller: string | null; price_buyer: string | null }[]>`
      select order_key, quantity, price_seller, price_buyer from core.order_line order by order_key`;
    expect(lines).toEqual([
      { order_key: '3333-0001-1:9001', quantity: 2, price_seller: '2200.00', price_buyer: '1800.00' },
      { order_key: '3333-0002-1:9002', quantity: 1, price_seller: '750.00', price_buyer: '600.00' },
      { order_key: '4444-0001-1:9001', quantity: 1, price_seller: '1150.00', price_buyer: null },
    ]);

    const acc = await db.admin<{ id: string }[]>`select id from core.account where marketplace = 'ozon'`;
    const accountId = acc[0]?.id ?? '0';
    const p = await db.admin<{ product_id: string }[]>`
      select product_id from core.product_ref where account_id = ${accountId} and ref_type = 'ozon_sku' and ref_value = '9001'`;
    await adSpend(accountId, p[0]?.product_id ?? '0', '2026-11-25', 295);
    expect((await runJob(h.deps, 'mart.recompute', 'manual', win)).status).toBe('ok');
    const days = await db.admin<Record<string, string | number | null>[]>`
      select day::text, orders_qty, orders_sum, orders_sum_buyer, drr, drr_buyer
      from mart.account_day where account_id = ${accountId} order by day`;
    expect(days).toEqual([
      // 2200 + 750 (cancelled included) at the seller price; the buyer paid 1800 + 600.
      { day: '2026-11-25', orders_qty: 3, orders_sum: '2950.00', orders_sum_buyer: '2400.00', drr: '0.1000', drr_buyer: '0.1229' },
      { day: '2026-11-26', orders_qty: 1, orders_sum: '1150.00', orders_sum_buyer: null, drr: '0.0000', drr_buyer: null },
    ]);
  });
});
