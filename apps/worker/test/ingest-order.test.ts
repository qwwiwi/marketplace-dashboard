// MPDASH_OZON_SOURCE=ingest, the order of things: the newer answer wins whatever comes first, a set
// that breaks the worker does not stop the others, nothing is loaded before the products, and the
// stock of a shop does not hang on one product.
import { gunzipSync } from 'node:zlib';

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ManifestUnit, RunOptions } from './golden-outbox.ts';
import { FakeWb, NOW, OZ, resetDb, testDb } from './helpers.ts';
import { hours, ingestHarness, later, startWorker, tables, type IngestHarness } from './ingest-helpers.ts';

const db = testDb();
const open: IngestHarness[] = [];

beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});
afterEach(async () => {
  for (const h of open.splice(0)) h.clean();
  if (db.skip) return;
  await cure();
});
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

interface Posting {
  n: string;
  at: string;
  status: string;
  /** Price in financial_data (100); null: the answer has none, and products[].price is a stand-in. */
  price?: number | null;
}

/** A shop whose answers change between two runs; every list is cut to the window it is asked for. */
class Shop {
  readonly oz = new FakeWb();
  /** Product id -> its skus. */
  products = new Map<number, number[]>([[1, [101]], [2, [102]]]);
  postings: Posting[] = [];
  /** `date`: return_date, the day of the event whatever the status does later. */
  returns: { id: number; at: string; price: number; date?: string }[] = [];
  views: Record<string, number> = {};
  stocks: { sku: number; at: string; n: number }[] = [];
  accrued = '-5.00';

  constructor() {
    type Body = Record<string, unknown> & { filter?: Record<string, unknown> };
    const on = (path: string, f: (b: Body) => unknown): void => void this.oz.on('POST', `${OZ.seller}${path}`, (c) => ({ json: f(c.body as Body) }));
    const within = (at: string, from: unknown, to: unknown): boolean => Date.parse(at) >= Date.parse(String(from)) && Date.parse(at) < Date.parse(String(to));
    on('/v3/product/list', (b) => ({
      result: b.last_id ? { items: [], last_id: '' } : { items: [...this.products.keys()].map((id) => ({ product_id: id, offer_id: `A-${id}` })), last_id: '', total: this.products.size },
    }));
    on('/v3/product/info/list', (b) => ({
      items: (b.product_id as string[]).map((id) => ({ id: Number(id), offer_id: `A-${id}`, name: `Товар ${id}`, sources: (this.products.get(Number(id)) ?? []).map((sku) => ({ sku })) })),
    }));
    on('/v3/posting/fbo/list', (b) => ({
      postings: this.postings.filter((p) => within(p.at, b.filter?.since, b.filter?.to)).map((p) => ({
        posting_number: p.n, status: p.status, created_at: p.at, products: [{ sku: 101, quantity: 1, price: '100.00' }],
        ...(p.price === null ? {} : { financial_data: { products: [{ product_id: 101, price: p.price ?? 100 }] } }),
      })),
      cursor: '', has_next: false,
    }));
    on('/v4/posting/fbs/list', () => ({
      postings: [{
        posting_number: 'fbs-1', status: 'delivering', created_at: '2026-11-26T08:00:00Z', products: [{ sku: 101, quantity: 1, price: '100.00' }],
        customer: { name: 'Имя Покупателя', phone: '+70000000000', address: { address_tail: 'Выдуманная улица, 1' } }, addressee: { name: 'Имя Получателя' },
      }],
      cursor: '', has_next: false,
    }));
    on('/v1/returns/list', (b) => {
      const w = b.filter?.visual_status_change_moment as Record<string, string>;
      return {
        returns: this.returns.filter((r) => within(r.at, w.time_from, w.time_to)).map((r) => ({
          id: r.id, type: 'ClientReturn', posting_number: `p-${r.id}`, product: { sku: 101, quantity: 1, price: { price: r.price } }, visual: { change_moment: r.at }, ...(r.date ? { logistic: { return_date: r.date } } : {}),
        })),
        has_next: false,
      };
    });
    on('/v1/analytics/data', (b) => ({
      result: { data: Object.entries(this.views).filter(([d]) => d >= String(b.date_from) && d <= String(b.date_to)).map(([d, n]) => ({ dimensions: [{ id: '101' }, { id: d }], metrics: [n, 1, 1, 100] })) },
    }));
    on('/v1/finance/accrual/types', () => ({ accrual_types: [{ id: 3, name: 'Логистика' }] }));
    on('/v1/finance/accrual/by-day', (b) => ({
      accruals: [{ accrual_id: `a-${String(b.date)}`, accrued_category: 'NON_ITEM', total_amount: { amount: this.accrued, currency: 'RUB' }, non_item_fee: { type_id: 3, accrued: this.accrued } }],
      last_id: '',
    }));
    on('/v1/analytics/stocks', (b) => ({
      items: this.stocks.filter((s) => (b.skus as string[]).map(Number).includes(s.sku)).map((s) => ({ sku: s.sku, warehouse_name: s.at, available_stock_count: s.n, return_from_customer_stock_count: 0 })),
    }));
  }
}

async function start(shop: Shop): Promise<IngestHarness> {
  const h = await ingestHarness(db, shop.oz);
  h.outbox.dedupe = false;
  open.push(h);
  return h;
}

/** Postgres refuses the rows that match, as it does with a value it cannot hold. */
async function refuses(table: string, when: string, code: string): Promise<void> {
  await db.admin.unsafe(`create function public.t_poison() returns trigger language plpgsql as $f$ begin raise exception 'poison' using errcode = '${code}'; end $f$`);
  await db.admin.unsafe(`create trigger t_poison before insert on ${table} for each row when (${when}) execute function public.t_poison()`);
}
const cure = (): Promise<unknown> => db.admin.unsafe('drop function if exists public.t_poison() cascade');

const PRODUCTS = ['seller.product_list', 'seller.product_info'] as const;
const history: Pick<RunOptions, 'mode' | 'units'> = { mode: 'full', units: (u) => u.map((x) => ({ ...x, mode: 'backfill' })) };
const states = (job: string): Promise<string[]> =>
  db.admin<{ s: string }[]>`select concat_ws(' ', status, reason) as s from ops.ingest_unit where job = ${job} order by fetched_at, scope`.then((r) => r.map((x) => x.s));
const value = async (text: string): Promise<unknown> => Object.values((await db.admin.unsafe<Record<string, unknown>[]>(text))[0] ?? {})[0];
const list = async (text: string): Promise<unknown[]> => [...(await db.admin.unsafe<Record<string, unknown>[]>(text))].map((r) => ({ ...r }));
const orders = async (): Promise<Record<string, string>> =>
  Object.fromEntries((await db.admin<{ k: string; s: string }[]>`select split_part(order_key, ':', 1) as k, status as s from core.order_line order by 1`).map((r) => [r.k, r.s]));
const lastRun = async (job: string): Promise<{ status: string; message: string | null } | undefined> =>
  (await db.admin<{ status: string; message: string | null }[]>`
    select status, ops.ingest_run_message(job, started_at) as message from ops.sync_run where job = ${job} order by started_at desc, id desc limit 1`).map((r) => ({ ...r }))[0];

describe('a history window that comes after newer data', () => {
  /** History fetched at NOW, a regular run a day for every change; the history reaches the cabinet last. */
  async function lateHistory(shop: Shop, dataset: string, changes: (() => void)[]): Promise<IngestHarness> {
    const h = await start(shop);
    await h.collector.run(later(-hours(1)), { only: [...PRODUCTS, 'seller.accrual_types'] });
    const old = await h.collector.run(NOW, { only: [dataset], ...history, financeDays: 2 });
    const release = h.outbox.hold((b) => b.run_id === old.runId);
    for (const [i, change] of changes.entries()) {
      change();
      await h.collector.run(later(hours(24 * (i + 1))), { only: [dataset], financeDays: 2 });
    }
    h.clock.now = later(hours(24 * changes.length) + 60_000);
    await h.drain();
    release();
    await h.drain();
    return h;
  }

  it('postings: no order goes back to an older state, the older days are filled', async () => {
    const shop = new Shop();
    shop.postings = [{ n: 'old', at: '2026-11-05T08:00:00Z', status: 'delivered' }, { n: 'p', at: '2026-11-26T08:00:00Z', status: 'delivering' }];
    const h = await lateHistory(shop, 'seller.postings_fbo', [() => (shop.postings = [{ n: 'p', at: '2026-11-26T08:00:00Z', status: 'cancelled' }])]);
    expect(await orders()).toEqual({ old: 'delivered', p: 'cancelled' });
    expect(await states('ozon.postings_fbo')).toEqual(['applied', 'applied']);
    expect(await list('select day::text as d, orders_qty::int as n, cancels_qty::int as c from mart.account_day where orders_qty > 0 order by day')).toEqual([
      { d: '2026-11-05', n: 1, c: 0 }, { d: '2026-11-26', n: 1, c: 1 },
    ]);
    // The status screen shows the time of the newer data, and nothing is left to do.
    expect(await value("select finished_at from ops.sync_run where job = 'ozon.postings_fbo' order by id desc limit 1")).toEqual(later(hours(24)));
    const runs = await value('select count(*)::int from ops.sync_run');
    h.restart();
    await h.drain();
    expect(await value('select count(*)::int from ops.sync_run')).toBe(runs);
  });

  it('a window put back over a still newer one is followed by that one', async () => {
    const shop = new Shop();
    const first = { n: 'first', at: '2026-11-26T08:00:00Z' };
    const second = { n: 'second', at: '2026-11-28T08:00:00Z' };
    shop.postings = [{ ...first, status: 'delivering' }];
    await lateHistory(shop, 'seller.postings_fbo', [
      () => (shop.postings = [{ ...first, status: 'cancelled' }, { ...second, status: 'delivering' }]),
      // This window has a day in common with the one before it, and none with the history.
      () => (shop.postings = [{ ...second, status: 'cancelled' }]),
      () => undefined,
    ]);
    expect(await orders()).toEqual({ first: 'cancelled', second: 'cancelled' });
  });

  it('a worker that died before the newer window was put back does it after the start', async () => {
    const shop = new Shop();
    shop.postings = [{ n: 'p', at: '2026-11-26T08:00:00Z', status: 'delivering' }];
    const h = await lateHistory(shop, 'seller.postings_fbo', [() => (shop.postings = [{ n: 'p', at: '2026-11-26T08:00:00Z', status: 'cancelled' }])]);
    // The state right after the job of the history window.
    await db.admin`update core.order_line set status = 'ordered'`;
    await db.admin`update ops.ingest_unit set status = 'loaded', wrote_no = wrote_no + 100 where mode = 'backfill'`;
    h.restart();
    await h.drain();
    expect(await orders()).toEqual({ p: 'cancelled' });
    expect(await states('ozon.postings_fbo')).toEqual(['applied', 'applied']);
  });

  it('newer answers that are kept no more cannot be put back: the history stays out', async () => {
    const shop = new Shop();
    shop.postings = [{ n: 'p', at: '2026-11-26T08:00:00Z', status: 'delivering' }];
    const h = await start(shop);
    await h.collector.run(later(-hours(1)), { only: PRODUCTS });
    const old = await h.collector.run(NOW, { only: ['seller.postings_fbo'], ...history });
    const release = h.outbox.hold((b) => b.run_id === old.runId);
    shop.postings = [{ n: 'p', at: '2026-11-26T08:00:00Z', status: 'cancelled' }];
    await h.collector.run(later(hours(24)), { only: ['seller.postings_fbo'] });
    h.clock.now = later(hours(24.1));
    await h.drain();
    await db.admin`delete from ops.ingest_batch where dataset = 'seller.postings_fbo'`;
    release();
    await h.drain();
    expect(await orders()).toEqual({ p: 'cancelled' });
    expect(await states('ozon.postings_fbo')).toEqual(['stale', 'applied']);
  });

  it('returns: the newer sum stays, the older days are filled', async () => {
    const shop = new Shop();
    shop.returns = [{ id: 1, at: '2026-11-15T10:00:00Z', price: 70 }, { id: 2, at: '2026-11-25T10:00:00Z', price: 100 }];
    await lateHistory(shop, 'seller.returns', [() => (shop.returns = [{ id: 2, at: '2026-11-25T10:00:00Z', price: 150 }])]);
    expect(await list('select event_key as k, amount_buyer::float as a from core.sale_event order by 1')).toEqual([{ k: 'ret:1', a: -70 }, { k: 'ret:2', a: -150 }]);
  });

  it('analytics: the newer figure of a day stays, the older days are filled', async () => {
    const shop = new Shop();
    shop.views = { '2026-11-20': 5, '2026-11-26': 10 };
    await lateHistory(shop, 'seller.analytics', [() => (shop.views = { '2026-11-26': 30 })]);
    expect(await list('select stat_date::text as d, views::int as n from core.funnel_daily order by 1')).toEqual([{ d: '2026-11-20', n: 5 }, { d: '2026-11-26', n: 30 }]);
  });

  it('finance: the newer state of a date stays, a date nobody has is filled', async () => {
    const shop = new Shop();
    await lateHistory(shop, 'seller.accrual_by_day', [() => (shop.accrued = '-9.00')]);
    expect(await list('select operation_date::text as d, amount::float as a from core.finance_line order by 1')).toEqual([
      { d: '2026-11-25', a: -5 }, { d: '2026-11-26', a: -9 }, { d: '2026-11-27', a: -9 },
    ]);
  });
});

/** What core, the marts and the runs hold: equal before and after a pass that has nothing to do. */
const all = async (): Promise<unknown> => [await tables(db), await value('select count(*)::int from ops.sync_run'), await list('select unit_key, status, reason, wrote_no::int as n from ops.ingest_unit order by 1')];
async function nothingLeft(h: IngestHarness): Promise<void> {
  const before = await all();
  h.restart();
  await h.drain();
  expect(await all()).toEqual(before);
}

describe('what an older set has changed is put back from every newer one', () => {
  const FBO = 'seller.postings_fbo';
  const P = { n: 'p', at: '2026-11-26T08:00:00Z' };
  const NOT_BACK = 'более новые данные ещё не возвращены поверх старой истории: часть цифр прежняя, программа пробует снова сама';
  const price = (): Promise<unknown> => list('select price_seller::float as price, status from core.order_line');

  /** History with the order on its way is held back; the cabinet has a newer set, where it is cancelled. */
  async function lateOrder(newer = 1): Promise<{ h: IngestHarness; shop: Shop; release: () => void }> {
    const shop = new Shop();
    const h = await start(shop);
    await h.collector.run(later(-hours(1)), { only: PRODUCTS });
    shop.postings = [{ ...P, status: 'delivering' }];
    const old = await h.collector.run(NOW, { only: [FBO], ...history });
    const release = h.outbox.hold((b) => b.run_id === old.runId);
    shop.postings = [{ ...P, status: 'cancelled' }];
    for (let n = 1; n <= newer; n++) await h.collector.run(later(hours(n)), { only: [FBO] });
    h.clock.now = later(hours(newer + 0.1));
    await h.drain();
    return { h, shop, release };
  }

  it('a wider newer window that only keeps a price does not stand for the narrow one that brought it', async () => {
    const shop = new Shop();
    const h = await start(shop);
    await h.collector.run(later(-hours(1)), { only: PRODUCTS });
    shop.postings = [{ ...P, status: 'delivering', price: 100 }];
    const old = await h.collector.run(NOW, { only: [FBO], ...history });
    const release = h.outbox.hold((b) => b.run_id === old.runId);
    shop.postings = [{ ...P, status: 'delivering', price: 300 }];
    await h.collector.run(later(hours(1)), { only: [FBO] });
    shop.postings = [{ ...P, status: 'cancelled', price: null }];
    await h.collector.run(later(hours(24)), { only: [FBO], mode: 'full' });
    h.clock.now = later(hours(24.1));
    await h.drain();
    expect(await price()).toEqual([{ price: 300, status: 'cancelled' }]);
    release();
    await h.drain();
    expect(await price()).toEqual([{ price: 300, status: 'cancelled' }]);
    expect(await list('select day::text as d, orders_sum::float as rub from mart.account_day where orders_qty > 0')).toEqual([{ d: '2026-11-26', rub: 300 }]);
    await nothingLeft(h);
  });

  it('several late sets: each newer one is loaded once more, not once per late set', async () => {
    const shop = new Shop();
    const h = await start(shop);
    await h.collector.run(later(-hours(1)), { only: PRODUCTS });
    shop.postings = [{ ...P, status: 'delivering' }];
    const old: string[] = [];
    for (const m of [0, 1, 2]) old.push((await h.collector.run(later(m * 60_000), { only: [FBO], ...history })).runId);
    const release = h.outbox.hold((b) => old.includes(b.run_id));
    shop.postings = [{ ...P, status: 'cancelled' }];
    for (const n of [1, 2]) await h.collector.run(later(hours(n)), { only: [FBO] });
    h.clock.now = later(hours(2.1));
    await h.drain();
    release();
    await h.drain();
    expect(await orders()).toEqual({ p: 'cancelled' });
    // 2 regular sets, 3 late ones, 2 put back.
    expect(await value("select count(*)::int from ops.sync_run where job = 'ozon.postings_fbo'")).toBe(7);
  });

  describe('returns', () => {
    const RETURNS = 'seller.returns';
    const event = (): Promise<unknown> => list("select (event_at at time zone 'Europe/Moscow')::date::text as d, amount_buyer::float as rub from core.sale_event");
    const mart = (): Promise<unknown> => list('select day::text as d, returns_sum::float as rub from mart.account_day where returns_qty > 0 order by day');
    const OLD = new Date('2026-11-12T10:00:00Z');
    const NEW = new Date('2026-11-27T10:00:00Z');
    const before = { id: 1, at: '2026-11-11T10:00:00Z', price: 100 };
    const after = { id: 1, at: '2026-11-27T08:00:00Z', price: 150 };
    /** The same return in a window up to 12.11 and in one from 14.11 on; the first one comes late, or in its time. */
    async function twice(date: { date?: string }, late: boolean): Promise<{ h: IngestHarness; release: () => void }> {
      const shop = new Shop();
      const h = await start(shop);
      await h.collector.run(later(-hours(1), OLD), { only: PRODUCTS });
      shop.returns = [{ ...before, ...date }];
      const old = await h.collector.run(OLD, { only: [RETURNS], ...(late ? history : {}) });
      const release = late ? h.outbox.hold((b) => b.run_id === old.runId) : (): void => undefined;
      h.clock.now = later(60_000, OLD);
      await h.drain();
      shop.returns = [{ ...after, ...date }];
      await h.collector.run(NEW, { only: [RETURNS] });
      h.clock.now = later(60_000, NEW);
      if (late) {
        await db.admin`update ops.ingest_unit set first_seen_at = ${h.clock.now.toISOString()} where status = 'waiting'`;
        await h.drain();
      }
      return { h, release };
    }

    it('a return that changed its day since: the newest answer about it stays, on its day only', async () => {
      const { h, release } = await twice({}, true);
      release();
      await h.drain();
      expect(await event()).toEqual([{ d: '2026-11-27', rub: -150 }]);
      expect(await mart()).toEqual([{ d: '2026-11-27', rub: 150 }]);
      await nothingLeft(h);
    });

    it('a day of the event outside both windows', async () => {
      const { h, release } = await twice({ date: '2026-10-20T10:00:00Z' }, true);
      expect(await mart()).toEqual([{ d: '2026-10-20', rub: 150 }]);
      release();
      await h.drain();
      expect(await event()).toEqual([{ d: '2026-10-20', rub: -150 }]);
      expect(await mart()).toEqual([{ d: '2026-10-20', rub: 150 }]);
      await nothingLeft(h);
    });

    it('no late set at all: the day the return has left follows too', async () => {
      const { h } = await twice({}, false);
      expect(await mart()).toEqual([{ d: '2026-11-11', rub: 100 }]);
      await h.drain();
      expect(await mart()).toEqual([{ d: '2026-11-27', rub: 150 }]);
    });

    it('a worker that died after the job and before noting it down still knows the day that was left', async () => {
      const { h } = await twice({}, false);
      await refuses('ops.ingest_unit', "new.status = 'loaded'", 'P0001');
      await expect(h.ingest.pass()).rejects.toThrow();
      expect(await event()).toEqual([{ d: '2026-11-27', rub: -150 }]);
      await cure();
      h.restart();
      await h.drain();
      expect(await mart()).toEqual([{ d: '2026-11-27', rub: 150 }]);
    });
  });

  it('a history the job has refused stays on the status screen after the newer sets were put back', async () => {
    const { h, shop, release } = await lateOrder();
    const order = { posting_number: 'p', status: 'delivering', created_at: P.at, products: [{ sku: 101, quantity: 1, price: '100.00' }] };
    shop.oz.on('POST', `${OZ.seller}/v3/posting/fbo/list`, (c) =>
      (c.body as { cursor: string }).cursor === ''
        ? { json: { postings: [order], cursor: 'b', has_next: true } }
        : { json: { postings: [{ posting_number: 'x' }], cursor: '', has_next: false } });
    await h.collector.run(later(hours(0.5)), { only: [FBO], ...history });
    void release;
    await h.drain();
    expect(await orders()).toEqual({ p: 'cancelled' });
    expect(await states('ozon.postings_fbo')).toEqual(['refused bad_answer', 'applied']);
    expect(await lastRun('ozon.postings_fbo')).toEqual({ status: 'error', message: 'ответ Ozon, который прислал сборщик, не удалось разобрать' });
    await nothingLeft(h);
  });

  it('so does another set refused in the same pass, even when the worker died in between', async () => {
    const { h, release } = await lateOrder(2);
    await h.collector.run(later(hours(0.5)), { only: [FBO], units: (u) => u.map((x) => ({ ...x, mode: 'backfill', complete: false })) });
    release();
    // Runs so far: 2 regular sets. Then the history, the first newer set, and it dies on the second one.
    await db.admin.unsafe(`create function public.t_poison() returns trigger language plpgsql security definer as $f$ begin
      if (select count(*) from ops.sync_run where job = 'ozon.postings_fbo' and status = 'ok') >= 5 then raise exception 'poison'; end if; return new; end $f$`);
    await db.admin.unsafe("create trigger t_poison before insert on ops.ingest_unit for each row when (new.status = 'loaded') execute function public.t_poison()");
    await expect(h.ingest.pass()).rejects.toThrow();
    await cure();
    h.restart();
    await h.drain();
    expect(await orders()).toEqual({ p: 'cancelled' });
    expect(await states('ozon.postings_fbo')).toEqual(['applied', 'refused incomplete', 'applied', 'applied']);
    expect(await lastRun('ozon.postings_fbo')).toEqual({ status: 'error', message: 'сборщик не получил от Ozon все страницы: прежние данные оставлены' });
    await nothingLeft(h);
  });

  it('a newer set that cannot be put back is tried again and shown until it is, and the other jobs go on', async () => {
    const { h, shop, release } = await lateOrder();
    const errors = (): Promise<unknown> => value("select count(*)::int from ops.sync_run where job = 'ozon.postings_fbo' and error = 'db_error'");
    // Failures from before it was loaded are no reason to give up sooner.
    await db.admin`update ops.ingest_unit set attempts = 4 where job = 'ozon.postings_fbo' and status = 'applied'`;
    await refuses('core.order_line', "new.status = 'cancelled'", 'P0001');
    release();
    shop.returns = [{ id: 1, at: '2026-11-25T10:00:00Z', price: 70 }];
    await h.collector.run(later(hours(1)), { only: ['seller.returns'] });
    for (let i = 0; i < 9; i++) await h.ingest.pass();
    expect(await orders()).toEqual({ p: 'ordered' });
    expect(await states('ozon.postings_fbo')).toEqual(['loaded', 'applied not_back']);
    expect(await lastRun('ozon.postings_fbo')).toEqual({ status: 'error', message: NOT_BACK });
    expect(await states('ozon.returns')).toEqual(['applied']);
    expect(await value('select sum(returns_sum)::float from mart.account_day')).toBe(70);
    // A few quick tries, then once an hour and not once a minute.
    expect(await errors()).toBe(5);
    h.clock.now = later(hours(2.2));
    for (let i = 0; i < 3; i++) await h.ingest.pass();
    expect(await errors()).toBe(6);

    // A newer regular set is loaded, and does not hide that the older one is still missing.
    shop.postings = [{ n: 'q', at: '2026-11-27T10:30:00Z', status: 'delivering' }];
    await h.collector.run(later(hours(2.2)), { only: [FBO] });
    h.clock.now = later(hours(2.3));
    await h.ingest.pass();
    expect(await orders()).toEqual({ p: 'ordered', q: 'ordered' });
    expect(await lastRun('ozon.postings_fbo')).toEqual({ status: 'error', message: NOT_BACK });

    await cure();
    h.clock.now = later(hours(4));
    h.restart();
    await h.drain();
    expect(await orders()).toEqual({ p: 'cancelled', q: 'ordered' });
    expect(await states('ozon.postings_fbo')).toEqual(['applied', 'applied', 'applied']);
    expect(await lastRun('ozon.postings_fbo')).toEqual({ status: 'ok', message: null });
    expect(await list('select day::text as d, cancels_qty::int as n from mart.account_day where orders_qty > 0 order by day')).toEqual([{ d: '2026-11-26', n: 1 }, { d: '2026-11-27', n: 0 }]);
    await nothingLeft(h);
  });

  it('the answers of a set that waits to be put back are kept', async () => {
    const { h, release } = await lateOrder();
    await refuses('core.order_line', "new.status = 'cancelled'", 'P0001');
    release();
    for (let i = 0; i < 6; i++) await h.ingest.pass();
    await db.admin`update ops.ingest_batch set used_at = now() - interval '31 days'`;
    await h.ingest.pass();
    expect(await value("select count(*)::int from ops.ingest_batch where dataset = 'seller.postings_fbo'")).toBe(2);
    await cure();
    h.clock.now = later(hours(3));
    await h.drain();
    expect(await orders()).toEqual({ p: 'cancelled' });
  });
});

describe('finance history', () => {
  it.each(['normal', 'backfill'] as const)('an older %s answer for a date does not replace the one newer history has brought', async (mode) => {
    const shop = new Shop();
    const h = await start(shop);
    await h.collector.run(later(-hours(1)), { only: [...PRODUCTS, 'seller.accrual_types'] });
    const old = await h.collector.run(NOW, { only: ['seller.accrual_by_day'], financeDays: 1, units: (u) => u.map((x) => ({ ...x, mode })) });
    const release = h.outbox.hold((b) => b.run_id === old.runId);
    shop.accrued = '-9.00';
    await h.collector.run(later(hours(1)), { only: ['seller.accrual_by_day'], financeDays: 1, ...history });
    h.clock.now = later(hours(1.1));
    await h.drain();
    release();
    await h.drain();
    expect(await list('select operation_date::text as d, amount::float as a from core.finance_line')).toEqual([{ d: '2026-11-26', a: -9 }]);
    expect(await states('ozon.finance')).toEqual(['stale', 'applied']);
  });
});

describe('a set that breaks the worker', () => {
  async function shopWithOrder(): Promise<IngestHarness> {
    const shop = new Shop();
    shop.postings = [{ n: 'p', at: '2026-11-26T08:00:00Z', status: 'delivering' }];
    return start(shop);
  }

  it('a batch the database cannot hold: its set is refused at once, the others go on', async () => {
    const h = await shopWithOrder();
    await refuses('ops.ingest_batch', "new.dataset = 'seller.postings_fbs'", '22021');
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbs'] });
    await h.collector.run(later(hours(1)), { only: ['seller.postings_fbo'] });
    h.clock.now = later(hours(1.1));
    await h.drain();
    expect(await states('ozon.postings_fbs')).toEqual(['refused bad_answer']);
    expect((await lastRun('ozon.postings_fbs'))?.status).toBe('error');
    expect(await orders()).toEqual({ p: 'ordered' });
    expect(await value('select count(*)::int from mart.account_day where orders_qty > 0')).toBe(1);
  });

  it('a set that cannot even be noted down is refused too', async () => {
    const h = await shopWithOrder();
    await refuses('ops.ingest_unit', "new.job = 'ozon.postings_fbs' and cardinality(new.keys) > 0", '22021');
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbs'] });
    await h.collector.run(later(hours(1)), { only: ['seller.postings_fbo'] });
    h.clock.now = later(hours(1.1));
    await h.drain();
    expect(await states('ozon.postings_fbs')).toEqual(['refused bad_answer']);
    expect(await orders()).toEqual({ p: 'ordered' });
  });

  it('an error that may pass: five attempts, then the set is refused', async () => {
    const h = await shopWithOrder();
    await refuses('ops.ingest_batch', "new.dataset = 'seller.postings_fbs'", 'P0001');
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbs'] });
    await h.collector.run(later(hours(1)), { only: ['seller.postings_fbo'] });
    h.clock.now = later(hours(1.1));
    await h.ingest.pass();
    expect(await states('ozon.postings_fbs')).toEqual(['waiting failed']);
    expect(await orders()).toEqual({ p: 'ordered' });
    for (let i = 0; i < 5; i++) {
      h.restart();
      await h.drain();
    }
    expect(await states('ozon.postings_fbs')).toEqual(['refused failed']);
    expect(await value("select attempts::int from ops.ingest_unit where job = 'ozon.postings_fbs'")).toBe(5);
  });

  it('waiting for files is no attempt', async () => {
    const h = await shopWithOrder();
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbs'] });
    const release = h.outbox.hold((b) => b.dataset === 'seller.postings_fbs');
    for (let i = 0; i < 8; i++) await h.ingest.pass();
    expect(await states('ozon.postings_fbs')).toEqual(['waiting missing_batches']);
    release();
    await h.drain();
    expect(await states('ozon.postings_fbs')).toEqual(['applied']);
  });

  it('a process that runs out of memory on a set has tried it: after five the rest is loaded', async () => {
    const h = await shopWithOrder();
    const f = { time_from: later(-hours(72)).toISOString(), time_to: NOW.toISOString() };
    const at = later(-hours(1));
    const key = h.outbox.add({
      dataset: 'seller.returns', path: '/v1/returns/list', request: { limit: 500, last_id: 0, filter: { visual_status_change_moment: f } },
      payload: `{"returns":[],"has_next":false,"junk":[${'{},'.repeat(4_000_000)}{}]}`, at, runId: 'big', seq: 1,
    });
    const unit: ManifestUnit = { dataset: 'seller.returns', mode: 'normal', since: f.time_from, to: f.time_to, fetched_at: at.toISOString(), complete: true, keys: [key] };
    h.outbox.add({ dataset: 'relay.heartbeat', path: 'relay', request: {}, payload: { units: [unit] }, at, runId: 'big', seq: 2 });
    await h.collector.run(later(-hours(2)), { only: PRODUCTS });
    await h.collector.run(NOW, { only: ['seller.postings_fbo'] });
    const ends = await startWorker(db, h.outbox.dir, 120, 6);
    expect(ends).toEqual([false, false, false, false, false, true]);
    expect(await states('ozon.returns')).toEqual(['refused failed']);
    expect(await orders()).toEqual({ p: 'ordered' });
  }, 180_000);

  it('a set too big for the memory of the worker is refused before it is read', async () => {
    const h = await shopWithOrder();
    const f = { since: later(-hours(72)).toISOString(), to: NOW.toISOString() };
    const keys = Array.from({ length: 5 }, (_, i) =>
      h.outbox.add({
        dataset: 'seller.postings_fbs', path: '/v4/posting/fbs/list', request: { filter: f, limit: 100, cursor: i === 0 ? '' : String(i), with: { analytics_data: true, financial_data: true } },
        payload: JSON.stringify({ postings: [], cursor: String(i + 1), has_next: i < 4, pad: ' '.repeat(60_000_000) }), at: NOW, runId: 'big', seq: i + 1,
      }),
    );
    const unit: ManifestUnit = { dataset: 'seller.postings_fbs', mode: 'normal', ...f, fetched_at: NOW.toISOString(), complete: true, keys };
    h.outbox.add({ dataset: 'relay.heartbeat', path: 'relay', request: {}, payload: { units: [unit] }, at: NOW, runId: 'big', seq: 9 });
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbo'] });
    await h.drain();
    expect(await states('ozon.postings_fbs')).toEqual(['refused too_big']);
    expect(await lastRun('ozon.postings_fbs')).toEqual({ status: 'error', message: 'набор данных слишком большой для памяти программы: загрузите историю частями покороче' });
    expect(await orders()).toEqual({ p: 'ordered' });
  }, 120_000);
});

describe('before the first products', () => {
  it('the sets wait, the status says for what, and they are loaded after the products', async () => {
    const shop = new Shop();
    shop.postings = [{ n: 'p', at: '2026-11-05T08:00:00Z', status: 'delivered' }];
    shop.views = { '2026-11-25': 10 };
    shop.stocks = [{ sku: 101, at: 'Склад', n: 4 }];
    const h = await start(shop);
    const only = [...PRODUCTS, 'seller.accrual_types', 'seller.postings_fbo', 'seller.analytics', 'seller.stocks_analytics', 'seller.accrual_by_day'];
    const jobs = ['ozon.postings_fbo', 'ozon.analytics', 'ozon.stocks', 'ozon.finance'];
    await h.collector.run(NOW, { only, mode: 'full', financeDays: 1, units: (u) => u.map((x) => (x.dataset === 'seller.product_list' ? { ...x, complete: false } : x)) });
    await h.drain();
    await h.drain();
    for (const job of jobs) {
      expect(await states(job), job).toEqual(['waiting no_products']);
      expect(await lastRun(job), job).toEqual({ status: 'skipped', message: 'товары ещё не загружены' });
      expect(await value(`select count(*)::int from ops.sync_run where job = '${job}'`), job).toBe(1);
    }
    await h.collector.run(later(hours(1)), { only: PRODUCTS });
    h.clock.now = later(hours(1.1));
    await h.drain();
    for (const job of jobs) expect(await states(job), job).toEqual(['applied']);
    expect(await value('select count(*)::int from core.order_line where product_id is not null')).toBe(1);
    expect(await value('select sum(views)::int from core.funnel_daily')).toBe(10);
    expect(await value('select sum(available)::int from core.stock_snapshot')).toBe(4);
    expect(await value('select count(*)::int from mart.product_day where orders_qty > 0')).toBe(1);
  });

  it('after 24 hours without products they are refused with that reason', async () => {
    const h = await start(new Shop());
    await h.collector.run(NOW, { only: ['seller.postings_fbo'] });
    await h.drain();
    h.clock.now = later(hours(25));
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['refused no_products']);
    expect(await lastRun('ozon.postings_fbo')).toEqual({ status: 'error', message: 'товары ещё не загружены' });
  });
});

describe('stocks and the products of the cabinet', () => {
  const STOCKS = ['seller.stocks_analytics'];
  const stock = async (): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await db.admin<{ k: string; n: number }[]>`
        select distinct on (product_id, warehouse) p.external_id || ' ' || warehouse as k, available as n
        from core.stock_snapshot s join core.product p on p.id = s.product_id order by product_id, warehouse, snapshot_date desc`).map((r) => [r.k, r.n]),
    );
  async function shopWithStock(): Promise<{ shop: Shop; h: IngestHarness }> {
    const shop = new Shop();
    shop.products = new Map([[1, [101, 111]], [2, [102]]]);
    shop.stocks = [{ sku: 101, at: 'Север', n: 4 }, { sku: 111, at: 'Юг', n: 6 }, { sku: 102, at: 'Север', n: 8 }];
    const h = await start(shop);
    await h.collector.run(NOW, { only: [...PRODUCTS, ...STOCKS] });
    await h.drain();
    expect(await stock()).toEqual({ '1 Север': 4, '1 Юг': 6, '2 Север': 8 });
    return { shop, h };
  }

  it.each([1, 24])('a product that left the cabinet does not hold the stocks of the others (%i h later)', async (n) => {
    const { shop, h } = await shopWithStock();
    shop.products.delete(2);
    shop.stocks = [{ sku: 101, at: 'Север', n: 3 }, { sku: 111, at: 'Юг', n: 6 }];
    await h.collector.run(later(hours(n)), { only: [...PRODUCTS, ...STOCKS] });
    h.clock.now = later(hours(n + 0.1));
    await h.drain();
    expect(await states('ozon.stocks')).toEqual(['applied', 'applied']);
    expect(await stock()).toEqual({ '1 Север': 3, '1 Юг': 6, '2 Север': 0 });
  });

  it.each([
    ['a product', [101, 111], 1],
    ['one of two skus', [101, 102], 1],
    ['one of two skus, a day later', [101, 102], 24],
  ] as const)('%s was not asked about: nothing is zeroed', async (_name, skus, n) => {
    const { h } = await shopWithStock();
    h.collector.skus = skus.map(String);
    await h.collector.run(later(hours(n)), { only: STOCKS });
    h.clock.now = later(hours(n + 0.1));
    await h.drain();
    expect(await states('ozon.stocks')).toEqual(['applied', 'refused incomplete']);
    expect(await stock()).toEqual({ '1 Север': 4, '1 Юг': 6, '2 Север': 8 });
  });
});

describe('what is stored', () => {
  const order = (status: string): unknown => ({ posting_number: 'p', status, created_at: '2026-11-26T08:00:00Z', products: [{ sku: 101, quantity: 1, price: '100.00' }] });
  /** Two pages, the second of which no job can read. */
  const brokenEnd = (shop: Shop): void =>
    void shop.oz.on('POST', `${OZ.seller}/v3/posting/fbo/list`, (c) =>
      (c.body as { cursor: string }).cursor === ''
        ? { json: { postings: [order('delivering')], cursor: 'b', has_next: true } }
        : { json: { postings: [{ posting_number: 'x' }], cursor: '', has_next: false } });

  it('a set refused on a later page: the marts follow the pages before it', async () => {
    const shop = new Shop();
    const h = await start(shop);
    brokenEnd(shop);
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbo'] });
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['refused bad_answer']);
    expect(await orders()).toEqual({ p: 'ordered' });
    expect(await value('select sum(orders_qty)::int from mart.account_day')).toBe(1);
  });

  it('a late history refused on a later page puts no order back either', async () => {
    const shop = new Shop();
    const h = await start(shop);
    await h.collector.run(later(-hours(1)), { only: PRODUCTS });
    brokenEnd(shop);
    const old = await h.collector.run(NOW, { only: ['seller.postings_fbo'], ...history });
    const release = h.outbox.hold((b) => b.run_id === old.runId);
    shop.oz.on('POST', `${OZ.seller}/v3/posting/fbo/list`, { json: { postings: [order('cancelled')], cursor: '', has_next: false } });
    await h.collector.run(later(hours(1)), { only: ['seller.postings_fbo'] });
    h.clock.now = later(hours(1.1));
    await h.drain();
    release();
    await h.drain();
    expect(await states('ozon.postings_fbo')).toEqual(['refused bad_answer', 'applied']);
    expect(await orders()).toEqual({ p: 'cancelled' });
  });

  it('names, phones and addresses of buyers are in no stored answer', async () => {
    const h = await start(new Shop());
    await h.collector.run(NOW, { only: [...PRODUCTS, 'seller.postings_fbs'] });
    await h.drain();
    const rows = await db.admin<{ payload: Uint8Array }[]>`select payload from ops.ingest_batch where dataset = 'seller.postings_fbs'`;
    const text = rows.map((r) => gunzipSync(r.payload).toString('utf8')).join('');
    expect(text).toContain('fbs-1');
    expect(text).not.toMatch(/Покупателя|Получателя|70000000000|улица/);
  });
});
