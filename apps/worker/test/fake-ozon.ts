// The fake marketplace server of the tests and Ozon on the recorded answers (fixtures/ozon).
// Without vitest: golden-outbox.ts is also a script of its own.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { FetchFn } from '../src/sources/http.ts';

export function ozonFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'ozon', `${name}.json`), 'utf8'));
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
  oz.on('POST', `${s}/v2/product/info/stocks-by-warehouse/fbs`, { json: ozonFixture('stocks-fbs') });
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
