// Runs of a collector whose heartbeat has no «units» (src/ingest/legacy.ts): the sets are built from
// the stored requests and applied only when they prove their own completeness. Goes away together
// with legacy.ts.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OZ, resetDb, testDb } from './helpers.ts';
import { apiPath, bigShop, hours, ingestHarness, later, startWorker, tables, type IngestHarness } from './ingest-helpers.ts';
import { NOW } from './helpers.ts';

const db = testDb();
const open: IngestHarness[] = [];
const realFetch = vi.fn(async () => {
  throw new Error('the real fetch was called');
});
const OLD = { manifest: false, oldAnalytics: true } as const;

beforeEach(async (t) => {
  if (db.skip) t.skip();
  vi.stubGlobal('fetch', realFetch);
  await resetDb(db.admin);
});
afterEach(() => {
  for (const h of open.splice(0)) h.clean();
  expect(realFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

async function start(oz = bigShop(1300)): Promise<IngestHarness> {
  const h = await ingestHarness(db, oz);
  open.push(h);
  return h;
}
const states = (job: string): Promise<string[]> =>
  db.admin<{ s: string }[]>`select concat_ws(' ', status, reason) as s from ops.ingest_unit where job = ${job} order by fetched_at, scope`.then((r) => r.map((x) => x.s));
const lastRun = (job: string): Promise<string | undefined> =>
  db.admin<{ status: string }[]>`select status from ops.sync_run where job = ${job} order by id desc limit 1`.then((r) => r[0]?.status);

describe('a collector without a manifest', () => {
  it('a run whose every set is complete gives the rows of the API path, except the funnel', async () => {
    const api = await apiPath(db, bigShop(1300));
    const h = await start();
    await h.collector.run(NOW, { ...OLD, mode: 'full' });
    await h.drain();
    const got = await tables(db);
    const core = Object.keys(api).filter((t) => (t.startsWith('core.') && t !== 'core.funnel_daily') || t === 'ops.key_status');
    expect(core).toHaveLength(10);
    for (const t of core) expect(got[t], t).toEqual(api[t]);
    expect(got['core.order_line']).toHaveLength(370);
    expect(got['core.finance_day']).toHaveLength(14);
    // A second look changes nothing.
    const runs = await db.admin`select count(*) from ops.sync_run`;
    h.restart();
    await h.drain();
    expect(await db.admin`select count(*) from ops.sync_run`).toEqual(runs);
  });

  it('analytics of two metrics is refused: the job reads them by position', async () => {
    const h = await start(bigShop(50));
    await h.collector.run(NOW, OLD);
    await h.drain();
    expect(new Set(await states('ozon.analytics'))).toEqual(new Set(['refused request_mismatch']));
    expect(await lastRun('ozon.analytics')).toBe('error');
    expect((await tables(db))['core.funnel_daily']).toEqual([]);
  });

  it('nothing is read before the run has ended', async () => {
    const h = await start(bigShop(50));
    await h.collector.run(NOW, OLD);
    const beat = h.outbox.hold((b) => b.dataset === 'relay.heartbeat');
    await h.drain();
    expect(await db.admin`select 1 from ops.ingest_unit`).toHaveLength(0);
    beat();
    await h.drain();
    expect(await states('ozon.products')).toEqual(['applied']);
  });

  it.each([
    ['seller.product_info', 'ozon.products', 'core.product'],
    ['seller.prices', 'ozon.prices', 'core.price_snapshot'],
    ['seller.postings_fbo', 'ozon.postings_fbo', 'core.order_line'],
    ['seller.returns', 'ozon.returns', 'core.sale_event'],
    ['seller.reviews', 'ozon.reviews', 'core.review'],
  ])('%s without its last page: not applied, and refused after a day', async (dataset, job) => {
    const h = await start();
    await h.collector.run(NOW, { ...OLD, mode: 'full', only: ['seller.product_list', 'seller.product_info', dataset] });
    const last = Math.max(...h.outbox.batches.filter((b) => b.dataset === dataset).map((b) => b.id));
    h.outbox.hold((b) => b.id === last);
    await h.drain();
    expect(await states(job)).toEqual(['waiting incomplete']);
    h.clock.now = later(hours(25));
    await h.drain();
    expect(await states(job)).toEqual(['refused unproven']);
    // Not an error: the figures before are kept and the reason is in the status.
    expect(await lastRun(job)).toBe('partial');
    expect(await db.admin`select 1 from ops.sync_run where job = ${job} and status = 'ok'`).toHaveLength(0);
  });

  it('a page that comes late completes its set', async () => {
    const h = await start();
    await h.collector.run(NOW, { ...OLD, only: ['seller.product_list', 'seller.product_info', 'seller.prices'] });
    const last = Math.max(...h.outbox.batches.filter((b) => b.dataset === 'seller.prices').map((b) => b.id));
    const put = h.outbox.hold((b) => b.id === last);
    await h.drain();
    put();
    await h.drain();
    expect(await states('ozon.prices')).toEqual(['applied']);
  });

  it('stocks: the store keeps an unchanged chunk once, so a later run is not whole and zeroes nothing', async () => {
    const oz = bigShop(250);
    const h = await start(oz);
    const only = ['seller.product_list', 'seller.product_info', 'seller.stocks_analytics'];
    await h.collector.run(NOW, { ...OLD, only });
    await h.drain();
    const before = (await tables(db))['core.stock_snapshot'];
    expect(before).toHaveLength(250);
    oz.on('POST', `${OZ.seller}/v1/analytics/stocks`, (c) => ({
      json: { items: ((c.body as { skus: string[] }).skus).map((k) => ({ sku: Number(k), warehouse_name: 'Склад', available_stock_count: Number(k) > 100_200 ? 99 : Number(k) % 7, return_from_customer_stock_count: 0 })) },
    }));
    await h.collector.run(later(hours(1)), { ...OLD, only: ['seller.stocks_analytics'] });
    h.clock.now = later(hours(26));
    await h.drain();
    h.clock.now = later(hours(51));
    await h.drain();
    expect(await states('ozon.stocks')).toEqual(['applied', 'refused unproven']);
    expect(await db.admin`select status, error from ops.sync_run where job = 'ozon.stocks' order by id`).toEqual([{ status: 'ok', error: null }, { status: 'partial', error: null }]);
    expect((await tables(db))['core.stock_snapshot']).toEqual(before);
  });

  it('a finance day without its last page is left as it was', async () => {
    const h = await start(bigShop(50));
    h.outbox.dedupe = false;
    const only = ['seller.product_list', 'seller.product_info', 'seller.accrual_types', 'seller.accrual_by_day'];
    await h.collector.run(NOW, { ...OLD, only, financeDays: 2 });
    await h.drain();
    const before = await tables(db);
    expect(before['core.finance_day']).toHaveLength(2);
    await h.collector.run(later(hours(2)), { ...OLD, only, financeDays: 1 });
    const last = Math.max(...h.outbox.batches.filter((b) => b.dataset === 'seller.accrual_by_day').map((b) => b.id));
    h.outbox.hold((b) => b.id === last);
    h.clock.now = later(hours(3));
    await h.drain();
    h.clock.now = later(hours(28));
    await h.drain();
    expect((await tables(db))['core.finance_line']).toEqual(before['core.finance_line']);
    expect(await states('ozon.finance')).toEqual(['applied', 'applied', 'refused unproven']);
    expect(await lastRun('ozon.finance')).toBe('partial');
  });

  it('a short page is not the proof of an end: a list must say so', async () => {
    const h = await start(bigShop(1300, 'empty page'));
    await h.collector.run(NOW, { ...OLD, only: ['seller.product_list', 'seller.product_info', 'seller.prices'] });
    await h.drain();
    expect([await states('ozon.products'), await states('ozon.prices')]).toEqual([['waiting incomplete'], ['waiting incomplete']]);
    expect((await tables(db))['core.product']).toEqual([]);
  });

  it('postings without has_next are not taken as the last page', async () => {
    const oz = bigShop(50);
    oz.on('POST', `${OZ.seller}/v3/posting/fbo/list`, { json: { postings: [], cursor: '' } });
    const h = await start(oz);
    await h.collector.run(NOW, { ...OLD, only: ['seller.postings_fbo'] });
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['waiting incomplete']);
  });

  describe('a set that does not fit into the memory of the worker', () => {
    /** A run of returns without a manifest, before the healthy run; `pages` of `text` as they are. */
    async function shopWith(dataset: string, path: string, request: (i: number) => object, pages: string[]): Promise<IngestHarness> {
      const h = await start(bigShop(50));
      await h.collector.run(later(-hours(2)), { ...OLD, only: ['seller.product_list', 'seller.product_info'] });
      const at = later(-hours(1));
      for (const [i, text] of pages.entries()) h.outbox.add({ dataset, path, request: request(i), payload: text, at, runId: 'big', seq: i + 1 });
      h.outbox.add({ dataset: 'relay.heartbeat', path: 'relay', request: {}, payload: { version: '0.3' }, at: later(1000, at), runId: 'big', seq: 99 });
      await h.collector.run(NOW, { ...OLD, only: ['seller.prices'] });
      return h;
    }

    it('too big: refused before its files are held in memory, the sets after it are loaded', async () => {
      const filter = { since: later(-hours(72)).toISOString(), to: later(-hours(1)).toISOString() };
      const pad = ' '.repeat(60_000_000);
      const h = await shopWith(
        'seller.postings_fbo', '/v3/posting/fbo/list', (i) => ({ filter, limit: 100, cursor: i === 0 ? '' : String(i) }),
        Array.from({ length: 5 }, (_, i) => JSON.stringify({ postings: [], cursor: i < 4 ? String(i + 1) : '', has_next: i < 4, pad })),
      );
      // One page at a time fits into it, five do not.
      expect(await startWorker(db, h.outbox.dir, 250, 1)).toEqual([true]);
      expect(await states('ozon.postings_fbo')).toEqual(['refused too_big']);
      expect(await lastRun('ozon.postings_fbo')).toBe('error');
      expect(await states('ozon.prices')).toEqual(['applied']);
    }, 180_000);

    it('a size that is allowed, and the worker dies all the same: five starts, then the rest is loaded', async () => {
      const f = { time_from: later(-hours(72)).toISOString(), time_to: later(-hours(1)).toISOString() };
      const h = await shopWith(
        'seller.returns', '/v1/returns/list', () => ({ limit: 500, last_id: 0, filter: { visual_status_change_moment: f } }),
        [`{"returns":[],"has_next":false,"junk":[${'{},'.repeat(4_000_000)}{}]}`],
      );
      expect(await startWorker(db, h.outbox.dir, 120, 6)).toEqual([false, false, false, false, false, true]);
      expect(await states('ozon.returns')).toEqual(['refused failed']);
      expect(await states('ozon.prices')).toEqual(['applied']);
    }, 180_000);
  });

  it('a set whose end is not proven is not read again every minute, and is when another page comes', async () => {
    const h = await start();
    await h.collector.run(NOW, { ...OLD, only: ['seller.product_list', 'seller.product_info', 'seller.prices'] });
    const last = Math.max(...h.outbox.batches.filter((b) => b.dataset === 'seller.prices').map((b) => b.id));
    const put = h.outbox.hold((b) => b.id === last);
    await h.drain();
    expect(await states('ozon.prices')).toEqual(['waiting incomplete']);
    await db.admin`update ops.ingest_batch set used_at = '2026-01-01' where dataset = 'seller.prices'`;
    await h.ingest.pass();
    // Not touched: the answers of the set were not looked at.
    expect(await db.admin`select 1 from ops.ingest_batch where dataset = 'seller.prices' and used_at > '2026-01-02'`).toHaveLength(0);
    put();
    await h.drain();
    expect(await states('ozon.prices')).toEqual(['applied']);
  });

  it('a run with a manifest is never read by this path', async () => {
    const h = await start(bigShop(50));
    await h.collector.run(NOW, { ...OLD, only: ['seller.roles'] });
    await h.collector.run(later(hours(1)), { only: ['seller.product_list', 'seller.product_info'], units: () => [] });
    h.clock.now = later(hours(2));
    await h.drain();
    expect(await db.admin`select job from ops.ingest_unit`).toEqual([{ job: 'ozon.key_expiry' }]);
  });
});
