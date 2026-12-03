// MPDASH_OZON_SOURCE=ingest: the unchanged Ozon jobs run on batches a collector fetched on the
// seller's computer. The rows equal those of the worker's own requests; nothing is applied twice,
// nothing is applied on an incomplete or foreign answer, and the network is never used.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';

import { enqueueBackfill, runNextBackfill } from '../src/backfill.ts';
import { runJob } from '../src/runner.ts';
import { Scheduler, loadScheduleFile } from '../src/scheduler.ts';
import type { ManifestUnit } from './golden-outbox.ts';
import { NOW, OZ, ozonFixture, ozonOnFixtures, resetDb, testDb } from './helpers.ts';
import { apiPath, bigShop, hours, ingestHarness, later, tables, type IngestHarness } from './ingest-helpers.ts';

const run = promisify(execFile);
const db = testDb();
const open: IngestHarness[] = [];
const realFetch = vi.fn(async () => {
  throw new Error('the real fetch was called');
});

beforeEach(async (t) => {
  if (db.skip) t.skip();
  realFetch.mockClear();
  vi.stubGlobal('fetch', realFetch);
  await resetDb(db.admin);
});
afterEach(() => {
  for (const h of open.splice(0)) h.clean();
  expect(realFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

async function start(oz = ozonOnFixtures()): Promise<IngestHarness> {
  const h = await ingestHarness(db, oz);
  open.push(h);
  return h;
}

interface UnitRow {
  job: string;
  status: string;
  reason: string | null;
}
const units = (job?: string): Promise<UnitRow[]> =>
  db.admin<UnitRow[]>`select job, status, reason from ops.ingest_unit where ${job ?? null}::text is null or job = ${job ?? null} order by fetched_at, job, scope`.then((r) => [...r]);
interface Run {
  job: string;
  status: string;
  error: string | null;
  rows_upserted: number;
  finished_at: Date;
}
const runsOf = (job: string): Promise<Run[]> =>
  db.admin<Run[]>`select job, status, error, rows_upserted, finished_at from ops.sync_run where job = ${job} order by id`.then((r) => [...r]);
const count = async (from: string): Promise<number> => Number((await db.admin.unsafe<{ n: string }[]>(`select count(*) as n from ${from}`))[0]?.n);
/** What the last run of a job says on the status screen. */
const PRODUCTS = ['seller.product_list', 'seller.product_info'] as const;

describe('parity with the worker’s own requests', () => {
  it('the recorded answers give the same rows in core and in the marts', async () => {
    const api = await apiPath(db, ozonOnFixtures());
    const h = await start();
    await h.collector.run(NOW, { mode: 'full' });
    await h.drain();
    const got = await tables(db);
    for (const [t, rows] of Object.entries(api)) expect(got[t], t).toEqual(rows);
    expect(api['core.order_line']).toHaveLength(3);
    expect(api['core.finance_line']).toHaveLength(6);
    expect((await units()).every((u) => u.status === 'applied' && u.reason === null)).toBe(true);
  });

  it.each([[1300, 'total', 3], [1500, 'empty page', 4]] as const)('%i products, prices by 500, lists that end with: %s', async (n, ends, pages) => {
    const api = await apiPath(db, bigShop(n, ends));
    const h = await start(bigShop(n, ends));
    await h.collector.run(NOW, { mode: 'full' });
    expect(h.outbox.batches.filter((b) => b.dataset === 'seller.prices')).toHaveLength(pages);
    await h.drain();
    const got = await tables(db);
    for (const [t, rows] of Object.entries(api)) expect(got[t], t).toEqual(rows);
    expect(got['core.price_snapshot']).toHaveLength(n);
    // One warehouse of Ozon and three of the seller for every product.
    expect(got['core.stock_snapshot']).toHaveLength(4 * n);
    expect(got['core.order_line']).toHaveLength(370);
    expect(got['core.review']).toHaveLength(130);
    expect(got['core.sale_event']).toHaveLength(700 + 14 * 5);
  });
});

describe('freshness is the time of fetching', () => {
  it('a run ends when the data was fetched, not when it was applied', async () => {
    const h = await start();
    await h.collector.run(NOW);
    h.clock.now = later(hours(2));
    await h.drain();
    for (const job of ['ozon.products', 'ozon.postings_fbo', 'ozon.finance', 'ozon.stocks']) {
      for (const r of await runsOf(job)) expect([job, r.status, r.finished_at]).toEqual([job, 'ok', NOW]);
    }
    expect(await db.admin`select checked_at from ops.key_status`).toEqual([{ checked_at: NOW }]);
    expect(await db.admin`select distinct snapshot_at, snapshot_date::text as d from core.stock_snapshot`).toEqual([{ snapshot_at: NOW, d: '2026-11-27' }]);
  });

  it('a seller’s clock that runs ahead never makes the data newer than its arrival', async () => {
    const h = await start();
    const ahead = later(hours(48));
    const key = h.outbox.add({ dataset: 'seller.roles', path: '/v1/roles', request: {}, payload: ozonFixture('roles'), at: ahead, received: NOW, runId: 'x', seq: 1 });
    const unit: ManifestUnit = { dataset: 'seller.roles', mode: 'normal', fetched_at: ahead.toISOString(), complete: true, keys: [key] };
    h.outbox.add({ dataset: 'relay.heartbeat', path: 'relay', request: {}, payload: { units: [unit] }, at: ahead, received: NOW, runId: 'x', seq: 2 });
    await h.drain();
    expect((await runsOf('ozon.key_expiry')).map((r) => r.finished_at)).toEqual([NOW]);
  });
});

describe('repeated units', () => {
  it('a second pass and a restarted worker apply nothing again', async () => {
    const h = await start();
    await h.collector.run(NOW);
    await h.drain();
    const before = await count('ops.sync_run');
    await h.drain();
    h.restart();
    await h.drain();
    expect(await count('ops.sync_run')).toBe(before);
  });

  it('a crash between applying and recording: the unit is applied again and changes nothing', async () => {
    const h = await start();
    await h.collector.run(NOW, { mode: 'full' });
    await h.drain();
    const before = await tables(db);
    const last = Number((await db.admin<{ m: string }[]>`select max(id) as m from ops.sync_run`)[0]?.m);
    await db.admin`delete from ops.ingest_unit`;
    h.restart();
    await h.drain();
    const again = await db.admin<{ job: string; status: string; rows_upserted: number }[]>`select job, status, rows_upserted from ops.sync_run where id > ${last}`;
    expect(again.length).toBeGreaterThan(20);
    for (const r of again) expect(r).toEqual({ job: r.job, status: 'ok', rows_upserted: 0 });
    expect(await tables(db)).toEqual(before);
  });

  it('a crash before the marts: the next pass computes them, and the unit is applied once', async () => {
    const h = await start();
    await h.collector.run(NOW, { mode: 'full' });
    await h.drain();
    await db.admin`delete from mart.account_day`;
    await db.admin`update ops.ingest_unit set status = 'loaded' where job = 'ozon.postings_fbo'`;
    const before = (await runsOf('ozon.postings_fbo')).length;
    h.restart();
    await h.drain();
    expect(await count("mart.account_day where orders_qty > 0")).toBeGreaterThan(0);
    expect((await units('ozon.postings_fbo')).map((u) => u.status)).toEqual(['applied']);
    expect((await runsOf('ozon.postings_fbo')).length).toBe(before);
  });

  it('an unchanged answer is stored once, yet the next day gets its own snapshot and the data stays fresh', async () => {
    const h = await start();
    await h.collector.run(NOW, { only: ['seller.roles', ...PRODUCTS, 'seller.stocks_analytics', 'seller.prices'] });
    await h.drain();
    // The exporter deletes a batch after 14 days, read or not; the answers are still the same.
    h.outbox.hold(() => true);
    const next = later(hours(24 * 15));
    const n = h.outbox.batches.length;
    await h.collector.run(next, { only: ['seller.roles', ...PRODUCTS, 'seller.stocks_analytics', 'seller.prices'] });
    expect(h.outbox.batches.length).toBe(n + 1); // the heartbeat alone
    h.clock.now = later(60_000, next);
    h.restart();
    await h.drain();
    expect(await db.admin`select snapshot_date::text as d, sum(available)::int as n from core.stock_snapshot group by 1 order by 1`).toEqual([
      { d: '2026-11-27', n: 16 }, { d: '2026-12-12', n: 16 },
    ]);
    expect(await count('core.price_snapshot')).toBe(4);
    for (const job of ['ozon.stocks', 'ozon.products', 'ozon.key_expiry']) expect((await runsOf(job)).at(-1)?.finished_at).toEqual(next);
  });
});

describe('late and stale units', () => {
  it('a unit whose pages have not all arrived waits, without a half of it applied', async () => {
    const h = await start(bigShop(1300));
    await h.collector.run(NOW, { mode: 'full' });
    const release = h.outbox.hold((b) => b.dataset === 'seller.postings_fbo' && b.request.includes('"cursor":"200"'));
    await h.drain();
    expect(await units('ozon.postings_fbo')).toEqual([{ job: 'ozon.postings_fbo', status: 'waiting', reason: 'missing_batches' }]);
    expect(await count("core.order_line where scheme = 'FBO'")).toBe(0);
    expect(await count("core.order_line where scheme = 'FBS'")).toBe(120);
    release();
    h.clock.now = later(hours(5));
    await h.drain();
    expect(await units('ozon.postings_fbo')).toEqual([{ job: 'ozon.postings_fbo', status: 'applied', reason: null }]);
    expect(await count("core.order_line where scheme = 'FBO'")).toBe(250);
  });

  it('after 24 hours it is refused with a run the status screen shows', async () => {
    const h = await start();
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbo'] });
    h.outbox.hold((b) => b.dataset === 'seller.postings_fbo');
    await h.drain();
    h.clock.now = later(hours(23));
    await h.drain();
    expect((await units('ozon.postings_fbo'))[0]?.status).toBe('waiting');
    h.clock.now = later(hours(25));
    await h.drain();
    await h.drain();
    expect(await units('ozon.postings_fbo')).toEqual([{ job: 'ozon.postings_fbo', status: 'refused', reason: 'missing_batches' }]);
    expect((await runsOf('ozon.postings_fbo')).map((r) => [r.status, r.error])).toEqual([['error', 'timeout']]);
  });

  it('a snapshot older than the applied one is skipped: the newer stocks and prices stay', async () => {
    const oz = ozonOnFixtures();
    const h = await start(oz);
    const snap = [...PRODUCTS, 'seller.stocks_analytics', 'seller.prices'];
    await h.collector.run(NOW, { only: snap });
    const release = h.outbox.hold((b) => b.run_id === 'run-0001');
    oz.on('POST', `${OZ.seller}/v1/analytics/stocks`, { json: { items: [{ sku: 9001, warehouse_name: 'Хоругвино', available_stock_count: 5 }] } });
    h.outbox.dedupe = false;
    await h.collector.run(later(hours(1)), { only: snap });
    h.clock.now = later(hours(1.1));
    await h.drain();
    release();
    await h.drain();
    expect(await db.admin`select sum(available)::int as n from core.stock_snapshot`).toEqual([{ n: 5 }]);
    expect((await units('ozon.stocks')).map((u) => u.status)).toEqual(['stale', 'applied']);
    expect(await runsOf('ozon.stocks')).toHaveLength(1);
  });

  it('late postings: a normal window is skipped, a history window is applied', async () => {
    const oz = ozonOnFixtures();
    const h = await start(oz);
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbo'] });
    const release = h.outbox.hold((b) => b.run_id === 'run-0001' && b.dataset === 'seller.postings_fbo');
    await h.collector.run(NOW, { only: ['seller.postings_fbs'], mode: 'full', units: (u) => u.map((x) => ({ ...x, mode: 'backfill' })) });
    const old = h.outbox.hold((b) => b.run_id === 'run-0002');
    await h.collector.run(later(hours(1)), { only: ['seller.postings_fbo', 'seller.postings_fbs'] });
    h.clock.now = later(hours(1.1));
    await h.drain();
    release();
    old();
    await h.drain();
    expect((await units('ozon.postings_fbo')).map((u) => u.status)).toEqual(['stale', 'applied']);
    expect((await units('ozon.postings_fbs')).map((u) => u.status)).toEqual(['applied', 'applied']);
  });
});

describe('finance', () => {
  const day = (date: string): Promise<unknown> =>
    db.admin`select category, amount from core.finance_line where operation_date = ${date} order by amount`.then((r) => [...r]);

  it('an older answer for a date never replaces a newer one; another date is not held by it', async () => {
    const oz = ozonOnFixtures();
    const h = await start(oz);
    const only = [...PRODUCTS, 'seller.accrual_types', 'seller.accrual_by_day'];
    await h.collector.run(NOW, { only, financeDays: 2 });
    const release = h.outbox.hold((b) => b.dataset === 'seller.accrual_by_day');
    const fresh = { accruals: [{ accrual_id: 'n1', accrued_category: 'NON_ITEM', total_amount: '-7.00', non_item_fee: { type_id: 6, accrued: '-7.00' } }], last_id: '' };
    oz.on('POST', `${OZ.seller}/v1/finance/accrual/by-day`, { json: fresh });
    await h.collector.run(later(hours(24)), { only: ['seller.accrual_by_day'], financeDays: 3 });
    const newer = h.outbox.hold((b) => b.run_id === 'run-0002' && b.request.includes('2026-11-26'));
    h.clock.now = later(hours(24.1));
    await h.drain();
    release();
    await h.drain();
    expect(await day('2026-11-25')).toEqual([{ category: 'storage', amount: '-7.00' }]);
    const scoped = await db.admin`select scope, status from ops.ingest_unit where job = 'ozon.finance' order by scope, fetched_at`;
    expect([...scoped]).toEqual([
      { scope: '2026-11-25', status: 'stale' }, { scope: '2026-11-25', status: 'applied' },
      // The newer answer of this date is still on its way: the older one is the best there is.
      { scope: '2026-11-26', status: 'applied' }, { scope: '2026-11-26', status: 'waiting' },
      { scope: '2026-11-27', status: 'applied' },
    ]);
    newer();
    await h.drain();
    expect(await day('2026-11-26')).toEqual([{ category: 'storage', amount: '-7.00' }]);
  });

  it('a day that was not read to the end writes nothing, zeroes nothing and ends partial', async () => {
    const h = await start();
    const only = [...PRODUCTS, 'seller.accrual_types', 'seller.accrual_by_day'];
    await h.collector.run(NOW, { only });
    await h.drain();
    const before = await tables(db);
    expect(before['core.finance_line']).toHaveLength(6);
    h.outbox.dedupe = false;
    // The first page alone, as after a failure on the second one.
    await h.collector.run(later(hours(24)), { only, units: (u) => u.map((x) => (x.date === '2026-11-25' ? { ...x, complete: false, keys: x.keys.slice(0, 1) } : x)) });
    h.clock.now = later(hours(24.1));
    await h.drain();
    expect((await tables(db))['core.finance_line']).toEqual(before['core.finance_line']);
    expect((await runsOf('ozon.finance')).at(-1)?.status).toBe('partial');
    const u = await db.admin`select status, reason from ops.ingest_unit where scope = '2026-11-25' order by fetched_at`;
    expect([...u]).toEqual([{ status: 'applied', reason: null }, { status: 'refused', reason: 'incomplete' }]);
  });

  it('a unit called complete whose pages do not end is refused too', async () => {
    const h = await start();
    await h.collector.run(NOW, {
      only: [...PRODUCTS, 'seller.accrual_types', 'seller.accrual_by_day'],
      units: (u) => u.map((x) => (x.date === '2026-11-25' ? { ...x, keys: x.keys.slice(0, 1) } : x)),
    });
    await h.drain();
    expect(await count("core.finance_line")).toBe(0);
    expect(await count("core.finance_day where day = '2026-11-25'")).toBe(0);
    expect(await count("ops.ingest_unit where scope = '2026-11-25' and status = 'refused' and reason = 'incomplete'")).toBe(1);
  });

  it('without the dictionary of accrual types a day waits: no line gets a made-up category', async () => {
    const h = await start();
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.accrual_by_day'] });
    await h.drain();
    expect(await count('core.finance_line')).toBe(0);
    expect(new Set((await units('ozon.finance')).map((u) => `${u.status} ${u.reason}`))).toEqual(new Set(['waiting no_types']));
    await h.collector.run(later(hours(1)), { only: ['seller.accrual_types'] });
    h.clock.now = later(hours(1.1));
    await h.drain();
    expect(await count("core.finance_line where category = 'logistics'")).toBe(1);
  });
});

describe('answers that are refused', () => {
  it('stocks of an incomplete unit zero nothing', async () => {
    const h = await start(bigShop(250));
    const only = [...PRODUCTS, 'seller.stocks_analytics'];
    await h.collector.run(NOW, { only });
    await h.drain();
    const before = await db.admin`select sum(available)::int as n, count(*)::int as c from core.stock_snapshot`;
    h.outbox.dedupe = false;
    await h.collector.run(later(hours(1)), { only: ['seller.stocks_analytics'], units: (u) => u.map((x) => ({ ...x, complete: false, keys: x.keys.slice(1) })) });
    h.clock.now = later(hours(1.1));
    await h.drain();
    expect(await db.admin`select sum(available)::int as n, count(*)::int as c from core.stock_snapshot`).toEqual(before);
    expect((await units('ozon.stocks')).at(-1)).toEqual({ job: 'ozon.stocks', status: 'refused', reason: 'incomplete' });
    expect((await runsOf('ozon.stocks')).at(-1)?.status).toBe('error');
  });

  it('one unit per chunk of skus: the chunks are one answer, and one failed chunk refuses it', async () => {
    const h = await start(bigShop(250));
    const split = (failed: number) => (u: ManifestUnit[]): ManifestUnit[] =>
      u.flatMap((x) => (x.dataset === 'seller.stocks_analytics' ? x.keys.map((k, i) => ({ ...x, keys: i === failed ? [] : [k], complete: i !== failed })) : [x]));
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.stocks_analytics'], units: split(-1) });
    await h.drain();
    expect(await count('core.stock_snapshot')).toBe(250);
    h.outbox.dedupe = false;
    await h.collector.run(later(hours(1)), { only: ['seller.stocks_analytics'], units: split(1) });
    h.clock.now = later(hours(1.1));
    await h.drain();
    expect((await units('ozon.stocks')).map((u) => u.reason)).toEqual([null, 'incomplete']);
    // The zeros are the ones Ozon gave (bigShop: sku % 7), none is the worker's.
    expect(await count('core.stock_snapshot where available = 0')).toBe(Array.from({ length: 250 }, (_, i) => 100_001 + i).filter((s) => s % 7 === 0).length);
  });

  it('analytics with another order of metrics is refused, nothing is written', async () => {
    const h = await start();
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.analytics'], oldAnalytics: true });
    await h.drain();
    expect(await count('core.funnel_daily')).toBe(0);
    expect(new Set((await units('ozon.analytics')).map((u) => `${u.status} ${u.reason}`))).toEqual(new Set(['refused request_mismatch']));
    expect((await runsOf('ozon.analytics')).map((r) => [r.status, r.error])).toEqual([['error', 'bad_response']]);
  });

  it('postings asked without financial_data are refused: their price would be a stand-in', async () => {
    const oz = ozonOnFixtures();
    const h = await start(oz);
    const body = { filter: { since: later(-hours(72)).toISOString(), to: NOW.toISOString() }, limit: 100, cursor: '' };
    const key = h.outbox.add({ dataset: 'seller.postings_fbo', path: '/v3/posting/fbo/list', request: body, payload: ozonFixture('postings-fbo'), at: NOW, runId: 'x', seq: 1 });
    const unit: ManifestUnit = { dataset: 'seller.postings_fbo', mode: 'normal', fetched_at: NOW.toISOString(), complete: true, keys: [key] };
    h.outbox.add({ dataset: 'relay.heartbeat', path: 'relay', request: {}, payload: { units: [unit] }, at: NOW, runId: 'x', seq: 2 });
    await h.drain();
    expect(await units('ozon.postings_fbo')).toEqual([{ job: 'ozon.postings_fbo', status: 'refused', reason: 'request_mismatch' }]);
    expect(await count('core.order_line')).toBe(0);
  });

  it('an answer of an unexpected shape is an error of its job, once', async () => {
    const oz = ozonOnFixtures();
    oz.on('POST', `${OZ.seller}/v3/posting/fbo/list`, { json: { postings: [{ posting_number: 'x' }], has_next: false } });
    const h = await start(oz);
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbo'] });
    await h.drain();
    await h.drain();
    expect(await units('ozon.postings_fbo')).toEqual([{ job: 'ozon.postings_fbo', status: 'refused', reason: 'bad_answer' }]);
    expect((await runsOf('ozon.postings_fbo')).map((r) => [r.status, r.error])).toEqual([['error', 'bad_response']]);
  });

  it('a payload that does not match its checksum is not a batch', async () => {
    const h = await start();
    await h.collector.run(NOW, { only: ['seller.roles'] });
    writeFileSync(join(h.outbox.dir, '1.gz'), 'broken');
    await h.drain();
    expect(await units('ozon.key_expiry')).toEqual([{ job: 'ozon.key_expiry', status: 'waiting', reason: 'missing_batches' }]);
    expect(await count('ops.key_status')).toBe(0);
  });

  it('reviews without the subscription are skipped, as with the worker’s own request', async () => {
    const oz = ozonOnFixtures();
    oz.on('POST', `${OZ.seller}/v2/review/list`, { status: 403, json: { code: 7, message: 'no access' } });
    const h = await start(oz);
    await h.collector.run(NOW, { only: ['seller.reviews'] });
    await h.drain();
    expect(await units('ozon.reviews')).toEqual([{ job: 'ozon.reviews', status: 'skipped', reason: 'forbidden' }]);
    expect((await runsOf('ozon.reviews')).map((r) => [r.status, r.error])).toEqual([['skipped', null]]);
  });

  it.each(['ozon_keys_missing', 'ozon_keys_invalid'])('the collector reports %s: the key check fails, nothing is applied', async (reason) => {
    const h = await start();
    await h.collector.run(NOW, { reason });
    await h.drain();
    await h.drain();
    expect(await units()).toEqual([{ job: 'ozon.key_expiry', status: 'refused', reason: reason.replace('ozon_', '') }]);
    expect((await runsOf('ozon.key_expiry')).map((r) => [r.status, r.error])).toEqual([['error', 'auth_failed']]);
    expect(await count('core.account')).toBe(0);
  });

  it('stocks before any product wait for the products', async () => {
    const h = await start();
    h.collector.skus = ['9001'];
    await h.collector.run(NOW, { only: ['seller.stocks_analytics'] });
    await h.drain();
    expect(await units('ozon.stocks')).toEqual([{ job: 'ozon.stocks', status: 'waiting', reason: 'no_products' }]);
  });
});

describe('a worker in ingest mode', () => {
  it('plans, queues and catches up no Ozon job of its own', async () => {
    const h = await start();
    const s = new Scheduler({ ...h.deps, now: () => NOW }, loadScheduleFile(join(import.meta.dirname, '..', 'config', 'schedule.json')));
    await s.catchUpKeyChecks();
    for (const at of ['2026-11-27T00:30:00Z', '2026-11-27T08:05:00Z', '2026-12-05T03:00:00Z']) s.tick(new Date(at));
    const names = s.queued();
    expect(names.length).toBeGreaterThan(5);
    expect(names.filter((j) => j.startsWith('ozon'))).toEqual([]);
    expect(names).toContain('mart.recompute');
    // A history task left from the time with keys stays in the queue, untouched.
    await enqueueBackfill(db.sql, 'ozon', 'ozon.returns', '2026-11-01', '2026-11-20', NOW);
    while ((await runNextBackfill(h.deps)) !== null) {
      // drain
    }
    expect(await db.admin`select job, status from ops.backfill_task where job = 'ozon.returns'`).toEqual([{ job: 'ozon.returns', status: 'pending' }]);
    expect(await count("ops.sync_run where source in ('ozon', 'ozon_perf')")).toBe(0);
  });

  it('an Ozon job started without a unit fails before any network call', async () => {
    const h = await start();
    for (const job of ['ozon.key_expiry', 'ozon_perf.ads']) expect((await runJob(h.deps, job, 'manual')).status).toBe('error');
  });

  it('the process needs no marketplace key file and no network: worker ingest fills the cabinet', async () => {
    const h = await start();
    await h.collector.run(NOW, { mode: 'full' });
    const pg = inject('pg');
    const dir = mkdtempSync(join(tmpdir(), 'ri'));
    writeFileSync(join(dir, 'db.pw'), pg.syncPassword, { mode: 0o600 });
    writeFileSync(join(dir, 'no-net.mjs'), "globalThis.fetch = () => { process.stdout.write('REAL FETCH\\n'); process.exit(9); };\n");
    const env = {
      PATH: process.env.PATH, MPDASH_DB_HOST: pg.host, MPDASH_DB_PORT: String(pg.port), MPDASH_DB_PASSWORD_FILE: join(dir, 'db.pw'),
      MPDASH_MARKETPLACES: 'ozon', MPDASH_OZON_SOURCE: 'ingest', MPDASH_OUTBOX_DIR: h.outbox.dir,
      MPDASH_WB_KEY_FILE: join(dir, 'none'), MPDASH_OZON_SELLER_ENV_FILE: join(dir, 'none'), MPDASH_OZON_PERF_ENV_FILE: join(dir, 'none'),
    };
    const main = join(import.meta.dirname, '..', 'src', 'main.ts');
    const node = (args: string[], over: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
      run(process.execPath, ['--import', join(dir, 'no-net.mjs'), main, ...args], { env: { ...env, ...over } }).then(
        (r) => ({ code: 0, ...r }),
        (e: { code: number; stdout: string; stderr: string }) => e,
      );
    // The role may have 5 connections, and the pool of this file holds idle ones.
    await db.admin`select pg_terminate_backend(pid) from pg_stat_activity where usename = 'mpdash_sync'`;
    const r = await node(['ingest']);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/REAL FETCH|"error"/);
    expect(r.code).toBe(0);
    expect(await count('core.order_line')).toBe(3);
    expect(await db.admin`select marketplace::text as m, external_id from core.account`).toEqual([{ m: 'ozon', external_id: 'ozon-main' }]);
    // The commands that would ask Ozon themselves are refused, and so is the pass without the mode.
    for (const args of [['job', 'ozon.stocks'], ['backfill', 'ozon', 'ozon.returns', '--from', '2026-11-01']]) expect((await node(args)).code).toBe(2);
    expect((await node(['ingest'], { MPDASH_OZON_SOURCE: 'api' })).code).toBe(2);
    expect((await node(['ingest'], { MPDASH_OZON_SOURCE: 'ingestion' })).code).toBe(1);
    // Another cabinet name than the stored one would double every figure.
    expect((await node(['ingest'], { MPDASH_OZON_ACCOUNT_KEY: 'another' })).code).toBe(1);
    expect(await count('core.account')).toBe(1);
    rmSync(dir, { recursive: true, force: true });
  });
});
