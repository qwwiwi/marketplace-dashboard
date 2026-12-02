// The shared read-only client (WB and Ozon) sends exactly the method, host, path,
// query and body it checked against the whitelist. A getter that answers differently on the
// second read, or a mutation of the request object after the call, cannot turn a checked GET
// into a POST or redirect it to another path. Whitelist entries are immutable. A refusal is
// logged with the source and a reason code only – never the refused host or path.
import { beforeEach, describe, expect, it } from 'vitest';

import { ForbiddenPathError } from '../src/errors.ts';
import { setLogSink } from '../src/log.ts';
import { HttpClient, type HttpRequest, type Route } from '../src/sources/http.ts';
import { createOzonPerfApi, createOzonSellerApi } from '../src/sources/ozon/api.ts';
import { OZON_HOSTS, OZON_PERF_ROUTES, OZON_PERF_TOKEN_ROUTE, OZON_SELLER_ROUTES } from '../src/sources/ozon/endpoints.ts';
import { createWbApi } from '../src/sources/wb/api.ts';
import { WB_ROUTES } from '../src/sources/wb/endpoints.ts';
import { FakeWb, fakeClock, fakeWbKey } from './helpers.ts';

const PERF = OZON_HOSTS.performance;
const SELLER = OZON_HOSTS.seller;
const STAT = 'statistics-api.wildberries.ru';

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  setLogSink((l) => logs.push(l));
});

function perf(fake: FakeWb) {
  return createOzonPerfApi({ credentials: () => ({ clientId: 'c', clientSecret: 's' }), fetch: fake.fetch, clock: fakeClock(), random: () => 0.5 });
}

const token = { json: { access_token: 'T', expires_in: 1800 } };
const sent = (fake: FakeWb): string[] =>
  fake.calls.filter((c) => c.path !== '/api/client/token').map((c) => `${c.method} ${c.host}${c.path} ${JSON.stringify(c.query)} ${JSON.stringify(c.body ?? null)}`);

describe('F1: what goes out is what was checked', () => {
  it('a getter that says GET to the check and POST afterwards: GET is sent, method read once', async () => {
    const fake = new FakeWb().on('POST', `${PERF}/api/client/token`, token).on('GET', `${PERF}/api/client/campaign`, { json: { list: [] } });
    let reads = 0;
    const req = {
      get method(): 'GET' | 'POST' {
        reads += 1;
        return reads === 1 ? 'GET' : 'POST';
      },
      host: PERF,
      path: '/api/client/campaign',
    } satisfies HttpRequest;
    await perf(fake).http.request(req);
    expect(sent(fake)).toEqual([`GET ${PERF}/api/client/campaign {} null`]);
    expect(reads).toBe(1);
  });

  it('a getter on the path: the checked path is sent, not a campaign-changing one', async () => {
    const fake = new FakeWb().on('POST', `${PERF}/api/client/token`, token).on('GET', `${PERF}/api/client/campaign`, { json: { list: [] } });
    let reads = 0;
    const req = {
      method: 'GET',
      host: PERF,
      get path(): string {
        reads += 1;
        return reads === 1 ? '/api/client/campaign' : '/api/client/campaign/all_sku_promo/activate';
      },
    } satisfies HttpRequest;
    await perf(fake).http.request(req);
    expect(sent(fake)).toEqual([`GET ${PERF}/api/client/campaign {} null`]);
  });

  it('mutating the request object after the call (during the token await) changes nothing that is sent', async () => {
    const fake = new FakeWb().on('POST', `${PERF}/api/client/token`, token).on('GET', `${PERF}/api/client/campaign`, { json: { list: [] } });
    const query: Record<string, string | number> = { page: 1 };
    const req: HttpRequest = { method: 'GET', host: PERF, path: '/api/client/campaign', query };
    const p = perf(fake).http.request(req);
    req.method = 'POST';
    req.path = '/api/client/campaign/123/activate';
    req.host = 'evil.example';
    query.page = 2;
    query.state = 'x';
    req.body = { campaignId: 123 };
    const res = await p;
    expect(sent(fake)).toEqual([`GET ${PERF}/api/client/campaign {"page":"1"} null`]);
    expect(res.request).toEqual({ path: '/api/client/campaign', query: { page: '1' } });
  });

  it('a nested body mutated after the call: the checked body is sent and stored (Seller POST)', async () => {
    const fake = new FakeWb().on('POST', `${SELLER}/v1/roles`, { json: { roles: [] } });
    const api = createOzonSellerApi({ credentials: () => ({ clientId: '1', apiKey: 'k' }), fetch: fake.fetch, clock: fakeClock(), random: () => 0.5 });
    const body = { filter: { since: 'a' } };
    const p = api.http.request({ method: 'POST', host: SELLER, path: '/v1/roles', body });
    body.filter.since = 'b';
    const res = await p;
    expect(fake.calls[0]?.body).toEqual({ filter: { since: 'a' } });
    expect(res.request.body).toEqual({ filter: { since: 'a' } });
  });

  it('WB client: same guarantee (the client is shared)', async () => {
    const fake = new FakeWb().on('GET', `${STAT}/api/v1/supplier/orders`, { json: [] });
    let reads = 0;
    const req = {
      get method(): 'GET' | 'POST' {
        reads += 1;
        return reads === 1 ? 'GET' : 'POST';
      },
      host: STAT,
      path: '/api/v1/supplier/orders',
      query: { dateFrom: '2026-11-01' },
    } satisfies HttpRequest;
    await createWbApi({ key: () => fakeWbKey(), fetch: fake.fetch, clock: fakeClock(), random: () => 0.5 }).http.request(req);
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/v1/supplier/orders']);
  });

  it('whitelist entries are immutable: WB, Seller, Performance lists and their routes', () => {
    for (const list of [WB_ROUTES, OZON_SELLER_ROUTES, OZON_PERF_ROUTES]) {
      expect(Object.isFrozen(list)).toBe(true);
      for (const r of list) expect(Object.isFrozen(r)).toBe(true);
      expect(() => (list as Route[]).push({ method: 'POST', host: PERF, template: '/x', bucket: 'perf.campaigns' })).toThrow(TypeError);
      const first = list[0] as { method: string };
      expect(() => {
        first.method = 'DELETE';
      }).toThrow(TypeError);
    }
    expect(Object.isFrozen(OZON_PERF_TOKEN_ROUTE)).toBe(true);
  });

  it('a route list changed after the client was built does not widen the whitelist', async () => {
    const routes: Route[] = [{ method: 'GET', host: PERF, template: '/api/client/campaign', bucket: 'b' }];
    const fake = new FakeWb();
    const http = new HttpClient({ source: 'ozon_perf', routes, buckets: { b: { perPeriod: 1, periodMs: 1000, burst: 1 } }, headers: () => ({}), fetch: fake.fetch, clock: fakeClock() });
    routes.push({ method: 'POST', host: PERF, template: '/api/client/campaign/{id}/activate', bucket: 'b' });
    if (routes[0]) routes[0].method = 'POST';
    expect(() => http.resolve('POST', PERF, '/api/client/campaign/1/activate')).toThrow(ForbiddenPathError);
    expect(() => http.resolve('POST', PERF, '/api/client/campaign')).toThrow(ForbiddenPathError);
    expect(() => http.resolve('GET', PERF, '/api/client/campaign')).not.toThrow();
    await expect(http.request({ method: 'POST', host: PERF, path: '/api/client/campaign' })).rejects.toBeInstanceOf(ForbiddenPathError);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('F2: a refusal is logged without the refused value', () => {
  it('http.refused carries the source and a reason code; neither the host nor the path', async () => {
    const fake = new FakeWb();
    const evil = '/api/client/statistics/INJECTED-VALUE-FROM-RESPONSE';
    await expect(perf(fake).http.request({ method: 'GET', host: 'evil-host.example', path: evil })).rejects.toBeInstanceOf(ForbiddenPathError);
    const refused = logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'http.refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ source: 'ozon_perf', reason: 'not_whitelisted' });
    expect(refused[0]).not.toHaveProperty('path');
    expect(refused[0]).not.toHaveProperty('host');
    const all = logs.join('\n');
    expect(all).not.toContain('INJECTED');
    expect(all).not.toContain('evil-host');
  });

  it('the error object holds no refused value either', async () => {
    const err = await perf(new FakeWb()).http.request({ method: 'GET', host: PERF, path: '/api/client/xINJECTED' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenPathError);
    expect(JSON.stringify(err)).not.toContain('INJECTED');
    expect(String((err as Error).message)).not.toContain('INJECTED');
  });
});
