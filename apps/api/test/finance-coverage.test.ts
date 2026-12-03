// Finance coverage. Whether a cabinet day has its
// financial report is decided by core.finance_day alone, over every calendar day of the window –
// never by a non-null mart value (an old mart row keeps its 0 until the recompute) nor by a
// mart row being there at all. The same rule covers the deductions of the product card
// and the order of the product list.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { DailyResponse, ProductCardResponse, ProductsResponse, SummaryResponse } from '@mpdash/queries';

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

/** The report of a cabinet day is not loaded (the marts are left as they are). */
async function unload(account: number, day: string): Promise<void> {
  await db.admin`delete from core.finance_day where account_id = ${account} and day = ${day}::date`;
}

/** NOW is 2026-11-27 12:00 MSK: week = 11-20..11-26; every mart day has a loaded report. */
describe.skipIf(inject('pg').skip)('finance coverage by core.finance_day only', () => {
  it('an old mart row with a payout on a day without a loaded report is not a reported day', async () => {
    // The mart rows of 11-22 still hold numbers (written before 0026): only core.finance_day says no.
    await unload(1, '2026-11-22');
    const card = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(card.data.finance_incomplete).toBe(true);
    expect(card.data.metrics).toMatchObject({ commission: null, logistics: null, payout: null, margin: null, margin_pct: null });
    const list = await body('/api/v1/products?period=week&marketplace=wb&limit=200', ProductsResponse);
    expect(list.data.items.find((p) => p.id === 1)).toMatchObject({ finance_incomplete: true, metrics: { payout: null } });
    const s = await body('/api/v1/summary?period=week&marketplace=wb', SummaryResponse);
    expect(s.data.totals).toMatchObject({ payout: null, margin: null });
    const all = await body('/api/v1/summary?period=week', SummaryResponse);
    expect(all.data.totals).toMatchObject({ payout: null, margin: null });
    const at = (d: { data: { series: { day: string; values: Record<string, number | null> }[] } }, x: string) =>
      d.data.series.find((p) => p.day === x)?.values;
    const pd = await body('/api/v1/products/1/daily?period=week&compare=false&metrics=orders_qty,payout,commission', DailyResponse);
    expect(at(pd, '2026-11-22')).toEqual({ orders_qty: 2, payout: null, commission: null });
    expect(at(pd, '2026-11-21')).toEqual({ orders_qty: 2, payout: 400, commission: 50 });
    const md = await body('/api/v1/daily?period=week&compare=false&marketplace=wb&metrics=payout', DailyResponse);
    expect(at(md, '2026-11-22')).toEqual({ payout: null });
    const td = await body('/api/v1/daily?period=week&compare=false&metrics=payout', DailyResponse);
    expect(at(td, '2026-11-22')).toEqual({ payout: null });
    expect(at(td, '2026-11-21')).toEqual({ payout: 1450 });
  });

  it('a calendar day without any mart row of the cabinet counts as not loaded', async () => {
    // 11-22 of the WB cabinet: no account_day row, no product rows, no report.
    await db.admin`delete from mart.product_day where account_id = 1 and day = '2026-11-22'`;
    await db.admin`delete from mart.account_day where account_id = 1 and day = '2026-11-22'`;
    await unload(1, '2026-11-22');
    const list = await body('/api/v1/products?period=week&marketplace=wb&limit=200', ProductsResponse);
    const p1 = list.data.items.find((p) => p.id === 1);
    expect(p1).toMatchObject({ finance_incomplete: true, metrics: { payout: null, commission: null, margin: null } });
    const card = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(card.data).toMatchObject({ finance_incomplete: true, metrics: { payout: null } });
    // The product's chart: no row and no report that day – no data, not 0 ₽.
    const pd = await body('/api/v1/products/1/daily?period=week&compare=false&metrics=orders_qty,payout', DailyResponse);
    expect(pd.data.series.find((p) => p.day === '2026-11-22')?.values).toEqual({ orders_qty: 0, payout: null });
    // A window that starts before the first mart day (11-13) is incomplete too.
    const wide = await body('/api/v1/products/3?period=custom&from=2026-11-10&to=2026-11-26', ProductCardResponse);
    expect(wide.data).toMatchObject({ finance_incomplete: true, metrics: { payout: null } });
  });

  it('the deductions of the card are hidden while the period is not fully reported', async () => {
    const full = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(full.data.finance).toEqual([
      { category: 'commission', amount: -100 },
      { category: 'logistics', amount: -50 },
      { category: 'sale', amount: 1000 },
    ]);
    await unload(1, '2026-11-22');
    const card = await body('/api/v1/products/1?period=week', ProductCardResponse);
    expect(card.data.finance_incomplete).toBe(true);
    expect(card.data.finance).toBeNull();
  });

  it('sorting by payout or margin puts a partly reported product last, before LIMIT', async () => {
    // Ozon (product 3, 5 600 ₽ over the week) loses the report of one day; WB product 1 has 2 800 ₽.
    await unload(2, '2026-11-22');
    for (const sort of ['payout', 'margin', 'commission'] as const) {
      const top = await body(`/api/v1/products?period=week&sort=${sort}&order=desc&limit=1`, ProductsResponse);
      expect(top.data.items.map((p) => p.id), sort).toEqual([1]);
      expect(top.data.items[0]?.metrics[sort], sort).not.toBeNull();
      const asc = await body(`/api/v1/products?period=week&sort=${sort}&order=asc&limit=200`, ProductsResponse);
      expect(asc.data.items.at(-1)?.id, sort).toBe(3);
      expect(asc.data.items.at(-1)?.metrics[sort], sort).toBeNull();
    }
  });
});
