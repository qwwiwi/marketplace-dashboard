// Orders whose article is in no product list: one field in REST /products and MCP list_products, the
// same in both, and the rows of the list plus this field are the summary of the same period.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { get, testApi } from '../../api/test/helpers.ts';
import { callTool, closeDb, ownerClaims, seed, seedKeys, type Signer, signer, type TestDb, testDb, testMcp } from './helpers.ts';

interface Orders { orders_qty: number; orders_sum: number | null }
interface List { items: { metrics: Orders }[]; page: { total: number }; unlinked: Orders & { orders_unpriced_qty: number } }

let db: TestDb;
let s: Signer;
let token = '';
let key = '';
let app: ReturnType<typeof testMcp>['app'];

beforeAll(async () => {
  db = testDb();
  s = await signer();
  if (db.skip) return;
  await seed(db.admin);
  key = (await seedKeys(db)).valid;
  token = await s.sign(ownerClaims(), { expSec: 3600 });
  app = testMcp(db, s).app;
});
afterAll(async () => {
  if (db) await closeDb(db);
});

const rest = async <T>(path: string): Promise<T> => {
  const r = await get(testApi(db), `/api/v1${path}`, { key });
  expect(r.status, r.text).toBe(200);
  return (r.body as { data: T }).data;
};
const list = (q: string): Promise<List> => rest<List>(`/products?period=week${q}`);
const mcp = async (args: object): Promise<{ data: List; text: string }> => {
  const r = await callTool(app, token, 'list_products', { period: 'week', ...args });
  expect(r.isError).toBeUndefined();
  return { data: (r.structuredContent as { data: List }).data, text: r.content[0]?.text ?? '' };
};
/** Units and roubles of every page of the list and of the unlinked line. */
async function listed(q: string): Promise<Orders> {
  const first = await list(`${q}&limit=1`);
  let [qty, sum] = [first.unlinked.orders_qty, first.unlinked.orders_sum ?? 0];
  for (let offset = 0; offset < first.page.total; offset++) {
    for (const i of (await list(`${q}&limit=1&offset=${offset}`)).items) {
      qty += i.metrics.orders_qty;
      sum += i.metrics.orders_sum ?? 0;
    }
  }
  return { orders_qty: qty, orders_sum: sum };
}
const summary = async (q: string): Promise<Orders> => {
  const { orders_qty, orders_sum } = (await rest<{ totals: Orders }>(`/summary?period=week${q}`)).totals;
  return { orders_qty, orders_sum };
};
const NONE = { orders_qty: 0, orders_sum: 0, orders_unpriced_qty: 0 };

describe.skipIf(inject('pg').skip)('orders of no product', () => {
  it('none: zeros, and nothing about them in the text', async () => {
    expect((await list('')).unlinked).toEqual(NONE);
    const r = await mcp({});
    expect(r.data.unlinked).toEqual(NONE);
    expect(r.text).not.toContain('unlinked');
    expect(await listed('&marketplace=ozon')).toEqual(await summary('&marketplace=ozon'));
  });

  it('some: REST and MCP say the same, the list plus the line is the summary', async () => {
    await db.admin`update mart.account_day set orders_qty = orders_qty + 3, orders_sum = orders_sum + 15134 where account_id = 2 and day = '2026-11-24'`;
    await db.admin`update mart.total_day set orders_qty = orders_qty + 3, orders_sum = orders_sum + 15134 where day = '2026-11-24'`;
    const want = { orders_qty: 3, orders_sum: 15134, orders_unpriced_qty: 0 };
    // Neither the page nor the search changes it; WB has none.
    for (const q of ['', '&marketplace=ozon', '&limit=1&offset=1', '&q=zzz']) expect((await list(q)).unlinked, q).toEqual(want);
    expect((await list('&marketplace=wb')).unlinked).toEqual(NONE);
    expect((await rest<List>('/products?period=day')).unlinked).toEqual(NONE);
    for (const q of ['', '&marketplace=ozon', '&marketplace=wb']) expect(await listed(q), q).toEqual(await summary(q));
    const r = await mcp({});
    expect(r.data).toEqual(await list(''));
    expect(r.text).toContain('3 more Ozon orders (15,134 RUB) belong to no product of the list (unlinked): the article is not in the product list of Ozon or belongs to two products');
  });

  it('a unit without a price: the known part and the counter; no price at all: null, not 0', async () => {
    await db.admin`update mart.account_day set orders_unpriced_qty = orders_unpriced_qty + 1 where account_id = 2 and day = '2026-11-24'`;
    expect((await list('')).unlinked).toEqual({ orders_qty: 3, orders_sum: 15134, orders_unpriced_qty: 1 });
    await db.admin`update mart.account_day set orders_unpriced_qty = orders_unpriced_qty + 2, orders_sum = orders_sum - 15134 where account_id = 2 and day = '2026-11-24'`;
    expect((await list('')).unlinked).toEqual({ orders_qty: 3, orders_sum: null, orders_unpriced_qty: 3 });
  });
});
