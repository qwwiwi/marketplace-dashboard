// Since 0026 the marts write the ledger columns of a cabinet day
// without a loaded financial report as null. A range with such a day has no finance sum (a plain
// sum would show the reported days as the whole range) and says it is incomplete; a loaded
// report without lines of a field is a real 0.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { DailyResponse, ProductCardResponse, ProductsResponse } from '@mpdash/queries';

import { closeDb, get, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

beforeAll(() => {
  db = testDb();
});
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

const LEDGER = 'commission = null, logistics = null, storage = null, penalties = null, acquiring = null, other_fees = null, payout = null, margin = null, margin_pct = null';

/** NOW is 2026-11-27 12:00 MSK: week = 11-20..11-26. */
describe.skipIf(inject('pg').skip)('finance of a range with a day without a loaded report', () => {
  it('/daily of a marketplace: a day one cabinet has no report of is null, not the other cabinet alone', async () => {
    // A second WB cabinet whose report of 11-22 is not loaded; cabinet 1 has payout 650 that day.
    await db.admin`insert into core.account (id, marketplace, name) values (3, 'wb', 'WB второй')`;
    await db.admin`
      insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, orders_unpriced_qty, buyouts_qty, buyouts_sum,
        ad_spend, ad_spend_unallocated, commission, logistics, payout)
      select d::date, 3, 'wb', 0, 0, 0, 0, 0, 0, 0, case when d::date = '2026-11-22' then null else 5 end,
             case when d::date = '2026-11-22' then null else 5 end, case when d::date = '2026-11-22' then null else 100 end
      from generate_series('2026-11-20'::date, '2026-11-26'::date, interval '1 day') d`;
    await db.admin`
      insert into core.finance_day (account_id, day)
      select 3, d::date from generate_series('2026-11-20'::date, '2026-11-26'::date, interval '1 day') d where d::date <> '2026-11-22'`;
    const d = await body('/api/v1/daily?period=week&compare=false&marketplace=wb&metrics=commission,logistics,payout', DailyResponse);
    const day = (x: string) => d.data.series.find((p) => p.day === x)?.values;
    expect(day('2026-11-21')).toEqual({ commission: 75, logistics: 45, payout: 750 });
    expect(day('2026-11-22')).toEqual({ commission: null, logistics: null, payout: null });
  });

  it('/products and the card: no sum over the reported days, finance_incomplete; margin hidden with the payout', async () => {
    // The report of 11-22 is not loaded: product 2 has a row of that day (ledger null), product 1
    // none at all – the sum over its other days must not pass for the week.
    await db.admin.unsafe(`update mart.product_day set ${LEDGER} where account_id = 1 and day = '2026-11-22'`);
    await db.admin`delete from mart.product_day where product_id = 1 and day = '2026-11-22'`;
    await db.admin.unsafe(`update mart.account_day set ${LEDGER} where account_id = 1 and day = '2026-11-22'`);
    await db.admin`delete from core.finance_day where account_id = 1 and day = '2026-11-22'`;
    const list = await body('/api/v1/products?period=week&marketplace=wb&limit=200', ProductsResponse);
    const p1 = list.data.items.find((p) => p.id === 1);
    expect(p1).toMatchObject({ finance_incomplete: true });
    expect(p1?.metrics).toMatchObject({ commission: null, logistics: null, payout: null, margin: null, margin_pct: null });
    expect(list.data.items.find((p) => p.id === 2)?.metrics).toMatchObject({ commission: null, payout: null, margin: null });
    // Orders and ads do not depend on the report (6 days of 1 000).
    expect(p1?.metrics.orders_sum).toBe(6000);
    // The product's chart: a day without its row is 0 of orders, but no payout without the report.
    const daily = await body('/api/v1/products/1/daily?period=week&compare=false&metrics=orders_qty,payout', DailyResponse);
    const at = (x: string) => daily.data.series.find((p) => p.day === x)?.values;
    expect(at('2026-11-22')).toEqual({ orders_qty: 0, payout: null });
    expect(at('2026-11-21')).toEqual({ orders_qty: 2, payout: 400 });
    const card = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(card.data).toMatchObject({ finance_incomplete: true });
    expect(card.data.metrics).toMatchObject({ commission: null, payout: null, margin: null });
    // The previous week is fully reported.
    expect(card.data.previous).toMatchObject({ payout: 2800 });
    // The Ozon cabinet is not touched.
    const oz = await body('/api/v1/products/3?period=week', ProductCardResponse);
    expect(oz.data).toMatchObject({ finance_incomplete: false });
    expect(oz.data.metrics.payout).toBe(5600);
  });

  it('a range no day of which is reported: null, not incomplete', async () => {
    await db.admin.unsafe(`update mart.product_day set ${LEDGER} where account_id = 1`);
    await db.admin.unsafe(`update mart.account_day set ${LEDGER} where account_id = 1`);
    await db.admin`delete from core.finance_day where account_id = 1`;
    const card = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(card.data).toMatchObject({ finance_incomplete: false });
    expect(card.data.metrics).toMatchObject({ commission: null, payout: null, margin: null });
  });

  it('a loaded report without a line of a field is 0 ₽ of it, not «нет данных»', async () => {
    // Ozon week: one sale line, no commission line; the report of each day is loaded (fixture).
    // The mart wrote 0 commission on those days (the report has none): 0 ₽, not «нет данных».
    await db.admin`update mart.product_day set commission = 0 where product_id = 3`;
    const oz = await body('/api/v1/products/3?period=week', ProductCardResponse);
    expect(oz.data.metrics).toMatchObject({ commission: 0, logistics: 420, payout: 5600 });
    expect(oz.data.finance_incomplete).toBe(false);
  });
});
