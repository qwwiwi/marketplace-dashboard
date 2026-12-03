// Ozon data from a collector: the ad spend of a day is known when a finished ad report covers that
// day, whatever was loaded first and also after the worker asks Ozon itself again. Otherwise it is
// null: the 0 of the marts would read as «nothing was spent».
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { AdsOverviewResponse, CampaignsResponse, DailyResponse, ProductCardResponse, ProductsResponse, SummaryResponse } from '@mpdash/queries';

import { closeDb, get, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

const clean = async (): Promise<void> => {
  await db.admin`truncate ops.ingest_unit`;
  await db.admin`delete from ops.sync_cursor where source = 'ozon' and job = 'ingest'`;
};
beforeAll(() => {
  db = testDb();
});
beforeEach(async () => {
  if (db.skip) return;
  api = testApi(db);
  await seed(db.admin);
  await clean();
  key = (await seedKeys(db)).valid;
});
afterAll(async () => {
  if (!db) return;
  if (!db.skip) await clean();
  await closeDb(db);
});

async function body<T>(path: string, schema: { parse: (v: unknown) => T }): Promise<T> {
  const r = await get(api, `/api/v1${path}`, { key });
  expect(r.status, r.text).toBe(200);
  return schema.parse(r.body);
}
/** A set of the collector was applied. */
const collected = (): Promise<unknown> =>
  db.admin`
    insert into ops.ingest_unit (unit_key, job, mode, fetched_at, keys, status, first_seen_at)
    values ('u1', 'ozon.postings_fbo', 'normal', '2026-11-25T08:00:00Z', '{}', 'applied', '2026-11-25T08:01:00Z')`;
/** An ad report about the Moscow days from..to, loaded at `at`. */
const report = (from: string, to: string, at: string, status = 'ok'): Promise<unknown> =>
  db.admin`
    insert into ops.sync_run (source, job, mode, started_at, finished_at, status, window_from, window_to)
    values ('ozon_perf', 'ozon_perf.ads', 'nightly', ${at}, ${at}, ${status}, ${`${from}T00:00:00+03:00`}, ${`${to}T00:00:00+03:00`}::timestamptz + interval '1 day')`;
const spend = async (): Promise<(number | null | undefined)[]> =>
  (await body('/daily?period=week&marketplace=ozon&metrics=ad_spend', DailyResponse)).data.series.map((p) => p.values.ad_spend);

describe.skipIf(inject('pg').skip)('days without an ad report', () => {
  // The week is 2026-11-20 … 2026-11-26, its spend 150 a day.
  it('a report counts for the days it is about, not for the day it was loaded', async () => {
    await collected();
    await report('2026-11-01', '2026-11-01', '2026-12-01T09:00:00Z');
    expect(await spend()).toEqual([null, null, null, null, null, null, null]);
    await report('2026-11-21', '2026-11-22', '2026-12-01T10:00:00Z');
    await report('2026-11-23', '2026-11-23', '2026-11-23T10:00:00Z');
    // Not finished: nobody knows how much of it was loaded.
    await report('2026-11-20', '2026-11-26', '2026-12-01T11:00:00Z', 'partial');
    expect(await spend()).toEqual([null, 150, 150, 150, null, null, null]);
  });

  it('the order of events changes nothing: the report first, then the collector', async () => {
    await report('2026-11-21', '2026-11-22', '2026-11-22T10:00:00Z');
    await collected();
    expect(await spend()).toEqual([null, 150, 150, null, null, null, null]);
  });

  it('the worker asks Ozon itself again: the days of the collector stay unknown until a report covers them', async () => {
    await report('2026-11-01', '2026-11-22', '2026-11-22T10:00:00Z');
    await collected();
    await report('2026-11-25', '2026-11-26', '2026-11-26T10:00:00Z');
    expect(await spend()).toEqual([150, 150, 150, null, null, 150, 150]);
    // The last day is known and the week is not: a part of the spend is not the spend.
    const none = { ad_spend: null, drr: null, margin: null, margin_pct: null };
    expect((await body('/summary?period=week&marketplace=ozon', SummaryResponse)).data).toMatchObject({ totals: none, previous: { ad_spend: 1050 } });
    const list = await body('/products?period=week&limit=200', ProductsResponse);
    expect(list.data.items.find((p) => p.id === 3)).toMatchObject({ metrics: none, previous: { ad_spend: 1050 } });
    expect((await body('/products/3?period=week', ProductCardResponse)).data).toMatchObject({ metrics: none, previous: { ad_spend: 1050 } });
    expect((await body('/ads/campaigns?period=week&marketplace=ozon', CampaignsResponse)).data.totals).toMatchObject({ ad_spend: null, ad_spend_unallocated: null, drr: null });
    const o = await body('/ads/overview?period=week', AdsOverviewResponse);
    expect(o.data.ozon).toMatchObject({ metrics: { spend: null }, previous: { spend: 1050 } });
    expect(o.data.products.unallocated_spend).toBeNull();
    await report('2026-11-23', '2026-11-24', '2026-11-27T10:00:00Z');
    expect((await body('/summary?period=week&marketplace=ozon', SummaryResponse)).data.totals.ad_spend).toBe(1050);
  });

  it('a collector that has sent nothing yet: its days are unknown from the first look on', async () => {
    await report('2026-11-01', '2026-11-22', '2026-11-22T10:00:00Z');
    await db.admin`insert into ops.sync_cursor (source, job, account_id, cursor) values ('ozon', 'ingest', 0, '{}')`;
    expect(await spend()).toEqual([150, 150, 150, null, null, null, null]);
  });
});
