// Edge secret (MPDASH_EDGE_SECRET / X-Mpdash-Edge): on a shared host the service port is reachable by
// any local process; only requests that carry the header Caddy adds reach a handler.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadEnv } from '../src/config.ts';
import { closeDb, ISSUER, OWNER_ID, RESOURCE, type Signer, signer, type TestDb, testDb, testMcp } from './helpers.ts';

const SECRET = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const PRM = '/.well-known/oauth-protected-resource/mcp';
const BASE = {
  MPDASH_AUTH_JWKS_URL: 'http://auth:9999/.well-known/jwks.json',
  MPDASH_MCP_ALLOWED_USERS: OWNER_ID,
  MPDASH_MCP_RESOURCE: RESOURCE,
  MPDASH_MCP_DOCS_URL: 'https://mpdash.example.com/api/docs',
  MPDASH_AUTH_ISSUER: ISSUER,
};

let db: TestDb;
let s: Signer;

beforeAll(async () => {
  db = testDb();
  s = await signer();
});
afterAll(async () => {
  if (db) await closeDb(db);
});

const req = (app: ReturnType<typeof testMcp>['app'], path: string, headers: Record<string, string> = {}, method = 'GET') =>
  app.request(path, { method, headers: { 'x-forwarded-for': '203.0.113.7', ...headers } });

describe('MPDASH_EDGE_SECRET config', () => {
  it('unset -> disabled; a valid value is kept; short, foreign characters or empty -> start fails', () => {
    expect(loadEnv(BASE).MPDASH_EDGE_SECRET).toBeUndefined();
    expect(loadEnv({ ...BASE, MPDASH_EDGE_SECRET: SECRET }).MPDASH_EDGE_SECRET).toBe(SECRET);
    for (const bad of ['', 'x'.repeat(31), `${'x'.repeat(32)}-`, 'x'.repeat(257)]) {
      expect(() => loadEnv({ ...BASE, MPDASH_EDGE_SECRET: bad }), `length ${bad.length}`).toThrow();
    }
  });
});

describe('edge header gate', () => {
  it('secret set, no header -> 404 with an empty body (PRM and the MCP endpoint)', async () => {
    const { app, logs } = testMcp(db, s, { edgeSecret: SECRET });
    const r = await req(app, PRM);
    expect(r.status).toBe(404);
    expect(await r.text()).toBe('');
    const m = await req(app, '/mcp', { 'content-type': 'application/json' }, 'POST');
    expect(m.status).toBe(404);
    expect(m.headers.get('www-authenticate')).toBeNull();
    expect(logs.join('\n')).not.toContain(SECRET);
  });

  it('secret set, wrong header (other value, other length, wrong case) -> 404', async () => {
    const { app } = testMcp(db, s, { edgeSecret: SECRET });
    for (const v of [SECRET.slice(0, -1) + 'x', SECRET.slice(1), `${SECRET}x`, SECRET.toLowerCase(), '']) {
      const r = await req(app, PRM, { 'x-mpdash-edge': v });
      expect(r.status, `length ${v.length}`).toBe(404);
      expect(await r.text()).toBe('');
    }
  });

  it('secret set, right header -> the normal answer', async () => {
    const { app, logs } = testMcp(db, s, { edgeSecret: SECRET });
    const r = await req(app, PRM, { 'x-mpdash-edge': SECRET });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ resource: 'https://mpdash-mcp.example.com/mcp' });
    expect(logs.join('\n')).not.toContain(SECRET);
  });

  it('secret unset -> the normal answer without the header', async () => {
    const { app } = testMcp(db, s);
    const r = await req(app, PRM);
    expect(r.status).toBe(200);
  });
});
