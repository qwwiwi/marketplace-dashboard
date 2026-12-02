// HTTP client: whitelist (refused before any network call), 429 with X-Ratelimit-Retry,
// retries on 5xx, no retry on 4xx, token bucket by documented limits.
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ForbiddenPathError, WorkerError } from '../src/errors.ts';
import { setLogSink } from '../src/log.ts';
import { HttpClient, type FetchFn } from '../src/sources/http.ts';
import { schemaDetail } from '../src/sources/schema-detail.ts';
import { createWbApi } from '../src/sources/wb/api.ts';
import { WB_BUCKETS, WB_ROUTES } from '../src/sources/wb/endpoints.ts';
import { wbDetailResponse, wbOrders } from '../src/sources/wb/schemas.ts';
import { FakeWb, fakeClock, fakeWbKey } from './helpers.ts';

const STAT = 'statistics-api.wildberries.ru';
const ADV = 'advert-api.wildberries.ru';

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  setLogSink((l) => logs.push(l));
});

function client(wb: FakeWb, key = fakeWbKey()) {
  const clock = fakeClock();
  return { api: createWbApi({ key: () => key, fetch: wb.fetch, clock, random: () => 0.5 }), clock };
}

describe('whitelist', () => {
  // Mutating methods of the WB API (wildberries.md 8, 9.2, 10) and unknown paths/hosts.
  const refused: [string, string, string][] = [
    ['GET', ADV, '/adv/v0/start'],
    ['GET', ADV, '/adv/v0/pause'],
    ['GET', ADV, '/adv/v0/stop'],
    ['GET', ADV, '/adv/v0/delete'],
    ['POST', ADV, '/adv/v0/rename'],
    ['POST', ADV, '/api/advert/v2/budget/deposit'],
    ['POST', 'discounts-prices-api.wildberries.ru', '/api/v2/upload/task'],
    ['POST', 'content-api.wildberries.ru', '/content/v2/cards/update'],
    ['PATCH', 'feedbacks-api.wildberries.ru', '/api/v1/feedbacks/answer'],
    ['POST', 'feedbacks-api.wildberries.ru', '/api/v1/feedbacks/answer'],
    ['POST', STAT, '/api/v1/supplier/orders'], // right path, wrong method
    ['GET', 'statistics-api.evil.example', '/api/v1/supplier/orders'], // wrong host
    ['GET', STAT, '/api/v1/supplier/orders/../../adv/v0/start'],
    ['GET', 'seller-analytics-api.wildberries.ru', '/api/v1/paid_storage/tasks/a%2F..%2Fx/status'],
  ];

  it.each(refused)('%s %s%s is refused before any network call', async (method, host, path) => {
    const wb = new FakeWb();
    const { api, clock } = client(wb);
    await expect(api.http.request({ method: method as 'GET', host, path })).rejects.toBeInstanceOf(ForbiddenPathError);
    expect(wb.calls).toHaveLength(0);
    expect(clock.sleeps).toHaveLength(0); // not even the rate limiter was touched
  });

  it('every whitelisted route is a read method of wildberries.md (GET/POST only, no v0 ad control)', () => {
    for (const r of WB_ROUTES) {
      expect(['GET', 'POST']).toContain(r.method);
      expect(r.template).not.toMatch(/start|pause|stop|delete|rename|upload|update|answer|budget|bids|cpm/);
    }
  });
});

describe('retries', () => {
  it('429: waits X-Ratelimit-Retry seconds, then succeeds', async () => {
    const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, (_c, n) =>
      n === 1
        ? { status: 429, json: { title: 'too many requests', detail: 'limited' }, headers: { 'X-Ratelimit-Retry': '7', 'X-Ratelimit-Limit': '10' } }
        : { json: [] },
    );
    const { api, clock } = client(wb);
    const r = await api.call(wbOrders, { method: 'GET', host: STAT, path: '/api/v1/supplier/orders', query: { dateFrom: '2026-11-01', flag: 0 } });
    expect(r.data).toEqual([]);
    expect(wb.calls).toHaveLength(2);
    expect(clock.sleeps[0]).toBe(7000);
    expect(logs.some((l) => l.includes('"event":"http.retry"') && l.includes('"http_status":429') && l.includes('"wait_ms":7000'))).toBe(true);
  });

  it('429 five times: rate_limited with status 429', async () => {
    const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, { status: 429, headers: { 'X-Ratelimit-Retry': '2' } });
    const { api } = client(wb);
    const err = await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkerError);
    expect((err as WorkerError).code).toBe('rate_limited');
    expect((err as WorkerError).httpStatus).toBe(429);
    expect(wb.calls).toHaveLength(5);
  });

  it('5xx: exponential backoff 2..60 s, then http_error; body and key never in the error or logs', async () => {
    const key = fakeWbKey();
    const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, {
      status: 503,
      body: `upstream failed for token ${key} at db postgres://u:SECRETPASS@h/db`,
    });
    const { api, clock } = client(wb, key);
    const err = await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' }).catch((e: unknown) => e);
    expect((err as WorkerError).code).toBe('http_error');
    expect((err as WorkerError).httpStatus).toBe(503);
    expect((err as WorkerError).message).toBe('http_error');
    expect(wb.calls).toHaveLength(5);
    // random = 0.5 -> 3/4 of 2, 4, 8, 16 s, at least 2 s
    expect(clock.sleeps.filter((s) => s >= 1500)).toEqual([2000, 3000, 6000, 12000]);
    const all = logs.join('\n');
    expect(all).not.toContain('TESTKEYMARKER');
    expect(all).not.toContain(key);
    expect(all).not.toContain('SECRETPASS');
    expect(wb.calls.every((c) => c.authorization === key)).toBe(true);
  });

  it('error detail: the answer without secrets, on one line, at most 1000 characters', async () => {
    const key = fakeWbKey();
    const secrets = [key, key.split('.')[1] ?? 'x', 'shortcred1', 'SECRETPASS', 'hunter2', 'ABCDEF0123456789ABCDEF0123456789ABCDEF'];
    const body =
      `{"detail":"bad dateFrom",\n\u0000 "echo":"${key}", "part":"${key.split('.')[1]}", "auth":"Bearer shortcred1",` +
      ` "dsn":"postgres://u:SECRETPASS@h/db", "password": "hunter2", "k":"ABCDEF0123456789ABCDEF0123456789ABCDEF"}` +
      ' filler'.repeat(500);
    const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, { status: 400, body });
    const { api } = client(wb, key);
    const err = await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' }).catch((e: unknown) => e);
    const detail = (err as WorkerError).detail ?? '';
    expect(detail.startsWith('{"detail":"bad dateFrom", "echo":"[redacted]"')).toBe(true);
    expect(detail).toHaveLength(1000);
    for (const s of secrets) expect(detail).not.toContain(s);
    expect(detail).not.toMatch(/\p{Cc}/u);
    expect((err as WorkerError).message).toBe('http_error');
    expect(logs.join('\n')).not.toContain('bad dateFrom');
  });

  it('error detail: a huge body is read only in part, a secret at the cut does not survive', async () => {
    const key = fakeWbKey();
    // The padding collapses to one space, so the end of the read prefix would reach the detail.
    const body = `start${' '.repeat(8_000)}end-of-prefix ${key}${'y'.repeat(1_000_000)}`;
    const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, { status: 400, body });
    const { api } = client(wb, key);
    const err = await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' }).catch((e: unknown) => e);
    const detail = (err as WorkerError).detail ?? '';
    expect(detail.startsWith('start')).toBe(true);
    expect(detail).not.toContain(key.slice(0, 12));
    expect(detail).not.toContain('yyyy');
  });

  it('error detail: 403 and the last 5xx keep the answer, an empty body gives null', async () => {
    const wb = new FakeWb()
      .on('GET', `${STAT}/api/v1/supplier/orders`, { status: 403, json: { detail: 'token category' } })
      .on('GET', `${STAT}/api/v1/supplier/sales`, (_c, n) => ({ status: 503, body: `attempt ${n}` }))
      .on('GET', `${ADV}/adv/v1/promotion/count`, { status: 400, body: '' });
    const { api } = client(wb);
    const get = async (host: string, path: string): Promise<WorkerError> =>
      (await api.http.request({ method: 'GET', host, path }).catch((e: unknown) => e)) as WorkerError;
    expect((await get(STAT, '/api/v1/supplier/orders')).detail).toBe('{"detail":"token category"}');
    expect((await get(STAT, '/api/v1/supplier/sales')).detail).toBe('attempt 5');
    expect((await get(ADV, '/adv/v1/promotion/count')).detail).toBeNull();
  });

  it('401/403: auth_failed at once, no retry', async () => {
    for (const status of [401, 403]) {
      const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, { status });
      const { api } = client(wb);
      const err = await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' }).catch((e: unknown) => e);
      expect((err as WorkerError).code).toBe('auth_failed');
      expect((err as WorkerError).httpStatus).toBe(status);
      expect(wb.calls).toHaveLength(1);
    }
  });

  it('other 4xx: http_error, no retry', async () => {
    const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, { status: 400, json: { detail: 'bad dateFrom' } });
    const { api } = client(wb);
    const err = await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' }).catch((e: unknown) => e);
    expect((err as WorkerError).code).toBe('http_error');
    expect(wb.calls).toHaveLength(1);
  });

  it('a response that fails the schema is bad_response', async () => {
    const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, { json: [{ nmId: 'x' }] });
    const { api } = client(wb);
    const err = await api.call(wbOrders, { method: 'GET', host: STAT, path: '/api/v1/supplier/orders' }).catch((e: unknown) => e);
    expect((err as WorkerError).code).toBe('bad_response');
  });
});

describe('token bucket', () => {
  it('supplier/orders: burst 10 -> 8 at once, then one per 75 s (1/min with 20% margin)', async () => {
    const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, { json: [] });
    const { api, clock } = client(wb);
    for (let i = 0; i < 10; i++) await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' });
    expect(clock.sleeps).toEqual([75_000, 75_000]);
  });

  it('X-Ratelimit-Remaining: 0 empties the bucket', async () => {
    const wb = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, { json: [], headers: { 'X-Ratelimit-Remaining': '0' } });
    const { api, clock } = client(wb);
    await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' });
    await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' });
    expect(clock.sleeps).toEqual([75_000]);
  });
});

// Once wb.finance ended bad_response with HTTP 200 and no error_detail. A
// 200 answer whose body cannot be read or parsed, or that fails the schema, must say why –
// without any value of the answer (only paths, codes, types, row indexes, byte counts).
describe('bad_response and the body of a 200 answer', () => {
  const FIN = 'finance-api.wildberries.ru';
  const DETAILED = '/api/finance/v1/sales-reports/detailed';

  /** Like undici: headers arrive, the body stalls; the request signal errors the body stream. */
  function stallingFetch(calls: { n: number }): FetchFn {
    return async (_url, init) => {
      calls.n += 1;
      const signal = init.signal;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('[{"rrdId":1,"forPay":"VALUE-MARKER"},'));
          signal?.addEventListener('abort', () => c.error(signal.reason), { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    };
  }

  it('a body still downloading at the request timeout: timeout with HTTP 200 and a detail, not bad_response, no retry', async () => {
    const calls = { n: 0 };
    const http = new HttpClient({
      source: 'wb',
      routes: WB_ROUTES,
      buckets: WB_BUCKETS,
      headers: () => ({ Authorization: fakeWbKey() }),
      fetch: stallingFetch(calls),
      clock: fakeClock(),
      random: () => 0.5,
      requestTimeoutMs: 50,
    });
    const err = await http.request({ method: 'POST', host: FIN, path: DETAILED, body: { rrdId: 0 } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkerError);
    expect(err).toMatchObject({ code: 'timeout', httpStatus: 200 });
    expect((err as WorkerError).detail).toBe('body: request timeout (50 ms) while reading the answer');
    expect(calls.n).toBe(1); // the same page would time out again; the run reports it instead
  });

  it('the detailed finance report waits longer than the default 120 s', () => {
    const route = WB_ROUTES.find((r) => r.template === DETAILED);
    expect(route?.timeoutMs).toBe(300_000);
  });

  it('a body that is not JSON: bad_response with the byte count only; an empty body says so', async () => {
    const wb = new FakeWb()
      .on('GET', `${STAT}/api/v1/supplier/orders`, { body: '<html>VALUE-MARKER</html>' })
      .on('GET', `${STAT}/api/v1/supplier/sales`, { body: '' });
    const { api } = client(wb);
    const bad = await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/orders' }).catch((e: unknown) => e);
    expect(bad).toMatchObject({ code: 'bad_response', httpStatus: 200, detail: 'json: not valid JSON, 25 bytes' });
    const empty = await api.http.request({ method: 'GET', host: STAT, path: '/api/v1/supplier/sales' }).catch((e: unknown) => e);
    expect(empty).toMatchObject({ code: 'bad_response', httpStatus: 200, detail: 'json: empty body' });
  });

  it('a schema failure: paths, codes, expected and received types, rows and count – never a value', async () => {
    const rows = [
      { reportId: 1, rrdId: 1, penalty: '0' },
      { reportId: 1, rrdId: 2, penalty: '12,50' },
      { reportId: 1, rrdId: 3, penalty: 'VALUE-MARKER', quantity: 1.5 },
      { reportId: 1, rrdId: 4, penalty: '' },
      { reportId: 1, rrdId: 5, penalty: null, vendorCode: 77 },
    ];
    const wb = new FakeWb().on('POST', `${FIN}${DETAILED}`, { json: rows });
    const { api } = client(wb);
    const err = await api.call(wbDetailResponse, { method: 'POST', host: FIN, path: DETAILED, body: { rrdId: 0 } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'bad_response', httpStatus: 200 });
    const detail = (err as WorkerError).detail ?? '';
    expect(detail).toBe(
      'schema: 4 of 5 rows fail, 5 issues; ' +
        // A string that misses the money pattern: Zod reports the string branch of the union.
        '$[].penalty invalid_format expected string(regex) got string rows 3 first 1; ' +
        '$[].quantity invalid_type expected int got number rows 1 first 2; ' +
        '$[].vendorCode invalid_type expected string got number rows 1 first 4',
    );
    expect(detail).not.toContain('VALUE-MARKER');
    expect(detail).not.toContain('12,50');
    expect(detail).not.toContain('77');
  });

  it('unions: the wrapper branch that got furthest, one field of two types, nothing usable at all', () => {
    const fail = (input: unknown): string => {
      const r = wbDetailResponse.safeParse(input);
      return r.success ? 'ok' : schemaDetail(r.error, input);
    };
    expect(fail({ data: 5 })).toBe('schema: 1 issues; $.data invalid_type expected array got number');
    expect(fail([{ reportId: 1, rrdId: 1, forPay: true }])).toBe(
      'schema: 1 of 1 rows fail, 1 issues; $[].forPay invalid_union expected string|number got boolean rows 1 first 0',
    );
    expect(fail(null)).toBe('schema: 1 issues; $ invalid_union expected array|object got null');
    // Record keys (campaign ids) are folded, odd keys hidden.
    const rec = z.record(z.string(), z.object({ n: z.number() }));
    const bad = { '12345': { n: 'x' }, 'Bearer abc': { n: 'y' } };
    const r = rec.safeParse(bad);
    expect(r.success ? '' : schemaDetail(r.error, bad)).toBe('schema: 2 issues; $.{}.n invalid_type expected number got string; $.?.n invalid_type expected number got string');
  });
});
