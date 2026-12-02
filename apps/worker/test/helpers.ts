// Test helpers: fake clock, fake WB server on recorded responses (test/fixtures/wb), DB
// connections (mpdash_sync for the worker, superuser for setup and checks).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import postgres from 'postgres';
import { inject } from 'vitest';

import { connect, ensureAccount, type Sql } from '../src/db/index.ts';
import { setErrorProbe } from '../src/errors.ts';
import { setLogSink } from '../src/log.ts';
import type { WorkerDeps } from '../src/runner.ts';
import type { Clock, FetchFn } from '../src/sources/http.ts';
import { createOzonPerfApi, createOzonSellerApi } from '../src/sources/ozon/api.ts';
import { createWbApi, type WbApi } from '../src/sources/wb/api.ts';

/** Fixed "now" of the tests: Friday 2026-11-27 12:00 MSK. */
export const NOW = new Date('2026-11-27T09:00:00Z');

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'wb', `${name}.json`), 'utf8'));
}

export function ozonFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'ozon', `${name}.json`), 'utf8'));
}

export interface FakeClock extends Clock {
  sleeps: number[];
  t: number;
}

export function fakeClock(start = NOW): FakeClock {
  const c: FakeClock = {
    t: start.getTime(),
    sleeps: [],
    now: () => c.t,
    sleep: async (ms) => {
      c.sleeps.push(ms);
      c.t += ms;
    },
  };
  return c;
}

export interface FakeReply {
  status?: number;
  json?: unknown;
  body?: string;
  headers?: Record<string, string>;
  /** Answer only after this many ms (real time); honours the abort signal of the request. */
  delayMs?: number;
}

export interface Call {
  method: string;
  host: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  authorization: string | null;
}

export type Handler = (c: Call, n: number) => FakeReply;

/** Fake WB: handlers by 'METHOD host/path'; every call is recorded. Unknown route -> 404. */
export class FakeWb {
  readonly calls: Call[] = [];
  /** Request headers of every call, same order as calls (Ozon credential headers). */
  readonly headers: Headers[] = [];
  private readonly handlers = new Map<string, Handler>();
  private readonly counts = new Map<string, number>();

  on(method: string, hostPath: string, h: Handler | FakeReply): this {
    this.handlers.set(`${method} ${hostPath}`, typeof h === 'function' ? h : () => h);
    return this;
  }

  readonly fetch: FetchFn = async (url, init) => {
    const u = new URL(url);
    const headers = new Headers(init.headers);
    const call: Call = {
      method: init.method ?? 'GET',
      host: u.host,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      authorization: headers.get('authorization'),
    };
    this.calls.push(call);
    this.headers.push(headers);
    const k = `${call.method} ${call.host}${call.path}`;
    const n = (this.counts.get(k) ?? 0) + 1;
    this.counts.set(k, n);
    const h = this.handlers.get(k);
    const r: FakeReply = h ? h(call, n) : { status: 404, json: { title: 'not found' } };
    if (r.delayMs) {
      const signal = init.signal ?? undefined;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, r.delayMs);
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }
    const status = r.status ?? 200;
    const body = status === 204 ? null : (r.body ?? JSON.stringify(r.json ?? null));
    return new Response(body, { status, headers: { 'content-type': 'application/json', ...(r.headers ?? {}) } });
  };

  count(method: string, hostPath: string): number {
    return this.counts.get(`${method} ${hostPath}`) ?? 0;
  }
}

const H = {
  stat: 'statistics-api.wildberries.ru',
  an: 'seller-analytics-api.wildberries.ru',
  fin: 'finance-api.wildberries.ru',
  adv: 'advert-api.wildberries.ru',
  content: 'content-api.wildberries.ru',
  prices: 'discounts-prices-api.wildberries.ru',
  fb: 'feedbacks-api.wildberries.ru',
};

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * The request contract of the order feed in the official OpenAPI (wildberries.md 3):
 * selectedPeriod.start and end are date-time values, limit is at most 10000. The 400 body
 * itself is made up: WB's real text was not recorded.
 */
export function orderFeedRefusal(body: unknown): FakeReply | null {
  const b = body as { selectedPeriod?: { start?: string; end?: string }; pagination?: { limit?: number } };
  const ok =
    RFC3339.test(b.selectedPeriod?.start ?? '') &&
    RFC3339.test(b.selectedPeriod?.end ?? '') &&
    (b.pagination?.limit ?? 50) <= 10_000;
  return ok ? null : { status: 400, json: { title: 'Bad Request', detail: 'invalid selectedPeriod', origin: 'fake-wb' } };
}

/** All WB jobs answered from the recorded responses. */
export function wbOnFixtures(): FakeWb {
  const wb = new FakeWb();
  wb.on('GET', `${H.stat}/api/v1/supplier/orders`, (c) => {
    const from = c.query.dateFrom ?? '';
    if (from < '2026-11-17T09:00:30') return { json: fixture('orders-page1') };
    if (from === '2026-11-17T09:00:30') return { json: fixture('orders-page2') };
    return { json: [] };
  });
  wb.on('GET', `${H.stat}/api/v1/supplier/sales`, (c) =>
    (c.query.dateFrom ?? '') < '2026-11-17T15:00:00' ? { json: fixture('sales-page1') } : { json: [] },
  );
  wb.on('POST', `${H.an}/api/analytics/v1/order-feed`, (c) => orderFeedRefusal(c.body) ?? { json: fixture('order-feed') });
  wb.on('POST', `${H.an}/api/analytics/v1/stocks-report/wb-warehouses`, { json: fixture('stocks') });
  wb.on('POST', `${H.an}/api/analytics/v3/sales-funnel/products/history`, { json: fixture('funnel-history') });
  wb.on('GET', `${H.an}/api/v1/paid_storage`, { json: fixture('paid-storage-create') });
  wb.on('GET', `${H.an}/api/v1/paid_storage/tasks/task-0001/status`, { json: fixture('paid-storage-status') });
  wb.on('GET', `${H.an}/api/v1/paid_storage/tasks/task-0001/download`, { json: fixture('paid-storage-download') });
  wb.on('GET', `${H.an}/api/analytics/v1/item-returns`, (c) =>
    c.query.status === 'active' ? { json: fixture('item-returns') } : { json: { report: [] } },
  );
  wb.on('POST', `${H.fin}/api/finance/v1/sales-reports/list`, (c) => {
    const body = c.body as { period?: string; offset?: number };
    if ((body.offset ?? 0) > 0) return { json: [] };
    return { json: fixture(body.period === 'weekly' ? 'finance-list-weekly' : 'finance-list-daily') };
  });
  wb.on('POST', `${H.fin}/api/finance/v1/sales-reports/detailed`, (c) => {
    const body = c.body as { rrdId?: number; period?: string };
    if (body.period !== 'daily' || (body.rrdId ?? 0) > 0) return { status: 204 };
    return { json: fixture('finance-detailed-daily') };
  });
  wb.on('GET', `${H.adv}/adv/v1/promotion/count`, { json: fixture('promotion-count') });
  wb.on('GET', `${H.adv}/api/advert/v3/adverts`, { json: fixture('adverts') });
  wb.on('GET', `${H.adv}/api/advert/v4/fullstats`, { json: fixture('fullstats') });
  wb.on('GET', `${H.adv}/adv/v1/upd`, { json: fixture('upd') });
  wb.on('POST', `${H.content}/content/v2/get/cards/list`, { json: fixture('cards') });
  wb.on('GET', `${H.prices}/api/v2/list/goods/filter`, (c) =>
    c.query.offset === '0' ? { json: fixture('prices') } : { json: { data: { listGoods: [] } } },
  );
  wb.on('GET', `${H.fb}/api/v1/feedbacks`, (c) =>
    c.query.isAnswered === 'true' ? { json: fixture('feedbacks-answered') } : { json: fixture('feedbacks-unanswered') },
  );
  return wb;
}

export const OZ = { seller: 'api-seller.ozon.ru', perf: 'api-performance.ozon.ru', files: 'files.example.invalid' } as const;
/** Content of the realization report file served by the fake file host. */
export const REPORT_FILE_BODY = 'PK-fake-xlsx;Номер отчёта;R-2026-10;Итого;12345.67';
export const PERF_UUID = '44444444-4444-4444-8444-444444444444';

/** All Ozon Seller and Performance jobs answered from the recorded responses (test/fixtures/ozon). */
export function ozonOnFixtures(): FakeWb {
  const oz = new FakeWb();
  const s = OZ.seller;
  oz.on('POST', `${s}/v1/roles`, { json: ozonFixture('roles') });
  oz.on('POST', `${s}/v3/product/list`, (c) =>
    (c.body as { last_id?: string }).last_id ? { json: { result: { items: [], last_id: '' } } } : { json: ozonFixture('product-list') },
  );
  oz.on('POST', `${s}/v3/product/info/list`, { json: ozonFixture('product-info') });
  oz.on('POST', `${s}/v5/product/info/prices`, { json: ozonFixture('prices') });
  oz.on('POST', `${s}/v3/posting/fbo/list`, (c) =>
    (c.body as { cursor?: string }).cursor ? { json: { postings: [], cursor: '', has_next: false } } : { json: ozonFixture('postings-fbo') },
  );
  oz.on('POST', `${s}/v4/posting/fbs/list`, { json: ozonFixture('postings-fbs') });
  oz.on('POST', `${s}/v1/analytics/stocks`, { json: ozonFixture('stocks') });
  oz.on('POST', `${s}/v1/analytics/data`, (c) =>
    (c.body as { offset?: number }).offset ? { json: { result: { data: [] } } } : { json: ozonFixture('analytics') },
  );
  oz.on('POST', `${s}/v1/finance/accrual/types`, { json: ozonFixture('accrual-types') });
  oz.on('POST', `${s}/v1/finance/accrual/by-day`, (c) => {
    const b = c.body as { date?: string; last_id?: string };
    if (b.date !== '2026-11-25') return { json: ozonFixture('accrual-empty') };
    return { json: ozonFixture(b.last_id === 'abc' ? 'accrual-day-p2' : 'accrual-day-p1') };
  });
  oz.on('POST', `${s}/v1/returns/list`, { json: ozonFixture('returns') });
  oz.on('POST', `${s}/v2/review/list`, { json: ozonFixture('reviews') });
  oz.on('POST', `${s}/v1/report/finance/realization/list`, { json: ozonFixture('realization-list') });
  oz.on('POST', `${s}/v1/report/finance/realization/number/create`, { json: ozonFixture('realization-create') });
  oz.on('POST', `${s}/v1/report/info`, (_c, n) => ({ json: ozonFixture(n === 1 ? 'realization-processing' : 'realization-success') }));
  // Report file host of the tests (the real one is [не проверено]): bytes of a report.
  oz.on('GET', `${OZ.files}/realization-2026-10.xlsx`, { body: REPORT_FILE_BODY, headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } });
  const p = OZ.perf;
  oz.on('POST', `${p}/api/client/token`, { json: ozonFixture('perf-token') });
  oz.on('GET', `${p}/api/client/campaign`, { json: ozonFixture('perf-campaigns') });
  oz.on('POST', `${p}/api/client/statistics/json`, { json: ozonFixture('perf-created') });
  oz.on('GET', `${p}/api/client/statistics/${PERF_UUID}`, (_c, n) => ({ json: { UUID: PERF_UUID, state: n === 1 ? 'IN_PROGRESS' : 'OK' } }));
  oz.on('GET', `${p}/api/client/statistics/report`, { json: ozonFixture('perf-report') });
  return oz;
}

/** Fake Ozon credentials with markers to look for in logs and SQL. */
export const OZON_SELLER_KEY = { clientId: 'CLIENTIDMARKER', apiKey: 'SELLERKEYMARKER' };
export const OZON_PERF_KEY = { clientId: 'PERFCLIENTMARKER', clientSecret: 'PERFSECRETMARKER' };

/** A fake WB token (JWT shape, not signed by WB) with a marker to look for in logs and SQL. */
export function fakeWbKey(opts: { exp?: Date; s?: number } = {}): string {
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  const exp = Math.floor((opts.exp ?? new Date('2027-06-30T00:00:00Z')).getTime() / 1000);
  const s = opts.s ?? (2 ** 30 + 2 ** 1 + 2 ** 2 + 2 ** 3 + 2 ** 5 + 2 ** 6 + 2 ** 7 + 2 ** 13);
  return `${b64({ alg: 'ES256', kid: 'test' })}.${b64({ exp, s, acc: 3, for: 'self', id: 'TESTKEYMARKER' })}.c2lnbmF0dXJlVEVTVEtFWU1BUktFUg`;
}

export interface TestDb {
  sql: Sql; // mpdash_sync, the worker's role
  admin: Sql; // superuser, setup and checks only
  skip: boolean;
}

export function testDb(): TestDb {
  const pg = inject('pg');
  const sql = connect({ host: pg.host, port: pg.port, database: 'postgres', user: 'mpdash_sync', password: pg.syncPassword });
  const admin = postgres({ host: pg.host, port: pg.port, database: 'postgres', username: 'supabase_admin', max: 2, onnotice: () => {} });
  return { sql, admin, skip: pg.skip };
}

const DATA_TABLES = [
  'raw.api_response', 'core.product_ref', 'core.order_line', 'core.sale_event', 'core.stock_snapshot', 'core.finance_line',
  'core.ad_campaign', 'core.ad_stat_daily', 'core.funnel_daily', 'core.review', 'core.price_snapshot',
  'mart.product_day', 'mart.account_day', 'mart.total_day', 'ops.sync_run', 'ops.sync_cursor', 'ops.backfill_task',
  'ops.key_status', 'app.item_cost', 'app.item', 'core.product', 'core.account',
];

export async function resetDb(admin: Sql): Promise<void> {
  await admin.unsafe(`truncate ${DATA_TABLES.join(', ')} restart identity cascade`);
}

export interface Harness {
  deps: WorkerDeps;
  wb: FakeWb;
  /** Fake Ozon Seller + Performance (one server, two hosts). */
  oz: FakeWb;
  api: WbApi;
  clock: FakeClock;
  logs: string[];
  key: string;
}

export async function harness(db: TestDb, wb: FakeWb = wbOnFixtures(), key = fakeWbKey(), oz: FakeWb = ozonOnFixtures()): Promise<Harness> {
  const logs: string[] = [];
  setLogSink((l) => logs.push(l));
  if (process.env.MPDASH_TEST_PROBE) setErrorProbe((e) => console.error('probe:', e));
  const clock = fakeClock();
  // As main.ts: every key the worker holds is removed from a kept error answer of any source.
  const secrets = (): string[] => [key, ...Object.values(OZON_SELLER_KEY), ...Object.values(OZON_PERF_KEY)];
  const api = createWbApi({ key: () => key, secrets, fetch: wb.fetch, clock, random: () => 0.5 });
  const ozon = createOzonSellerApi({ credentials: () => OZON_SELLER_KEY, secrets, fetch: oz.fetch, clock, random: () => 0.5, reportFileHosts: [OZ.files] });
  const ozonPerf = createOzonPerfApi({ credentials: () => OZON_PERF_KEY, secrets, fetch: oz.fetch, clock, random: () => 0.5 });
  const accountId = await ensureAccount(db.sql, 'wb', 'Wildberries');
  return {
    deps: {
      sql: db.sql,
      wb: api,
      ozon,
      ozonPerf,
      accountId,
      ozonAccountKey: () => OZON_SELLER_KEY.clientId,
      now: () => new Date(clock.t),
      wbKeyFile: '',
      jobTimeoutMs: 60_000,
    },
    wb,
    oz,
    api,
    clock,
    logs,
    key,
  };
}
