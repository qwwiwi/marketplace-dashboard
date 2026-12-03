// Edge secret (MPDASH_EDGE_SECRET / X-Mpdash-Edge): on a shared host the web port is reachable by any
// local process; the proxy answers 404 to every request without the header Caddy adds.
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const ANON_KEY = 'test-anon-key-0123456789abcdef';

/** proxy() of a fresh module graph: the env of the web app is read once per process. */
async function freshProxy(env: Record<string, string>): Promise<typeof import('../src/proxy.ts').proxy> {
  vi.resetModules();
  vi.stubEnv('MPDASH_SUPABASE_ANON_KEY', ANON_KEY);
  vi.stubEnv('MPDASH_AUTH_ISSUER', 'https://mpdash.example.com/auth/v1');
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return (await import('../src/proxy.ts')).proxy;
}

const request = (path: string, headers: Record<string, string> = {}) =>
  new NextRequest(new URL(path, 'http://127.0.0.1:18100'), { headers });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('edge header gate in the proxy', () => {
  it('secret set, no header -> 404 with an empty body, no redirect to /login', async () => {
    const proxy = await freshProxy({ MPDASH_EDGE_SECRET: SECRET });
    for (const path of ['/login', '/', '/products/1']) {
      const r = await proxy(request(path));
      expect(r.status, path).toBe(404);
      expect(await r.text()).toBe('');
      expect(r.headers.get('location')).toBeNull();
    }
  });

  it('secret set, wrong header (other value, other length, wrong case) -> 404', async () => {
    const proxy = await freshProxy({ MPDASH_EDGE_SECRET: SECRET });
    for (const v of [SECRET.slice(0, -1) + 'x', SECRET.slice(1), `${SECRET}x`, SECRET.toLowerCase(), '']) {
      const r = await proxy(request('/login', { 'x-mpdash-edge': v }));
      expect(r.status, `length ${v.length}`).toBe(404);
    }
  });

  it('secret set, right header -> the normal answer (login page passes, / redirects to /login)', async () => {
    const proxy = await freshProxy({ MPDASH_EDGE_SECRET: SECRET });
    const login = await proxy(request('/login', { 'x-mpdash-edge': SECRET }));
    expect(login.status).toBe(200);
    expect(login.headers.get('content-security-policy')).toContain("'nonce-");
    const home = await proxy(request('/', { 'x-mpdash-edge': SECRET }));
    expect(home.status).toBe(303);
    expect(new URL(home.headers.get('location') ?? '').pathname).toBe('/login');
  });

  it('secret unset -> the normal answer without the header', async () => {
    const proxy = await freshProxy({});
    const r = await proxy(request('/login'));
    expect(r.status).toBe(200);
  });

  it('every answer allows the photo CDNs, without a database', async () => {
    const proxy = await freshProxy({});
    for (const path of ['/login', '/', '/products']) {
      const csp = (await proxy(request(path))).headers.get('content-security-policy') ?? '';
      expect(csp.split('; '), path).toContain("img-src 'self' data: https://*.wbbasket.ru https://*.ozone.ru");
    }
  });

  it('invalid secret (short, foreign characters, empty) -> the proxy fails closed', async () => {
    for (const bad of ['', 'x'.repeat(31), `${'x'.repeat(32)}-`]) {
      const proxy = await freshProxy({ MPDASH_EDGE_SECRET: bad });
      await expect(proxy(request('/login', { 'x-mpdash-edge': bad }))).rejects.toThrow();
    }
  });
});
