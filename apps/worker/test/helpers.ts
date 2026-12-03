// Test helpers: fake clock, fake WB server on recorded responses (test/fixtures/wb), DB
// connections (mpdash_sync for the worker, superuser for setup and checks).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import postgres from 'postgres';
import { inject } from 'vitest';

import { hasMarketplace } from '../../../packages/queries/src/marketplaces.ts';
import { connect, ensureAccount, type Sql } from '../src/db/index.ts';
import { setErrorProbe } from '../src/errors.ts';
import { setLogSink } from '../src/log.ts';
import type { WorkerDeps } from '../src/runner.ts';
import type { Clock } from '../src/sources/http.ts';
import { createOzonPerfApi, createOzonSellerApi } from '../src/sources/ozon/api.ts';
import { createWbApi, type WbApi } from '../src/sources/wb/api.ts';
import { FakeWb, ozonOnFixtures, OZ, type FakeReply } from './fake-ozon.ts';

export * from './fake-ozon.ts';

/** Fixed "now" of the tests: Friday 2026-11-27 12:00 MSK. */
export const NOW = new Date('2026-11-27T09:00:00Z');

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'wb', `${name}.json`), 'utf8'));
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
  'raw.api_response', 'core.product_ref', 'core.order_line', 'core.sale_event', 'core.stock_snapshot', 'core.finance_line', 'core.finance_day',
  'core.ad_campaign', 'core.ad_stat_daily', 'core.funnel_daily', 'core.review', 'core.price_snapshot',
  'mart.product_day', 'mart.account_day', 'mart.total_day', 'ops.sync_run', 'ops.sync_cursor', 'ops.backfill_task',
  'ops.key_status', 'ops.ingest_unit', 'ops.ingest_batch', 'app.item_cost', 'app.item', 'core.product', 'core.account',
];

export async function resetDb(admin: Sql): Promise<void> {
  await admin.unsafe(`truncate ${DATA_TABLES.join(', ')} restart identity cascade`);
}

export interface Harness {
  /** accountId: null in an installation without WB, as main.ts passes it; its tests do not read it. */
  deps: WorkerDeps & { accountId: number };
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
  const accountId = hasMarketplace('wb') ? await ensureAccount(db.sql, 'wb', 'Wildberries') : (null as unknown as number);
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
