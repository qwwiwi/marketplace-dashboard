// OAuth 2.1 resource server (docs/architecture.md 6.2, 6.5): PRM, 401
// with resource_metadata, token checks (signature, iss, aud, exp, client_id), owner allowlist
// (403), limits, the call journal and the Custom Access Token Hook of migration 0017.
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { errors, exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { TransactionSql } from 'postgres';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createTokenVerifier, remoteJwks, type TokenVerifier } from '../src/auth.ts';
import { loadEnv, readLogKey, resourceMatches } from '../src/config.ts';
import {
  CLIENT_ID,
  closeDb,
  ISSUER,
  LOG_KEY,
  NOW,
  OWNER_ID,
  ownerClaims,
  post,
  RESOURCE,
  seed,
  SELLER_ID,
  type Signer,
  signer,
  STRANGER_ID,
  type TestDb,
  testDb,
  testMcp,
} from './helpers.ts';

let db: TestDb;
let s: Signer;

beforeAll(async () => {
  db = testDb();
  s = await signer();
  if (db.skip) return;
  await seed(db.admin);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

const PRM_URL = 'https://mpdash-mcp.example.com/.well-known/oauth-protected-resource/mcp';
const INIT = {
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
};
/** Journal pseudonym of the owner, computed independently of the server code. */
const ownerRef = createHmac('sha256', LOG_KEY).update(OWNER_ID).digest('hex').slice(0, 16);

/** The real verifier of the tests, counting its calls; optionally held until `hold` resolves. */
function countingVerifier(sg: Signer, hold?: Promise<void>): { verify: TokenVerifier; calls: () => number } {
  const real = createTokenVerifier({ jwks: sg.jwks, issuer: ISSUER, audience: RESOURCE, allowedUsers: [OWNER_ID], db: db.read });
  let n = 0;
  return {
    verify: async (token) => {
      n += 1;
      if (hold) await hold;
      return real(token);
    },
    calls: () => n,
  };
}

/** POST with a streamed body (Transfer-Encoding: chunked, no Content-Length). */
async function streamPost(app: ReturnType<typeof testMcp>['app'], token: string, body: ReadableStream<Uint8Array>): Promise<Response> {
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body,
    duplex: 'half',
  };
  return app.request('/mcp', init);
}
const errOf = (b: unknown): { code: number; message: string } => (b as { error: { code: number; message: string } }).error;

describe.skipIf(inject('pg').skip)('protected resource metadata and discovery', () => {
  it('PRM is served at both well-known paths (RFC 9728), public, with the GoTrue issuer', async () => {
    const { app } = testMcp(db, s);
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const r = await app.request(path);
      expect(r.status, path).toBe(200);
      expect(r.headers.get('access-control-allow-origin')).toBe('*');
      expect(await r.json()).toEqual({
        resource: RESOURCE,
        authorization_servers: [ISSUER],
        scopes_supported: ['openid', 'email'],
        bearer_methods_supported: ['header'],
        resource_name: 'Marketplace analytics (WB + Ozon), read-only',
        resource_documentation: 'https://mpdash.example.com/api/docs',
      });
    }
  });

  it('no token -> 401 with WWW-Authenticate: Bearer resource_metadata=..., scope', async () => {
    const { app } = testMcp(db, s);
    const r = await post(app, null, INIT);
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${PRM_URL}", scope="openid email"`);
    expect(errOf(r.body).code).toBe(-32001);
    // GET and DELETE without a token: the same challenge, before the method check.
    expect((await post(app, null, {}, { method: 'GET' })).status).toBe(401);
  });

  it('Basic or malformed Authorization -> 401 with the challenge', async () => {
    const { app } = testMcp(db, s);
    for (const h of ['Basic abc', 'Bearer', 'Bearer a b']) {
      const r = await post(app, null, INIT, { headers: { authorization: h } });
      expect(r.status, h).toBe(401);
      expect(r.headers.get('www-authenticate')).toContain(`resource_metadata="${PRM_URL}"`);
    }
  });
});

describe.skipIf(inject('pg').skip)('token checks', () => {
  it('a valid OAuth token of the owner -> initialize 200 (stateless: no session id)', async () => {
    const { app } = testMcp(db, s);
    const r = await post(app, await s.sign(ownerClaims()), INIT);
    expect(r.status).toBe(200);
    expect(r.headers.get('mcp-session-id')).toBeNull();
    const res = (r.body as { result: { serverInfo: { name: string }; capabilities: { tools?: unknown }; instructions: string } }).result;
    expect(res.serverInfo.name).toBe('mpdash-analytics');
    expect(res.capabilities.tools).toBeDefined();
    expect(res.instructions).toContain('untrusted');
    // The scheme is case-insensitive.
    const lower = await post(app, null, INIT, { headers: { authorization: `bearer ${await s.sign(ownerClaims())}` } });
    expect(lower.status).toBe(200);
  });

  it('web session token (aud=authenticated, no client_id) -> 401 invalid_token', async () => {
    const { app } = testMcp(db, s);
    const web = await s.sign({ iss: ISSUER, aud: 'authenticated', sub: OWNER_ID, email: 'owner@test.invalid' });
    const r = await post(app, web, INIT);
    expect(r.status).toBe(401);
    const h = r.headers.get('www-authenticate') ?? '';
    expect(h).toContain(`resource_metadata="${PRM_URL}"`);
    expect(h).toContain('error="invalid_token"');
  });

  it('foreign audience, other issuer, expired, no client_id, anonymous, wrong role -> 401', async () => {
    const { app } = testMcp(db, s);
    const cases: Record<string, string> = {
      'aud other server': await s.sign(ownerClaims({ aud: 'https://other.example/mcp' })),
      'aud origin only': await s.sign(ownerClaims({ aud: 'https://mpdash-mcp.example.com' })),
      'iss other': await s.sign(ownerClaims({ iss: 'https://evil.example/auth/v1' })),
      expired: await s.sign(ownerClaims(), { expSec: -120 }),
      'no client_id': await s.sign(ownerClaims({ client_id: undefined })),
      anonymous: await s.sign(ownerClaims({ is_anonymous: true })),
      'role service_role': await s.sign(ownerClaims({ role: 'service_role' })),
    };
    for (const [name, token] of Object.entries(cases)) {
      const r = await post(app, token, INIT, { ip: `198.51.100.${name.length}` });
      expect(r.status, name).toBe(401);
      expect(r.headers.get('www-authenticate'), name).toContain('error="invalid_token"');
    }
  });

  it('a token signed by another key, an HS256 token and garbage -> 401', async () => {
    const { app } = testMcp(db, s);
    const other = await generateKeyPair('ES256');
    const foreign = await new SignJWT(ownerClaims())
      .setProtectedHeader({ alg: 'ES256', kid: 'test-key' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(other.privateKey);
    const hs = await new SignJWT(ownerClaims())
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('x'.repeat(32)));
    expect(await exportJWK(other.publicKey)).toHaveProperty('kty', 'EC');
    for (const t of [foreign, hs, 'not.a.jwt']) {
      expect((await post(app, t, INIT, { ip: '198.51.100.200' })).status).toBe(401);
    }
  });

  it('non-owner -> 403: in app.allowed_user but not in MPDASH_MCP_ALLOWED_USERS, or the reverse, or neither', async () => {
    const { app } = testMcp(db, s);
    // seller@test.invalid is in app.allowed_user; the env list of this case holds only the owner id.
    const onlyOwner = testMcp(db, s, { allowedUsers: [OWNER_ID] }).app;
    const seller = await s.sign(ownerClaims({ sub: SELLER_ID, email: 'seller@test.invalid' }));
    expect((await post(onlyOwner, seller, INIT)).status).toBe(403);
    // In the env list but not in app.allowed_user.
    const ghost = testMcp(db, s, { allowedUsers: [OWNER_ID, STRANGER_ID] }).app;
    const g = await post(ghost, await s.sign(ownerClaims({ sub: STRANGER_ID, email: 'ghost@test.invalid' })), INIT);
    expect(g.status).toBe(403);
    expect(errOf(g.body).message).toBe('this account has no access to the MCP server');
    // Neither.
    const stranger = await s.sign(ownerClaims({ sub: STRANGER_ID, email: 'stranger@test.invalid' }));
    const r = await post(app, stranger, INIT);
    expect(r.status).toBe(403);
    expect(r.headers.get('www-authenticate')).toBeNull();
    // The default list of the tests allows the seller (by sub): 200.
    expect((await post(app, seller, INIT)).status).toBe(200);
  });

  it('F1: a token with the MCP aud but a client outside app.mcp_client -> 401; removing a client cuts it off at once', async () => {
    const { app } = testMcp(db, s);
    const foreign = await s.sign(ownerClaims({ client_id: 'registered-by-dcr-not-listed' }));
    const r = await post(app, foreign, INIT, { ip: '198.51.100.90' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('error="invalid_token"');
    await db.admin`insert into app.mcp_client (client_id, name) values ('temp-client', 'Temp')`;
    const t = await s.sign(ownerClaims({ client_id: 'temp-client' }));
    expect((await post(app, t, INIT, { ip: '198.51.100.91' })).status).toBe(200);
    await db.admin`delete from app.mcp_client where client_id = 'temp-client'`;
    expect((await post(app, t, INIT, { ip: '198.51.100.91' })).status).toBe(401);
  });

  it('both allowlists are bound to sub: the e-mail of an allowed user under another sub -> 403; an unbound row -> 403', async () => {
    const { app } = testMcp(db, s, { allowedUsers: [OWNER_ID, STRANGER_ID] });
    // A new GoTrue account that got the owner's e-mail (sub differs from app.allowed_user.auth_user_id).
    const takeover = await s.sign(ownerClaims({ sub: STRANGER_ID, email: 'owner@test.invalid' }));
    const r = await post(app, takeover, INIT);
    expect(r.status).toBe(403);
    expect(errOf(r.body).message).toBe('this account has no access to the MCP server');
    // A row without auth_user_id grants no MCP access until the operator binds it.
    await db.admin`insert into app.allowed_user (email, role) values ('unbound@test.invalid', 'seller')`;
    try {
      const unbound = await s.sign(ownerClaims({ sub: STRANGER_ID, email: 'unbound@test.invalid' }));
      expect((await post(app, unbound, INIT)).status).toBe(403);
      await db.admin`update app.allowed_user set auth_user_id = ${STRANGER_ID}::uuid where email = 'unbound@test.invalid'`;
      expect((await post(app, unbound, INIT)).status).toBe(200);
    } finally {
      await db.admin`delete from app.allowed_user where email = 'unbound@test.invalid'`;
    }
    // The owner, with the bound sub, passes.
    expect((await post(app, await s.sign(ownerClaims()), INIT)).status).toBe(200);
  });

  it('a user removed from app.allowed_user loses access with the next request', async () => {
    await db.admin`insert into app.allowed_user (email, role, auth_user_id) values ('temp@test.invalid', 'seller', ${STRANGER_ID}::uuid)`;
    const { app } = testMcp(db, s, { allowedUsers: [STRANGER_ID] });
    const t = await s.sign(ownerClaims({ sub: STRANGER_ID, email: 'temp@test.invalid' }));
    expect((await post(app, t, INIT)).status).toBe(200);
    await db.admin`delete from app.allowed_user where email = 'temp@test.invalid'`;
    expect((await post(app, t, INIT)).status).toBe(403);
  });
});

describe.skipIf(inject('pg').skip)('transport, limits and journal', () => {
  it('GET (no SSE stream) and DELETE (no session) with a valid token -> 405 Allow: POST', async () => {
    const { app } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    for (const method of ['GET', 'DELETE']) {
      const r = await post(app, t, {}, { method });
      expect(r.status, method).toBe(405);
      expect(r.headers.get('allow')).toBe('POST');
    }
  });

  it('F2/N4: after 10 failed tokens from one address the address is refused before the token is verified', async () => {
    const counted = countingVerifier(s);
    const { app } = testMcp(db, s, { verify: counted.verify });
    const bad = await s.sign(ownerClaims({ aud: 'authenticated' }));
    for (let i = 0; i < 10; i += 1) expect((await post(app, bad, INIT, { ip: '192.0.2.50' })).status).toBe(401);
    expect(counted.calls()).toBe(10);
    const r = await post(app, bad, INIT, { ip: '192.0.2.50' });
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    // Refused without JWT/JWKS/DB work, a valid token too (the address is blocked for a minute).
    expect((await post(app, await s.sign(ownerClaims()), INIT, { ip: '192.0.2.50' })).status).toBe(429);
    expect(counted.calls()).toBe(10);
    expect((await post(app, bad, INIT, { ip: '192.0.2.51' })).status).toBe(401);
  });

  it('F2: refused attempts are not accumulated – the window opens a minute after the first failures', async () => {
    let now = NOW.getTime();
    const { app } = testMcp(db, s, { now: () => new Date(now) });
    const bad = await s.sign(ownerClaims({ aud: 'authenticated' }));
    for (let i = 0; i < 10; i += 1) expect((await post(app, bad, INIT, { ip: '192.0.2.52' })).status).toBe(401);
    now += 30_000;
    for (let i = 0; i < 50; i += 1) expect((await post(app, bad, INIT, { ip: '192.0.2.52' })).status).toBe(429);
    now += 30_500;
    expect((await post(app, bad, INIT, { ip: '192.0.2.52' })).status).toBe(401);
  });

  it('F2: the global and the per-address request limits apply before the token is verified', async () => {
    const counted = countingVerifier(s);
    const { app } = testMcp(db, s, { verify: counted.verify, limits: { globalPerMin: 6, perIpPerMin: 3 } });
    const t = await s.sign(ownerClaims());
    for (let i = 0; i < 3; i += 1) expect((await post(app, t, { method: 'ping' }, { ip: '192.0.2.70' })).status).toBe(200);
    // A flood from one address is refused by its own window and does not use up the global one.
    for (let i = 0; i < 20; i += 1) {
      const ip = await post(app, t, { method: 'ping' }, { ip: '192.0.2.70' });
      expect(ip.status).toBe(429);
      expect(Number(ip.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    expect(counted.calls()).toBe(3);
    // Requests without a token count too (the limit bounds all work).
    expect((await post(app, null, INIT, { ip: '192.0.2.71' })).status).toBe(401);
    expect((await post(app, t, { method: 'ping' }, { ip: '192.0.2.72' })).status).toBe(200);
    expect((await post(app, t, { method: 'ping' }, { ip: '192.0.2.74' })).status).toBe(200);
    const global = await post(app, t, { method: 'ping' }, { ip: '192.0.2.73' });
    expect(global.status).toBe(429);
    expect(counted.calls()).toBe(5);
  });

  it('the per-address windows key by addressBucket – every address of one IPv6 /64 is one client', async () => {
    const counted = countingVerifier(s);
    const { app } = testMcp(db, s, { verify: counted.verify, limits: { globalPerMin: 100, perIpPerMin: 3, failuresPerIpPerMin: 2 } });
    const t = await s.sign(ownerClaims());
    for (let i = 1; i <= 3; i += 1) expect((await post(app, t, { method: 'ping' }, { ip: `2001:db8:70:1::${i}` })).status).toBe(200);
    expect((await post(app, t, { method: 'ping' }, { ip: '2001:db8:70:1:ffff:ffff:ffff:fffe' })).status).toBe(429);
    // Another /64 is another client.
    expect((await post(app, t, { method: 'ping' }, { ip: '2001:db8:70:2::1' })).status).toBe(200);
    // Failed tokens: two from one /64, the third address of it is refused before verification.
    expect((await post(app, 'bad.token.x', { method: 'ping' }, { ip: '2001:db8:71:1::1' })).status).toBe(401);
    expect((await post(app, 'bad.token.y', { method: 'ping' }, { ip: '2001:db8:71:1::2' })).status).toBe(401);
    const before = counted.calls();
    expect((await post(app, 'bad.token.z', { method: 'ping' }, { ip: '2001:db8:71:1::3' })).status).toBe(429);
    expect(counted.calls()).toBe(before);
  });

  it('F2: bounded concurrency of token checks – a full verification queue -> 503 at once', async () => {
    let release = (): void => {};
    const hold = new Promise<void>((ok) => {
      release = ok;
    });
    const counted = countingVerifier(s, hold);
    const { app } = testMcp(db, s, { verify: counted.verify, limits: { verifyConcurrency: 1, verifyQueue: 1 } });
    const t = await s.sign(ownerClaims());
    const first = post(app, t, { method: 'ping' }, { ip: '192.0.2.80' });
    const second = post(app, t, { method: 'ping' }, { ip: '192.0.2.81' });
    const third = await post(app, t, { method: 'ping' }, { ip: '192.0.2.82' });
    expect(third.status).toBe(503);
    expect(third.headers.get('retry-after')).toBe('1');
    release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(counted.calls()).toBe(2);
  }, 10_000);

  it('queue: an unauthenticated burst fills only the verification lane – a previously verified token is still served', async () => {
    let release = (): void => {};
    const hold = new Promise<void>((ok) => {
      release = ok;
    });
    const real = createTokenVerifier({ jwks: s.jwks, issuer: ISSUER, audience: RESOURCE, allowedUsers: [OWNER_ID], db: db.read });
    const good = await s.sign(ownerClaims());
    // Foreign tokens hang in verification (e.g. a slow JWKS refetch for an unknown kid).
    const verify: TokenVerifier = async (token) => {
      if (token !== good) await hold;
      return real(token);
    };
    const { app } = testMcp(db, s, { verify, limits: { concurrency: 1, queue: 1, verifyConcurrency: 1, verifyQueue: 1 } });
    expect((await post(app, good, { method: 'ping' }, { ip: '192.0.2.85' })).status).toBe(200);
    const junk = [
      post(app, 'junk.token.one', INIT, { ip: '192.0.2.86' }),
      post(app, 'junk.token.two', INIT, { ip: '192.0.2.87' }),
    ];
    const third = await post(app, 'junk.token.three', INIT, { ip: '192.0.2.88' });
    expect(third.status).toBe(503);
    // The burst holds every verification slot and its queue; the owner's call is not refused.
    const owner = await post(app, good, { method: 'tools/call', params: { name: 'get_sync_status', arguments: {} } }, { ip: '192.0.2.85' });
    expect(owner.status).toBe(200);
    release();
    for (const r of await Promise.all(junk)) expect(r.status).toBe(401);
  }, 10_000);

  it('failures: a token verified before 10 foreign failures from a shared address is still served; an unseen one is refused', async () => {
    const counted = countingVerifier(s);
    const { app } = testMcp(db, s, { verify: counted.verify });
    const shared = '192.0.2.90';
    const good = await s.sign(ownerClaims());
    expect((await post(app, good, { method: 'ping' }, { ip: shared })).status).toBe(200);
    const bad = await s.sign(ownerClaims({ aud: 'authenticated' }));
    for (let i = 0; i < 10; i += 1) expect((await post(app, bad, INIT, { ip: shared })).status).toBe(401);
    expect((await post(app, bad, INIT, { ip: shared })).status).toBe(429);
    expect((await post(app, good, { method: 'ping' }, { ip: shared })).status).toBe(200);
    // Rule: only a token that already passed verification skips the block of its address.
    const fresh = await s.sign(ownerClaims({ session_id: 'other-session' }));
    expect((await post(app, fresh, { method: 'ping' }, { ip: shared })).status).toBe(429);
    expect(counted.calls()).toBe(12);
  });

  it('failures: a known token that stops verifying is forgotten and blocked again', async () => {
    await db.admin`insert into app.allowed_user (email, role, auth_user_id) values ('gone@test.invalid', 'seller', ${STRANGER_ID}::uuid)`;
    const { app } = testMcp(db, s, { allowedUsers: [STRANGER_ID] });
    const shared = '192.0.2.91';
    const t = await s.sign(ownerClaims({ sub: STRANGER_ID, email: 'gone@test.invalid' }));
    try {
      expect((await post(app, t, INIT, { ip: shared })).status).toBe(200);
      await db.admin`delete from app.allowed_user where email = 'gone@test.invalid'`;
      expect((await post(app, t, INIT, { ip: shared })).status).toBe(403);
      const bad = await s.sign(ownerClaims({ aud: 'authenticated' }));
      for (let i = 0; i < 9; i += 1) expect((await post(app, bad, INIT, { ip: shared })).status).toBe(401);
      expect((await post(app, t, INIT, { ip: shared })).status).toBe(429);
    } finally {
      await db.admin`delete from app.allowed_user where email = 'gone@test.invalid'`;
    }
  });

  it('JWKS of GoTrue unreachable -> 503 with Retry-After, no invalid_token, not counted as a failure', async () => {
    const down = testMcp(db, s, {
      verify: createTokenVerifier({
        jwks: () => Promise.reject(new errors.JWKSTimeout()),
        issuer: ISSUER,
        audience: RESOURCE,
        allowedUsers: [OWNER_ID],
        db: db.read,
      }),
    }).app;
    const offline = testMcp(db, s, {
      verify: createTokenVerifier({
        jwks: () => Promise.reject(new TypeError('fetch failed')),
        issuer: ISSUER,
        audience: RESOURCE,
        allowedUsers: [OWNER_ID],
        db: db.read,
      }),
    }).app;
    const t = await s.sign(ownerClaims());
    for (let i = 0; i < 12; i += 1) {
      const r = await post(down, t, INIT, { ip: '192.0.2.60' });
      expect(r.status).toBe(503);
      expect(r.headers.get('retry-after')).toBe('5');
      expect(r.headers.get('www-authenticate')).toBeNull();
    }
    expect((await post(offline, t, INIT)).status).toBe(503);
  });

  it('N1: remote JWKS answering HTTP 500, not-JSON or an empty key set -> 503; a working JWKS -> 200, unknown kid -> 401', async () => {
    // A real HTTP JWKS endpoint (like GoTrue's /.well-known/jwks.json), one path per behaviour.
    const docs: Record<string, { status: number; body: string }> = {
      '/500': { status: 500, body: 'upstream error' },
      '/html': { status: 200, body: '<html>bad gateway</html>' },
      '/empty': { status: 200, body: JSON.stringify({ keys: [] }) },
      '/ok': { status: 200, body: JSON.stringify({ keys: [s.jwk] }) },
    };
    const srv = createServer((req, res) => {
      const d = docs[req.url ?? ''] ?? { status: 404, body: '' };
      res.writeHead(d.status, { 'content-type': 'application/json' }).end(d.body);
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    const { port } = srv.address() as AddressInfo;
    const appFor = (path: string) =>
      testMcp(db, s, {
        verify: createTokenVerifier({
          jwks: remoteJwks(`http://127.0.0.1:${port}${path}`),
          issuer: ISSUER,
          audience: RESOURCE,
          allowedUsers: [OWNER_ID],
          db: db.read,
        }),
      }).app;
    try {
      const t = await s.sign(ownerClaims());
      for (const path of ['/500', '/html', '/empty']) {
        const r = await post(appFor(path), t, INIT, { ip: '192.0.2.61' });
        expect(r.status, path).toBe(503);
        expect(r.headers.get('www-authenticate'), path).toBeNull();
      }
      const ok = appFor('/ok');
      expect((await post(ok, t, INIT)).status).toBe(200);
      const other = await generateKeyPair('ES256');
      const unknownKid = await new SignJWT(ownerClaims())
        .setProtectedHeader({ alg: 'ES256', kid: 'other-key' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(other.privateKey);
      const r = await post(ok, unknownKid, INIT, { ip: '192.0.2.62' });
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toContain('error="invalid_token"');
    } finally {
      await new Promise((ok) => srv.close(ok));
    }
  });

  it('a JSON-RPC batch -> 400 (one message per request, the per-user limit cannot be bypassed); bad JSON -> 400; huge body -> 413', async () => {
    const { app } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${t}` };
    const call = (i: number) => ({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'get_summary', arguments: {} } });
    const batch = await app.request('/mcp', { method: 'POST', headers, body: JSON.stringify([call(1), call(2), call(3)]) });
    expect(batch.status).toBe(400);
    expect(await batch.json()).toMatchObject({ error: { code: -32600 } });
    const bad = await app.request('/mcp', { method: 'POST', headers, body: '{"jsonrpc":' });
    expect(bad.status).toBe(400);
    const big = await app.request('/mcp', { method: 'POST', headers, body: JSON.stringify({ ...call(4), pad: 'x'.repeat(70_000) }) });
    expect(big.status).toBe(413);
  });

  it('F3: a chunked body without Content-Length is cut at 64 KiB -> 413, the rest of the stream is not read', async () => {
    const { app } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    let pulled = 0;
    const chunk = new TextEncoder().encode(`{"pad":"${'x'.repeat(8180)}`.slice(0, 8192));
    // Endless body: an unbounded reader would never finish.
    const endless = new ReadableStream<Uint8Array>({
      pull(ctl) {
        pulled += chunk.byteLength;
        ctl.enqueue(chunk);
      },
    });
    const r = await streamPost(app, t, endless);
    expect(r.status).toBe(413);
    expect(await r.json()).toMatchObject({ error: { code: -32600, message: 'request body too large' } });
    expect(pulled).toBeLessThan(64 * 1024 + 4 * chunk.byteLength);
  }, 5000);

  it('F3: an upload aborted by the client -> 400, not 500', async () => {
    const { app } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    const aborted = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode('{"jsonrpc":'));
      },
      pull(ctl) {
        ctl.error(new Error('client went away'));
      },
    });
    const r = await streamPost(app, t, aborted);
    expect(r.status).toBe(400);
  }, 5000);

  it('F3: a body that stalls -> 408 after the read timeout', async () => {
    const { app } = testMcp(db, s, { bodyTimeoutMs: 200 });
    const t = await s.sign(ownerClaims());
    const stalled = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode('{"jsonrpc":'));
      },
      pull: () => new Promise<void>(() => {}),
    });
    const t0 = Date.now();
    const r = await streamPost(app, t, stalled);
    expect(r.status).toBe(408);
    expect(Date.now() - t0).toBeLessThan(3000);
  }, 5000);

  it('Origin allowlist (MPDASH_MCP_ALLOWED_ORIGINS): a foreign Origin -> 403, an allowed one or none -> 200', async () => {
    const { app } = testMcp(db, s, { allowedOrigins: ['http://localhost:6274'] });
    const t = await s.sign(ownerClaims());
    expect((await post(app, t, INIT, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await post(app, t, INIT, { headers: { origin: 'http://localhost:6274' } })).status).toBe(200);
    expect((await post(app, t, INIT)).status).toBe(200);
  });

  it('F4: with an empty Origin allowlist any present Origin -> 403 (also "null"); no Origin -> 200', async () => {
    const { app } = testMcp(db, s, { allowedOrigins: [] });
    const t = await s.sign(ownerClaims());
    for (const origin of ['https://evil.example', 'null', 'http://localhost:6274']) {
      const r = await post(app, t, INIT, { headers: { origin } });
      expect(r.status, origin).toBe(403);
      expect(errOf(r.body).message).toBe('origin not allowed');
    }
    // Server-side clients (Claude Code, ChatGPT backend) send no Origin.
    expect((await post(app, t, INIT)).status).toBe(200);
    // The default of the tests (no allowedOrigins given) is the same empty list.
    expect((await post(testMcp(db, s).app, t, INIT, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
  });

  it('61st request of a user within a minute -> 429', async () => {
    const { app } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    for (let i = 1; i <= 60; i += 1) expect((await post(app, t, { method: 'ping' })).status, `request ${i}`).toBe(200);
    expect((await post(app, t, { method: 'ping' })).status).toBe(429);
  });

  it('journal: one mcp.call line per tool call with tool, user, client, validated params, duration; no token anywhere', async () => {
    const { app, logs } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    const r = await post(app, t, { method: 'tools/call', params: { name: 'get_summary', arguments: { period: 'day', marketplace: 'wb' } } });
    expect(r.status).toBe(200);
    const calls = logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'mcp.call');
    expect(calls).toHaveLength(1);
    const c = calls[0] ?? {};
    expect(c).toMatchObject({
      tool: 'get_summary',
      user_ref: ownerRef,
      client_id: CLIENT_ID,
      params: { period: 'day', marketplace: 'wb', compare: true },
      outcome: 'ok',
    });
    expect(typeof c.ms).toBe('number');
    expect(typeof c.ts).toBe('string');
    const all = logs.join('\n');
    expect(all).not.toContain(t);
    expect(all).not.toContain(t.split('.')[2] ?? 'never');
    expect(all.toLowerCase()).not.toContain('bearer');
  });

  it('F5: the journal holds a pseudonym (HMAC of sub), never the e-mail or the sub, and no free text of a search', async () => {
    const { app, logs } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    await post(app, t, { method: 'tools/call', params: { name: 'search', arguments: { query: 'secret phrase of the owner' } } });
    await post(app, t, {
      method: 'tools/call',
      params: { name: 'list_products', arguments: { q: 'private words', limit: 5, marketplace: 'wb' } },
    });
    const calls = logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'mcp.call');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ tool: 'search', user_ref: ownerRef, outcome: 'ok', params: {} });
    expect(calls[1]).toMatchObject({ tool: 'list_products', params: { limit: 5, marketplace: 'wb', offset: 0 } });
    expect(calls[1]?.params).not.toHaveProperty('q');
    const all = logs.join('\n');
    for (const secret of ['owner@test.invalid', OWNER_ID, 'secret phrase', 'private words']) expect(all).not.toContain(secret);
    expect(Object.keys(calls[0] ?? {}).sort()).toEqual(['client_id', 'event', 'ms', 'outcome', 'params', 'tool', 'ts', 'user_ref']);
  });

  it('F5: unknown tool names and unknown paths are journaled as fixed labels, not as sent', async () => {
    const { app, logs } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    await post(app, t, { method: 'tools/call', params: { name: 'leak_owner@test.invalid', arguments: {} } });
    expect((await app.request('/mcp/token=abc123secret/x')).status).toBe(404);
    const lines = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.find((l) => l.event === 'mcp.call')).toMatchObject({ tool: 'unknown', code: 'unknown_tool', user_ref: ownerRef });
    expect(lines.filter((l) => l.event === 'http').map((l) => l.route)).toEqual(['/mcp', 'other']);
    expect(logs.join('\n')).not.toContain('leak_owner');
    expect(logs.join('\n')).not.toContain('abc123secret');
  });

  it('journal records calls refused by the SDK (unknown tool, invalid arguments) without their arguments', async () => {
    const { app, logs } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    await post(app, t, { method: 'tools/call', params: { name: 'run_sql', arguments: { sql: 'drop table x' } } });
    await post(app, t, { method: 'tools/call', params: { name: 'get_summary', arguments: { period: 'year' } } });
    const calls = logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'mcp.call');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ tool: 'unknown', outcome: 'error', code: 'unknown_tool', user_ref: ownerRef, client_id: CLIENT_ID });
    expect(calls[1]).toMatchObject({ tool: 'get_summary', outcome: 'error', code: 'invalid_params' });
    expect(logs.join('\n')).not.toContain('drop table');
  });

  it('F5: ids of a lookup (fetch id, campaign_id) are journaled as keyed hashes, never as sent', async () => {
    const { app, logs } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    await post(app, t, { method: 'tools/call', params: { name: 'fetch', arguments: { id: 'campaign:wb:PrivateFetch77' } } });
    await post(app, t, {
      method: 'tools/call',
      params: { name: 'get_ad_campaign', arguments: { marketplace: 'wb', campaign_id: 'PrivateCamp99' } },
    });
    const calls = logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'mcp.call');
    expect(calls).toHaveLength(2);
    const ref = (v: string) => createHmac('sha256', LOG_KEY).update(`param:${v}`).digest('hex').slice(0, 16);
    expect(calls[0]).toMatchObject({ tool: 'fetch', outcome: 'error', params: { id: ref('campaign:wb:PrivateFetch77') } });
    expect(calls[1]).toMatchObject({ tool: 'get_ad_campaign', outcome: 'error', params: { marketplace: 'wb', campaign_id: ref('PrivateCamp99') } });
    const all = logs.join('\n');
    for (const raw of ['PrivateFetch77', 'PrivateCamp99']) expect(all).not.toContain(raw);
  });

  it('journal records a failed call with its code, not the database error', async () => {
    const { app, logs } = testMcp(db, s);
    const t = await s.sign(ownerClaims());
    const r = await post(app, t, { method: 'tools/call', params: { name: 'get_product', arguments: { product_id: 999 } } });
    expect(r.status).toBe(200);
    const res = (r.body as { result: { isError: boolean; content: { text: string }[] } }).result;
    expect(res.isError).toBe(true);
    const c = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === 'mcp.call');
    expect(c).toMatchObject({ tool: 'get_product', outcome: 'error', code: 'not_found', params: { product_id: 999 } });
  });
});

describe.skipIf(inject('pg').skip)('Custom Access Token Hook (migration 0017)', () => {
  const event = (claims: Record<string, unknown>) => ({ user_id: OWNER_ID, claims, authentication_method: 'oauth' });

  it('OAuth token (client_id) gets aud = MCP resource; web session keeps aud = authenticated', async () => {
    const oauth = event({ aud: 'authenticated', sub: OWNER_ID, role: 'authenticated', client_id: CLIENT_ID, email: 'owner@test.invalid' });
    const [a] = await db.admin<{ out: { claims: Record<string, unknown>; user_id: string } }[]>`
      select app.mcp_access_token_hook(${JSON.stringify(oauth)}::text::jsonb) as out`;
    expect(a?.out.claims.aud).toBe(RESOURCE);
    expect(a?.out.claims.client_id).toBe(CLIENT_ID);
    expect(a?.out.claims.sub).toBe(OWNER_ID);
    expect(a?.out.user_id).toBe(OWNER_ID);
    for (const claims of [{ aud: 'authenticated', sub: OWNER_ID }, { aud: 'authenticated', sub: OWNER_ID, client_id: '' }]) {
      const ev = event(claims);
      const [w] = await db.admin<{ out: unknown }[]>`select app.mcp_access_token_hook(${JSON.stringify(ev)}::text::jsonb) as out`;
      expect(w?.out).toEqual(ev);
    }
  });

  it('F1: the hook sets the MCP aud only for a client in app.mcp_client; any other OAuth client keeps aud = authenticated', async () => {
    const other = event({ aud: 'authenticated', sub: OWNER_ID, role: 'authenticated', client_id: 'chatgpt-or-any-other', email: 'owner@test.invalid' });
    const [o] = await db.admin<{ out: unknown }[]>`select app.mcp_access_token_hook(${JSON.stringify(other)}::text::jsonb) as out`;
    expect(o?.out).toEqual(other);
  });

  it('F1/N5: GoTrue (supabase_auth_admin) can run the hook and the client lookup, but cannot read app.mcp_client', async () => {
    const [p] = await db.admin<{ hook: boolean; lookup: boolean; tbl: boolean }[]>`
      select has_function_privilege('supabase_auth_admin', 'app.mcp_access_token_hook(jsonb)', 'execute') as hook,
             has_function_privilege('supabase_auth_admin', 'app.is_mcp_client(text)', 'execute') as lookup,
             has_table_privilege('supabase_auth_admin', 'app.mcp_client', 'select') as tbl`;
    expect(p).toEqual({ hook: true, lookup: true, tbl: false });
    const ev = event({ aud: 'authenticated', sub: OWNER_ID, role: 'authenticated', client_id: CLIENT_ID });
    const out = await db.admin.begin(async (tx) => {
      await tx`set local role supabase_auth_admin`;
      return tx<{ out: { claims: Record<string, unknown> } }[]>`select app.mcp_access_token_hook(${JSON.stringify(ev)}::text::jsonb) as out`;
    });
    expect(out[0]?.out.claims.aud).toBe(RESOURCE);
    const [r] = await db.admin<{ can: boolean }[]>`select has_function_privilege('mpdash_read', 'app.is_mcp_client(text)', 'execute') as can`;
    expect(r?.can).toBe(false);
  });

  it('0021: the aud is the resource of app.mcp_config; without a row the token keeps aud = authenticated', async () => {
    const oauth = event({ aud: 'authenticated', sub: OWNER_ID, role: 'authenticated', client_id: CLIENT_ID });
    const call = (tx: typeof db.admin | TransactionSql) =>
      tx<{ out: { claims: { aud: string } } }[]>`select app.mcp_access_token_hook(${JSON.stringify(oauth)}::text::jsonb) as out`;
    const undo = new Error('rollback');
    await expect(
      db.admin.begin(async (tx) => {
        await tx`update app.mcp_config set resource = 'https://mcp.seller.test/mcp'`;
        expect((await call(tx))[0]?.out.claims.aud).toBe('https://mcp.seller.test/mcp');
        await tx`delete from app.mcp_config`;
        expect((await call(tx))[0]?.out.claims.aud).toBe('authenticated');
        throw undo;
      }),
    ).rejects.toBe(undo);
    for (const bad of ['http://mcp.seller.test/mcp', 'https://mcp.seller.test', 'https://mcp.seller.test/mcp/x', 'mcp.seller.test'])
      await expect(db.admin`update app.mcp_config set resource = ${bad}`, bad).rejects.toMatchObject({ code: '23514' });
    await expect(db.admin`insert into app.mcp_config (only_row, resource) values (false, ${RESOURCE})`).rejects.toMatchObject({ code: '23514' });
  });

  it('0021: the server compares its resource with the database; only GoTrue and mpdash_mcp may read it', async () => {
    expect(await resourceMatches(db.read, RESOURCE)).toBe(true);
    expect(await resourceMatches(db.read, 'https://mcp.seller.test/mcp')).toBe(false);
    const rows = await db.admin<{ role: string; fn: boolean; tbl: boolean }[]>`
      select r as role, has_function_privilege(r, 'app.mcp_resource()', 'execute') as fn, has_table_privilege(r, 'app.mcp_config', 'select, insert, update, delete') as tbl
      from unnest(array['anon', 'authenticated', 'service_role', 'supabase_auth_admin', 'mpdash_app', 'mpdash_read', 'mpdash_mcp']) r`;
    expect(rows.filter((r) => r.tbl)).toEqual([]);
    expect(rows.filter((r) => r.fn).map((r) => r.role)).toEqual(['supabase_auth_admin', 'mpdash_mcp']);
  });

  it('the SQL of `seed-access.sh hook-check` gives the answer the script expects', async () => {
    const sh = readFileSync(join(import.meta.dirname, '..', '..', '..', 'deploy', 'shared', 'seed-access.sh'), 'utf8');
    const sql = /hook-check\)[\s\S]*?<<'SQL'\n([\s\S]*?)\nSQL\n/.exec(sh)?.[1] ?? '';
    const conn = await db.admin.reserve();
    try {
      const results: unknown = await conn.unsafe(sql).simple();
      const values = (results as Record<string, unknown>[][]).flatMap((rows) => rows.map((r) => Object.values(r)[0]));
      expect(values).toEqual([`true true true ${RESOURCE} false`, true, true]);
      expect(sh).toContain('expected="true true true https://$(env_value MPDASH_MCP_DOMAIN)/mcp false"');
    } finally {
      conn.release();
    }
  });

  it('the addresses, the allow list and the journal key are required', () => {
    const urls = { MPDASH_MCP_RESOURCE: RESOURCE, MPDASH_MCP_DOCS_URL: 'https://mpdash.example.com/api/docs', MPDASH_AUTH_ISSUER: ISSUER };
    const env = loadEnv({ ...urls, MPDASH_AUTH_JWKS_URL: 'http://auth:9999/.well-known/jwks.json', MPDASH_MCP_ALLOWED_USERS: `${OWNER_ID}, ${SELLER_ID}` });
    expect(env.MPDASH_MCP_RESOURCE).toBe(RESOURCE);
    for (const name of ['MPDASH_MCP_RESOURCE', 'MPDASH_MCP_DOCS_URL', 'MPDASH_AUTH_ISSUER'])
      expect(() => loadEnv({ ...urls, [name]: undefined, MPDASH_AUTH_JWKS_URL: 'http://auth:9999/x', MPDASH_MCP_ALLOWED_USERS: OWNER_ID }), name).toThrow(name);
    expect(env.MPDASH_MCP_ALLOWED_USERS).toEqual([OWNER_ID, SELLER_ID]);
    // Bound to sub: an e-mail entry is refused (the e-mail of an account can move to another account).
    expect(() => loadEnv({ ...urls, MPDASH_AUTH_JWKS_URL: 'http://auth:9999/x', MPDASH_MCP_ALLOWED_USERS: `${OWNER_ID}, owner@test.invalid` })).toThrow();
    expect(env.MPDASH_MCP_ALLOWED_ORIGINS).toEqual([]);
    expect(env.MPDASH_MCP_LOG_KEY_FILE).toBe('/run/secrets/mcp-log.key');
    // The pool (= request gate) plus the journal's own connection stay within the limit 5 of mpdash_mcp.
    expect(() => loadEnv({ ...urls, MPDASH_AUTH_JWKS_URL: 'http://auth:9999/x', MPDASH_MCP_ALLOWED_USERS: OWNER_ID, MPDASH_DB_POOL: '5' })).toThrow();
    expect(loadEnv({ ...urls, MPDASH_AUTH_JWKS_URL: 'http://auth:9999/x', MPDASH_MCP_ALLOWED_USERS: OWNER_ID, MPDASH_DB_POOL: '4' }).MPDASH_DB_POOL).toBe(4);
    // Journal key: a missing or short key file stops the start.
    const dir = mkdtempSync(join(tmpdir(), 'mcp-key-'));
    writeFileSync(join(dir, 'short'), 'x'.repeat(31));
    writeFileSync(join(dir, 'ok'), `${'k'.repeat(40)}\n`);
    expect(() => readLogKey(join(dir, 'short'))).toThrow();
    expect(() => readLogKey(join(dir, 'missing'))).toThrow();
    expect(readLogKey(join(dir, 'ok'))).toBe('k'.repeat(40));
    rmSync(dir, { recursive: true });
    // No allowlist, or a malformed entry: the service does not start.
    expect(() => loadEnv({ ...urls, MPDASH_AUTH_JWKS_URL: 'http://auth:9999/.well-known/jwks.json' })).toThrow();
    expect(() => loadEnv({ ...urls, MPDASH_AUTH_JWKS_URL: 'http://auth:9999/x', MPDASH_MCP_ALLOWED_USERS: ' , ' })).toThrow();
    expect(() => loadEnv({ ...urls, MPDASH_AUTH_JWKS_URL: 'http://auth:9999/x', MPDASH_MCP_ALLOWED_USERS: 'everyone' })).toThrow();
  });

  it('only GoTrue may call the hook: no EXECUTE for PUBLIC, anon, authenticated, mpdash_read', async () => {
    const rows = await db.admin<{ role: string; can: boolean }[]>`
      select r as role, has_function_privilege(r, 'app.mcp_access_token_hook(jsonb)', 'EXECUTE') as can
      from unnest(array['anon', 'authenticated', 'service_role', 'authenticator', 'mpdash_read', 'mpdash_app']) r`;
    expect(rows.filter((r) => r.can)).toEqual([]);
    const [cfg] = await db.admin<{ cfg: string[] }[]>`
      select proconfig as cfg from pg_proc where oid = 'app.mcp_access_token_hook(jsonb)'::regprocedure`;
    expect(cfg?.cfg).toContain('search_path=""');
  });
});

describe.skipIf(inject('pg').skip)('database role mpdash_mcp (migration 0018)', () => {
  it('MCP reads as mpdash_mcp: read-only session, the reads of mpdash_read', async () => {
    const [who] = await db.read<{ u: string; ro: string; st: string; idle: string }[]>`
      select current_user as u, current_setting('default_transaction_read_only') as ro,
             current_setting('statement_timeout') as st, current_setting('idle_in_transaction_session_timeout') as idle`;
    expect(who).toEqual({ u: 'mpdash_mcp', ro: 'on', st: '5s', idle: '30s' });
    const [n] = await db.read<{ p: number; m: number; s: number; k: number }[]>`
      select (select count(*)::int from core.product) as p, (select count(*)::int from mart.product_day) as m,
             (select count(*)::int from ops.sync_status) as s, (select count(*)::int from ops.key_status) as k`;
    expect(n?.p).toBe(4);
    expect(n?.m).toBeGreaterThan(0);
    const urls = { MPDASH_MCP_RESOURCE: RESOURCE, MPDASH_MCP_DOCS_URL: 'https://mpdash.example.com/api/docs', MPDASH_AUTH_ISSUER: ISSUER };
    expect(loadEnv({ ...urls, MPDASH_AUTH_JWKS_URL: 'http://auth:9999/x', MPDASH_MCP_ALLOWED_USERS: OWNER_ID }).MPDASH_DB_USER).toBe('mpdash_mcp');
  });

  it('mpdash_mcp cannot write last_used_at through app.touch_api_key (0014) and cannot SET ROLE mpdash_read', async () => {
    const [key] = await db.admin<{ id: string }[]>`
      insert into app.api_key (name, prefix, key_hash, created_by, expires_at)
      values ('mcp-role-test', 'mcpt0000', sha256('mcp-role-test'::bytea), 'owner@test.invalid', now() + interval '1 day')
      returning id`;
    try {
      await expect(db.read.begin('read write', (tx) => tx`select app.touch_api_key(${key?.id ?? ''}::uuid)`)).rejects.toMatchObject({
        code: '42501',
      });
      const [row] = await db.admin<{ used: Date | null }[]>`select last_used_at as used from app.api_key where id = ${key?.id ?? ''}::uuid`;
      expect(row?.used).toBeNull();
      await expect(db.read`set role mpdash_read`).rejects.toMatchObject({ code: '42501' });
      // No direct privilege on the key table either.
      await expect(db.read`select count(*) from app.api_key`).rejects.toMatchObject({ code: '42501' });
    } finally {
      await db.admin`delete from app.api_key where id = ${key?.id ?? ''}::uuid`;
    }
  });
});
