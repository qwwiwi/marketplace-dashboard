// What a set of stored answers must be before a job may read it (src/ingest/units.ts, replay.ts):
// every row of every page, each stock once, the window the collector names, text the database
// takes. Sets are written by hand here: the stand-in collector makes only good ones.
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManifestUnit } from './golden-outbox.ts';
import { NOW, resetDb, testDb } from './helpers.ts';
import { bigShop, hours, ingestHarness, later, type IngestHarness } from './ingest-helpers.ts';

const db = testDb();
const open: IngestHarness[] = [];
const realFetch = vi.fn(async () => {
  throw new Error('the real fetch was called');
});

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

/** A cabinet that already has its products (skus 100001, 100002, …). */
async function shop(products: number): Promise<IngestHarness> {
  const h = await ingestHarness(db, bigShop(products));
  open.push(h);
  await h.collector.run(NOW, { only: ['seller.product_list', 'seller.product_info'] });
  await h.drain();
  return h;
}

const PATHS = {
  'seller.roles': '/v1/roles',
  'seller.product_list': '/v3/product/list',
  'seller.product_info': '/v3/product/info/list',
  'seller.prices': '/v5/product/info/prices',
  'seller.stocks_analytics': '/v1/analytics/stocks',
  'seller.stocks_fbs': '/v2/product/info/stocks-by-warehouse/fbs',
  'seller.postings_fbo': '/v3/posting/fbo/list',
  'seller.accrual_types': '/v1/finance/accrual/types',
  'seller.accrual_by_day': '/v1/finance/accrual/by-day',
  'seller.analytics': '/v1/analytics/data',
  'seller.returns': '/v1/returns/list',
  'seller.reviews': '/v2/review/list',
} as const;
interface Answer {
  request: unknown;
  payload: unknown;
}
interface Asked extends Partial<ManifestUnit> {
  dataset: keyof typeof PATHS;
  answers: Answer[];
}

let run = 0;
/** One run of a collector: its answers and, unless `manifest` is false, the units that name them. */
function send(h: IngestHarness, at: Date, sets: Asked[], manifest = true): void {
  const runId = `hand-${++run}`;
  let seq = 0;
  const units = sets.map(({ answers, ...u }) => ({
    mode: 'normal',
    fetched_at: at.toISOString(),
    complete: true,
    state: 'ok',
    keys: answers.map((a) => h.outbox.add({ dataset: u.dataset, path: PATHS[u.dataset], request: a.request, payload: a.payload, at, runId, seq: ++seq })),
    ...u,
  }));
  beat(h, at, manifest ? { units } : {}, runId);
  h.clock.now = later(60_000, at);
}
function beat(h: IngestHarness, at: Date, payload: object, runId = `hand-${++run}`): void {
  h.outbox.add({ dataset: 'relay.heartbeat', path: 'relay', request: {}, payload: { finished_at: at.toISOString(), ...payload }, at: later(1000, at), runId, seq: 99 });
}

const states = (job: string): Promise<string[]> =>
  db.admin<{ s: string }[]>`select concat_ws(' ', status, reason) as s from ops.ingest_unit where job = ${job} order by fetched_at, first_seen_at`.then((r) => r.map((x) => x.s));
const count = async (from: string): Promise<number> => Number((await db.admin.unsafe<{ n: string }[]>(`select count(*) as n from ${from}`))[0]?.n);
const T1 = later(hours(1));
const T2 = later(hours(2));
const day = hours(24);
const iso = (d: Date): string => d.toISOString();

const posting = (id: string, at: Date = NOW): object => ({
  posting_number: id, status: 'delivering', created_at: iso(at),
  products: [{ sku: 100_001, quantity: 1, price: '10' }], financial_data: { products: [{ product_id: 100_001, price: 10 }] },
});

describe('every row of every page reaches the job', () => {
  const funnel = (limit: number, offset: number, total: number): Answer => ({
    request: { date_from: '2026-11-20', date_to: '2026-11-27', metrics: ['hits_view', 'hits_tocart', 'ordered_units', 'revenue'], dimension: ['sku', 'day'], limit, offset },
    payload: { result: { data: Array.from({ length: total }, (_, i) => ({ dimensions: [{ id: String(100_001 + i) }, { id: '2026-11-25' }], metrics: [1, 1, 1, 200] })).slice(offset, offset + limit) } },
  });
  const analytics = (answers: Answer[]): Asked => ({ dataset: 'seller.analytics', since: '2026-11-20', to: '2026-11-27', answers });

  it.each([
    ['pages of 1', 2, [[1, 0], [1, 1], [1, 2]]],
    ['pages halved from the start', 900, [[500, 0], [500, 500]]],
    ['pages halved on the way', 1700, [[1000, 0], [500, 1000], [500, 1500]]],
    ['halved, and the rows fill a page of the job', 1000, [[500, 0], [500, 500], [500, 1000]]],
  ] as const)('analytics, %s', async (_name, total, pages) => {
    const h = await shop(total);
    send(h, T1, [analytics(pages.map(([limit, offset]) => funnel(limit, offset, total)))]);
    await h.drain();
    expect(await states('ozon.analytics')).toEqual(['applied']);
    expect(await db.admin`select count(*)::int as n, sum(orders_amount)::int as rub from core.funnel_daily`).toEqual([{ n: total, rub: total * 200 }]);
  });

  it.each([[100, 150, false], [100, 150, true], [250, 500, true], [250, 1200, false]])('returns in pages of %i: %i rows (has_next given: %s)', async (limit, total, flag) => {
    const h = await shop(5);
    const filter = { visual_status_change_moment: { time_from: iso(later(-2 * day)), time_to: iso(T1) } };
    // A list that says «no more» is not asked again.
    const n = flag ? Math.ceil(total / limit) : Math.floor(total / limit) + 1;
    const answers = Array.from({ length: n }, (_, p) => {
      const ids = Array.from({ length: total }, (_x, i) => i + 1).slice(p * limit, (p + 1) * limit);
      return {
        request: { filter, limit, last_id: p * limit },
        payload: {
          returns: ids.map((id) => ({ id, type: 'ClientReturn', posting_number: `fbo-${id}`, product: { sku: 100_001, quantity: 1, price: { price: 10 } }, visual: { change_moment: iso(NOW) } })),
          ...(flag ? { has_next: p < n - 1 } : {}),
        },
      };
    });
    send(h, T1, [{ dataset: 'seller.returns', since: filter.visual_status_change_moment.time_from, to: iso(T1), answers }]);
    await h.drain();
    expect(await states('ozon.returns')).toEqual(['applied']);
    expect(await count("core.sale_event where event_type = 'return'")).toBe(total);
  });

  it('an answer that is no list is not a short page', async () => {
    const h = await shop(5);
    send(h, T1, [analytics([funnel(1, 0, 5), { ...funnel(1, 1, 5), payload: { code: 13, message: 'internal' } }])]);
    await h.drain();
    expect(await states('ozon.analytics')).toEqual(['refused bad_answer']);
    expect(await count('core.funnel_daily')).toBe(0);
  });

  it('a job that stops before the last page: the unit is refused, its last run is an error', async () => {
    const h = await shop(5);
    const filters = { published_from: iso(later(-day)), published_to: iso(T1) };
    const page = (last_id: string, at: Date, next: string): Answer => ({
      request: { filters, last_id, limit: 100, sort_dir: 'ASC' },
      payload: { reviews: [{ id: `r${last_id}`, sku: 100_001, text: 'Отзыв', rating: 5, comments_amount: 0, published_at: iso(at) }], has_next: next !== '', last_id: next },
    });
    // A review before the window ends the job on its first page.
    send(h, T1, [{ dataset: 'seller.reviews', since: filters.published_from, to: filters.published_to, answers: [page('', later(-9 * day), 'b'), page('b', NOW, '')] }]);
    await h.drain();
    expect(await states('ozon.reviews')).toEqual(['refused incomplete']);
    expect(await db.admin`select status from ops.sync_run where job = 'ozon.reviews' order by id desc limit 1`).toEqual([{ status: 'error' }]);
  });
});

describe.each(['ozon.stocks', 'ozon.stocks_fbs'] as const)('each stock counts once: %s', (job) => {
  const fbs = job === 'ozon.stocks_fbs';
  const dataset = fbs ? 'seller.stocks_fbs' : 'seller.stocks_analytics';
  /** One chunk: the stock of each sku it asks about. */
  const chunk = (stock: Record<number, number>): Answer => {
    const skus = Object.keys(stock);
    return fbs
      ? { request: { sku: skus, cursor: '', limit: 1000 }, payload: { products: skus.map((sku) => ({ sku, warehouse_id: 1, warehouse_name: 'Свой', present: stock[Number(sku)], reserved: 0 })), cursor: '', has_next: false } }
      : { request: { skus }, payload: { items: skus.map((sku) => ({ sku: Number(sku), warehouse_name: 'Склад', available_stock_count: stock[Number(sku)], return_from_customer_stock_count: 0 })) } };
  };
  const stock = (): Promise<number[]> =>
    db.admin<{ n: number }[]>`
      select s.available::int as n from core.stock_snapshot s join core.product p on p.id = s.product_id
      where s.seller_warehouse = ${fbs} and s.snapshot_date = '2026-11-27' order by p.external_id, s.warehouse`.then((r) => r.map((x) => x.n));

  it.each([
    ['no items at all', { code: 13, message: 'internal' }],
    ['an empty object', {}],
    ['an error inside a result', { result: { code: 13 } }],
    ['items that are no list', { items: null, products: null }],
  ])('an answer that is not one refuses the set, the stock before stays: %s', async (_name, payload) => {
    const h = await shop(2);
    send(h, NOW, [{ dataset, answers: [chunk({ 100001: 5 }), chunk({ 100002: 7 })] }]);
    await h.drain();
    send(h, T1, [{ dataset, answers: [chunk({ 100001: 6 }), { ...chunk({ 100002: 7 }), payload }] }]);
    await h.drain();
    expect(await states(job)).toEqual(['applied', 'refused bad_answer']);
    expect(await stock()).toEqual([5, 7]);
  });

  it('an empty list is an answer: the product is sold out', async () => {
    const h = await shop(1);
    send(h, NOW, [{ dataset, answers: [chunk({ 100001: 5 })] }]);
    await h.drain();
    send(h, T1, [{ dataset, answers: [{ ...chunk({ 100001: 5 }), payload: { [fbs ? 'products' : 'items']: [] } }] }]);
    await h.drain();
    expect(await stock()).toEqual([0]);
  });

  it('a key named twice', async () => {
    const h = await shop(1);
    send(h, T1, [{ dataset, answers: [chunk({ 100001: 5 }), chunk({ 100001: 5 })] }]);
    await h.drain();
    expect(await states(job)).toEqual(['applied']);
    expect(await stock()).toEqual([5]);
  });

  it.each([true, false])('a chunk asked twice: the newest answer (manifest: %s)', async (manifest) => {
    const h = await shop(1);
    send(h, T1, [{ dataset, answers: [chunk({ 100001: 40 }), chunk({ 100001: 39 })] }], manifest);
    await h.drain();
    expect(await states(job)).toEqual(['applied']);
    expect(await stock()).toEqual([39]);
  });

  it('the newest answer may be one that was stored before: the order of the manifest counts', async () => {
    const h = await shop(1);
    send(h, T1, [{ dataset, answers: [chunk({ 100001: 40 }), chunk({ 100001: 39 }), chunk({ 100001: 40 })] }]);
    await h.drain();
    expect(await stock()).toEqual([40]);
  });

  it('a sku asked in two chunks: its newest answer, and the others of the older chunk stay', async () => {
    const h = await shop(3);
    send(h, T1, [{ dataset, answers: [chunk({ 100001: 1, 100002: 20 }), chunk({ 100002: 2, 100003: 3 })] }]);
    await h.drain();
    expect(await stock()).toEqual([1, 2, 3]);
  });

  it('a sku that the newest answer no longer has is gone', async () => {
    const h = await shop(2);
    const older = chunk({ 100001: 1, 100002: 20 });
    send(h, T1, [{ dataset, answers: [older, { request: older.request, payload: chunk({ 100001: 1 }).payload }] }]);
    await h.drain();
    expect(await stock()).toEqual([1]);
  });

  it('two units of one heartbeat: the same answers, and newer ones named first', async () => {
    const h = await shop(1);
    send(h, NOW, [{ dataset, answers: [chunk({ 100001: 28 })] }, { dataset, mode: 'full', answers: [chunk({ 100001: 28 })] }]);
    await h.drain();
    expect(await stock()).toEqual([28]);
    send(h, T1, [
      { dataset, fetched_at: iso(later(60_000, T1)), answers: [chunk({ 100001: 8 })] },
      { dataset, mode: 'full', answers: [chunk({ 100001: 9 })] },
    ]);
    await h.drain();
    expect(await stock()).toEqual([8]);
    expect(await states(job)).toEqual(['applied', 'applied']);
  });

  if (!fbs) return;
  const page = (cursor: string, warehouse: number, present: number, next: string): Answer => ({
    request: { sku: ['100001'], cursor, limit: 1 },
    payload: { products: [{ sku: 100_001, warehouse_id: warehouse, warehouse_name: `Свой ${warehouse}`, present, reserved: 0 }], cursor: next, has_next: next !== '' },
  });

  it('a chunk of two pages asked twice, its first page unchanged', async () => {
    const h = await shop(1);
    send(h, T1, [{ dataset, answers: [page('', 1, 5, 'b'), page('b', 2, 6, ''), page('', 1, 5, 'b'), page('b', 2, 4, '')] }]);
    await h.drain();
    expect(await states(job)).toEqual(['applied']);
    expect(await stock()).toEqual([5, 4]);
  });

  it('asked again and not read to the end: refused', async () => {
    const h = await shop(1);
    send(h, T1, [{ dataset, answers: [page('', 1, 5, 'b'), page('b', 2, 6, ''), page('', 1, 5, 'b')] }]);
    await h.drain();
    expect(await states(job)).toEqual(['refused incomplete']);
    expect(await stock()).toEqual([]);
  });
});

describe('other sets', () => {
  it('a page of a list named twice counts once', async () => {
    const h = await shop(1);
    const request = { filter: { since: iso(later(-day)), to: iso(T1) }, with: { analytics_data: true, financial_data: true }, limit: 1 };
    const first = { request: { ...request, cursor: '' }, payload: { postings: [posting('p-1')], cursor: 'b', has_next: true } };
    const second = { request: { ...request, cursor: 'b' }, payload: { postings: [posting('p-2')], cursor: '', has_next: false } };
    send(h, T1, [{ dataset: 'seller.postings_fbo', since: request.filter.since, to: request.filter.to, answers: [first, first, second, second] }]);
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['applied']);
    expect(await db.admin`select sum(quantity)::int as n from core.order_line`).toEqual([{ n: 2 }]);
  });

  it('without a manifest: batches that are in the directory under two numbers count once', async () => {
    const h = await shop(1);
    const page = (cursor: string, id: string, next: string): Answer => ({
      request: { filter: { since: iso(later(-day)), to: iso(T1) }, limit: 1, cursor },
      payload: { postings: [posting(id)], cursor: next, has_next: next !== '' },
    });
    send(h, T1, [{ dataset: 'seller.postings_fbo', answers: [page('', 'p-1', 'b'), page('b', 'p-2', '')] }], false);
    for (const { id } of h.outbox.batches.filter((b) => b.dataset === 'seller.postings_fbo')) {
      for (const ext of ['json', 'gz']) copyFileSync(join(h.outbox.dir, `${id}.${ext}`), join(h.outbox.dir, `${900 + id}.${ext}`));
    }
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['applied']);
    expect(await count('core.order_line')).toBe(2);
  });

  it('product cards that are no answer refuse the products', async () => {
    const h = await ingestHarness(db, bigShop(1));
    open.push(h);
    const list = { request: { filter: { visibility: 'ALL' }, last_id: '', limit: 1000 }, payload: { result: { items: [{ product_id: 1, offer_id: 'A-1' }], last_id: '' } } };
    send(h, T1, [{ dataset: 'seller.product_list', answers: [list] }, { dataset: 'seller.product_info', answers: [{ request: { product_id: ['1'] }, payload: { code: 13 } }] }]);
    await h.drain();
    expect(await states('ozon.products')).toEqual(['refused bad_answer']);
  });
});

describe('the window of the manifest is the window of the requests', () => {
  /** One page of postings asked for [from, to); `unit` changes what the manifest says about it. */
  const postings = (from: Date, to: Date, unit: object = {}, id = 'p'): Asked => ({
    dataset: 'seller.postings_fbo',
    since: iso(from),
    to: iso(to),
    answers: [
      {
        request: { filter: { since: iso(from), to: iso(to) }, with: { analytics_data: true, financial_data: true }, limit: 100, cursor: '', sort_dir: 'ASC' },
        payload: { postings: [posting(id)], cursor: '', has_next: false },
      },
    ],
    ...unit,
  });

  it('pages of another day are refused and do not hold back the real ones', async () => {
    const h = await shop(1);
    send(h, T2, [postings(later(-2 * day), later(-day), { since: iso(later(-day)), to: iso(T2) }, 'wrong')]);
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['refused request_mismatch']);
    // Fetched before, arrived after.
    send(h, T1, [postings(later(-day), T1, {}, 'right')]);
    h.clock.now = later(hours(3));
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['applied', 'refused request_mismatch']);
    expect([await count('core.order_line'), await count("core.order_line where order_key like 'right%'")]).toEqual([1, 1]);
  });

  it.each([
    ['another beginning', { since: iso(later(-2 * day)) }],
    ['another end', { to: iso(later(hours(1.5))) }],
    ['no beginning', { since: undefined }],
    ['no end', { to: undefined }],
  ])('%s', async (_name, unit) => {
    const h = await shop(1);
    send(h, T1, [postings(later(-day), T1, unit)]);
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['refused request_mismatch']);
    expect(await count('core.order_line')).toBe(0);
  });

  it('the same instant written in another way is the same window', async () => {
    const h = await shop(1);
    send(h, T1, [postings(new Date('2026-11-26T09:00:00Z'), new Date('2026-11-27T10:00:00Z'), { since: '2026-11-26T09:00:00Z', to: '2026-11-27T13:00:00+03:00' })]);
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['applied']);
  });

  it('a long window asked in parts: each part is a unit with its own window', async () => {
    const h = await shop(1);
    const part = (a: number, b: number): Asked => postings(later(-a * day), later(-b * day), { mode: 'backfill' }, `p-${a}`);
    send(h, T1, [part(90, 60), part(60, 30), part(30, 0)]);
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['applied', 'applied', 'applied']);
    expect(await count('core.order_line')).toBe(3);
  });

  it('dates of analytics: the last day belongs to the window', async () => {
    const h = await shop(1);
    const set = (since: string, to: string): Asked => ({
      dataset: 'seller.analytics', since, to,
      answers: [{ request: { date_from: '2026-11-20', date_to: '2026-11-26', metrics: ['hits_view', 'hits_tocart', 'ordered_units', 'revenue'], dimension: ['sku', 'day'], limit: 1000, offset: 0 }, payload: { result: { data: [] } } }],
    });
    send(h, T1, [set('2026-11-20', '2026-11-27')]);
    await h.drain();
    send(h, T2, [set('2026-11-20', '2026-11-26')]);
    await h.drain();
    expect(await states('ozon.analytics')).toEqual(['refused request_mismatch', 'applied']);
  });

  it.each([
    ['longer than 400 days', new Date('2025-10-01T00:00:00Z'), NOW],
    ['from the year 1500', new Date('1500-01-01T00:00:00Z'), NOW],
    ['to the year 275760', NOW, new Date(8.64e15)],
    ['that ends before it begins', NOW, later(-5 * day)],
  ])('a window %s is refused before the job', async (_name, from, to) => {
    const h = await shop(1);
    send(h, T1, [postings(from, to)]);
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['refused request_mismatch']);
    expect(await count('core.order_line')).toBe(0);
  });

  it('a year of history is a window', async () => {
    const h = await shop(1);
    send(h, T1, [postings(later(-365 * day), NOW, { mode: 'backfill' })]);
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['applied']);
  });
});

describe('a bad batch is refused by itself', () => {
  /** Whatever is in the outbox already, a good unit behind it is applied. */
  const healthy = async (h: IngestHarness): Promise<void> => {
    send(h, T1, [{ dataset: 'seller.roles', answers: [{ request: {}, payload: { expires_at: '2027-03-31T00:00:00Z', roles: [] } }] }]);
    await h.drain();
    expect(await states('ozon.key_expiry')).toEqual(['applied']);
  };
  const price = { items: [{ product_id: 1, price: { price: '5', old_price: '6' } }], cursor: '' };
  const request = { filter: { visibility: 'ALL' }, cursor: '', limit: 500 };
  const nested = (n: number): unknown => JSON.parse('['.repeat(n) + ']'.repeat(n)) as unknown;

  it.each([
    ['a seq the column does not hold', { seq: 2_147_483_648 }],
    ['a NUL in the run', { runId: 'run\u0000' }],
    ['a NUL in the request', { request: { ...request, note: 'a\u0000' } }],
    ['a NUL in a name of the request', { request: { ...request, 'a\u0000': 1 } }],
    ['half a character in the request', { request: { ...request, note: '\ud800' } }],
    ['a request nested without an end', { request: { ...request, note: nested(3000) } }],
    ['a time no calendar has', { at: new Date(8.64e15) }],
  ])('%s: it has not arrived, and the rest goes on', async (_name, bad) => {
    const h = await shop(1);
    const key = h.outbox.add({ dataset: 'seller.prices', path: PATHS['seller.prices'], request, payload: price, at: NOW, received: NOW, runId: 'x', seq: 1, ...bad });
    beat(h, NOW, { units: [{ dataset: 'seller.prices', mode: 'normal', fetched_at: iso(NOW), complete: true, keys: [key] }] });
    await healthy(h);
    expect(await states('ozon.prices')).toEqual(['waiting missing_batches']);
  });

  it.each([
    ['a NUL in a key', { keys: ['a\u0000b'] }],
    ['a time no calendar has', { fetched_at: '+275760-09-13T00:00:00.000Z' }],
    ['a mode nobody knows', { mode: 'sometimes' }],
    ['no keys', { keys: null }],
  ])('a unit of the manifest with %s is refused once, and the rest goes on', async (_name, bad) => {
    const h = await shop(1);
    beat(h, NOW, { units: [{ dataset: 'seller.prices', mode: 'normal', fetched_at: iso(NOW), complete: true, keys: [], ...bad }] });
    await healthy(h);
    h.restart();
    await h.drain();
    expect(await states('ozon.prices')).toEqual(['refused request_mismatch']);
  });

  it('a finance date that is none does not become the scope of a unit', async () => {
    const h = await shop(1);
    beat(h, NOW, { units: [{ dataset: 'seller.accrual_by_day', mode: 'normal', date: '2026-11-25\u0000', fetched_at: iso(NOW), complete: true, keys: [] }] });
    await healthy(h);
    expect(await states('ozon.finance')).toEqual(['refused request_mismatch']);
  });

  it('a chunk of stocks whose unit cannot be read refuses the whole set', async () => {
    const h = await shop(2);
    const chunk = (sku: number, n: number): Answer => ({ request: { skus: [String(sku)] }, payload: { items: [{ sku, warehouse_name: 'Склад', available_stock_count: n }] } });
    const bad = { mode: 'sometimes' } as unknown as { mode: 'normal' };
    send(h, T1, [{ dataset: 'seller.stocks_analytics', answers: [chunk(100_001, 5)] }, { dataset: 'seller.stocks_analytics', answers: [chunk(100_002, 6)], ...bad }]);
    await h.drain();
    expect(await states('ozon.stocks')).toEqual(['refused request_mismatch']);
    expect(await count('core.stock_snapshot')).toBe(0);
  });

  it('reviews without the subscription, as runner 0.4.0 says it', async () => {
    const h = await shop(1);
    beat(h, T1, { units: [{ dataset: 'seller.reviews', mode: 'normal', since: iso(NOW), to: iso(T1), fetched_at: iso(T1), complete: false, state: 'forbidden', keys: [] }] });
    h.clock.now = T2;
    await h.drain();
    expect(await states('ozon.reviews')).toEqual(['skipped forbidden']);
  });
});

// Guards older than these tests: each test turns red without its guard.
describe('guards of a set', () => {
  const request = { filter: { since: iso(later(-day)), to: iso(T1) }, with: { analytics_data: true, financial_data: true }, limit: 1 };
  const page = (cursor: string, id: string, next: string): Answer => ({ request: { ...request, cursor }, payload: { postings: [posting(id)], cursor: next, has_next: next !== '' } });
  const apply = async (answers: Answer[]): Promise<[string[], number]> => {
    const h = await shop(1);
    send(h, T1, [{ dataset: 'seller.postings_fbo', since: request.filter.since, to: request.filter.to, answers }]);
    await h.drain();
    return [await states('ozon.postings_fbo'), await count('core.order_line')];
  };
  const refused = [['refused incomplete'], 0];

  it('a whole chain is applied', async () => {
    expect(await apply([page('', 'p-1', 'b'), page('b', 'p-2', 'c'), page('c', 'p-3', '')])).toEqual([['applied'], 3]);
  });
  it('the first page is missing', async () => {
    expect(await apply([page('b', 'p-2', 'c'), page('c', 'p-3', '')])).toEqual(refused);
  });
  it('a page in the middle is missing: the next token is compared', async () => {
    expect(await apply([page('', 'p-1', 'b'), page('c', 'p-3', '')])).toEqual(refused);
  });
  it('the last page still says there are more', async () => {
    expect(await apply([page('', 'p-1', 'b'), page('b', 'p-2', 'c')])).toEqual(refused);
  });

  describe('a cursor that comes again: no job can read past it, so nothing is written', () => {
    const w = { since: iso(later(-day)), to: iso(T1) };
    const product = (id: string): object => ({ product_id: Number(id), offer_id: `B-${id}` });
    /** Per list: its request, and its answer with one row and the cursor of the next page ('' – the last one). */
    const lists: Record<string, { job: string; table: string; unit?: object; first?: unknown; request: object; token: string; answer: (id: string, next: string) => object }> = {
      'seller.prices': {
        job: 'ozon.prices', table: 'core.price_snapshot', request: { filter: { visibility: 'ALL' }, limit: 1 }, token: 'cursor',
        answer: (id, next) => ({ items: [{ ...product(id), price: { price: '5' } }], cursor: next }),
      },
      'seller.stocks_fbs': {
        job: 'ozon.stocks_fbs', table: 'core.stock_snapshot', request: { sku: ['100001'], limit: 1 }, token: 'cursor',
        answer: (id, next) => ({ products: [{ sku: 100_001, warehouse_id: id, warehouse_name: `Свой ${id}`, present: 5, reserved: 0 }], cursor: next, has_next: next !== '' }),
      },
      'seller.postings_fbo': {
        job: 'ozon.postings_fbo', table: 'core.order_line', unit: w, request, token: 'cursor',
        answer: (id, next) => ({ postings: [posting(`p-${id}`)], cursor: next, has_next: next !== '' }),
      },
      'seller.accrual_by_day': {
        job: 'ozon.finance', table: 'core.finance_line', unit: { date: '2026-11-25' }, request: { date: '2026-11-25' }, token: 'last_id',
        answer: (id, next) => ({ accruals: [{ accrual_id: id, accrued_category: 'NON_ITEM', total_amount: '-7.00', non_item_fee: { type_id: 3, accrued: '-7.00' } }], last_id: next }),
      },
      'seller.reviews': {
        job: 'ozon.reviews', table: 'core.review', unit: w, request: { filters: { published_from: w.since, published_to: w.to }, limit: 1 }, token: 'last_id',
        answer: (id, next) => ({ reviews: [{ id, sku: 100_001, text: 'Отзыв', rating: 5, comments_amount: 0, published_at: iso(NOW) }], has_next: next !== '', last_id: next }),
      },
    };
    const CHAINS: [string, string[], 'applied' | 'refused incomplete'][] = [
      ['no cursor twice', ['a', 'b', 'c', ''], 'applied'],
      ['the same one again', ['a', 'a', 'c', ''], 'refused incomplete'],
      ['one from before', ['a', 'b', 'a', 'c', ''], 'refused incomplete'],
      ['back to the first page', ['a', '0', 'c', ''], 'refused incomplete'],
    ];
    it.each(Object.keys(lists).flatMap((d) => CHAINS.map((c) => [d, ...c] as const)))('%s, %s', async (dataset, _name, next, status) => {
      const h = await shop(6);
      const l = lists[dataset] as (typeof lists)[string];
      const answers = next.map((n, i) => ({ request: { ...l.request, [l.token]: i === 0 ? '' : next[i - 1] }, payload: l.answer(String(i + 1), n) }));
      if (l.job === 'ozon.finance') send(h, NOW, [{ dataset: 'seller.accrual_types', answers: [{ request: {}, payload: { accrual_types: [{ id: 3, name: 'Логистика' }] } }] }]);
      send(h, T1, [{ dataset: dataset as keyof typeof PATHS, ...l.unit, answers }]);
      await h.drain();
      expect(await states(l.job)).toEqual([status]);
      expect(await count(l.table)).toBe(status === 'applied' ? next.length : 0);
    });

    it.each([['last_id', 'seller.product_list']] as const)('%s of %s: the list and its cards', async (token, dataset) => {
      const h = await ingestHarness(db, bigShop(1));
      open.push(h);
      const pages = ['a', 'a', ''].map((n, i, all) => ({ request: { filter: { visibility: 'ALL' }, limit: 1, [token]: i === 0 ? '' : all[i - 1] }, payload: { result: { items: [product(String(i + 1))], last_id: n } } }));
      const cards = { request: { product_id: ['1', '2', '3'] }, payload: { items: ['1', '2', '3'].map((id) => ({ id: Number(id), offer_id: `B-${id}`, name: id, sku: 100_000 + Number(id) })) } };
      send(h, T1, [{ dataset, answers: pages }, { dataset: 'seller.product_info', answers: [cards] }]);
      await h.drain();
      expect(await states('ozon.products')).toEqual(['refused incomplete']);
      expect(await count('core.product')).toBe(0);
    });

    // The cursor of the returns is the last row of a page: pages of the collector, or the ones cut for the job.
    const returns = async (limit: number, pages: number[][]): Promise<[string[], number]> => {
      const h = await shop(1);
      const filter = { visual_status_change_moment: { time_from: w.since, time_to: w.to } };
      const answers = pages.map((ids, i) => ({
        request: { filter, limit, last_id: i === 0 ? 0 : pages[i - 1]?.at(-1) },
        payload: {
          returns: ids.map((id) => ({ id, type: 'ClientReturn', posting_number: `fbo-${id}-${i}`, product: { sku: 100_001, quantity: 1, price: { price: 10 } }, visual: { change_moment: iso(NOW) } })),
          has_next: i < pages.length - 1,
        },
      }));
      send(h, T1, [{ dataset: 'seller.returns', ...w, answers }]);
      await h.drain();
      return [await states('ozon.returns'), await count('core.sale_event')];
    };
    const ids = (from: number, n: number): number[] => Array.from({ length: n }, (_, i) => from + i);
    it('seller.returns, the same last row again', async () => {
      expect(await returns(500, [[1, 5], [4, 5], [6]])).toEqual([['refused incomplete'], 0]);
    });
    it('seller.returns, rows that come twice end two pages of the job alike', async () => {
      // Row 500 of the whole list and row 1000 have one id, though no page of the collector ends with it twice.
      const rows = [...ids(1, 499), 9999, ...ids(501, 499), 9999, ...ids(1001, 100)];
      const pages = [rows.slice(0, 300), rows.slice(300, 600), rows.slice(600, 900), rows.slice(900)];
      expect(await returns(300, pages)).toEqual([['refused incomplete'], 0]);
    });
  });

  it('a day of the ledger asked for another date', async () => {
    const h = await shop(1);
    const types = { request: {}, payload: { accrual_types: [{ id: 3, name: 'Логистика' }] } };
    const ledger = { request: { date: '2026-11-24', last_id: '' }, payload: { accruals: [{ accrual_id: 'n1', accrued_category: 'NON_ITEM', total_amount: '-7.00', non_item_fee: { type_id: 3, accrued: '-7.00' } }], last_id: '' } };
    send(h, T1, [{ dataset: 'seller.accrual_types', answers: [types] }, { dataset: 'seller.accrual_by_day', date: '2026-11-25', answers: [ledger] }]);
    await h.drain();
    expect(await states('ozon.finance')).toEqual(['refused request_mismatch']);
    expect(await count('core.finance_line')).toBe(0);
  });
});
