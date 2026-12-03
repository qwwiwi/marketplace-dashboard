// Ozon buyouts come from the sale accruals. A cabinet day whose accruals are not loaded
// (core.finance_day) has unknown buyouts, never 0: every sum, count and ratio over them is null
// in the summary, the series, the product list and the card. WB buyouts come from another report.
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
  const r = await get(api, `/api/v1${path}`, { key });
  expect(r.status, r.text).toBe(200);
  return schema.parse(r.body);
}

const WB = 1;
const OZON = 2;
/** The accruals of the cabinet are loaded for these days only; the marts are left as they are. */
async function loadedOnly(account: number, from: string, to: string): Promise<void> {
  await db.admin`delete from core.finance_day where account_id = ${account} and not (day between ${from}::date and ${to}::date)`;
}

const none = { abs: null, pct: null };
/** Everything that rests on the buyouts. */
const UNKNOWN = { buyouts_qty: null, buyouts_sum: null, buyouts_unpriced_qty: null, buyouts_unpriced_share: null, buyout_rate: null, cogs: null, margin: null, margin_pct: null };

/** NOW is 2026-11-27 12:00 MSK: week = 11-20..11-26, the previous one 11-13..11-19. An Ozon day: 3 orders, 2 buyouts, 1000 ₽. */
describe.skipIf(inject('pg').skip)('Ozon buyouts of days without accruals', () => {
  it('a half covered period: null everywhere, the total of two cabinets too, WB keeps its number', async () => {
    await loadedOnly(OZON, '2026-11-23', '2026-11-26');
    const s = await body('/summary?period=week', SummaryResponse);
    const ozon = s.data.by_marketplace.find((m) => m.marketplace === 'ozon');
    const wb = s.data.by_marketplace.find((m) => m.marketplace === 'wb');
    for (const b of [s.data, ozon]) {
      expect(b).toMatchObject({ buyouts_incomplete: true, totals: { ...UNKNOWN, drr_buyouts: null } });
      expect(b?.change).toMatchObject({ buyouts_sum: none, buyouts_qty: none, buyout_rate: none, drr_buyouts: none });
    }
    // Orders do not rest on the accruals.
    expect(ozon?.totals).toMatchObject({ orders_qty: 21, orders_sum: 10_500 });
    expect(wb).toMatchObject({ buyouts_incomplete: false, totals: { buyouts_qty: 14, buyouts_sum: 5600 } });
    expect(s.data.accruals_loaded).toEqual({ from: '2026-11-23', to: '2026-11-26' });
    expect((await body('/summary?period=week&marketplace=ozon', SummaryResponse)).data).toMatchObject({ buyouts_incomplete: true, totals: UNKNOWN });
    expect((await body('/summary?period=week&marketplace=wb', SummaryResponse)).data).toMatchObject({ buyouts_incomplete: false, accruals_loaded: null });

    const list = await body('/products?period=week&limit=200', ProductsResponse);
    expect(list.data.items.find((p) => p.id === 3)).toMatchObject({ buyouts_incomplete: true, metrics: { ...UNKNOWN, orders_qty: 21 }, change: { buyouts_sum: none } });
    expect(list.data.items.find((p) => p.id === 1)).toMatchObject({ buyouts_incomplete: false, metrics: { buyouts_qty: 7, buyouts_sum: 3500, buyout_rate: 0.5 } });
    expect(list.data.accruals_loaded).toEqual({ from: '2026-11-23', to: '2026-11-26' });

    const card = await body('/products/3?period=week', ProductCardResponse);
    expect(card.data).toMatchObject({
      buyouts_incomplete: true,
      accruals_loaded: { from: '2026-11-23', to: '2026-11-26' },
      metrics: UNKNOWN,
      funnel: { orders_qty: 21, buyouts_qty: null, buyout_rate: null },
    });
  });

  it('the series: no value on a day without accruals, 0 on a loaded day without a sale', async () => {
    await loadedOnly(OZON, '2026-11-23', '2026-11-26');
    // 11-24 is loaded and nothing was sold; 11-21 is not loaded and has no row of the product at all.
    await db.admin.unsafe(`
      update mart.product_day set buyouts_qty = 0, buyouts_sum = 0 where product_id = 3 and day = '2026-11-24';
      update mart.account_day set buyouts_qty = 0, buyouts_sum = 0 where account_id = 2 and day = '2026-11-24';
      delete from mart.product_day where product_id = 3 and day = '2026-11-21';`);
    for (const path of ['/daily?marketplace=ozon', '/products/3/daily?marketplace=all']) {
      const d = await body(`${path}&period=week&compare=false&metrics=buyouts_sum,buyouts_qty,buyout_rate,drr_buyouts`, DailyResponse);
      expect(d.data.series.map((p) => p.values.buyouts_sum), path).toEqual([null, null, null, 1000, 0, 1000, 1000]);
      expect(d.data.series.map((p) => p.values.buyouts_qty), path).toEqual([null, null, null, 2, 0, 2, 2]);
      expect(d.data.series[0], path).toMatchObject({ values: { buyout_rate: null, drr_buyouts: null }, buyouts_incomplete: true, buyouts_unpriced_qty: null });
      expect(d.data.series[4], path).toMatchObject({ values: { buyout_rate: 0 }, buyouts_incomplete: false, buyouts_unpriced_qty: 0 });
    }
    // Both cabinets together: unknown with either one of them.
    const all = await body('/daily?period=week&compare=false&metrics=buyouts_sum,orders_qty', DailyResponse);
    expect(all.data.series[0]?.values).toEqual({ buyouts_sum: null, orders_qty: 6 });
    expect(all.data.series[3]?.values).toEqual({ buyouts_sum: 1800, orders_qty: 6 });
    const wb = await body('/daily?period=week&compare=false&marketplace=wb&metrics=buyouts_sum', DailyResponse);
    expect(wb.data.series.map((p) => p.values.buyouts_sum)).toEqual(Array(7).fill(800));
  });

  it('a fully covered period keeps its numbers; only its comparison is unknown', async () => {
    await loadedOnly(OZON, '2026-11-20', '2026-11-26');
    const s = await body('/summary?period=week&marketplace=ozon', SummaryResponse);
    expect(s.data).toMatchObject({
      buyouts_incomplete: false,
      totals: { buyouts_qty: 14, buyouts_sum: 7000, buyout_rate: 0.6667, cogs: 2800 },
      previous: { buyouts_qty: null, buyouts_sum: null, orders_qty: 21 },
      change: { buyouts_sum: none, buyouts_qty: none },
    });
    const card = await body('/products/3?period=week', ProductCardResponse);
    expect(card.data).toMatchObject({ buyouts_incomplete: false, metrics: { buyouts_sum: 7000 }, previous: { buyouts_sum: null }, change: { buyouts_sum: none } });
  });

  it('no accruals at all: unknown, and no day to name', async () => {
    await db.admin`delete from core.finance_day where account_id = ${OZON}`;
    const s = await body('/summary?period=week&marketplace=ozon', SummaryResponse);
    expect(s.data).toMatchObject({ buyouts_incomplete: true, accruals_loaded: null, totals: UNKNOWN });
    // A product without a single row is unknown too, not 0.
    await db.admin`delete from mart.product_day where product_id = 3`;
    const card = await body('/products/3?period=week', ProductCardResponse);
    expect(card.data).toMatchObject({ buyouts_incomplete: true, metrics: { ...UNKNOWN, orders_qty: 0 } });
  });

  it('the current day never has accruals: the periods up to yesterday stay whole, as the payout does', async () => {
    await loadedOnly(OZON, '2026-11-13', '2026-11-26');
    for (const period of ['day', 'week']) {
      const s = await body(`/summary?period=${period}&marketplace=ozon`, SummaryResponse);
      expect(s.data.buyouts_incomplete, period).toBe(false);
      expect(s.data.totals.buyouts_sum, period).not.toBeNull();
      expect(s.data.totals.payout, period).not.toBeNull();
    }
    for (const q of ['period=today', 'period=custom&from=2026-11-21&to=2026-11-27']) {
      const s = await body(`/summary?${q}&marketplace=ozon`, SummaryResponse);
      expect(s.data, q).toMatchObject({ buyouts_incomplete: true, totals: { buyouts_sum: null, payout: null } });
    }
  });

  it('WB: a missing financial report does not touch its buyouts', async () => {
    const before = await body('/summary?period=week&marketplace=wb', SummaryResponse);
    await db.admin`delete from core.finance_day where account_id = ${WB}`;
    const s = await body('/summary?period=week&marketplace=wb', SummaryResponse);
    for (const k of ['buyouts_qty', 'buyouts_sum', 'buyouts_unpriced_qty', 'buyout_rate', 'drr_buyouts', 'cogs'] as const) {
      expect(s.data.totals[k], k).toBe(before.data.totals[k]);
    }
    expect(s.data).toMatchObject({ buyouts_incomplete: false, totals: { buyouts_sum: 5600, payout: null } });
    const card = await body('/products/1?period=week', ProductCardResponse);
    expect(card.data).toMatchObject({ buyouts_incomplete: false, accruals_loaded: null, metrics: { buyouts_sum: 3500, cogs: 1400, payout: null } });
  });

  it('sorting puts unknown buyouts last both ways, before LIMIT', async () => {
    await loadedOnly(OZON, '2026-11-23', '2026-11-26');
    for (const sort of ['buyouts_sum', 'buyouts_qty', 'buyout_rate', 'buyouts_unpriced_qty', 'cogs'] as const) {
      for (const order of ['asc', 'desc']) {
        const first = await body(`/products?period=week&sort=${sort}&order=${order}&limit=1`, ProductsResponse);
        expect(first.data.items[0]?.id, `${sort} ${order}`).not.toBe(3);
        const all = await body(`/products?period=week&sort=${sort}&order=${order}&limit=200`, ProductsResponse);
        // Product 2 has no cost price: its cogs is unknown as well.
        expect(all.data.items.slice(sort === 'cogs' ? -2 : -1).map((p) => p.id), `${sort} ${order}`).toContain(3);
      }
    }
  });

  it('the named days are the last run without a gap', async () => {
    await loadedOnly(OZON, '2026-11-13', '2026-11-26');
    await db.admin`delete from core.finance_day where account_id = ${OZON} and day = '2026-11-22'`;
    const s = await body('/summary?period=week', SummaryResponse);
    expect(s.data).toMatchObject({ buyouts_incomplete: true, accruals_loaded: { from: '2026-11-23', to: '2026-11-26' } });
  });
});
