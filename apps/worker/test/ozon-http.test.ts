// Ozon clients: the Performance key can change campaigns (ozon-performance.md 0), so its
// client throws on any (method, host, path) outside the read whitelist BEFORE any network
// call – not even the token request goes out. Seller: Client-Id + Api-Key headers, retries.
import { beforeEach, describe, expect, it } from 'vitest';

import { ForbiddenPathError, WorkerError } from '../src/errors.ts';
import { setLogSink } from '../src/log.ts';
import { createOzonPerfApi, createOzonSellerApi } from '../src/sources/ozon/api.ts';
import { OZON_HOSTS, OZON_PERF_ROUTES, OZON_SELLER_ROUTES } from '../src/sources/ozon/endpoints.ts';
import { ozonRoles } from '../src/sources/ozon/schemas.ts';
import { FakeWb, fakeClock } from './helpers.ts';

const PERF = OZON_HOSTS.performance;
const SELLER = OZON_HOSTS.seller;
const SECRET = 'PERFSECRETMARKER';

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  setLogSink((l) => logs.push(l));
});

function perfClient(fake: FakeWb) {
  const clock = fakeClock();
  const api = createOzonPerfApi({
    credentials: () => ({ clientId: 'perf-client-id', clientSecret: SECRET }),
    fetch: fake.fetch,
    clock,
    random: () => 0.5,
  });
  return { api, clock };
}

function sellerClient(fake: FakeWb) {
  const clock = fakeClock();
  const api = createOzonSellerApi({
    credentials: () => ({ clientId: '123456', apiKey: 'SELLERKEYMARKER' }),
    fetch: fake.fetch,
    clock,
    random: () => 0.5,
  });
  return { api, clock };
}

const tokenReply = { json: { access_token: 'TOKENMARKER', expires_in: 1800, token_type: 'Bearer' } };

describe('Performance whitelist: refused before any network call', () => {
  // Mutating methods of the Performance API (campaign control, bids, budgets, products)
  // and anything that only looks like a read path.
  const refused: [string, string, string][] = [
    ['POST', PERF, '/api/client/campaign'],
    ['POST', PERF, '/api/client/campaign/123/activate'],
    ['POST', PERF, '/api/client/campaign/123/deactivate'],
    ['POST', PERF, '/api/client/campaign/123/archive'],
    ['POST', PERF, '/api/client/campaign/cpc/v2/product'],
    ['POST', PERF, '/api/client/campaign/123/products'],
    ['PUT', PERF, '/api/client/campaign/123/products'],
    ['PUT', PERF, '/api/client/campaign/123'],
    ['PATCH', PERF, '/api/client/campaign/123'],
    ['DELETE', PERF, '/api/client/campaign/123'],
    ['POST', PERF, '/api/client/campaign/123/budget'],
    ['POST', PERF, '/api/client/campaign/123/v2/products/bids'],
    ['DELETE', PERF, '/api/client/campaign/123/products/delete'],
    // Campaign-changing methods that are GET (ozon-performance.md 0).
    ['GET', PERF, '/api/client/campaign/all_sku_promo/activate'],
    ['GET', PERF, '/api/client/campaign/all_sku_promo/deactivate'],
    ['GET', PERF, '/api/client/campaign/all_sku_promo/set_bid'],
    ['GET', PERF, '/api/client/campaign/123/objects'], // not used by the worker: not listed
    ['POST', PERF, '/api/client/statistics'], // CSV variant is not used either
    ['GET', PERF, '/api/client/statistics'],
    ['POST', PERF, '/api/client/statistics/json/extra'],
    ['GET', PERF, '/api/client/statistics/json'],
    ['GET', PERF, '/api/client/campaign/../campaign/123/activate'],
    ['GET', PERF, '/api/client/statistics/a%2F..%2Fx'],
    ['GET', PERF, '/api/client/statistics/report/123'],
    ['GET', PERF, '/API/CLIENT/CAMPAIGN'],
    ['GET', PERF, '/api/client/campaign/'],
    ['GET', 'api-performance.ozon.ru.evil.example', '/api/client/campaign'],
    ['GET', 'performance.ozon.ru', '/api/client/campaign'],
    ['GET', SELLER, '/api/client/campaign'], // perf path on the seller host
    ['POST', PERF, '/v3/posting/fbo/list'], // seller path on the perf host
  ];

  it.each(refused)('%s %s%s', async (method, host, path) => {
    const fake = new FakeWb().on('POST', `${PERF}/api/client/token`, tokenReply);
    const { api, clock } = perfClient(fake);
    await expect(api.http.request({ method: method as 'GET', host, path })).rejects.toBeInstanceOf(ForbiddenPathError);
    await expect(api.call(ozonRoles, { method: method as 'GET', host, path })).rejects.toBeInstanceOf(ForbiddenPathError);
    expect(fake.calls).toHaveLength(0); // no API call and no token request
    expect(clock.sleeps).toHaveLength(0); // not even the rate limiter was touched
  });

  it('every method x every whitelisted template variant outside the list is refused', async () => {
    const fake = new FakeWb();
    const { api } = perfClient(fake);
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
    let refusedCount = 0;
    const fill = (t: string): string => t.replace('{uuid}', '44444444-4444-4444-8444-444444444444');
    // The token route belongs to the token client only: the API client refuses it too.
    expect(() => api.http.resolve('POST', PERF, '/api/client/token')).toThrow(ForbiddenPathError);
    const apiRoutes = OZON_PERF_ROUTES.filter((r) => r.template !== '/api/client/token');
    for (const r of apiRoutes) {
      const sample = fill(r.template);
      for (const m of methods) {
        for (const p of [sample, `${sample}/`, `${sample}/x`, `${sample}.json`, `/x${sample}`, sample.replace(/[0-9a-f]{12}$/, 'zzzzzzzzzzzz')]) {
          const allowed = m === r.method && p === sample;
          if (allowed) {
            expect(() => api.http.resolve(m, PERF, p)).not.toThrow();
          } else {
            const ok = apiRoutes.some((o) => o.method === m && fill(o.template) === p);
            if (ok) continue; // another whitelisted route
            expect(() => api.http.resolve(m, PERF, p)).toThrow(ForbiddenPathError);
            refusedCount += 1;
          }
        }
      }
    }
    expect(refusedCount).toBeGreaterThan(100);
    expect(fake.calls).toHaveLength(0);
  });

  it('the whitelist holds only the read methods of ozon-performance.md', () => {
    expect(OZON_PERF_ROUTES.map((r) => `${r.method} ${r.template}`).sort()).toEqual([
      'GET /api/client/campaign',
      'GET /api/client/statistics/report',
      'GET /api/client/statistics/{uuid}',
      'POST /api/client/statistics/json',
      'POST /api/client/token',
    ]);
    for (const r of [...OZON_PERF_ROUTES, ...OZON_SELLER_ROUTES]) {
      expect(['GET', 'POST']).toContain(r.method);
      expect(r.template).not.toMatch(/activate|deactivate|archive|bids|budget|update|import|delete|comment|change-status|verify|reject|return-money|compensate|set/);
    }
  });
});

describe('Performance token', () => {
  it('client_credentials once, Bearer on calls, refresh before expiry and after a 401; secret and token never logged', async () => {
    let tokens = 0;
    const fake = new FakeWb()
      .on('POST', `${PERF}/api/client/token`, () => {
        tokens += 1;
        return { json: { access_token: `TOKENMARKER${tokens}`, expires_in: 1800, token_type: 'Bearer' } };
      })
      .on('GET', `${PERF}/api/client/campaign`, (_c, n) => (n === 3 ? { status: 401 } : { json: { list: [] } }));
    const { api, clock } = perfClient(fake);
    await api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' });
    await api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' });
    expect(tokens).toBe(1);
    const tokenCall = fake.calls.find((c) => c.path === '/api/client/token');
    expect(tokenCall?.body).toEqual({ client_id: 'perf-client-id', client_secret: SECRET, grant_type: 'client_credentials' });
    expect(tokenCall?.authorization).toBeNull();
    expect(fake.calls.filter((c) => c.path === '/api/client/campaign').every((c) => c.authorization === 'Bearer TOKENMARKER1')).toBe(true);

    // 401 -> auth_failed without a retry; the next request gets a new token.
    await expect(api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' })).rejects.toMatchObject({ code: 'auth_failed' });
    expect(tokens).toBe(1);
    await api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' });
    expect(tokens).toBe(2);
    expect(fake.calls.at(-1)?.authorization).toBe('Bearer TOKENMARKER2');

    // expires_in - 60 s: a new token.
    clock.t += 1741_000;
    await api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' });
    expect(tokens).toBe(3);
    const all = logs.join('\n');
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain('TOKENMARKER');
  });

  it('a failing token request is auth_failed, the call never goes out', async () => {
    const fake = new FakeWb().on('POST', `${PERF}/api/client/token`, { status: 401, json: { error: 'invalid_client' } });
    const { api } = perfClient(fake);
    const err = await api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' }).catch((e: unknown) => e);
    expect((err as WorkerError).code).toBe('auth_failed');
    expect(fake.calls.map((c) => c.path)).toEqual(['/api/client/token']);
  });
});

describe('error answer kept for ops.sync_run.error_detail: no Ozon secret survives', () => {
  // The echoes are free text, so only the secrets the client sent can remove them: none of
  // them matches the generic rules (no «name: value», shorter than 32 characters).
  async function detailOf(p: Promise<unknown>): Promise<string> {
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkerError);
    return (err as WorkerError).detail ?? '';
  }

  it('Seller: Client-Id and Api-Key echoed in a 400, a 403 and the last 5xx', async () => {
    const echo = 'cabinet 123456 refused key SELLERKEYMARKER';
    for (const status of [400, 403, 503]) {
      const fake = new FakeWb().on('POST', `${SELLER}/v1/roles`, { status, body: echo });
      const { api } = sellerClient(fake);
      const detail = await detailOf(api.http.request({ method: 'POST', host: SELLER, path: '/v1/roles', body: {} }));
      expect(detail).toBe('cabinet [redacted] refused key [redacted]');
    }
  });

  it('Performance: the Bearer token, client_id and client_secret echoed by a call', async () => {
    const fake = new FakeWb()
      .on('POST', `${PERF}/api/client/token`, tokenReply)
      .on('GET', `${PERF}/api/client/campaign`, { status: 400, body: `token TOKENMARKER of perf-client-id (${SECRET}) is wrong` });
    const { api } = perfClient(fake);
    const detail = await detailOf(api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' }));
    expect(detail).toBe('token [redacted] of [redacted] ([redacted]) is wrong');
  });

  it('Performance: client_id and client_secret echoed by the token request', async () => {
    const fake = new FakeWb().on('POST', `${PERF}/api/client/token`, {
      status: 400,
      body: `bad client perf-client-id with ${SECRET}`,
    });
    const { api } = perfClient(fake);
    const detail = await detailOf(api.http.request({ method: 'GET', host: PERF, path: '/api/client/campaign' }));
    expect(detail).toBe('bad client [redacted] with [redacted]');
  });
});

describe('Seller client', () => {
  it('Client-Id and Api-Key headers, POST JSON; 429 without Retry header -> exponential backoff', async () => {
    const fake = new FakeWb().on('POST', `${SELLER}/v1/roles`, (_c, n) =>
      n === 1 ? { status: 429 } : { json: { roles: [{ name: 'Admin read only' }], expires_at: '2027-03-31T00:00:00Z' } },
    );
    const { api, clock } = sellerClient(fake);
    const r = await api.call(ozonRoles, { method: 'POST', host: SELLER, path: '/v1/roles', body: {} });
    expect(r.data?.expires_at).toBe('2027-03-31T00:00:00Z');
    expect(clock.sleeps).toContain(2000);
    expect(fake.headers.at(-1)?.get('client-id')).toBe('123456');
    expect(fake.headers.at(-1)?.get('api-key')).toBe('SELLERKEYMARKER');
    expect(fake.headers.at(-1)?.get('authorization')).toBeNull();
    expect(logs.join('\n')).not.toContain('SELLERKEYMARKER');
  });

  it('seller whitelist: write methods refused before the network', async () => {
    const fake = new FakeWb();
    const { api } = sellerClient(fake);
    for (const p of ['/v1/product/import/prices', '/v2/products/stocks', '/v1/review/comment/create', '/v1/review/change-status',
      '/v2/returns/rfbs/verify', '/v3/product/import', '/v1/product/archive', '/v2/posting/fbs/ship', '/v3/finance/transaction/list']) {
      await expect(api.http.request({ method: 'POST', host: SELLER, path: p, body: {} })).rejects.toBeInstanceOf(ForbiddenPathError);
    }
    await expect(api.http.request({ method: 'GET', host: SELLER, path: '/v1/roles' })).rejects.toBeInstanceOf(ForbiddenPathError);
    expect(fake.calls).toHaveLength(0);
  });
});
