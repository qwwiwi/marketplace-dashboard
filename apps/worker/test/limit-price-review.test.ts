// Edge cases of the seller price: Ozon financial lines, repeated answers, an incomplete base –
// on the test database; migration 0022 – on a separate database with the history written before it.
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { recomputeMarts } from '../src/jobs/mart.ts';
import { migrate } from '../src/migrate.ts';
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
const MIGRATIONS = join(import.meta.dirname, '..', '..', '..', 'db', 'migrations');

function wbOrder(srid: string, date: string, priceWithDisc: number, finishedPrice: number): Record<string, unknown> {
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
    isCancel: false,
    cancelDate: '0001-01-01T00:00:00',
    srid,
  };
}

function feedOrder(srid: string, createdAt: string, extra: Record<string, unknown>): Record<string, unknown> {
  return { nmId: 1001, chrtId: 5001, srid, createdAt, updatedAt: createdAt, status: 'created', warehouseName: 'Коледино', ...extra };
}

const feedOf = (orders: unknown[]) => ({ json: { data: { snapshotTime: '2026-11-27T11:59:00+03:00', currency: 'RUB', orders } } });

async function wbProduct(): Promise<string> {
  const p = await db.admin<{ id: string }[]>`select id from core.product where marketplace = 'wb' and external_id = '1001'`;
  return p[0]?.id ?? '0';
}

async function adSpend(accountId: string | number, productId: string, day: string, spend: number): Promise<void> {
  await db.admin`insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, spend)
                 values (${accountId}, ${`c-${day}`}, ${day}, ${productId}, ${productId}, ${spend})`;
}

describe('Ozon financial_data lines are consumed once', () => {
  it('products [A, A, B], financial [B, A(100/90), A(200/180)]: A = 300 / 270, B = 50 / 40', async () => {
    const h = await harness(db);
    const fbs = {
      postings: [
        {
          posting_number: '5555-0001-1',
          status: 'awaiting_deliver',
          in_process_at: '2026-11-25T09:00:00Z',
          products: [
            { sku: 9001, offer_id: 'ART-1001', quantity: 1, price: '999.00' },
            { sku: 9001, offer_id: 'ART-1001', quantity: 1, price: '999.00' },
            { sku: 9002, offer_id: 'ART-2002', quantity: 1, price: '999.00' },
          ],
          financial_data: {
            products: [
              { product_id: 9002, price: '50.00', customer_price: '40.00' },
              { product_id: 9001, price: '100.00', customer_price: '90.00' },
              { product_id: 9001, price: '200.00', customer_price: '180.00' },
            ],
          },
        },
      ],
      has_next: false,
    };
    h.oz.on('POST', `${OZ.seller}/v4/posting/fbs/list`, { json: fbs });
    await runJob(h.deps, 'ozon.products', 'nightly');
    expect((await runJob(h.deps, 'ozon.postings_fbs', 'manual', { from: '2026-11-25', to: '2026-11-25' })).status).toBe('ok');
    const lines = await db.admin`select order_key, quantity, price_seller, price_buyer from core.order_line order by order_key`;
    expect(lines).toEqual([
      { order_key: '5555-0001-1:9001', quantity: 2, price_seller: '300.00', price_buyer: '270.00' },
      { order_key: '5555-0001-1:9002', quantity: 1, price_seller: '50.00', price_buyer: '40.00' },
    ]);
  });

  it('same length and matching ids: by position (two A lines of different price)', async () => {
    const h = await harness(db);
    const fbs = {
      postings: [
        {
          posting_number: '5555-0002-1',
          status: 'awaiting_deliver',
          in_process_at: '2026-11-25T09:00:00Z',
          products: [
            { sku: 9001, offer_id: 'ART-1001', quantity: 1, price: '999.00' },
            { sku: 9002, offer_id: 'ART-2002', quantity: 2, price: '999.00' },
          ],
          financial_data: {
            products: [
              { product_id: 9001, price: '100.00', customer_price: '90.00' },
              { product_id: 9002, price: '70.00' },
            ],
          },
        },
      ],
      has_next: false,
    };
    h.oz.on('POST', `${OZ.seller}/v4/posting/fbs/list`, { json: fbs });
    await runJob(h.deps, 'ozon.products', 'nightly');
    expect((await runJob(h.deps, 'ozon.postings_fbs', 'manual', { from: '2026-11-25', to: '2026-11-25' })).status).toBe('ok');
    const lines = await db.admin`select order_key, price_seller, price_buyer from core.order_line order by order_key`;
    expect(lines).toEqual([
      { order_key: '5555-0002-1:9001', price_seller: '100.00', price_buyer: '90.00' },
      { order_key: '5555-0002-1:9002', price_seller: '140.00', price_buyer: null },
    ]);
  });
});

/** One FBS posting with the given products and financial lines. */
function fbsOf(products: Record<string, unknown>[], fin: Record<string, unknown>[]): Record<string, unknown> {
  return {
    postings: [
      { posting_number: '5555-0003-1', status: 'awaiting_deliver', in_process_at: '2026-11-25T09:00:00Z', products, financial_data: { products: fin } },
    ],
    has_next: false,
  };
}

describe('a financial_data line without product_id is never lost', () => {
  it('products [A, B, C], financial [B, A, no id]: C gets the line without id by position (30 / 25), not products[].price', async () => {
    const h = await harness(db);
    const fbs = fbsOf(
      [
        { sku: 9001, offer_id: 'ART-1001', quantity: 1, price: '999.00' },
        { sku: 9002, offer_id: 'ART-2002', quantity: 1, price: '999.00' },
        { sku: 9003, offer_id: 'ART-3003', quantity: 1, price: '999.00' },
      ],
      [
        { product_id: 9002, price: '50.00', customer_price: '40.00' },
        { product_id: 9001, price: '100.00', customer_price: '90.00' },
        { price: '30.00', customer_price: '25.00' },
      ],
    );
    h.oz.on('POST', `${OZ.seller}/v4/posting/fbs/list`, { json: fbs });
    expect((await runJob(h.deps, 'ozon.postings_fbs', 'manual', { from: '2026-11-25', to: '2026-11-25' })).status).toBe('ok');
    expect(await db.admin`select order_key, price_seller, price_buyer from core.order_line order by order_key`).toEqual([
      { order_key: '5555-0003-1:9001', price_seller: '100.00', price_buyer: '90.00' },
      { order_key: '5555-0003-1:9002', price_seller: '50.00', price_buyer: '40.00' },
      { order_key: '5555-0003-1:9003', price_seller: '30.00', price_buyer: '25.00' },
    ]);
  });

  it('rotated order: products [A, B], financial [B, no id] – A takes the leftover line without id (100 / 90)', async () => {
    const h = await harness(db);
    const fbs = fbsOf(
      [
        { sku: 9001, offer_id: 'ART-1001', quantity: 1, price: '999.00' },
        { sku: 9002, offer_id: 'ART-2002', quantity: 1, price: '999.00' },
      ],
      [
        { product_id: 9002, price: '50.00', customer_price: '40.00' },
        { price: '100.00', customer_price: '90.00' },
      ],
    );
    h.oz.on('POST', `${OZ.seller}/v4/posting/fbs/list`, { json: fbs });
    expect((await runJob(h.deps, 'ozon.postings_fbs', 'manual', { from: '2026-11-25', to: '2026-11-25' })).status).toBe('ok');
    expect(await db.admin`select order_key, price_seller, price_buyer from core.order_line order by order_key`).toEqual([
      { order_key: '5555-0003-1:9001', price_seller: '100.00', price_buyer: '90.00' },
      { order_key: '5555-0003-1:9002', price_seller: '50.00', price_buyer: '40.00' },
    ]);
  });
});

describe('a known Ozon price is kept only while the quantity is the same', () => {
  it('2 pcs 200 / 180 -> 2 pcs without customer_price keeps 180 -> 1 pc without customer_price: 100 / null, «Обычные» null', async () => {
    const h = await harness(db);
    const win = { from: '2026-11-25', to: '2026-11-25' };
    const one = (quantity: number, fin: Record<string, unknown>) =>
      fbsOf([{ sku: 9001, offer_id: 'ART-1001', quantity, price: '999.00' }], [{ product_id: 9001, ...fin }]);
    let fbs = one(2, { price: '100.00', customer_price: '90.00' });
    h.oz.on('POST', `${OZ.seller}/v4/posting/fbs/list`, () => ({ json: fbs }));
    await runJob(h.deps, 'ozon.products', 'nightly');
    const line = () => db.admin`select quantity, price_seller, price_buyer from core.order_line`;
    expect((await runJob(h.deps, 'ozon.postings_fbs', 'manual', win)).status).toBe('ok');
    expect(await line()).toEqual([{ quantity: 2, price_seller: '200.00', price_buyer: '180.00' }]);
    // Same quantity, the answer misses customer_price: the known 180 stays.
    fbs = one(2, { price: '100.00' });
    expect((await runJob(h.deps, 'ozon.postings_fbs', 'manual', win)).status).toBe('ok');
    expect(await line()).toEqual([{ quantity: 2, price_seller: '200.00', price_buyer: '180.00' }]);
    // The quantity changed: both prices come from the new answer, never 180 ₽ for 2 pcs now 1.
    fbs = one(1, { price: '100.00' });
    expect((await runJob(h.deps, 'ozon.postings_fbs', 'manual', win)).status).toBe('ok');
    expect(await line()).toEqual([{ quantity: 1, price_seller: '100.00', price_buyer: null }]);
    expect((await runJob(h.deps, 'mart.recompute', 'manual', win)).status).toBe('ok');
    expect(await db.admin`select orders_qty, orders_sum, orders_sum_buyer, orders_unpriced_qty from mart.total_day`).toEqual([
      { orders_qty: 1, orders_sum: '100.00', orders_sum_buyer: null, orders_unpriced_qty: 0 },
    ]);
  });
});

describe('a repeated WB answer never erases a known price', () => {
  it('feed sellerPrice 1000, then a cancel of the same srid without sellerPrice: 1000 and ДРР 10% stay', async () => {
    const wb = wbOnFixtures();
    wb.on('GET', `${STAT}/api/v1/supplier/orders`, (c) =>
      (c.query.dateFrom ?? '') < '2026-11-25T23:00:00' ? { json: [wbOrder('w1', '2026-11-25T10:00:00', 800, 700)] } : { json: [] },
    );
    let feed = feedOf([feedOrder('w1', '2026-11-25T10:00:00+03:00', { sellerPrice: 1000 })]);
    wb.on('POST', FEED, (c) => orderFeedRefusal(c.body) ?? feed);
    const h = await harness(db, wb);
    const win = { from: '2026-11-25', to: '2026-11-25' };
    expect((await runJob(h.deps, 'wb.orders', 'manual', win)).status).toBe('ok');
    expect((await runJob(h.deps, 'wb.order_feed', 'manual', win)).status).toBe('ok');
    // Statistics again: the feed's price is not touched.
    expect((await runJob(h.deps, 'wb.orders', 'manual', win)).rowsUpserted).toBe(0);
    feed = feedOf([feedOrder('w1', '2026-11-25T10:00:00+03:00', { status: 'cancel' })]);
    expect((await runJob(h.deps, 'wb.order_feed', 'manual', win)).status).toBe('ok');
    const lines = await db.admin`select order_key, status, price_seller, price_with_disc, price_buyer from core.order_line`;
    expect(lines).toEqual([{ order_key: 'w1', status: 'cancelled', price_seller: '1000.00', price_with_disc: '800.00', price_buyer: '700.00' }]);
    const pid = await wbProduct();
    await adSpend(h.deps.accountId, pid, '2026-11-25', 100);
    expect((await runJob(h.deps, 'mart.recompute', 'manual', win)).status).toBe('ok');
    const pd = await db.admin`select orders_sum, drr from mart.product_day where product_id = ${pid}`;
    expect(pd).toEqual([{ orders_sum: '1000.00', drr: '0.1000' }]);
  });
});

describe('an incomplete seller-price base is flagged, ДРР is not shown on it', () => {
  it('1000 ₽ known + one feed-only order without sellerPrice: sum 1000, 1 unpriced, ДРР null everywhere', async () => {
    const wb = wbOnFixtures();
    wb.on('GET', `${STAT}/api/v1/supplier/orders`, (c) =>
      (c.query.dateFrom ?? '') < '2026-11-25T23:00:00' ? { json: [wbOrder('w1', '2026-11-25T10:00:00', 1000, 760)] } : { json: [] },
    );
    wb.on('POST', FEED, (c) => orderFeedRefusal(c.body) ?? feedOf([feedOrder('w2', '2026-11-25T12:00:00+03:00', {})]));
    const h = await harness(db, wb);
    const win = { from: '2026-11-25', to: '2026-11-25' };
    expect((await runJob(h.deps, 'wb.orders', 'manual', win)).status).toBe('ok');
    expect((await runJob(h.deps, 'wb.order_feed', 'manual', win)).status).toBe('ok');
    const pid = await wbProduct();
    await adSpend(h.deps.accountId, pid, '2026-11-25', 100);
    expect((await runJob(h.deps, 'mart.recompute', 'manual', win)).status).toBe('ok');
    const want = { orders_qty: 2, orders_sum: '1000.00', orders_unpriced_qty: 1, drr: null };
    expect(await db.admin`select orders_qty, orders_sum, orders_unpriced_qty, drr from mart.product_day`).toEqual([want]);
    expect(await db.admin`select orders_qty, orders_sum, orders_unpriced_qty, drr from mart.account_day`).toEqual([want]);
    expect(await db.admin`select orders_qty, orders_sum, orders_unpriced_qty, drr from mart.total_day`).toEqual([want]);
    const pc = await db.admin`
      select orders_sum::text, orders_unpriced_qty::int, drr::text
      from mart.period_compare('2026-11-25', '2026-11-25', 'all') where period = 'current'`;
    expect(pc).toEqual([{ orders_sum: '1000.00', orders_unpriced_qty: 1, drr: null }]);
  });

  it('every order without a price: the sum 0 is flagged, not a full 0', async () => {
    const wb = wbOnFixtures();
    wb.on('GET', `${STAT}/api/v1/supplier/orders`, { json: [] });
    wb.on('POST', FEED, (c) => orderFeedRefusal(c.body) ?? feedOf([feedOrder('w2', '2026-11-25T12:00:00+03:00', {})]));
    const h = await harness(db, wb);
    expect((await runJob(h.deps, 'wb.order_feed', 'manual', { from: '2026-11-25', to: '2026-11-25' })).status).toBe('ok');
    expect((await runJob(h.deps, 'mart.recompute', 'manual', { from: '2026-11-25', to: '2026-11-25' })).status).toBe('ok');
    expect(await db.admin`select orders_qty, orders_sum, orders_unpriced_qty, drr from mart.total_day`).toEqual([
      { orders_qty: 1, orders_sum: '0.00', orders_unpriced_qty: 1, drr: null },
    ]);
  });
});

// --- migration 0022 on a database with the history written before it ------------------------
// 0022 is DDL only – nullable columns, no UPDATE of the history, no table rewrite.

const pg = inject('pg');

async function withDb(name: string, fn: (sql: postgres.Sql, dir: string) => Promise<void>): Promise<void> {
  await db.admin.unsafe(`drop database if exists ${name}`);
  await db.admin.unsafe(`create database ${name}`);
  const sql = postgres({ host: pg.host, port: pg.port, database: name, username: 'supabase_admin', max: 3, onnotice: () => {} });
  const dir = mkdtempSync(join(tmpdir(), 'mig'));
  try {
    for (const f of readdirSync(MIGRATIONS)) if (f < '0022') copyFileSync(join(MIGRATIONS, f), join(dir, f));
    await migrate(sql, dir);
    await fn(sql, dir);
  } finally {
    await sql.end();
    rmSync(dir, { recursive: true, force: true });
    await db.admin.unsafe(`drop database if exists ${name} with (force)`);
  }
}

const SQL_0020 = join(MIGRATIONS, '0022_orders_seller_price.sql');
const add0020 = (dir: string): void => copyFileSync(SQL_0020, join(dir, '0022_orders_seller_price.sql'));

/**
 * History of the code before 0022: a WB line with price_buyer = finishedPrice 760 and the mart as
 * the old code wrote it (orders_sum = Σ price_buyer). The Ozon mart day: 1 000 ₽
 * of one order, a second order without a price, 100 ₽ spend – a default 0 counter says «complete».
 */
async function legacy(sql: postgres.Sql): Promise<{ wb: string; oz: string; pwb: string; poz: string }> {
  const [wb] = await sql<{ id: string }[]>`insert into core.account (marketplace, name) values ('wb', 'WB') returning id`;
  const [oz] = await sql<{ id: string }[]>`insert into core.account (marketplace, name, external_id) values ('ozon', 'Ozon', '1') returning id`;
  if (!wb || !oz) throw new Error('no account');
  const [pwb] = await sql<{ id: string }[]>`
    insert into core.product (account_id, marketplace, external_id) values (${wb.id}, 'wb', '1001') returning id`;
  const [poz] = await sql<{ id: string }[]>`
    insert into core.product (account_id, marketplace, external_id) values (${oz.id}, 'ozon', '9001') returning id`;
  if (!pwb || !poz) throw new Error('no product');
  await sql`
    insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_full, price_buyer, status) values
      (${wb.id}, 'wb', 'w1', ${pwb.id}, '2026-11-20T07:00:00Z', 1, 1250, 760, 'ordered')`;
  await sql`
    insert into mart.product_day (day, account_id, product_id, marketplace, orders_qty, orders_sum, ad_spend, drr) values
      ('2026-11-20', ${wb.id}, ${pwb.id}, 'wb', 1, 760, 100, 0.1316),
      ('2026-11-20', ${oz.id}, ${poz.id}, 'ozon', 2, 1000, 100, 0.1)`;
  await sql`
    insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, ad_spend, drr) values
      ('2026-11-20', ${wb.id}, 'wb', 1, 760, 100, 0.1316),
      ('2026-11-20', ${oz.id}, 'ozon', 2, 1000, 100, 0.1)`;
  await sql`insert into mart.total_day (day, orders_qty, orders_sum, ad_spend, drr) values ('2026-11-20', 3, 1760, 200, 0.1136)`;
  return { wb: wb.id, oz: oz.id, pwb: pwb.id, poz: poz.id };
}

/** Data files and row versions of the four tables: a rewrite or an UPDATE changes them. */
async function footprint(sql: postgres.Sql): Promise<unknown> {
  return {
    files: await sql`
      select n.nspname || '.' || c.relname as t, pg_relation_filenode(c.oid)::text as f
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where (n.nspname, c.relname) in (('core', 'order_line'), ('mart', 'product_day'), ('mart', 'account_day'), ('mart', 'total_day'))
      order by 1`,
    rows: await sql`
      select 'order_line' as t, xmin::text as x, ctid::text as c from core.order_line
      union all select 'product_day', xmin::text, ctid::text from mart.product_day
      union all select 'account_day', xmin::text, ctid::text from mart.account_day
      union all select 'total_day', xmin::text, ctid::text from mart.total_day order by 1, 3`,
  };
}

async function periodCompare(sql: postgres.Sql, mp: string): Promise<unknown> {
  return sql`
    select orders_qty::int, orders_sum::text, orders_unpriced_qty::int, orders_sum_buyer::text, drr::text
    from mart.period_compare('2026-11-20', '2026-11-20', ${mp}) where period = 'current'`;
}

describe('migration 0022 is DDL only', () => {
  it('the file has no DML and no defaults; no row and no table file changes; a reapply changes nothing', async (t) => {
    if (db.skip) t.skip();
    const text = readFileSync(SQL_0020, 'utf8').replace(/--[^\n]*/g, '');
    expect(text).not.toMatch(/\b(update|insert|delete|truncate|copy)\b/i);
    expect(text).not.toMatch(/\bnot null\b|\bdefault\b(?!\s+'all')/i);
    await withDb('mig0020_h1', async (sql, dir) => {
      await legacy(sql);
      const before = await footprint(sql);
      add0020(dir);
      expect((await migrate(sql, dir)).applied).toBe(1);
      expect(await footprint(sql)).toEqual(before);
      // Reapply (deploy/scripts/migrate.sh MPDASH_MIGRATE_REAPPLY=1): the same.
      await migrate(sql, dir, true);
      expect(await footprint(sql)).toEqual(before);
      // The new columns are null on the history: no seller price, the counter unknown.
      expect(await sql`select order_key, price_seller, price_with_disc, price_buyer from core.order_line`).toEqual([
        { order_key: 'w1', price_seller: null, price_with_disc: null, price_buyer: '760.00' },
      ]);
      expect(await sql`select marketplace::text, orders_unpriced_qty, orders_sum_buyer from mart.product_day order by 1`).toEqual([
        { marketplace: 'ozon', orders_unpriced_qty: null, orders_sum_buyer: null },
        { marketplace: 'wb', orders_unpriced_qty: null, orders_sum_buyer: null },
      ]);
    });
  });

  it('a mart row of the old code reads as «без предельной цены» until the recompute: no ДРР 10%, no WB buyer sum as the seller sum', async (t) => {
    if (db.skip) t.skip();
    await withDb('mig0020_null', async (sql, dir) => {
      const ids = await legacy(sql);
      add0020(dir);
      await migrate(sql, dir);
      // Ozon: 1 000 ₽ + an order without a price + 100 ₽ spend – no ДРР 10%.
      expect(await periodCompare(sql, 'ozon')).toEqual([{ orders_qty: 2, orders_sum: '0.00', orders_unpriced_qty: 2, orders_sum_buyer: null, drr: null }]);
      // WB: the old 760 ₽ was finishedPrice – never shown as the seller price.
      expect(await periodCompare(sql, 'wb')).toEqual([{ orders_qty: 1, orders_sum: '0.00', orders_unpriced_qty: 1, orders_sum_buyer: null, drr: null }]);
      expect(await periodCompare(sql, 'all')).toEqual([{ orders_qty: 3, orders_sum: '0.00', orders_unpriced_qty: 3, orders_sum_buyer: null, drr: null }]);
      // The current worker runs on the whole schema: 0024 adds the counters its recompute writes.
      copyFileSync(join(MIGRATIONS, '0024_buyouts_unpriced.sql'), join(dir, '0024_buyouts_unpriced.sql'));
      // 0026: core.finance_day, read by the recompute.
      copyFileSync(join(MIGRATIONS, '0026_mart_finance_null.sql'), join(dir, '0026_mart_finance_null.sql'));
      await migrate(sql, dir);
      // mart.recompute (mart.ts) counts the legacy WB line from its data: no seller price -> 1 unpriced.
      await sql`insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, spend) values
                  (${ids.wb}, 'c1', '2026-11-20', ${ids.pwb}, ${ids.pwb}, 100)`;
      await recomputeMarts({ sql }, '2026-11-20', '2026-11-20');
      expect(await sql`select marketplace::text, orders_qty, orders_sum, orders_unpriced_qty, orders_sum_buyer, drr from mart.product_day`).toEqual([
        { marketplace: 'wb', orders_qty: 1, orders_sum: '0.00', orders_unpriced_qty: 1, orders_sum_buyer: '760.00', drr: null },
      ]);
      expect(await periodCompare(sql, 'wb')).toEqual([{ orders_qty: 1, orders_sum: '0.00', orders_unpriced_qty: 1, orders_sum_buyer: '760.00', drr: null }]);
      // After the re-backfill the line has its seller price: complete, ДРР 10%.
      await sql`update core.order_line set price_seller = 1000 where order_key = 'w1'`;
      await recomputeMarts({ sql }, '2026-11-20', '2026-11-20');
      expect(await periodCompare(sql, 'all')).toEqual([{ orders_qty: 1, orders_sum: '1000.00', orders_unpriced_qty: 0, orders_sum_buyer: '760.00', drr: '0.1000' }]);
    });
  });
});

describe('migration 0022 does not wait for locks', () => {
  it('a reader holding mart.product_day: 0022 gives up after lock_timeout, rolls back, applies on the retry', async (t) => {
    if (db.skip) t.skip();
    await withDb('mig0020_m5', async (sql, dir) => {
      await legacy(sql);
      add0020(dir);
      const blocker = await sql.reserve();
      await blocker`begin`;
      await blocker`select count(*) from mart.product_day`;
      const started = Date.now();
      const err = await migrate(sql, dir).then(
        () => null,
        (e: unknown) => e,
      );
      const waited = Date.now() - started;
      expect((err as { code?: string } | null)?.code).toBe('55P03'); // lock_not_available
      expect(waited).toBeLessThan(15_000);
      // Rolled back: no column, no ledger row.
      expect(await blocker`select count(*)::int as n from information_schema.columns
                           where table_schema = 'core' and table_name = 'order_line' and column_name = 'price_seller'`).toEqual([{ n: 0 }]);
      expect(await blocker`select count(*)::int as n from ops.schema_migration where version = '0022_orders_seller_price.sql'`).toEqual([{ n: 0 }]);
      await blocker`rollback`;
      blocker.release();
      expect((await migrate(sql, dir)).applied).toBe(1);
      expect(await sql`select order_key, price_seller, price_buyer from core.order_line order by order_key`).toEqual([
        { order_key: 'w1', price_seller: null, price_buyer: '760.00' },
      ]);
    });
  }, 60_000);
});
