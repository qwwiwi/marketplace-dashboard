// Ozon clients retry 429 and 5xx only, at most OZON_MAX_ATTEMPTS times,
// waiting Retry-After on 429. A network error or a 401 is not retried: a 401 of Performance
// drops the cached token (the next request asks for a new one) and fails the request. WB keeps
// its own policy (network errors retried).
import { describe, expect, it } from 'vitest';

import { WorkerError } from '../src/errors.ts';
import type { FetchFn } from '../src/sources/http.ts';
import { OZON_MAX_ATTEMPTS, createOzonPerfApi, createOzonSellerApi } from '../src/sources/ozon/api.ts';
import { OZON_HOSTS } from '../src/sources/ozon/endpoints.ts';
import { createWbApi } from '../src/sources/wb/api.ts';
import { FakeWb, fakeClock, fakeWbKey } from './helpers.ts';

const SELLER = OZON_HOSTS.seller;
const PERF = OZON_HOSTS.performance;

function failing(): { fetch: FetchFn; calls: () => number } {
  let n = 0;
  return {
    fetch: async () => {
      n += 1;
      throw new TypeError('fetch failed: socket hang up');
    },
    calls: () => n,
  };
}

const seller = (fetch: FetchFn, clock = fakeClock()) =>
  createOzonSellerApi({ credentials: () => ({ clientId: '1', apiKey: 'k' }), fetch, clock, random: () => 0.5 });

describe('F3: Ozon retries 429/5xx only', () => {
  it('Seller: a network error is not retried', async () => {
    const f = failing();
    const err = await seller(f.fetch).http.request({ method: 'POST', host: SELLER, path: '/v1/roles', body: {} }).catch((e: unknown) => e);
    expect((err as WorkerError).code).toBe('network');
    expect(f.calls()).toBe(1);
  });

  it('Performance: a network error is not retried', async () => {
    let n = 0;
    const fetch: FetchFn = async (url, init) => {
      n += 1;
      if (url.includes('/api/client/token')) return new Response(JSON.stringify({ access_token: 'T', expires_in: 1800 }), { status: 200 });
      void init;
      throw new TypeError('fetch failed');
    };
    const api = createOzonPerfApi({ credentials: () => ({ clientId: 'c', clientSecret: 's' }), fetch, clock: fakeClock(), random: () => 0.5 });
    const err = await api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' }).catch((e: unknown) => e);
    expect((err as WorkerError).code).toBe('network');
    expect(n).toBe(2); // token + one API call
  });

  it('Performance: 401 is not retried; the cached token is dropped and the next request gets a new one', async () => {
    let tokens = 0;
    const fake = new FakeWb()
      .on('POST', `${PERF}/api/client/token`, () => {
        tokens += 1;
        return { json: { access_token: `T${tokens}`, expires_in: 1800 } };
      })
      .on('GET', `${PERF}/api/client/campaign`, (_c, n) => (n === 1 ? { status: 401 } : { json: { list: [] } }));
    const api = createOzonPerfApi({ credentials: () => ({ clientId: 'c', clientSecret: 's' }), fetch: fake.fetch, clock: fakeClock(), random: () => 0.5 });
    const err = await api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'auth_failed', httpStatus: 401 });
    expect(fake.count('GET', `${PERF}/api/client/campaign`)).toBe(1);
    await api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' });
    expect(tokens).toBe(2);
    expect(fake.calls.at(-1)?.authorization).toBe('Bearer T2');
  });

  it('Seller: 401 is auth_failed at once', async () => {
    const fake = new FakeWb().on('POST', `${SELLER}/v1/roles`, { status: 401 });
    const err = await seller(fake.fetch).http.request({ method: 'POST', host: SELLER, path: '/v1/roles', body: {} }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'auth_failed', httpStatus: 401 });
    expect(fake.calls).toHaveLength(1);
  });

  it(`Seller: 5xx retried, at most ${OZON_MAX_ATTEMPTS} attempts in all`, async () => {
    const fake = new FakeWb().on('POST', `${SELLER}/v1/roles`, { status: 503 });
    const err = await seller(fake.fetch).http.request({ method: 'POST', host: SELLER, path: '/v1/roles', body: {} }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'http_error', httpStatus: 503 });
    expect(fake.calls).toHaveLength(OZON_MAX_ATTEMPTS);
    expect(OZON_MAX_ATTEMPTS).toBeLessThanOrEqual(3);
  });

  it('Seller: 429 waits Retry-After seconds (Ozon header), then succeeds', async () => {
    const fake = new FakeWb().on('POST', `${SELLER}/v1/roles`, (_c, n) => (n === 1 ? { status: 429, headers: { 'Retry-After': '9' } } : { json: { roles: [] } }));
    const clock = fakeClock();
    await seller(fake.fetch, clock).http.request({ method: 'POST', host: SELLER, path: '/v1/roles', body: {} });
    expect(clock.sleeps).toContain(9000);
    expect(fake.calls).toHaveLength(2);
  });

  it('WB keeps retrying network errors (its own policy)', async () => {
    const f = failing();
    const api = createWbApi({ key: () => fakeWbKey(), fetch: f.fetch, clock: fakeClock(), random: () => 0.5 });
    const err = await api.http.request({ method: 'GET', host: 'statistics-api.wildberries.ru', path: '/api/v1/supplier/orders' }).catch((e: unknown) => e);
    expect((err as WorkerError).code).toBe('network');
    expect(f.calls()).toBe(5);
  });
});
