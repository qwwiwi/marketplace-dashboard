// When stored Ozon rows get or change their product, the marts of all their days follow by
// themselves, however old they are. No test here starts mart.recompute: what the worker leaves is
// compared with a full recompute of the same database. Every figure is invented.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { enqueueBackfill, runNextBackfill } from '../src/backfill.ts';
import { recomputeMarts } from '../src/jobs/mart.ts';
import { runJob, type WorkerDeps } from '../src/runner.ts';
import { loadSchedule, Scheduler } from '../src/scheduler.ts';
import { addDays, mskDate } from '../src/time.ts';
import type { RunOptions } from './golden-outbox.ts';
import { FakeWb, harness, NOW, OZ, resetDb, testDb, wbOnFixtures } from './helpers.ts';
import { hours, ingestHarness, later, startWorker, type IngestHarness } from './ingest-helpers.ts';

const db = testDb();
const open: IngestHarness[] = [];
beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});
afterEach(async () => {
  for (const h of open.splice(0)) h.clean();
  if (!db.skip) await cure();
});
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

const TODAY = mskDate(NOW);
const ago = (n: number): string => addDays(TODAY, -n);
const daysAgo = (n: number): Date => later(-hours(24 * n));
const rub = (n: number): object => ({ amount: String(n), currency: 'RUB' });

interface Card { id: number; offer: string; sku: number }
/** A sale `d` days ago: its posting, its accrual or its return. */
interface Sale { n: string; offer: string; sku: number; price: number; d: number }

class Shop {
  cards: Card[] = [];
  sales: Sale[] = [];
  bought: Sale[] = [];
  returned: Sale[] = [];
  readonly oz = new FakeWb();

  constructor(x: Partial<Pick<Shop, 'cards' | 'sales' | 'bought' | 'returned'>>) {
    Object.assign(this, x);
    type Body = Record<string, unknown> & { filter?: Record<string, unknown>; product_id?: unknown[]; last_id?: string };
    const on = (path: string, f: (b: Body) => unknown): void => void this.oz.on('POST', `${OZ.seller}${path}`, (c) => ({ json: f(c.body as Body) }));
    const at = (s: Sale): string => `${ago(s.d)}T08:00:00Z`;
    const within = (s: Sale, from: unknown, to: unknown): boolean => Date.parse(at(s)) >= Date.parse(String(from)) && Date.parse(at(s)) < Date.parse(String(to));
    on('/v3/product/list', (b) => ({ result: b.last_id ? { items: [], last_id: '' } : { items: this.cards.map((p) => ({ product_id: p.id, offer_id: p.offer })), last_id: '' } }));
    on('/v3/product/info/list', (b) => ({
      items: this.cards.filter((p) => (b.product_id ?? []).map(Number).includes(p.id)).map((p) => ({ id: p.id, offer_id: p.offer, name: `Товар ${p.id}`, sku: p.sku })),
    }));
    on('/v3/posting/fbo/list', (b) => ({
      postings: this.sales.filter((s) => within(s, b.filter?.since, b.filter?.to)).map((s) => ({
        posting_number: s.n, status: 'delivered', created_at: at(s), products: [{ sku: s.sku, offer_id: s.offer, quantity: 1, price: String(s.price) }],
        financial_data: { products: [{ product_id: s.sku, quantity: 1, price: rub(s.price) }] },
      })),
      cursor: '', has_next: false,
    }));
    on('/v1/finance/accrual/types', () => ({ accrual_types: [{ id: 3, name: 'Логистика' }] }));
    on('/v1/finance/accrual/by-day', (b) => ({
      accruals: this.bought.filter((s) => ago(s.d) === b.date).map((s, i) => ({
        accrual_id: `${String(b.date)}-${i}`, total_amount: rub(s.price), unit_number: s.n, accrued_category: 'POSTING',
        posting: { posting_number: s.n, products: [{ sku: s.sku, quantity: 1, commission: { sale_amount: rub(s.price) } }] },
      })),
      last_id: '',
    }));
    on('/v1/returns/list', (b) => {
      const w = b.filter?.visual_status_change_moment as Record<string, string>;
      return {
        returns: this.returned.filter((s) => within(s, w.time_from, w.time_to)).map((s) => ({
          id: s.d, type: 'ClientReturn', posting_number: s.n, product: { sku: s.sku, quantity: 1, price: { price: s.price, currency_code: 'RUB' } }, logistic: { return_date: at(s) },
        })),
        has_next: false,
      };
    });
  }
}

const MUG: Card = { id: 601, offer: 'MUG-1', sku: 7001 };
const CAP: Card = { id: 602, offer: 'CAP-1', sku: 7002 };
const mug = (n: string, d: number, price = 480): Sale => ({ n, offer: 'MUG-1', sku: 6001, price, d });
const cap = (n: string, d: number, price = 5000): Sale => ({ n, offer: 'CAP-1', sku: 6002, price, d });

type Table = Record<string, unknown>[];
/** What the marts say; days of nothing are not compared: a full recompute writes a row of zeros for each. */
async function marts(): Promise<Record<string, Table>> {
  const read = async (table: string, order: string, where = 'true'): Promise<Table> =>
    (await db.admin.unsafe<Table>(`select m.*, m.day::text as day from ${table} m where ${where} order by ${order}`)).map(({ computed_at: _at, ...r }) => r);
  const some = 'orders_qty <> 0 or buyouts_qty <> 0 or returns_qty <> 0 or ad_spend <> 0 or coalesce(payout, 0) <> 0';
  return {
    product: await read('mart.product_day', 'm.day, product_id'),
    account: await read('mart.account_day', 'm.day, account_id', some),
    total: await read('mart.total_day', 'm.day', some),
  };
}
async function martsAreRight(): Promise<void> {
  const got = await marts();
  await recomputeMarts({ sql: db.sql }, ago(120), TODAY);
  expect(got).toEqual(await marts());
}
/** The days a product has in the marts, as days ago. */
async function daysOf(id: number): Promise<number[]> {
  const rows = await db.admin<{ n: number }[]>`
    select ${TODAY}::date - m.day as n from mart.product_day m join core.product p on p.id = m.product_id where p.external_id = ${String(id)} order by 1`;
  return rows.map((r) => r.n);
}
/** Recomputes nobody planned. */
const martRuns = async (): Promise<number> => (await db.admin`select 1 from ops.sync_run where job = 'mart.recompute' and mode = 'backfill'`).length;
const queue = async (): Promise<object[]> => (await db.admin`select * from ops.backfill_task order by id`).map((r) => ({ ...r }));
const openTasks = async (): Promise<number> => (await db.admin`select 1 from ops.backfill_task where status <> 'done'`).length;
const waiting = async (): Promise<object[]> =>
  (await db.admin`select job, status, attempts from ops.backfill_task where status <> 'done' order by id`).map((r) => ({ ...r }));
/** The jobs the queue ran, in order. */
const queueRuns = async (): Promise<string[]> =>
  (await db.admin<{ job: string }[]>`select job from ops.sync_run where mode = 'backfill' order by id`).map((r) => r.job);

/** Postgres refuses every new row of the table, or those `when` names. */
async function refuse(table: string, when = 'true'): Promise<void> {
  await db.admin.unsafe(`create function public.t_poison() returns trigger language plpgsql as $f$ begin raise exception 'poison'; end $f$`);
  await db.admin.unsafe(`create trigger t_poison before insert on ${table} for each row when (${when}) execute function public.t_poison()`);
}
const cure = (): Promise<unknown> => db.admin.unsafe('drop function if exists public.t_poison() cascade');

/** The marts cannot be written while `work` runs. */
async function whileMartsWait(work: () => Promise<void>): Promise<void> {
  await db.admin.begin(async (tx) => {
    await tx`lock table mart.product_day in access exclusive mode`;
    await work();
  });
}
async function untilAMartWaits(): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if ((await db.admin`select 1 from pg_stat_activity where usename = 'mpdash_sync' and wait_event_type = 'Lock'`).length > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no recompute has started');
}

describe('from a collector', () => {
  const PRODUCTS = ['seller.product_list', 'seller.product_info', 'seller.accrual_types'];
  const history: Pick<RunOptions, 'mode' | 'units'> = { mode: 'full', units: (u) => u.map((x) => ({ ...x, mode: 'backfill' })) };
  let sets = 0;
  async function start(shop: Shop): Promise<IngestHarness> {
    sets = 0;
    const h = await ingestHarness(db, shop.oz);
    h.outbox.dedupe = false;
    open.push(h);
    return h;
  }
  /** One set of history that ends `back` days ago, and what the worker does about it. */
  async function load(h: IngestHarness, dataset: string, back: number, financeDays = 14): Promise<void> {
    await h.collector.run(later(++sets * 60_000), { only: [dataset], ...history, financeDays, until: daysAgo(back) });
    h.clock.now = later((sets + 1) * 60_000);
    await h.drain();
  }
  async function products(h: IngestHarness, at: Date): Promise<void> {
    await h.collector.run(at, { only: PRODUCTS });
    h.clock.now = later(60_000, at);
    await h.drain();
  }
  /** 90 days of everything, the orders by month, the oldest first. */
  async function everything(h: IngestHarness): Promise<void> {
    await products(h, later(-hours(1)));
    for (const back of [60, 30, 0]) await load(h, 'seller.postings_fbo', back);
    await load(h, 'seller.accrual_by_day', 0, 89);
    for (const back of [75, 61, 47, 33, 19, 5]) await load(h, 'seller.returns', back);
  }

  it('E: the money first, then one old month of orders that teaches the sku', async () => {
    const h = await start(new Shop({ cards: [MUG], sales: [mug('1', 70)], bought: [mug('1', 64), mug('2', 45)], returned: [mug('1', 50)] }));
    await products(h, later(-hours(1)));
    await load(h, 'seller.accrual_by_day', 0, 89);
    await load(h, 'seller.returns', 45);
    expect(await daysOf(601)).toEqual([]);
    await load(h, 'seller.postings_fbo', 60);
    expect(await daysOf(601)).toEqual([45, 50, 64, 70]);
    await martsAreRight();
  });

  it('H: the history by month, the newest first', async () => {
    const h = await start(new Shop({ cards: [MUG], sales: [mug('1', 62)], bought: [mug('1', 56)], returned: [mug('1', 50)] }));
    await products(h, later(-hours(1)));
    await h.collector.run(NOW, { only: ['seller.postings_fbo'] });
    await h.drain();
    await load(h, 'seller.accrual_by_day', 0, 89);
    await load(h, 'seller.returns', 45);
    for (const back of [0, 30, 60]) await load(h, 'seller.postings_fbo', back);
    expect(await daysOf(601)).toEqual([50, 56, 62]);
    await martsAreRight();
  });

  it('F2: a card that enters the list after the history', async () => {
    const shop = new Shop({ cards: [MUG], sales: [cap('1', 80), cap('2', 60), mug('3', 5)], bought: [cap('1', 78)], returned: [cap('1', 70)] });
    const h = await start(shop);
    await everything(h);
    expect(await daysOf(602)).toEqual([]);
    shop.cards = [MUG, CAP];
    await products(h, later(hours(1)));
    expect(await daysOf(602)).toEqual([60, 70, 78, 80]);
    await martsAreRight();
  });

  it('G: an article that goes to another product takes its days along; the same list again is no work', async () => {
    const shop = new Shop({ cards: [MUG, CAP], sales: [mug('1', 80), mug('2', 60), mug('3', 5), cap('4', 60)], bought: [mug('1', 78)], returned: [mug('1', 70)] });
    const h = await start(shop);
    await everything(h);
    expect(await daysOf(601)).toEqual([5, 60, 70, 78, 80]);
    shop.cards = [{ ...MUG, offer: 'MUG-OLD' }, CAP, { id: 603, offer: 'MUG-1', sku: 7003 }];
    await products(h, later(hours(1)));
    expect(await daysOf(601)).toEqual([]);
    expect(await daysOf(603)).toEqual([5, 60, 70, 78, 80]);
    expect(await daysOf(602)).toEqual([60]);
    const before = [await queue(), await martRuns()];
    await products(h, later(hours(2)));
    expect([await queue(), await martRuns()]).toEqual(before);
    await martsAreRight();
  });

  it.each(['pending', 'running'])('a %s WB history window, which `worker ingest` does not run, holds no recompute of linked days', async (status) => {
    const shop = new Shop({ cards: [MUG], sales: [cap('1', 80), cap('2', 60)] });
    const h = await start(shop);
    await everything(h);
    // The month of both sales: the WB recompute and the one of the linked rows have the same dates.
    await enqueueBackfill(db.sql, 'wb', 'wb.finance', '2026-09-01', '2026-09-30', h.clock.now);
    await db.admin`update ops.backfill_task set status = ${status} where job = 'wb.finance'`;
    shop.cards = [MUG, CAP];
    await products(h, later(hours(1)));
    expect(await daysOf(602)).toEqual([60, 80]);
    // The WB window and its own recompute stay queued, untouched.
    expect(await waiting()).toEqual([
      { job: 'wb.finance', status, attempts: 0 },
      { job: 'mart.recompute', status: 'pending', attempts: 0 },
    ]);
    await martsAreRight();
  });

  it('a worker killed after the links and before the marts: the next one computes them', async () => {
    const shop = new Shop({ cards: [MUG], sales: [cap('1', 80), cap('2', 60)] });
    const h = await start(shop);
    await everything(h);
    shop.cards = [MUG, CAP];
    await h.collector.run(later(hours(1)), { only: PRODUCTS });
    const linked = async (): Promise<boolean> => (await db.admin`select 1 from core.order_line where product_id is not null`).length === 2;
    await whileMartsWait(async () => {
      expect(await startWorker(db, h.outbox.dir, 250, 1, linked)).toEqual([false]);
      // The database must not finish a statement of the dead worker.
      await db.admin`select pg_terminate_backend(pid) from pg_stat_activity where usename = 'mpdash_sync'`;
    });
    expect(await linked()).toBe(true);
    expect(await daysOf(602)).toEqual([]);
    expect(await startWorker(db, h.outbox.dir, 250, 1)).toEqual([true]);
    expect(await daysOf(602)).toEqual([60, 80]);
    await martsAreRight();
  }, 120_000);
});

describe('asked by the worker itself', () => {
  const none = loadSchedule({ entries: [] });
  /** What the worker does between two planned jobs, until nothing is left. */
  async function idle(deps: WorkerDeps): Promise<void> {
    const s = new Scheduler(deps, none);
    for (let i = 0; i < 50; i++) if (!(await s.step())) return;
    throw new Error('the worker does not come to rest');
  }
  const list = async (deps: WorkerDeps): Promise<void> => void expect((await runJob(deps, 'ozon.products', 'nightly')).status).toBe('ok');
  /** 90 days of a shop; its second card enters the list with the next load. */
  async function loaded(): Promise<{ shop: Shop; deps: WorkerDeps }> {
    const shop = new Shop({ cards: [MUG], sales: [cap('1', 80), cap('2', 60), mug('3', 5)], bought: [cap('1', 78)], returned: [cap('1', 70)] });
    const { deps } = await harness(db, wbOnFixtures(), undefined, shop.oz);
    await list(deps);
    for (const job of ['ozon.finance', 'ozon.returns', 'ozon.postings_fbo']) await enqueueBackfill(db.sql, 'ozon', job, ago(89), TODAY, deps.now());
    await idle(deps);
    expect(await daysOf(602)).toEqual([]);
    shop.cards = [MUG, CAP];
    return { shop, deps };
  }

  it('a product list that links rows 60 and 80 days old; the same list again is no work', async () => {
    const { deps } = await loaded();
    // Ads of the old sku on a day of their own.
    await db.admin`
      insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, spend)
      values (${deps.ozonAccountId ?? 0}, 'c1', ${ago(50)}, '6002', 5)`;
    await list(deps);
    await idle(deps);
    expect(await daysOf(602)).toEqual([50, 60, 70, 78, 80]);
    const before = [await queue(), await martRuns()];
    await list(deps);
    await idle(deps);
    expect([await queue(), await martRuns()]).toEqual(before);
    await martsAreRight();
  });

  it.each(['pending', 'running'])('the linked days wait for a %s Ozon window over them', async (status) => {
    const { deps } = await loaded();
    await enqueueBackfill(db.sql, 'ozon', 'ozon.returns', '2026-09-01', '2026-09-30', deps.now());
    await db.admin`update ops.backfill_task set status = ${status} where job = 'ozon.returns' and status <> 'done'`;
    await list(deps);
    const before = (await queueRuns()).length;
    expect(await runNextBackfill(deps, 'mart.recompute')).toBeNull();
    expect(await daysOf(602)).toEqual([]);
    // The window gets its turn first, the recompute after it.
    await db.admin`update ops.backfill_task set status = 'pending' where job = 'ozon.returns' and status <> 'done'`;
    await idle(deps);
    expect((await queueRuns()).slice(before)).toEqual(['ozon.returns', 'mart.recompute']);
    expect(await openTasks()).toBe(0);
    expect(await daysOf(602)).toEqual([60, 70, 78, 80]);
  });

  it('the linked days wait for an Ozon Performance window too: it is the same marketplace', async () => {
    const { deps } = await loaded();
    await enqueueBackfill(db.sql, 'ozon_perf', 'ozon_perf.ads', '2026-09-01', '2026-09-30', deps.now());
    await db.admin`update ops.backfill_task set status = 'running' where job = 'ozon_perf.ads'`;
    await list(deps);
    expect(await runNextBackfill(deps, 'mart.recompute')).toBeNull();
    expect(await daysOf(602)).toEqual([]);
    // Its holder finishes it.
    await db.admin`update ops.backfill_task set status = 'done' where job = 'ozon_perf.ads'`;
    await idle(deps);
    expect(await daysOf(602)).toEqual([60, 70, 78, 80]);
  });

  it('each marketplace waits for its own windows only, and keeps its recompute until they are done', async () => {
    const { deps } = await harness(db, wbOnFixtures(), undefined, new Shop({ cards: [MUG] }).oz);
    await enqueueBackfill(db.sql, 'ozon', 'ozon.returns', '2026-11-01', TODAY, deps.now());
    await enqueueBackfill(db.sql, 'wb', 'wb.orders', '2026-11-01', TODAY, deps.now());
    // Another worker holds the Ozon window.
    await db.admin`update ops.backfill_task set status = 'running' where job = 'ozon.returns'`;
    await idle(deps);
    expect(await queueRuns()).toEqual(['wb.orders', 'mart.recompute']);
    expect(await waiting()).toEqual([
      { job: 'ozon.returns', status: 'running', attempts: 0 },
      { job: 'mart.recompute', status: 'pending', attempts: 0 },
    ]);
    await db.admin`update ops.backfill_task set status = 'pending' where job = 'ozon.returns'`;
    await idle(deps);
    expect(await queueRuns()).toEqual(['wb.orders', 'mart.recompute', 'ozon.returns', 'mart.recompute']);
    expect(await openTasks()).toBe(0);
  });

  // 1 October in Moscow, still September in UTC: the only row of its month.
  const AT = '2026-09-30T22:30:00Z';
  it.each([
    ['an order', `core.order_line (account_id, marketplace, order_key, ordered_at, quantity, price_seller, status) values ($1, 'ozon', '1:6002', '${AT}', 1, 100, 'ordered')`],
    ['a return', `core.sale_event (account_id, marketplace, event_key, event_type, order_key, event_at, quantity, amount_buyer) values ($1, 'ozon', 'ret:1', 'return', '1:6002', '${AT}', 1, -100)`],
    ['a fee', `core.finance_line (account_id, marketplace, line_key, operation_date, category, source_type, amount) values ($1, 'ozon', 'oza:2026-10-01:1:item:3:6002', '2026-10-01', 'logistics', 'x', -5)`],
    ['ads', `core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, spend) values ($1, 'c1', '2026-10-01', '6002', 5)`],
  ])('%s alone takes its Moscow day along', async (_name, row) => {
    const shop = new Shop({ cards: [MUG] });
    const { deps } = await harness(db, wbOnFixtures(), undefined, shop.oz);
    await list(deps);
    await db.admin.unsafe(`insert into ${row}`, [deps.ozonAccountId ?? 0]);
    shop.cards = [MUG, { ...CAP, sku: 6002 }];
    await list(deps);
    await idle(deps);
    expect(await daysOf(602)).toEqual([57]);
    await martsAreRight();
  });

  it('an order of today that teaches the sku of old money', async () => {
    const shop = new Shop({ cards: [MUG], bought: [mug('1', 78)], returned: [mug('1', 70)] });
    const { deps } = await harness(db, wbOnFixtures(), undefined, shop.oz);
    await list(deps);
    for (const job of ['ozon.finance', 'ozon.returns']) await enqueueBackfill(db.sql, 'ozon', job, ago(89), TODAY, deps.now());
    await idle(deps);
    shop.sales = [mug('9', 0)];
    expect((await runJob(deps, 'ozon.postings_fbo', 'hourly')).status).toBe('ok');
    await idle(deps);
    expect(await daysOf(601)).toEqual([0, 70, 78]);
    await martsAreRight();
  });

  it('a failed recompute is tried again until it goes through, and does not keep the worker busy', async () => {
    const { deps } = await loaded();
    await refuse('mart.product_day');
    await list(deps);
    for (let i = 0; i < 8; i++) {
      const before = await martRuns();
      await idle(deps);
      // One month is touched: one try, then the worker is free for other work.
      expect(await martRuns()).toBe(before + 1);
      expect(await openTasks()).toBe(1);
      // Its time has come.
      await db.admin`update ops.backfill_task set retry_at = now() where status = 'error'`;
    }
    await cure();
    await idle(deps);
    expect(await openTasks()).toBe(0);
    expect(await daysOf(602)).toEqual([60, 70, 78, 80]);
    await martsAreRight();
  });

  it('links whose days cannot be stored are not stored either', async () => {
    const { deps } = await loaded();
    await refuse('ops.backfill_task');
    expect((await runJob(deps, 'ozon.products', 'nightly')).error).toBe('db_error');
    expect(await db.admin`select 1 from core.order_line where product_id is not null`).toHaveLength(1);
    await cure();
    await list(deps);
    await idle(deps);
    expect(await daysOf(602)).toEqual([60, 70, 78, 80]);
    await martsAreRight();
  });

  it('rows linked while their month is being computed: it is computed once more', async () => {
    const { shop, deps } = await loaded();
    await list(deps);
    let first: Promise<unknown> = Promise.resolve();
    await whileMartsWait(async () => {
      first = runNextBackfill(deps);
      await untilAMartWaits();
      shop.cards = [MUG, { ...CAP, offer: 'CAP-OLD' }, { id: 603, offer: 'CAP-1', sku: 7003 }];
      await list(deps);
    });
    await first;
    expect(await openTasks()).toBe(1);
    await idle(deps);
    expect(await daysOf(603)).toEqual([60, 70, 78, 80]);
    expect(await daysOf(602)).toEqual([]);
    await martsAreRight();
  });

  const SEPTEMBER = ['2026-09-01', '2026-09-30'] as const;

  it('a history window asked for while the recompute of its days runs: they are computed once more', async () => {
    const { shop, deps } = await loaded();
    await enqueueBackfill(db.sql, 'ozon', 'ozon.postings_fbo', ...SEPTEMBER, deps.now());
    const before = (await queueRuns()).length;
    await runNextBackfill(deps);
    const returns = async (): Promise<number> =>
      (await db.admin<{ n: number }[]>`select coalesce(sum(returns_qty), 0)::int as n from mart.product_day where day = ${ago(62)}`)[0]?.n ?? 0;
    let first: Promise<unknown> = Promise.resolve();
    await whileMartsWait(async () => {
      first = runNextBackfill(deps);
      await untilAMartWaits();
      // A return nobody has loaded yet, 62 days old: no planned recompute reaches that far.
      shop.returned = [...shop.returned, mug('7', 62)];
      // Only the data window counts: the recompute row was queued before.
      expect(await enqueueBackfill(db.sql, 'ozon', 'ozon.returns', ...SEPTEMBER, deps.now())).toBe(1);
    });
    await first;
    expect(await returns()).toBe(0);
    await idle(deps);
    expect(await returns()).toBe(1);
    expect((await queueRuns()).slice(before)).toEqual(['ozon.postings_fbo', 'mart.recompute', 'ozon.returns', 'mart.recompute']);
    expect(await openTasks()).toBe(0);
    await martsAreRight();
  });

  it('a recompute asked for by hand while it runs is run once more', async () => {
    const ask = (): Promise<number> => enqueueBackfill(db.sql, 'mart', 'mart.recompute', ...SEPTEMBER, NOW);
    expect(await ask()).toBe(1);
    await db.admin`update ops.backfill_task set status = 'running', attempts = 1`;
    expect(await ask()).toBe(0);
    expect(await db.admin`select status, attempts, rev from ops.backfill_task`).toEqual([{ status: 'pending', attempts: 0, rev: 1 }]);
  });

  it('the windows and their recompute are queued together or not at all', async () => {
    await refuse('ops.backfill_task', `new.job = 'mart.recompute'`);
    await expect(enqueueBackfill(db.sql, 'wb', 'wb.finance', '2026-08-01', '2026-09-30', NOW)).rejects.toThrow('poison');
    expect(await queue()).toEqual([]);
  });

  it('with nothing running: rows, order and counts; a window already queued or running is left as it is', async () => {
    const ask = (): Promise<number> => enqueueBackfill(db.sql, 'wb', 'wb.finance', '2026-08-01', '2026-09-30', NOW);
    const rows = async (): Promise<string[]> =>
      (await db.admin<{ row: string }[]>`
        select concat_ws(' ', source, job, window_from, window_to, status, attempts) as row from ops.backfill_task order by id`).map((r) => r.row);
    const queued = [
      'wb wb.finance 2026-09-01 2026-09-30 pending 0',
      'wb wb.finance 2026-08-01 2026-08-31 pending 0',
      'mart:wb mart.recompute 2026-09-01 2026-09-30 pending 0',
      'mart:wb mart.recompute 2026-08-01 2026-08-31 pending 0',
    ];
    expect(await ask()).toBe(4);
    expect(await rows()).toEqual(queued);
    expect(await ask()).toBe(0);
    expect(await rows()).toEqual(queued);
    await db.admin`update ops.backfill_task set status = 'running', attempts = 2 where job = 'wb.finance'`;
    expect(await ask()).toBe(0);
    expect(await db.admin`select status, attempts, rev from ops.backfill_task where job = 'wb.finance'`).toEqual([
      { status: 'running', attempts: 2, rev: 0 },
      { status: 'running', attempts: 2, rev: 0 },
    ]);
    await db.admin`update ops.backfill_task set status = 'done'`;
    expect(await ask()).toBe(4);
    expect(await rows()).toEqual(queued);
  });

  it('a worker that died while it computed them: the next one starts over', async () => {
    const { deps } = await loaded();
    await list(deps);
    await db.admin`update ops.backfill_task set status = 'running', attempts = 1 where status = 'pending'`;
    await idle(deps);
    expect(await daysOf(602)).toEqual([60, 70, 78, 80]);
    await martsAreRight();
  });
});
