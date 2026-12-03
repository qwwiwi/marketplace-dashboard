// Ozon data from a collector (migration 0031). Without an ad report the spend of Ozon is unknown:
// the marts hold 0 there, and no answer may show it. A refused set of data says why. An
// installation that asks Ozon itself gets the answers it always got.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { AdsOverviewResponse, CampaignsResponse, DailyResponse, ProductCardResponse, ProductsResponse, SummaryResponse, SyncStatusResponse } from '@mpdash/queries';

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
  await db.admin`truncate ops.ingest_unit`;
  key = (await seedKeys(db)).valid;
});
afterAll(async () => {
  if (!db) return;
  if (!db.skip) await db.admin`truncate ops.ingest_unit`;
  await closeDb(db);
});

async function body<T>(path: string, schema: { parse: (v: unknown) => T }): Promise<T> {
  const r = await get(api, `/api/v1${path}`, { key });
  expect(r.status, r.text).toBe(200);
  return schema.parse(r.body);
}

/** One set of postings came from a collector and was applied. */
async function collected(): Promise<void> {
  await db.admin`
    insert into ops.ingest_unit (unit_key, job, mode, fetched_at, keys, status, first_seen_at)
    values ('u1', 'ozon.postings_fbo', 'normal', '2026-11-27T08:00:00Z', '{}', 'applied', '2026-11-27T08:01:00Z')`;
}
// A finished ad report about the days up to the one it was loaded on.
const adReport = (at: string): Promise<unknown> =>
  db.admin`
    insert into ops.sync_run (source, job, mode, started_at, finished_at, status, window_from, window_to)
    values ('ozon_perf', 'ozon_perf.ads', 'nightly', ${at}, ${at}, 'ok', '2026-11-01T00:00:00+03', date_trunc('day', ${at}::timestamptz, 'Europe/Moscow') + interval '1 day')`;

const NO_ADS = { ad_spend: null, ad_orders: null, drr: null, drr_buyouts: null, margin: null, margin_pct: null };

describe.skipIf(inject('pg').skip)('Ozon data from a collector', () => {
  it('no ad report yet: the spend and what rests on it is unknown, the orders stay', async () => {
    const wb = await body('/summary?period=week&marketplace=wb', SummaryResponse);
    await collected();
    const s = await body('/summary?period=week', SummaryResponse);
    expect(s.data.totals).toMatchObject(NO_ADS);
    expect(s.data.previous).toMatchObject(NO_ADS);
    expect(s.data.change?.ad_spend).toEqual({ abs: null, pct: null });
    expect(s.data.totals.orders_qty).toBe(42);
    expect(s.data.by_marketplace.find((m) => m.marketplace === 'ozon')?.totals).toMatchObject({ ...NO_ADS, orders_qty: 21, payout: 5600 });
    // WB has its own report, and its answers do not change.
    expect((await body('/summary?period=week&marketplace=wb', SummaryResponse)).data).toEqual(wb.data);

    for (const path of ['/daily?period=week&marketplace=ozon', '/daily?period=week', '/products/3/daily?period=week']) {
      const d = await body(`${path}${path.includes('?') ? '&' : '?'}metrics=orders_qty,ad_spend,ad_orders,ad_orders_sum,drr,drr_buyouts,margin,margin_pct`, DailyResponse);
      expect(d.data.series).toHaveLength(7);
      for (const p of d.data.series) {
        expect(p.values, path).toMatchObject({ ...NO_ADS, ad_orders_sum: null });
        expect(p.values.orders_qty).toBeGreaterThan(0);
      }
    }
    const one = await body('/products/1/daily?period=week&metrics=ad_spend', DailyResponse);
    expect(one.data.series[0]?.values.ad_spend).toBe(100);

    const list = await body('/products?period=week&limit=200', ProductsResponse);
    const none = { ad_spend: null, drr: null, margin: null, margin_pct: null };
    expect(list.data.items.find((p) => p.id === 3)).toMatchObject({ metrics: { ...none, orders_qty: 21, payout: 5600 }, previous: none });
    expect(list.data.items.find((p) => p.id === 1)?.metrics.ad_spend).toBe(700);
    expect((await body('/products/3?period=week', ProductCardResponse)).data.metrics).toMatchObject(none);

    const c = await body('/ads/campaigns?period=week&marketplace=ozon', CampaignsResponse);
    expect(c.data.totals).toMatchObject({ ad_spend: null, ad_spend_unallocated: null, drr: null });
    const o = await body('/ads/overview?period=week', AdsOverviewResponse);
    expect(o.data.total.metrics).toMatchObject({ spend: null, drr: null });
    expect(o.data.ozon?.metrics).toMatchObject({ spend: null, drr: null });
    expect(o.data.wb?.metrics.spend).toBe(770);
    expect(o.data.daily[0]).toMatchObject({ total: { spend: null }, ozon: { spend: null }, wb: { spend: 110 } });
    expect(o.data.products.unallocated_spend).toBeNull();
  });

  it('a report loaded up to a day: the days after it are unknown, the days before it are not', async () => {
    await collected();
    await adReport('2026-11-24T09:00:00Z');
    const d = await body('/daily?period=week&marketplace=ozon&metrics=ad_spend', DailyResponse);
    expect(d.data.series.map((p) => p.values.ad_spend)).toEqual([150, 150, 150, 150, 150, null, null]);
    expect((await body('/summary?period=week&marketplace=ozon', SummaryResponse)).data).toMatchObject({ totals: { ad_spend: null }, previous: { ad_spend: 1050 } });
  });

  it('the worker asks Ozon itself: the figures are the same with and without a run of the ads', async () => {
    const s = await body('/summary?period=week&marketplace=ozon', SummaryResponse);
    expect(s.data.totals).toMatchObject({ ad_spend: 1050, drr: 0.1 });
    expect((await body('/ads/campaigns?period=week', CampaignsResponse)).data.totals.ad_spend).toBe(1820);
  });

  it('the status says why a set of data was refused, a usual error keeps its words', async () => {
    await db.admin`
      with r as (
        insert into ops.sync_run (source, job, mode, started_at, finished_at, status, error)
        values ('ozon', 'ozon.stocks', 'hourly', '2026-11-27T08:00:00Z', '2026-11-27T08:00:00Z', 'error', 'bad_response') returning id)
      insert into ops.ingest_unit (unit_key, job, mode, fetched_at, keys, status, reason, run_id, first_seen_at)
      select 'u2', 'ozon.stocks', 'normal', '2026-11-27T08:00:00Z', '{}', 'refused', 'incomplete', id, '2026-11-27T08:01:00Z' from r`;
    const s = await body('/sync/status', SyncStatusResponse);
    expect(s.data.jobs.find((j) => j.job === 'ozon.stocks')).toMatchObject({
      status: 'error', error_message: 'сборщик не получил от Ozon все страницы: прежние данные оставлены',
    });
    expect(s.data.jobs.find((j) => j.job === 'wb.finance')?.error_message).toBe('маркетплейс ответил ошибкой (HTTP 500)');
    // A set of an old collector that cannot be proven whole: a calm note, not a failing job.
    const failing = s.data.sources.find((x) => x.source === 'ozon')?.failing_jobs ?? 0;
    await db.admin`update ops.sync_run set status = 'partial', error = null where job = 'ozon.stocks' and started_at = '2026-11-27T08:00:00Z'`;
    await db.admin`update ops.ingest_unit set reason = 'unproven' where unit_key = 'u2'`;
    const calm = await body('/sync/status', SyncStatusResponse);
    expect(calm.data.jobs.find((j) => j.job === 'ozon.stocks')).toMatchObject({
      status: 'partial', error_code: null,
      error_message: 'старый сборщик: не видно, весь ли набор пришёл. Оставлены прежние данные; чтобы они обновлялись, обновите сборщик',
    });
    expect(calm.data.sources.find((x) => x.source === 'ozon')?.failing_jobs).toBe(failing - 1);
    // The readers get the words only.
    for (const t of ['ops.ingest_unit', 'ops.ingest_batch']) await expect(db.read.unsafe(`select 1 from ${t}`)).rejects.toThrow(/permission denied/);
  });
});
