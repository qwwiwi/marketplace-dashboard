// Long lists are read in several pages of the queries (lib/chunks.ts). A sync that writes
// between two pages must not lose a row or show it twice.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CampaignsInput, type Db, getStocks, listCampaigns, listProducts, ProductsInput, StocksInput } from '@mpdash/queries';

import { loadFirst, shownOf } from '../src/lib/chunks.ts';
import { closeDb, NOW, seed, type TestDb, testDb } from './helpers.ts';

// More than one page of the queries (200). In every list the order is that of n.
const ROWS = 300;
const at = { now: NOW };
let db: TestDb;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  await db.admin.unsafe(`
    insert into core.product (id, account_id, marketplace, external_id, title)
    select 1000 + n, 1, 'wb', (900000 + n)::text, 'p' || n from generate_series(1, ${ROWS}) n;
    insert into core.stock_snapshot (account_id, product_id, warehouse, snapshot_date, snapshot_at, available)
    select 1, 1000 + n, 'w', '2026-11-27', '2026-11-27T08:00:00Z', 10000 - n from generate_series(1, ${ROWS}) n;
    insert into core.ad_campaign (account_id, marketplace, campaign_id, name, status)
    select 1, 'wb', 'k' || (1000 + n), 'k' || n, 'active' from generate_series(1, ${ROWS}) n;
    insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, conversion_type, spend)
    select 1, 'k' || (1000 + n), '2026-11-25', '', 'direct', 10000 - n from generate_series(1, ${ROWS}) n;`);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

interface List {
  name: string;
  /** One page, as lib/data.ts asks for it: the keys of its rows. */
  page: (tx: Db, limit: number, offset: number) => Promise<{ data: { items: string[]; page: { limit: number; offset: number; total: number } } }>;
  /** What a sync does: a row of the second page moves to the top of the list. */
  move: string;
}

const LISTS: List[] = [
  {
    name: 'products',
    page: async (tx, limit, offset) => {
      const r = await listProducts(tx, ProductsInput.parse({ sort: 'stock_available', limit, offset }), at);
      return { data: { ...r.data, items: r.data.items.map((x) => String(x.id)) } };
    },
    move: 'update core.stock_snapshot set available = 20000 where product_id = 1250',
  },
  {
    name: 'stocks',
    page: async (tx, limit, offset) => {
      const r = await getStocks(tx, StocksInput.parse({ limit, offset }), at);
      return { data: { ...r.data, items: r.data.items.map((x) => String(x.product_id)) } };
    },
    move: 'update core.stock_snapshot set available = 30000 where product_id = 1260',
  },
  {
    name: 'campaigns',
    page: async (tx, limit, offset) => {
      const r = await listCampaigns(tx, CampaignsInput.parse({ limit, offset }), at);
      return { data: { ...r.data, items: r.data.items.map((x) => x.campaign_id) } };
    },
    move: `update core.ad_stat_daily set spend = 20000 where campaign_id = 'k1250'`,
  },
];

describe('long lists in parts', () => {
  it('shows whole parts and reads them with pages the queries allow', async (t) => {
    expect([shownOf({}), shownOf({ show: '101' }), shownOf({ show: '-5' }), shownOf({ show: '999999' })]).toEqual([100, 200, 100, 100]);
    if (db.skip) t.skip();
    const rows = Array.from({ length: 433 }, (_v, i) => i);
    const calls: [number, number][] = [];
    const load = (_tx: Db, limit: number, offset: number) => {
      calls.push([limit, offset]);
      return Promise.resolve({ data: { items: rows.slice(offset, offset + limit), page: { limit, offset, total: rows.length } } });
    };
    const r = await loadFirst(db.app, 500, load);
    expect(r.data.items).toEqual(rows);
    expect(r.data.page).toEqual({ limit: 500, offset: 0, total: 433 });
    expect(calls).toEqual([[200, 0], [200, 200], [33, 400]]);
    calls.length = 0;
    expect((await loadFirst(db.app, 100, load)).data.items).toHaveLength(100);
    expect(calls).toEqual([[100, 0]]);
  });

  it.each(LISTS)('$name: data that changes between two pages loses no row and repeats none', async (list) => {
    if (db.skip) return;
    const whole = () => loadFirst(db.app, ROWS + 100, list.page);
    const before = (await whole()).data.items;
    expect(before.length).toBeGreaterThanOrEqual(ROWS);
    expect(new Set(before).size).toBe(before.length);
    let moved = false;
    const during = await loadFirst(db.app, ROWS + 100, async (tx, limit, offset) => {
      if (offset > 0 && !moved) {
        moved = true;
        // Committed by another connection before the next page is read.
        await db.admin.unsafe(list.move);
      }
      return list.page(tx, limit, offset);
    });
    expect(moved).toBe(true);
    expect(during.data.items).toEqual(before);
    // The next view of the list has the new order, still every row once.
    const after = (await whole()).data.items;
    expect(after).not.toEqual(before);
    expect([...after].sort()).toEqual([...before].sort());
  });

  it('a failing page fails the list and leaves the connection usable', async () => {
    if (db.skip) return;
    const failing = loadFirst(db.app, 300, async (tx, limit, offset) => {
      if (offset > 0) await tx.unsafe('select 1 / 0');
      return LISTS[1]!.page(tx, limit, offset);
    });
    await expect(failing).rejects.toThrow(/division by zero/);
    expect((await loadFirst(db.app, 100, LISTS[1]!.page)).data.items).toHaveLength(100);
  });
});
