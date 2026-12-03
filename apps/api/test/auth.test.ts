// Keys, limits, docs access and error hygiene (docs/architecture.md 5.1, 5.2).
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from 'jose';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import YAML from 'yaml';

import { generateApiKey, hashApiKey, issueApiKey, KEY_FORMAT, listApiKeys, revokeApiKey } from '@mpdash/queries';

import { ROUTES } from '../src/app.ts';
import { createSessionVerifier, remoteAccount } from '../src/session.ts';
import { closeDb, get, type Keys, NOW, OWNER, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let keys: Keys & { validId: string };
let api: ReturnType<typeof testApi>;
const ISSUER = 'https://mpdash.example.com/auth/v1';
const COOKIE = 'sb-mpdash-auth-token';
const SUBJECT = '00000000-0000-0000-0000-000000000001';

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  keys = await seedKeys(db);
});
afterAll(async () => {
  if (db) await closeDb(db);
});
beforeEach(() => {
  if (db.skip) return;
  api = testApi(db);
});

const errorOf = (b: unknown): { code: string; message: string } => (b as { error: { code: string; message: string } }).error;

describe.skipIf(inject('pg').skip)('API keys and limits', () => {
  it('no key -> 401 with WWW-Authenticate, JSON error without details', async () => {
    const r = await get(api, '/api/v1/summary');
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toBe('Bearer realm="mpdash"');
    expect(r.body).toEqual({ error: { code: 'unauthorized', message: 'valid API key required: Authorization: Bearer mpd_...' } });
  });

  it('malformed, unknown, revoked and expired keys -> 401; a valid key -> 200', async () => {
    for (const k of ['nope', `mpd_${'x'.repeat(10)}`, generateApiKey(), keys.revoked, keys.expired]) {
      const r = await get(api, '/api/v1/sync/status', { key: k, ip: `198.51.100.${k.length}` });
      expect(r.status, k.slice(0, 8)).toBe(401);
      expect(errorOf(r.body).code).toBe('unauthorized');
    }
    expect((await get(api, '/api/v1/sync/status', { key: keys.valid })).status).toBe(200);
    const lower = await get(api, '/api/v1/sync/status', { headers: { authorization: `bearer ${keys.valid}` } });
    expect(lower.status).toBe(200);
    const basic = await get(api, '/api/v1/sync/status', { headers: { authorization: `Basic ${keys.valid}` } });
    expect(basic.status).toBe(401);
  });

  it('revocation is immediate: the same key works, is revoked, then gets 401', async () => {
    const k = await issueApiKey(db.app, { name: 'temp', createdBy: OWNER, days: 7 });
    expect((await get(api, '/api/v1/metrics', { key: k.key })).status).toBe(200);
    expect(await revokeApiKey(db.app, k.id)).toBe(true);
    expect((await get(api, '/api/v1/metrics', { key: k.key })).status).toBe(401);
    expect(await revokeApiKey(db.app, k.id)).toBe(false);
  });

  it('a key of a user removed from app.allowed_user stops working', async () => {
    await db.admin`insert into app.allowed_user (email, role) values ('gone@test.invalid', 'seller')`;
    const k = await issueApiKey(db.app, { name: 'gone', createdBy: 'gone@test.invalid', days: 7 });
    expect((await get(api, '/api/v1/metrics', { key: k.key })).status).toBe(200);
    await db.admin`delete from app.api_key where created_by = 'gone@test.invalid'`;
    await db.admin`delete from app.allowed_user where email = 'gone@test.invalid'`;
    expect((await get(api, '/api/v1/metrics', { key: k.key })).status).toBe(401);
  });

  it('61st request of a key within a minute -> 429 with Retry-After; another key is not affected', async () => {
    for (let i = 1; i <= 60; i += 1) {
      const r = await get(api, '/api/v1/metrics', { key: keys.valid });
      expect(r.status, `request ${i}`).toBe(200);
    }
    const r61 = await get(api, '/api/v1/metrics', { key: keys.valid });
    expect(r61.status).toBe(429);
    expect(errorOf(r61.body).code).toBe('rate_limited');
    expect(Number(r61.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await get(api, '/api/v1/metrics', { key: keys.other })).status).toBe(200);
  });

  it('the window slides: after a minute the key works again', async () => {
    let t = NOW.getTime();
    const a = testApi(db, { now: () => new Date(t) });
    for (let i = 0; i < 60; i += 1) expect((await get(a, '/api/v1/metrics', { key: keys.valid })).status).toBe(200);
    expect((await get(a, '/api/v1/metrics', { key: keys.valid })).status).toBe(429);
    t += 60_001;
    expect((await get(a, '/api/v1/metrics', { key: keys.valid })).status).toBe(200);
  });

  it('10 failed authorisations from an address in a minute -> 429 for that address, even with a valid key', async () => {
    for (let i = 0; i < 10; i += 1) {
      expect((await get(api, '/api/v1/summary', { key: generateApiKey(), ip: '192.0.2.10' })).status).toBe(401);
    }
    const blocked = await get(api, '/api/v1/summary', { key: keys.valid, ip: '192.0.2.10' });
    expect(blocked.status).toBe(429);
    expect(errorOf(blocked.body).code).toBe('too_many_failed_auth');
    expect((await get(api, '/api/v1/metrics', { key: keys.valid, ip: '192.0.2.11' })).status).toBe(200);
  });

  it('parallel failed authorisations cannot exceed the limit: the slot is taken before the key lookup', async () => {
    const a = testApi(db);
    const res = await Promise.all(
      Array.from({ length: 30 }, () => get(a, '/api/v1/summary', { key: generateApiKey(), ip: '192.0.2.20' })),
    );
    const statuses = res.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(20);
    expect((await get(a, '/api/v1/metrics', { key: keys.valid, ip: '192.0.2.20' })).status).toBe(429);
  });

  it('parallel session checks are bounded the same way (cookie path)', async () => {
    let pending = 0;
    let maxPending = 0;
    const session = async (): Promise<null> => {
      pending += 1;
      maxPending = Math.max(maxPending, pending);
      await new Promise((r) => setTimeout(r, 20));
      pending -= 1;
      return null;
    };
    const a = testApi(db, { session });
    const res = await Promise.all(
      Array.from({ length: 25 }, () => get(a, '/api/docs', { headers: { cookie: 'sb-x=1' }, ip: '192.0.2.21' })),
    );
    expect(maxPending).toBe(10);
    expect(res.filter((r) => r.status === 401)).toHaveLength(10);
    expect(res.filter((r) => r.status === 429)).toHaveLength(15);
  });

  it('failed authorisations are counted per IPv6 /64 and per IPv4 address (mapped IPv4 is the same address)', async () => {
    const a = testApi(db);
    for (let i = 1; i <= 10; i += 1) {
      expect((await get(a, '/api/v1/metrics', { key: generateApiKey(), ip: `2001:db8:1:2::${i.toString(16)}` })).status).toBe(401);
    }
    expect((await get(a, '/api/v1/metrics', { key: generateApiKey(), ip: '2001:db8:1:2:ffff:1:2:3' })).status).toBe(429);
    expect((await get(a, '/api/v1/metrics', { key: keys.valid, ip: '2001:0db8:0001:0002::99' })).status).toBe(429);
    expect((await get(a, '/api/v1/metrics', { key: keys.valid, ip: '2001:db8:1:3::1' })).status).toBe(200);
    for (let i = 0; i < 10; i += 1) {
      expect((await get(a, '/api/v1/metrics', { key: generateApiKey(), ip: '192.0.2.30' })).status).toBe(401);
    }
    for (const ip of ['::ffff:192.0.2.30', '0:0:0:0:0:ffff:192.0.2.30', '::ffff:c000:21e', '::FFFF:C000:021E']) {
      expect((await get(a, '/api/v1/metrics', { key: keys.valid, ip })).status, ip).toBe(429);
    }
    expect((await get(a, '/api/v1/metrics', { key: keys.valid, ip: '192.0.2.31' })).status).toBe(200);
  });

  it('a successful authorisation frees its slot: many valid requests from one address are never blocked', async () => {
    const a = testApi(db);
    const res = await Promise.all(Array.from({ length: 10 }, () => get(a, '/api/v1/metrics', { key: keys.other, ip: '192.0.2.22' })));
    expect(res.map((r) => r.status)).toEqual(Array.from({ length: 10 }, () => 200));
    for (let i = 0; i < 20; i += 1) expect((await get(a, '/api/v1/metrics', { key: keys.other, ip: '192.0.2.22' })).status).toBe(200);
    for (let i = 0; i < 9; i += 1) expect((await get(a, '/api/v1/metrics', { key: generateApiKey(), ip: '192.0.2.22' })).status).toBe(401);
    expect((await get(a, '/api/v1/metrics', { key: keys.other, ip: '192.0.2.22' })).status).toBe(200);
  });

  it('last_used_at is recorded (read-only role, through app.touch_api_key), at most once a minute', async () => {
    await db.admin`update app.api_key set last_used_at = null where id = ${keys.validId}::uuid`;
    expect((await get(api, '/api/v1/metrics', { key: keys.other })).status).toBe(200);
    expect((await get(api, '/api/v1/metrics', { key: keys.valid })).status).toBe(200);
    const [a] = await db.admin<{ t: Date | null }[]>`select last_used_at as t from app.api_key where id = ${keys.validId}::uuid`;
    expect(a?.t).toBeInstanceOf(Date);
    // A second call within the minute does not write again (SQL guard, even with a new API process).
    await testApi(db).app.request('/api/v1/metrics', { headers: { authorization: `Bearer ${keys.valid}`, 'x-forwarded-for': '203.0.113.9' } });
    const [b] = await db.admin<{ t: Date | null }[]>`select last_used_at as t from app.api_key where id = ${keys.validId}::uuid`;
    expect(b?.t?.getTime()).toBe(a?.t?.getTime());
  });

  it('only GET: other methods -> 405, no CORS headers on a preflight', async () => {
    const post = await get(api, '/api/v1/summary', { key: keys.valid, method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');
    const pre = await get(api, '/api/v1/summary', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    });
    expect(pre.status).toBe(405);
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();
    const r = await get(api, '/api/v1/metrics', { key: keys.valid, headers: { origin: 'https://evil.example' } });
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('unknown endpoint: 401 without a key (nothing to enumerate), JSON 404 with a key', async () => {
    expect((await get(api, '/api/v1/admin')).status).toBe(401);
    const r = await get(api, '/api/v1/admin', { key: keys.valid });
    expect(r.status).toBe(404);
    expect(errorOf(r.body).code).toBe('not_found');
  });

  it('database failure -> 500 {"error": {"code": "internal"}} without stack, SQL or connection details', async () => {
    const pg = inject('pg');
    const broken = postgres({ host: '127.0.0.1', port: pg.port, database: 'postgres', username: 'mpdash_read', password: 'wrong-password', max: 1, onnotice: () => {} });
    const a = testApi(db, { read: broken });
    const r = await get(a, '/api/v1/summary', { key: keys.valid });
    await broken.end();
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: { code: 'internal', message: 'internal error' } });
    expect(r.text).not.toMatch(/password|mpdash_read|stack|at \S+ \(|127\.0\.0\.1/);
    const logged = a.logs.join('\n');
    expect(logged).not.toContain('wrong-password');
    expect(logged).not.toContain(keys.valid);
    expect(logged).toContain('"code":"internal:28P01"');
  });

  it('logs hold neither the key nor the query string', async () => {
    await get(api, '/api/v1/products?q=secret-search', { key: keys.valid });
    const logged = api.logs.join('\n');
    expect(logged).not.toContain(keys.valid);
    expect(logged).not.toContain('Bearer');
    expect(logged).toContain('"route":"/api/v1/products"');
    expect(logged).not.toContain('?q=');
  });

  it('logs hold only route templates and whitelisted parameters, never free text from the path or query', async () => {
    const secret = 'mpd_LeakedSecretValue123';
    const a = testApi(db);
    await get(a, `/api/v1/${secret}`, { key: keys.valid });
    await get(a, `/api/v1/${secret}`);
    await get(a, `/${secret}`, { key: keys.valid });
    await get(a, `/api/v1/products?q=${secret}&sort=title&limit=5`, { key: keys.valid });
    await get(a, `/api/v1/ads/campaigns/wb/${secret}?period=day`, { key: keys.valid });
    await get(a, '/api/v1/products/1?period=day', { key: keys.valid });
    await get(a, '/api/v1/summary');
    const lines = a.logs.map((l) => JSON.parse(l) as { event: string; route?: string; params?: Record<string, unknown> });
    expect(a.logs.join('\n')).not.toContain('LeakedSecret');
    const templates = new Set([...Object.values(ROUTES).map((r) => r.path), '/api/docs', '/api/v1/openapi.json', 'unmatched']);
    const allowed = new Set([
      'period', 'from', 'to', 'compare', 'marketplace', 'limit', 'offset', 'sort', 'order', 'metrics', 'product_id',
      'id', 'status', 'rating_max', 'low_only', 'days_threshold', 'account_id',
    ]);
    const http = lines.filter((l) => l.event === 'http');
    expect(http).toHaveLength(7);
    for (const l of http) {
      expect(templates.has(l.route ?? ''), l.route).toBe(true);
      for (const k of Object.keys(l.params ?? {})) expect(allowed.has(k), k).toBe(true);
    }
    expect(http.map((l) => l.route)).toEqual([
      'unmatched', 'unmatched', 'unmatched', '/api/v1/products', '/api/v1/ads/campaigns/{marketplace}/{campaign_id}', '/api/v1/products/{id}',
      '/api/v1/summary',
    ]);
    expect(http[3]?.params).toMatchObject({ sort: 'title', limit: 5 });
    expect(http[5]?.params).toMatchObject({ id: 1, period: 'day' });
  });
});

describe.skipIf(inject('pg').skip)('key management (app.api_key: hashes only, at most 90 days)', () => {
  it('a key is mpd_ + 43 base62 characters; only its sha256 and an 8-character prefix are stored', async () => {
    const k = await issueApiKey(db.app, { name: 'format', createdBy: OWNER, days: 90 });
    expect(k.key).toMatch(KEY_FORMAT);
    const [row] = await db.admin<{ prefix: string; key_hash: Buffer; days: number }[]>`
      select prefix, key_hash, extract(day from expires_at - created_at)::int as days from app.api_key where id = ${k.id}::uuid`;
    expect(row?.prefix).toBe(k.key.slice(0, 8));
    expect(row?.key_hash.equals(hashApiKey(k.key))).toBe(true);
    expect(row?.days).toBe(90);
    const all = await db.admin<{ t: string }[]>`select row_to_json(k)::text as t from app.api_key k`;
    expect(all.some((r) => r.t.includes(k.key.slice(8)))).toBe(false);
    const listed = await listApiKeys(db.app);
    expect(listed.find((l) => l.id === k.id)).toMatchObject({ status: 'active', prefix: k.key.slice(0, 8) });
    expect(listed.find((l) => l.name === 'expired')?.status).toBe('expired');
  });

  it('more than 90 days is refused by the code and by the database itself', async () => {
    await expect(issueApiKey(db.app, { name: 'long', createdBy: OWNER, days: 91 })).rejects.toThrow();
    await expect(
      db.app`insert into app.api_key (name, prefix, key_hash, created_by, expires_at)
             values ('long', 'mpd_xxxx', ${hashApiKey(generateApiKey())}, ${OWNER}, now() + interval '91 days')`,
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('mpdash_read (the API role) cannot read or change app.api_key directly', async () => {
    await expect(db.read`select count(*) from app.api_key`).rejects.toMatchObject({ code: '42501' });
    await expect(
      db.read.begin('read write', (tx) => tx`update app.api_key set revoked_at = null`),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe.skipIf(inject('pg').skip)('/api/docs and openapi.json only after login or with a key', () => {
  it('the docs show the address of this deployment, the OpenAPI document a relative server', async () => {
    const own = testApi(db, { publicUrl: 'https://shop.seller.test' });
    const docs = await get(own, '/api/docs', { key: keys.valid, ip: '192.0.2.77' });
    expect(docs.text).toContain('https://shop.seller.test/api/v1/summary?period=week');
    const doc = await get(own, '/api/v1/openapi.json', { key: keys.valid, ip: '192.0.2.77' });
    expect(JSON.parse(doc.text)).toMatchObject({ servers: [{ url: '/' }] });
  });

  it('without a key or session: 401 for both; with a key: the spec equals docs/rest-api/openapi.yaml', async () => {
    expect((await get(api, '/api/docs')).status).toBe(401);
    expect((await get(api, '/api/v1/openapi.json')).status).toBe(401);
    const spec = await get(api, '/api/v1/openapi.json', { key: keys.valid });
    expect(spec.status).toBe(200);
    const committed: unknown = YAML.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'docs', 'rest-api', 'openapi.yaml'), 'utf8'));
    expect(spec.body).toEqual(committed);
    const docs = await get(api, '/api/docs', { key: keys.valid });
    expect(docs.status).toBe(200);
    expect(docs.headers.get('content-type')).toContain('text/html');
    expect(docs.headers.get('content-security-policy')).toMatch(/^default-src 'none'; style-src 'sha256-/);
    expect(docs.text).toContain('/api/v1/products/{id}/daily');
    expect(docs.text).not.toMatch(/<script/i);
  });

  it('web session cookie: allowed user -> 200; other user, wrong audience, expired or forged -> 401', async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
    const other = await generateKeyPair('ES256');
    const session = createSessionVerifier({ jwks: createLocalJWKSet({ keys: [jwk] }), issuer: ISSUER, cookieName: COOKIE, db: db.read, account: async () => ({ id: SUBJECT, email: OWNER }) });
    const a = testApi(db, { session });
    const token = (email: string, o: { aud?: string; exp?: number; key?: CryptoKey } = {}) =>
      new SignJWT({ email, role: 'authenticated' })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer(ISSUER)
        .setAudience(o.aud ?? 'authenticated')
        .setSubject(SUBJECT)
        .setExpirationTime(o.exp ?? Math.floor(Date.now() / 1000) + 600)
        .sign(o.key ?? privateKey);
    const cookie = (t: string) => `${COOKIE}=base64-${Buffer.from(JSON.stringify({ access_token: t, refresh_token: 'r' })).toString('base64url')}`;

    const okDocs = await get(a, '/api/docs', { headers: { cookie: cookie(await token('OWNER@test.invalid')) } });
    expect(okDocs.status).toBe(200);
    const okSpec = await get(a, '/api/v1/openapi.json', { headers: { cookie: cookie(await token(OWNER)) } });
    expect(okSpec.status).toBe(200);
    // Chunked cookie of @supabase/ssr.
    const whole = cookie(await token(OWNER)).slice(COOKIE.length + 1);
    const chunked = `${COOKIE}.0=${whole.slice(0, 100)}; ${COOKIE}.1=${whole.slice(100)}`;
    expect((await get(a, '/api/docs', { headers: { cookie: chunked } })).status).toBe(200);

    const bad = [
      cookie(await token('stranger@test.invalid')),
      cookie(await token(OWNER, { aud: 'mpdash-mcp' })),
      cookie(await token(OWNER, { exp: Math.floor(Date.now() / 1000) - 60 })),
      cookie(await token(OWNER, { key: other.privateKey })),
      `${COOKIE}=garbage`,
    ];
    for (const [i, c] of bad.entries()) {
      expect((await get(a, '/api/docs', { headers: { cookie: c }, ip: `198.51.100.${100 + i}` })).status, `case ${i}`).toBe(401);
    }
    // A session never opens the data endpoints: they need a key.
    expect((await get(a, '/api/v1/summary', { headers: { cookie: cookie(await token(OWNER)) } })).status).toBe(401);
  });

  it('web session: a token without exp or sub, or of an anonymous user, is refused', async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k2', alg: 'ES256' };
    const session = createSessionVerifier({ jwks: createLocalJWKSet({ keys: [jwk] }), issuer: ISSUER, cookieName: COOKIE, db: db.read, account: async () => ({ id: SUBJECT, email: OWNER }) });
    const a = testApi(db, { session });
    const token = (claims: Record<string, unknown>, o: { exp?: boolean; sub?: boolean } = {}) => {
      const t = new SignJWT({ email: OWNER, role: 'authenticated', ...claims })
        .setProtectedHeader({ alg: 'ES256', kid: 'k2' })
        .setIssuer(ISSUER)
        .setAudience('authenticated');
      if (o.sub !== false) t.setSubject(SUBJECT);
      if (o.exp !== false) t.setExpirationTime(Math.floor(Date.now() / 1000) + 600);
      return t.sign(privateKey);
    };
    const cookie = (t: string) => `${COOKIE}=base64-${Buffer.from(JSON.stringify({ access_token: t })).toString('base64url')}`;
    expect((await get(a, '/api/docs', { headers: { cookie: cookie(await token({})) }, ip: '198.51.100.120' })).status).toBe(200);
    const bad = [
      await token({}, { exp: false }),
      await token({}, { sub: false }),
      await token({ role: 'anon' }),
      await token({ is_anonymous: true }),
    ];
    for (const [i, t] of bad.entries()) {
      expect((await get(a, '/api/docs', { headers: { cookie: cookie(t) }, ip: `198.51.100.${121 + i}` })).status, `case ${i}`).toBe(401);
    }
  });

  it('web session: a rightly signed token of a deleted account, its e-mail now at a new one, is refused', async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k3', alg: 'ES256' };
    // GoTrue next to its JWKS: the accounts it has now, by the subject of the bearer.
    const accounts = new Map([[SUBJECT, 'OWNER@test.invalid'], ['00000000-0000-0000-0000-000000000002', 'moved@test.invalid']]);
    const gotrue = createServer((req, res) => {
      const payload = (req.headers.authorization ?? '').split('.')[1] ?? '';
      const { sub } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub: string };
      const email = req.url === '/user' ? accounts.get(sub) : undefined;
      res.writeHead(email ? 200 : 403, { 'content-type': 'application/json' });
      res.end(JSON.stringify(email ? { id: sub, email } : { code: 403, error_code: 'user_not_found' }));
    });
    await new Promise<void>((r) => gotrue.listen(0, '127.0.0.1', r));
    const account = remoteAccount(`http://127.0.0.1:${(gotrue.address() as AddressInfo).port}/.well-known/jwks.json`);
    const session = createSessionVerifier({ jwks: createLocalJWKSet({ keys: [jwk] }), issuer: ISSUER, cookieName: COOKIE, db: db.read, account });
    const a = testApi(db, { session });
    const status = async (sub: string, ip: string): Promise<number> => {
      const t = await new SignJWT({ email: OWNER, role: 'authenticated' }).setProtectedHeader({ alg: 'ES256', kid: 'k3' })
        .setIssuer(ISSUER).setAudience('authenticated').setSubject(sub).setExpirationTime('10m').sign(privateKey);
      const cookie = `${COOKIE}=base64-${Buffer.from(JSON.stringify({ access_token: t })).toString('base64url')}`;
      return (await get(a, '/api/docs', { headers: { cookie }, ip })).status;
    };
    try {
      expect(await status(SUBJECT, '198.51.100.130')).toBe(200);
      expect(await status('00000000-0000-0000-0000-0000000000dd', '198.51.100.131')).toBe(401);
      // The account is there but has another e-mail now.
      expect(await status('00000000-0000-0000-0000-000000000002', '198.51.100.132')).toBe(401);
    } finally {
      gotrue.closeAllConnections();
      await new Promise<void>((r) => gotrue.close(() => r()));
    }
    // GoTrue does not answer: nobody is let in.
    expect(await status(SUBJECT, '198.51.100.133')).toBe(401);
  });
});
