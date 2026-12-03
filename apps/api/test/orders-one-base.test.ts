// Orders of WB and Ozon have one base, the limit price; the
// buyer price belongs only to buyouts. REST gives no second orders base («Обычные»): no
// orders_sum_buyer / drr_buyer in /summary, /daily or the metric dictionary.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { SummaryResponse } from '@mpdash/queries';

import { closeDb, get, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  key = (await seedKeys(db)).valid;
});
beforeEach(() => {
  if (db.skip) return;
  api = testApi(db);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

const GONE = ['orders_sum_buyer', 'drr_buyer'];

describe.skipIf(inject('pg').skip)('orders: one base, the limit price', () => {
  it('/summary of a closed week and of today: orders and ДРР at the limit price, no buyer-price orders base', async () => {
    for (const q of ['', '?period=today']) {
      const r = await get(api, `/api/v1/summary${q}`, { key });
      expect(r.status, r.text).toBe(200);
      const b = SummaryResponse.parse(r.body);
      for (const x of [b.data, ...b.data.by_marketplace]) {
        for (const t of [x.totals, x.previous, x.change]) {
          if (!t) continue;
          for (const k of GONE) expect(Object.keys(t), `${q} ${k}`).not.toContain(k);
        }
      }
      // The raw body too: the schema would strip an unknown key.
      expect(r.text).not.toMatch(/orders_sum_buyer|drr_buyer/);
    }
    const week = SummaryResponse.parse((await get(api, '/api/v1/summary', { key })).body);
    expect(week.data.totals).toMatchObject({ orders_sum: 19600, drr: 0.0929, buyouts_sum: 12600 });
  });

  it('/daily refuses the removed metrics', async () => {
    for (const m of GONE) {
      const r = await get(api, `/api/v1/daily?metrics=orders_sum,${m}`, { key });
      expect(r.status, `${m}: ${r.text}`).toBe(400);
    }
  });

  it('/metrics: orders at the limit price, buyouts at the buyer price, no second orders base', async () => {
    const r = await get(api, '/api/v1/metrics', { key });
    expect(r.status, r.text).toBe(200);
    const all = (r.body as { data: { name: string; title: string; formula: string }[] }).data;
    const names = all.map((m) => m.name);
    for (const k of GONE) expect(names).not.toContain(k);
    const def = (n: string) => all.find((m) => m.name === n);
    expect(def('orders_sum')?.title).toBe('Заказы по предельной цене, ₽');
    expect(def('orders_sum')?.formula).toContain('The only base of orders');
    expect(def('drr')?.formula).toContain('orders_sum');
    expect(def('buyouts_sum')?.title).toBe('Выкупы, ₽');
    expect(def('buyouts_sum')?.formula).toContain('buyer price');
    expect(def('buyouts_sum')?.formula).toContain('finishedPrice');
    for (const m of all) expect(`${m.title} ${m.formula}`, m.name).not.toMatch(/Обычные|orders_sum_buyer/);
  });
});
