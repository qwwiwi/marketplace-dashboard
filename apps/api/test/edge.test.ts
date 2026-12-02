// Edge secret (MPDASH_EDGE_SECRET / X-Mpdash-Edge): on a shared host the service port is reachable by
// any local process; only requests that carry the header Caddy adds reach a handler.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { loadEnv } from '../src/config.ts';
import { closeDb, get, type TestDb, testApi, testDb } from './helpers.ts';

const SECRET = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

let db: TestDb;

beforeAll(() => {
  db = testDb();
});
afterAll(async () => {
  if (db) await closeDb(db);
});

describe('MPDASH_EDGE_SECRET config', () => {
  it('unset -> disabled; a valid value is kept; short, foreign characters or empty -> start fails', () => {
    expect(loadEnv({}).MPDASH_EDGE_SECRET).toBeUndefined();
    expect(loadEnv({ MPDASH_EDGE_SECRET: SECRET }).MPDASH_EDGE_SECRET).toBe(SECRET);
    for (const bad of ['', 'x'.repeat(31), `${'x'.repeat(32)}-`, 'x'.repeat(257)]) {
      expect(() => loadEnv({ MPDASH_EDGE_SECRET: bad }), `length ${bad.length}`).toThrow();
    }
  });
});

describe('address of the cabinet', () => {
  it('sessions (JWKS) need MPDASH_AUTH_ISSUER; the key CLI runs without both', () => {
    const jwks = { MPDASH_AUTH_JWKS_URL: 'http://auth:9999/.well-known/jwks.json' };
    expect(() => loadEnv(jwks)).toThrow(/MPDASH_AUTH_ISSUER/);
    expect(loadEnv({ ...jwks, MPDASH_AUTH_ISSUER: 'https://shop.seller.test/auth/v1' }).MPDASH_AUTH_ISSUER).toBe('https://shop.seller.test/auth/v1');
    expect(loadEnv({}).MPDASH_AUTH_ISSUER).toBeUndefined();
  });
});

describe.skipIf(inject('pg').skip)('edge header gate', () => {
  it('secret set, no header -> 404 with an empty body, before auth', async () => {
    const api = testApi(db, { edgeSecret: SECRET });
    const r = await get(api, '/api/v1/summary');
    expect(r.status).toBe(404);
    expect(r.text).toBe('');
    expect(r.headers.get('www-authenticate')).toBeNull();
    expect(api.logs.join('\n')).not.toContain(SECRET);
  });

  it('secret set, wrong header (other value, other length, wrong case) -> 404', async () => {
    const api = testApi(db, { edgeSecret: SECRET });
    for (const v of [SECRET.slice(0, -1) + 'x', SECRET.slice(1), `${SECRET}x`, SECRET.toLowerCase(), '']) {
      const r = await get(api, '/api/v1/summary', { headers: { 'x-mpdash-edge': v } });
      expect(r.status, `length ${v.length}`).toBe(404);
      expect(r.text).toBe('');
    }
    const docs = await get(api, '/api/docs', { headers: { 'x-mpdash-edge': 'nope' } });
    expect(docs.status).toBe(404);
  });

  it('secret set, right header -> the normal answer', async () => {
    const api = testApi(db, { edgeSecret: SECRET });
    const r = await get(api, '/api/v1/summary', { headers: { 'x-mpdash-edge': SECRET } });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toBe('Bearer realm="mpdash"');
    expect(api.logs.join('\n')).not.toContain(SECRET);
  });

  it('secret unset -> the normal answer without the header', async () => {
    const r = await get(testApi(db), '/api/v1/summary');
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toBe('Bearer realm="mpdash"');
  });
});
