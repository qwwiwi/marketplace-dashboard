// Shared by the ingest tests: the same fake Ozon answers once through the worker's own requests
// (the API path) and once through a synthetic outbox (golden-outbox.ts), and the rows both leave.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { inject, vi } from 'vitest';

import { Ingest, ingestDeps } from '../src/ingest/loop.ts';
import { setLogSink } from '../src/log.ts';
import { runJob, type WorkerDeps } from '../src/runner.ts';
import { createWbApi } from '../src/sources/wb/api.ts';
import { Collector, Outbox } from './golden-outbox.ts';
import { FakeWb, harness, NOW, OZ, resetDb, wbOnFixtures, type TestDb } from './helpers.ts';

export const hours = (n: number): number => n * 3_600_000;
export const later = (ms: number, from: Date = NOW): Date => new Date(from.getTime() + ms);

/** Every column the two paths must agree on; raw_id points at answers stored in another cut. */
const TABLES: Record<string, string> = {
  'core.product': 'select id, account_id, marketplace, external_id, offer_id, title, image_url, is_archived, item_id from core.product order by id',
  'core.product_ref': 'select account_id, ref_type, ref_value, product_id from core.product_ref order by 1, 2, 3',
  'core.order_line': 'select * from core.order_line order by order_key',
  'core.stock_snapshot': 'select * from core.stock_snapshot order by product_id, warehouse, snapshot_date',
  'core.price_snapshot': 'select * from core.price_snapshot order by product_id, snapshot_date',
  'core.sale_event': 'select * from core.sale_event order by event_key',
  'core.review': 'select * from core.review order by review_id',
  'core.funnel_daily': 'select * from core.funnel_daily order by product_id, stat_date',
  'core.finance_line': 'select * from core.finance_line order by line_key',
  'core.finance_day': 'select account_id, day::text from core.finance_day order by 1, 2',
  'ops.key_status': 'select source, expires_at from ops.key_status order by 1',
  'mart.product_day': 'select * from mart.product_day order by day, product_id',
  'mart.account_day': 'select * from mart.account_day order by day, account_id',
  'mart.total_day': 'select * from mart.total_day order by day',
};
const NOT_COMPARED = new Set(['raw_id', 'id', 'computed_at', 'updated_at', 'snapshot_at', 'first_seen_at']);

export async function tables(db: TestDb): Promise<Record<string, Record<string, unknown>[]>> {
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const [name, sql] of Object.entries(TABLES)) {
    const rows = await db.admin.unsafe<Record<string, unknown>[]>(sql);
    out[name] = rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !NOT_COMPARED.has(k) || name === 'core.product')));
  }
  return out;
}

export interface IngestHarness {
  ingest: Ingest;
  deps: WorkerDeps;
  outbox: Outbox;
  collector: Collector;
  oz: FakeWb;
  logs: string[];
  /** The real time of the worker (not the fetch time of the data). */
  clock: { now: Date };
  /** Passes until one has nothing left to do. */
  drain(): Promise<void>;
  /** A worker started anew on the same database and outbox. */
  restart(): void;
  clean(): void;
}

export async function ingestHarness(db: TestDb, oz: FakeWb): Promise<IngestHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'ob'));
  const outbox = new Outbox(dir);
  const logs: string[] = [];
  setLogSink((l) => logs.push(l));
  const clock = { now: later(60_000) };
  const deps = ingestDeps(
    {
      sql: db.sql,
      wb: createWbApi({ key: () => 'unused', fetch: wbOnFixtures().fetch }),
      accountId: null,
      now: () => clock.now,
      wbKeyFile: '',
      jobTimeoutMs: 60_000,
    },
    'ozon-main',
  );
  const h: IngestHarness = {
    ingest: new Ingest(deps, dir),
    deps,
    outbox,
    collector: new Collector(outbox, oz.fetch),
    oz,
    logs,
    clock,
    async drain() {
      for (let i = 0; i < 20; i++) if (!(await h.ingest.pass())) return;
      throw new Error('the ingest loop does not come to rest');
    },
    restart() {
      h.ingest = new Ingest(deps, dir);
    },
    clean: () => rmSync(dir, { recursive: true, force: true }),
  };
  return h;
}

/** The same answers through the worker's own requests, with the windows of the collector. */
export async function apiPath(db: TestDb, oz: FakeWb): Promise<Record<string, Record<string, unknown>[]>> {
  const h = await harness(db, wbOnFixtures(), undefined, oz);
  await resetDb(db.admin); // without the cabinets of the harness
  const deps = { ...h.deps, accountId: null, ozonAccountKey: () => 'ozon-main' };
  const jobs: [string, object][] = [
    ['ozon.key_expiry', {}], ['ozon.products', {}], ['ozon.prices', {}], ['ozon.stocks', {}], ['ozon.stocks_fbs', {}],
    ['ozon.postings_fbo', { days: 30 }], ['ozon.postings_fbs', { days: 30 }],
    ['ozon.finance', { from: '2026-11-13', to: '2026-11-26' }], ['ozon.analytics', { days: 8 }],
    ['ozon.returns', { days: 14 }], ['ozon.reviews', { days: 30 }],
  ];
  for (const [job, params] of jobs) {
    const r = await runJob(deps, job, 'nightly', params);
    if (r.status !== 'ok') throw new Error(`${job}: ${r.status} ${r.error}`);
  }
  await runJob(deps, 'mart.recompute', 'nightly', { from: '2026-10-29', to: '2026-11-27' });
  const out = await tables(db);
  await resetDb(db.admin);
  return out;
}

/** A shop with several pages of everything; `ends`: what a list says about its last page. */
export function bigShop(products: number, ends: 'total' | 'empty page' = 'total'): FakeWb {
  const oz = new FakeWb();
  const s = OZ.seller;
  const all = Array.from({ length: products }, (_, i) => i + 1);
  type Body = { limit?: number; last_id?: string | number; cursor?: string; offset?: number; product_id?: unknown[]; skus?: unknown[]; filter?: { since?: string; to?: string }; date?: string };
  const total = (n: number): object => (ends === 'total' ? { total_items: n } : {});
  const page = <T>(xs: readonly T[], at: unknown, limit: number): { items: T[]; next: string } => {
    const from = Number(at || 0);
    const items = xs.slice(from, from + limit);
    return { items, next: items.length > 0 ? String(from + items.length) : '' };
  };
  oz.on('POST', `${s}/v1/roles`, { json: { expires_at: '2027-03-31T00:00:00Z', roles: [] } });
  oz.on('POST', `${s}/v3/product/list`, (c) => {
    const b = c.body as Body;
    const p = page(all, b.last_id, b.limit ?? 1000);
    return { json: { result: { items: p.items.map((i) => ({ product_id: i, offer_id: `A-${i}` })), last_id: p.next, ...total(products) } } };
  });
  oz.on('POST', `${s}/v3/product/info/list`, (c) => ({
    json: { items: ((c.body as Body).product_id ?? []).map((id) => ({ id: Number(id), offer_id: `A-${id}`, name: `Товар ${id}`, sku: 100_000 + Number(id) })) },
  }));
  oz.on('POST', `${s}/v5/product/info/prices`, (c) => {
    const b = c.body as Body;
    const p = page(all, b.cursor, b.limit ?? 1000);
    return { json: { items: p.items.map((i) => ({ product_id: i, offer_id: `A-${i}`, price: { price: `${i}.5000`, old_price: `${i + 10}.0000` } })), cursor: p.next, ...total(products) } };
  });
  oz.on('POST', `${s}/v1/analytics/stocks`, (c) => ({
    json: { items: ((c.body as Body).skus ?? []).map((k) => ({ sku: Number(k), warehouse_name: 'Склад', available_stock_count: Number(k) % 7, return_from_customer_stock_count: 0 })) },
  }));
  // Two warehouses of the seller: more than one page for a chunk of 500 skus, an end that says so.
  oz.on('POST', `${s}/v2/product/info/stocks-by-warehouse/fbs`, (c) => {
    const b = c.body as Body & { sku?: unknown[] };
    const xs = (b.sku ?? []).flatMap((k) => [1, 2, 3].map((w) => ({ sku: Number(k), product_id: Number(k) - 100_000, warehouse_id: w, warehouse_name: w === 3 ? 'Склад' : `Свой ${w}`, present: Number(k) % 11, reserved: w })));
    const p = page(xs, b.cursor, b.limit ?? 1000);
    const more = Number(b.cursor || 0) + p.items.length < xs.length;
    return { json: { products: p.items, cursor: more ? p.next : '', has_next: more } };
  });
  const postings = (prefix: string, n: number) => (c: { body: unknown }): { json: unknown } => {
    const b = c.body as Body;
    const p = page(Array.from({ length: n }, (_, i) => i + 1), b.cursor, b.limit ?? 100);
    const more = Number(b.cursor || 0) + p.items.length < n;
    return {
      json: {
        postings: p.items.map((i) => ({
          posting_number: `${prefix}-${i}`, status: i % 9 === 0 ? 'cancelled' : 'delivering', created_at: `2026-11-${20 + (i % 7)}T08:00:00Z`,
          products: [{ sku: 100_000 + i, quantity: 1 + (i % 2), price: `${i}.10` }],
          financial_data: { products: [{ product_id: 100_000 + i, price: i + 0.25 }] },
        })),
        cursor: more ? p.next : '',
        has_next: more,
      },
    };
  };
  oz.on('POST', `${s}/v3/posting/fbo/list`, postings('fbo', 250));
  oz.on('POST', `${s}/v4/posting/fbs/list`, postings('fbs', 120));
  oz.on('POST', `${s}/v1/finance/accrual/types`, { json: { accrual_types: [{ id: 3, name: 'Логистика' }] } });
  oz.on('POST', `${s}/v1/finance/accrual/by-day`, (c) => {
    const b = c.body as Body;
    const p = page(Array.from({ length: 5 }, (_, i) => i + 1), b.last_id, 2);
    return {
      json: {
        accruals: p.items.map((i) => ({
          accrual_id: `${b.date}-${i}`, unit_number: `fbo-${i}`, accrued_category: 'POSTING', total_amount: { amount: `${i * 10}.00`, currency: 'RUB' },
          posting: { products: [{ sku: 100_000 + i, quantity: 1, commission: { sale_amount: `${i * 10 + 3}.00`, sale_commission: '2.00' } }], delivery: { services: [{ type_id: 3, accrued: '-1.00' }] } },
        })),
        last_id: p.items.length === 2 ? p.next : '',
      },
    };
  });
  oz.on('POST', `${s}/v1/analytics/data`, (c) => {
    const b = c.body as Body;
    const rows = Array.from({ length: products }, (_, i) => ({ dimensions: [{ id: String(100_001 + i) }, { id: '2026-11-25' }], metrics: [i, 1, 2, 3.5] }));
    return { json: { result: { data: rows.slice(b.offset ?? 0, (b.offset ?? 0) + (b.limit ?? 1000)) } } };
  });
  oz.on('POST', `${s}/v1/returns/list`, (c) => {
    const b = c.body as Body;
    const ids = Array.from({ length: 700 }, (_, i) => i + 1).filter((i) => i > Number(b.last_id ?? 0)).slice(0, b.limit ?? 500);
    return {
      json: {
        returns: ids.map((i) => ({ id: i, type: 'ClientReturn', posting_number: `fbo-${i}`, product: { sku: 100_000 + i, quantity: 1, price: { price: i } }, visual: { change_moment: '2026-11-25T10:00:00Z' } })),
        has_next: (ids.at(-1) ?? 700) < 700,
      },
    };
  });
  // Sorted as asked: the worker asks newest first, the collector oldest first.
  oz.on('POST', `${s}/v2/review/list`, (c) => {
    const b = c.body as Body & { sort_dir?: string };
    const xs = Array.from({ length: 130 }, (_, i) => ({ id: `rv-${i}`, sku: 100_001 + i, text: `Отзыв ${i}`, rating: 1 + (i % 5), comments_amount: 0, published_at: later(-hours(i * 5)).toISOString() }));
    if (b.sort_dir === 'ASC') xs.reverse();
    const p = page(xs, b.last_id, b.limit ?? 100);
    return { json: { reviews: p.items, has_next: Number(b.last_id || 0) + p.items.length < xs.length, last_id: p.next } };
  });
  return oz;
}

/**
 * `worker ingest` as a process of its own with a small heap, so many times; true: it came to its end.
 * With `killAt` it gets SIGKILL as soon as that is true.
 */
export async function startWorker(db: TestDb, outbox: string, heapMb: number, times: number, killAt?: () => Promise<boolean>): Promise<boolean[]> {
  const pg = inject('pg');
  const dir = mkdtempSync(join(tmpdir(), 'ro'));
  writeFileSync(join(dir, 'db.pw'), pg.syncPassword, { mode: 0o600 });
  // The role may have 5 connections, and the pool of the test file holds idle ones.
  await db.admin`select pg_terminate_backend(pid) from pg_stat_activity where usename = 'mpdash_sync'`;
  const env = {
    PATH: process.env.PATH, MPDASH_DB_HOST: pg.host, MPDASH_DB_PORT: String(pg.port), MPDASH_DB_PASSWORD_FILE: join(dir, 'db.pw'),
    MPDASH_MARKETPLACES: 'ozon', MPDASH_OZON_SOURCE: 'ingest', MPDASH_OUTBOX_DIR: outbox, NODE_OPTIONS: `--max-old-space-size=${heapMb}`,
    MPDASH_WB_KEY_FILE: join(dir, 'none'), MPDASH_OZON_SELLER_ENV_FILE: join(dir, 'none'), MPDASH_OZON_PERF_ENV_FILE: join(dir, 'none'),
  };
  const main = join(import.meta.dirname, '..', 'src', 'main.ts');
  const ends: boolean[] = [];
  for (let i = 0; i < times; i++) {
    let over = false;
    let kill = (): void => {};
    const end = new Promise<boolean>((resolve) => {
      const p = execFile(process.execPath, [main, 'ingest'], { env, maxBuffer: 1 << 24 }, (e) => {
        over = true;
        resolve(e === null);
      });
      kill = () => void p.kill('SIGKILL');
    });
    while (killAt && !over) {
      if (await killAt()) kill();
      await new Promise((r) => setTimeout(r, 50));
    }
    ends.push(await end);
  }
  rmSync(dir, { recursive: true, force: true });
  return ends;
}
