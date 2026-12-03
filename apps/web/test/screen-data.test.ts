// The loaders of the screens (lib/data.ts) with the short cache, on a real pool of ONE connection.
// The lists and the ads overview hold a connection for their snapshot (lib/chunks.ts,
// getAdsOverview): a loader that asks the pool for a second one meanwhile never ends once the
// pool is busy.
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';

import type { Sql } from '@mpdash/queries';

import { closeDb, seed, type TestDb, testDb } from './helpers.ts';

const h = vi.hoisted(() => ({ sql: null as unknown, viewers: 0, allowed: true }));
vi.mock('../src/lib/db.ts', () => ({ db: () => h.sql }));
vi.mock('../src/lib/session.ts', () => ({
  requireAllowed: async () => {
    h.viewers += 1;
    if (!h.allowed) throw new Error('not allowed');
    return { kind: 'allowed', email: 'owner@test.invalid' };
  },
}));

const data = await import('../src/lib/data.ts');

const state = { period: 'week' as const, compare: true, marketplace: 'all' as const };
let db: TestDb;
let one: Sql | null = null;
let queries = 0;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  const pg = inject('pg');
  one = postgres({
    host: pg.host,
    port: pg.port,
    database: 'postgres',
    username: 'mpdash_app',
    password: pg.appPassword,
    max: 1,
    debug: () => {
      queries += 1;
    },
  });
  h.sql = one;
});
afterAll(async () => {
  await one?.end({ timeout: 1 });
  if (db) await closeDb(db);
});
beforeEach(() => {
  data.invalidateScreenData();
  h.allowed = true;
  h.viewers = 0;
  queries = 0;
});

const LOADERS: [string, () => Promise<unknown>][] = [
  ['products', () => data.loadProducts(state, {}, 100)],
  ['campaigns', () => data.loadCampaigns(state, {}, 100)],
  ['ads overview', () => data.loadAdsOverview(state)],
  ['stocks', () => data.loadStocks({ marketplace: 'all' }, 100)],
  ['summary days', () => data.loadSummaryDays()],
  ['daily', () => data.loadDaily(state, ['orders_sum'])],
];

describe('loaders of the screens', () => {
  it.each(LOADERS)('%s: ends on a pool of one connection', { timeout: 10_000 }, async (_name, load) => {
    if (db.skip) return;
    await expect(load()).resolves.toBeTruthy();
  });

  it.each(LOADERS)('%s: asked again within the TTL – no query, but the viewer is checked', { timeout: 10_000 }, async (_name, load) => {
    if (db.skip) return;
    const first = await load();
    const asked = queries;
    expect(asked).toBeGreaterThan(0);
    const checked = h.viewers;
    expect(await load()).toBe(first);
    expect(queries).toBe(asked);
    expect(h.viewers).toBeGreaterThan(checked);
    h.allowed = false;
    await expect(load()).rejects.toThrow('not allowed');
  });

  it('the number of shown rows is part of the question', { timeout: 10_000 }, async () => {
    if (db.skip) return;
    const a = await data.loadProducts(state, {}, 100);
    const b = await data.loadProducts(state, {}, 200);
    expect([a.data.page.limit, b.data.page.limit]).toEqual([100, 200]);
  });

  // A screen cached just before the shared freshness entry expires must not keep the old
  // data_fresh_at for its own TTL after a sync: the stamp is read again when the screen is served.
  it('data_fresh_at of a cached screen follows the sync, not the moment the screen was cached', { timeout: 10_000 }, async () => {
    if (db.skip) return;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-27T10:00:00Z'));
      const first = await data.loadDaily(state, ['orders_sum']);
      expect(first.data_fresh_at).toBe('2026-11-27T08:01:00.000Z');
      // Cached 29 s in: the shared freshness entry (30 s) is about to expire.
      vi.advanceTimersByTime(29_000);
      const late = await data.loadDaily(state, ['orders_qty']);
      expect(late.data_fresh_at).toBe('2026-11-27T08:01:00.000Z');
      await db.admin.unsafe(`
        insert into ops.sync_run (source, job, mode, started_at, finished_at, status)
        values ('wb', 'wb.orders', 'hourly', '2026-11-27T09:00:00Z', '2026-11-27T09:01:00Z', 'ok'),
               ('mart', 'mart.recompute', 'hourly', '2026-11-27T09:02:00Z', '2026-11-27T09:03:00Z', 'ok')`);
      // 2 s later the freshness entry is gone, the screen is still inside its own 30 s.
      vi.advanceTimersByTime(2_000);
      const again = await data.loadDaily(state, ['orders_qty']);
      expect(again.data_fresh_at).toBe('2026-11-27T09:01:00.000Z');
    } finally {
      vi.useRealTimers();
      await db.admin.unsafe(`delete from ops.sync_run where finished_at >= '2026-11-27T09:00:00Z'`);
    }
  });

  it('invalidateScreenData() makes the next answer fresh', { timeout: 10_000 }, async () => {
    if (db.skip) return;
    const first = await data.loadDaily(state, ['orders_sum']);
    data.invalidateScreenData();
    expect(await data.loadDaily(state, ['orders_sum'])).not.toBe(first);
  });
});
