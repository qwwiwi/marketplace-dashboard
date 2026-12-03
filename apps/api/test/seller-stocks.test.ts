// Stocks of the seller's own warehouses (FBS, migration 0032) in what the API, the MCP tools and the
// screens read: the two kinds add up, each from its own last snapshot, and a warehouse says whose it is.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { ProductCardResponse, ProductsResponse, StocksResponse } from '@mpdash/queries';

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
/** Product 3 (Ozon): 100 pcs on an Ozon warehouse on 27.11, 3 orders a day. */
const stock = (warehouse: string, day: string, available: number, own = true): Promise<unknown> =>
  db.admin`insert into core.stock_snapshot (account_id, product_id, warehouse, snapshot_date, snapshot_at, available, reserved, seller_warehouse)
           values (2, 3, ${warehouse}, ${day}, ${`${day}T06:00:00Z`}, ${available}, ${own ? 1 : null}, ${own})`;

/** The number of product 3 on every place that shows it. */
async function shown(): Promise<{ available: number | undefined; days: number | null | undefined; total: number | undefined }> {
  const s = await body('/stocks?marketplace=ozon', StocksResponse);
  const l = (await body('/products?marketplace=ozon', ProductsResponse)).data.items[0];
  const c = await body('/products/3', ProductCardResponse);
  const item = s.data.items[0];
  expect(l?.stock_available).toBe(item?.available);
  expect(l?.days_of_stock).toBe(item?.days_of_stock);
  expect(c.data.stocks.total_available).toBe(item?.available);
  expect(c.data.stocks.snapshot_date).toBe(item?.snapshot_date);
  expect(c.data.stocks.warehouses.map((w) => [w.warehouse, w.available, w.seller_warehouse])).toEqual(
    item?.warehouses.map((w) => [w.warehouse, w.available, w.seller_warehouse]),
  );
  return { available: item?.available, days: item?.days_of_stock, total: s.data.totals[0]?.available };
}

describe.skipIf(inject('pg').skip)("stocks of the seller's own warehouses", () => {
  it('both kinds add up in the list, the card and the stocks; one name may belong to both', async () => {
    expect(await shown()).toEqual({ available: 100, days: 33.3, total: 100 });
    await stock('Хоругвино', '2026-11-27', 200);
    await stock('Гараж', '2026-11-27', 15);
    expect(await shown()).toEqual({ available: 315, days: 105, total: 315 });
    const s = await body('/stocks?marketplace=ozon', StocksResponse);
    expect(s.data.items[0]?.warehouses).toEqual([
      { warehouse: 'Хоругвино', seller_warehouse: true, available: 200, in_way_to_client: null, in_way_from_client: null },
      { warehouse: 'Хоругвино', seller_warehouse: false, available: 100, in_way_to_client: 4, in_way_from_client: 2 },
      { warehouse: 'Гараж', seller_warehouse: true, available: 15, in_way_to_client: null, in_way_from_client: null },
    ]);
    expect(s.data.items[0]).toMatchObject({ in_way_to_client: 4, in_way_from_client: 2 });
  });

  it('a shop with nearly all goods at home is not «out of stock»', async () => {
    await db.admin`update core.stock_snapshot set available = 0 where product_id = 3`;
    const oos = async (): Promise<boolean | undefined> => (await body('/stocks?marketplace=ozon', StocksResponse)).data.items[0]?.out_of_stock_with_demand;
    expect(await oos()).toBe(true);
    await stock('Гараж', '2026-11-27', 90);
    expect(await oos()).toBe(false);
    expect(await shown()).toEqual({ available: 90, days: 30, total: 90 });
  });

  it('one kind loaded earlier than the other still counts, and the date says how old the figure is', async () => {
    await stock('Гараж', '2026-11-25', 999);
    await stock('Гараж', '2026-11-26', 50);
    expect((await shown()).available).toBe(150);
    const item = (await body('/stocks?marketplace=ozon', StocksResponse)).data.items[0];
    expect(item).toMatchObject({ snapshot_date: '2026-11-26', snapshot_at: '2026-11-26T06:00:00.000Z' });
    // An old zero says nothing about the age of the stock there is.
    await db.admin`update core.stock_snapshot set available = 0 where product_id = 3 and seller_warehouse`;
    expect((await body('/stocks?marketplace=ozon', StocksResponse)).data.items[0]).toMatchObject({ available: 100, snapshot_date: '2026-11-27' });
  });

  it('a product only at home', async () => {
    await db.admin`delete from core.stock_snapshot where product_id = 3`;
    expect((await body('/products/3', ProductCardResponse)).data.stocks).toEqual({ snapshot_date: null, snapshot_at: null, total_available: null, warehouses: [] });
    await stock('Гараж', '2026-11-27', 30);
    expect(await shown()).toEqual({ available: 30, days: 10, total: 30 });
  });

  it('without own warehouses: the figures of before, every warehouse is of the marketplace', async () => {
    const s = await body('/stocks', StocksResponse);
    expect(s.data.items.map((i) => [i.product_id, i.available, i.snapshot_date, i.snapshot_at])).toEqual([
      [2, 0, '2026-11-27', '2026-11-27T08:00:00.000Z'], [1, 5, '2026-11-27', '2026-11-27T08:00:00.000Z'], [3, 100, '2026-11-27', '2026-11-27T07:00:00.000Z'],
    ]);
    expect(s.data.items.flatMap((i) => i.warehouses).every((w) => w.seller_warehouse === false)).toBe(true);
  });
});
