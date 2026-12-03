// Page speed: independent queries of one screen must run at the same time, the
// freshness query is shared, and the indexes of migration 0029 exist. A screen that awaits its
// queries one after another pays the sum of their latencies on the real (remote) database.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import {
  CampaignInput,
  CampaignPath,
  connect,
  dataFreshAt,
  type Db,
  getCampaign,
  getDaily,
  getProduct,
  getStocks,
  getSummary,
  getSyncStatus,
  QueryError,
  listCampaigns,
  listItems,
  ProductCardInput,
  StocksInput,
  SummaryInput,
  DailyInput,
  CampaignsInput,
} from '@mpdash/queries';

import { closeDb, NOW, seed, type TestDb, testDb } from './helpers.ts';

let db: TestDb;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

interface Probe {
  db: Db;
  max: () => number;
  count: () => number;
}

/**
 * Wraps a Db so that every query counts as «in flight» from the moment it is awaited until it
 * settles. The highest number of queries in flight at once shows whether a function awaits its
 * independent queries one by one (max = 1) or together (max > 1).
 */
function probe(inner: Db): Probe {
  let inflight = 0;
  let max = 0;
  let count = 0;
  // Still a postgres.js query for everybody else: a fragment inside another query is recognised
  // by its class and is never awaited, so it is not counted.
  const track = <T extends object>(q: T): T =>
    new Proxy(q, {
      get(target, prop) {
        if (prop !== 'then') return Reflect.get(target, prop, target);
        return (onOk?: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) => {
          inflight += 1;
          count += 1;
          max = Math.max(max, inflight);
          return Promise.resolve(target as PromiseLike<unknown>)
            .finally(() => {
              inflight -= 1;
            })
            .then(onOk, onErr);
        };
      },
    });
  const wrapped = new Proxy(inner, {
    apply(target, thisArg, args: unknown[]) {
      return track(Reflect.apply(target, thisArg, args) as object);
    },
    get(target, prop, receiver) {
      if (prop === 'unsafe') {
        return (...args: unknown[]) => track((target.unsafe as (...a: unknown[]) => object)(...args));
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { db: wrapped, max: () => max, count: () => count };
}

const ctx = { now: NOW };
const period = { period: 'week' as const, compare: true, marketplace: 'all' as const };

describe('queries of one screen run together', () => {
  it('product card: stocks, campaigns, finance, reviews and both periods in parallel', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    const r = await getProduct(p.db, 1, ProductCardInput.parse(period), ctx);
    expect(r.data.product.id).toBe(1);
    expect(p.max()).toBeGreaterThanOrEqual(4);
  });

  it('stocks: page and totals in parallel', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    const r = await getStocks(p.db, StocksInput.parse({}), ctx);
    expect(r.data.items.length).toBeGreaterThan(0);
    expect(p.max()).toBeGreaterThanOrEqual(2);
  });

  it('summary with the marketplace split: blocks in parallel', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    const r = await getSummary(p.db, SummaryInput.parse(period), ctx);
    expect(r.data.by_marketplace.length).toBe(2);
    expect(p.max()).toBeGreaterThanOrEqual(3);
  });

  it('summary of today: live orders of both sides next to the mart read', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    await getSummary(p.db, SummaryInput.parse({ ...period, period: 'today', marketplace: 'wb' }), ctx);
    expect(p.max()).toBeGreaterThanOrEqual(3);
  });

  it('daily series: current and previous period in parallel', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    await getDaily(p.db, DailyInput.parse({ ...period, metrics: 'orders_sum,ad_spend' }), ctx);
    expect(p.max()).toBeGreaterThanOrEqual(2);
  });

  it('campaign card: totals, days, products in parallel', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    const r = await getCampaign(
      p.db,
      CampaignPath.parse({ marketplace: 'wb', campaign_id: 'c1' }),
      CampaignInput.parse(period),
      ctx,
    );
    expect(r.data.campaign.campaign_id).toBe('c1');
    expect(p.max()).toBeGreaterThanOrEqual(3);
  });

  it('campaign list: page and totals in parallel', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    await listCampaigns(p.db, CampaignsInput.parse(period), ctx);
    expect(p.max()).toBeGreaterThanOrEqual(2);
  });

  it('sync status: runs and keys in parallel', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    await getSyncStatus(p.db, {}, ctx);
    expect(p.max()).toBeGreaterThanOrEqual(2);
  });

  it('item list: three reads in parallel', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    await listItems(p.db);
    expect(p.max()).toBeGreaterThanOrEqual(3);
  });
});

describe('freshness', () => {
  it('a shared freshAt of the context replaces the per-response query', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    const calls: string[] = [];
    const r = await getSyncStatus(
      p.db,
      {},
      {
        now: NOW,
        freshAt: async () => {
          calls.push('x');
          return '2026-11-27T08:00:00.000Z';
        },
      },
    );
    expect(r.data_fresh_at).toBe('2026-11-27T08:00:00.000Z');
    expect(calls).toHaveLength(1);
  });
});

describe('migration 0029: indexes for the screens', () => {
  const INDEXES = ['ad_stat_daily_direct_date_idx', 'order_line_live_idx', 'sync_run_ok_idx'];

  it('has the indexes of the sync status, ad stats and live orders, all valid', async () => {
    if (db.skip) return;
    const rows = await db.admin<{ name: string; valid: boolean }[]>`
      select c.relname as name, i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid
      where c.relname in ${db.admin(INDEXES)} order by c.relname`;
    expect(rows.map((r) => ({ ...r }))).toEqual(INDEXES.map((name) => ({ name, valid: true })));
  });

  // The definitions must fit the queries as they are now (a partial or covering index that a
  // query has outgrown only slows the writes): history of a size where a scan costs, the real
  // functions, and Postgres's own counters of index use.
  it('the planner uses each of them for the query it was made for', async () => {
    if (db.skip) return;
    await db.admin.unsafe(`
      insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_seller, status)
      select 1, 'wb', 'perf' || n, case when n % 10 > 0 then 1 end, timestamptz '2026-11-27 09:00Z' - n * interval '10 minutes', 1, 100, 'ordered'
      from generate_series(1, 60000) n;
      insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, conversion_type, spend)
      select 1, 'perf' || c, date '2026-11-26' - d, '', t, 1
      from generate_series(1, 40) c, generate_series(0, 700) d, unnest(array['direct', 'associated']) t;
      insert into ops.sync_run (source, job, mode, started_at, finished_at, status)
      select 'wb', 'wb.orders', 'hourly', timestamptz '2026-11-27 08:00Z' - n * interval '1 hour',
             timestamptz '2026-11-27 08:01Z' - n * interval '1 hour', case when n % 4 = 0 then 'ok' else 'skipped' end
      from generate_series(1, 40000) n;`);
    for (const t of ['core.order_line', 'core.ad_stat_daily', 'ops.sync_run']) await db.admin.unsafe(`vacuum analyze ${t}`);
    const scans = async (): Promise<Map<string, number>> => {
      const rows = await db.admin<{ name: string; n: string }[]>`
        select indexrelname as name, idx_scan as n from pg_stat_user_indexes where indexrelname in ${db.admin(INDEXES)}`;
      return new Map(rows.map((r) => [r.name, Number(r.n)]));
    };
    // A backend reports its counters when its session ends at the latest: one pool per question.
    const used = async (run: (sql: Db) => Promise<unknown>): Promise<string[]> => {
      const before = await scans();
      const pg = inject('pg');
      const sql = connect({ host: pg.host, port: pg.port, database: 'postgres', user: 'mpdash_app', password: pg.appPassword, max: 1 });
      await run(sql);
      await sql.end();
      let after = await scans();
      for (let i = 0; i < 30 && INDEXES.every((x) => after.get(x) === before.get(x)); i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        after = await scans();
      }
      return INDEXES.filter((i) => (after.get(i) ?? 0) > (before.get(i) ?? 0));
    };
    const noFresh = { now: NOW, freshAt: async () => null };
    const today = SummaryInput.parse({ ...period, period: 'today' });
    expect(await used((sql) => getSummary(sql, today, noFresh))).toContain('order_line_live_idx');
    expect(await used((sql) => listCampaigns(sql, CampaignsInput.parse(period), noFresh))).toContain('ad_stat_daily_direct_date_idx');
    expect(await used((sql) => dataFreshAt(sql))).toContain('sync_run_ok_idx');
  });
});

describe('daily series: the product check comes first', () => {
  // A Db whose mart reads (db.unsafe) time out; the product lookup (tagged template) is real.
  function martTimeout(inner: Db): { db: Db; martCalls: () => number } {
    let martCalls = 0;
    const wrapped = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === 'unsafe') {
          return () => {
            martCalls += 1;
            return Promise.reject(new Error('canceling statement due to statement timeout'));
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return { db: wrapped, martCalls: () => martCalls };
  }

  it('a missing product is 404 even when the mart times out, and the mart is not read', async () => {
    if (db.skip) return;
    const m = martTimeout(db.app);
    const input = DailyInput.parse({ ...period, metrics: 'orders_sum', product_id: 999_999 });
    await expect(getDaily(m.db, input, ctx)).rejects.toMatchObject({ code: 'not_found' });
    expect(m.martCalls()).toBe(0);
  });

  it('a product of another marketplace than the filter is 404 as well', async () => {
    if (db.skip) return;
    const m = martTimeout(db.app);
    const input = DailyInput.parse({ ...period, marketplace: 'ozon', metrics: 'orders_sum', product_id: 1 });
    const err = await getDaily(m.db, input, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QueryError);
    expect((err as QueryError).code).toBe('not_found');
    expect(m.martCalls()).toBe(0);
  });

  it('an existing product reads both periods together after the check', async () => {
    if (db.skip) return;
    const p = probe(db.app);
    const input = DailyInput.parse({ ...period, metrics: 'orders_sum', product_id: 1 });
    const r = await getDaily(p.db, input, ctx);
    expect(r.data.series.length).toBeGreaterThan(0);
    expect(r.data.previous).not.toBeNull();
    expect(p.max()).toBeGreaterThanOrEqual(2);
  });
});
