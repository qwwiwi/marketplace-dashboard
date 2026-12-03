// Auth gate (docs/architecture.md 4.1): a real supabase-js / @supabase/ssr session against a
// stand-in GoTrue (ES256 + JWKS), claims checked, then app.allowed_user read as mpdash_app on the
// fixture database. Allowed user -> allowed, signed-in stranger -> forbidden, everything
// else (no session, foreign signature, MCP token, other issuer) -> anonymous.
import { generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { allowedUserByEmail, checkSessionClaims, resolveViewer, safeNextPath, type ViewerDeps } from '../src/lib/auth.ts';
import type { AuthConfig } from '../src/lib/env.ts';
import { currentAccount, supabaseServer, verifiedClaims } from '../src/lib/supabase.ts';
import { type FakeGoTrue, type FakeUser, startFakeGoTrue } from './fake-gotrue.ts';
import { closeDb, Jar, OWNER, OWNER_ID, seed, SELLER, SELLER_ID, STRANGER, type TestDb, testDb } from './helpers.ts';

const owner: FakeUser = { id: OWNER_ID, email: OWNER, password: 'owner-pass-1' };
const stranger: FakeUser = { id: '00000000-0000-4000-8000-000000000003', email: STRANGER, password: 'stranger-pass-1' };
const sellerUpper: FakeUser = { id: SELLER_ID, email: SELLER.toUpperCase(), password: 'seller-pass-1' };

let db: TestDb;
let gt: FakeGoTrue;
let cfg: AuthConfig;

beforeAll(async () => {
  db = testDb();
  if (!db.skip) await seed(db.admin);
  gt = await startFakeGoTrue({ users: [owner, stranger, sellerUpper] });
  cfg = { supabaseUrl: gt.url, supabaseKey: gt.anonKey, issuer: gt.issuer, cookieName: 'sb-mpdash-auth-token', secureCookies: true };
});
afterAll(async () => {
  await gt?.close();
  if (db) await closeDb(db);
});

async function signedInJar(u: FakeUser): Promise<Jar> {
  const jar = new Jar();
  const client = supabaseServer(cfg, jar);
  const { error } = await client.auth.signInWithPassword({ email: u.email, password: u.password });
  expect(error).toBeNull();
  return jar;
}

function deps(jar: Jar): ViewerDeps {
  const client = supabaseServer(cfg, jar);
  return {
    getClaims: () => verifiedClaims(client),
    lookup: (email) => allowedUserByEmail(db.app, email),
    currentAccount: () => currentAccount(client),
    issuer: cfg.issuer,
    now: () => new Date(),
  };
}

describe('checkSessionClaims', () => {
  const now = 1_800_000_000;
  const base = { iss: 'https://x/auth/v1', aud: 'authenticated', sub: 'u1', exp: now + 60, role: 'authenticated', email: 'a@b.c' };
  it('accepts a web session', () => {
    expect(checkSessionClaims(base, 'https://x/auth/v1', now)).toEqual({ ok: true, email: 'a@b.c', sub: 'u1' });
  });
  it.each([
    ['other issuer', { iss: 'https://evil/auth/v1' }, 'issuer'],
    ['MCP audience', { aud: 'https://mpdash-mcp.example.com/mcp' }, 'audience'],
    ['anon role', { role: 'anon' }, 'role'],
    ['anonymous user', { is_anonymous: true }, 'anonymous'],
    ['OAuth client token', { client_id: 'c1' }, 'oauth_token'],
    ['expired', { exp: now }, 'expired'],
    ['no email', { email: undefined }, 'no_email'],
  ])('rejects %s', (_n, over, reason) => {
    expect(checkSessionClaims({ ...base, ...over }, 'https://x/auth/v1', now)).toEqual({ ok: false, reason });
  });
  it('rejects garbage', () => {
    expect(checkSessionClaims('x', 'i', now).ok).toBe(false);
    expect(checkSessionClaims(null, 'i', now).ok).toBe(false);
  });
});

describe('auth gate with a real session cookie', () => {
  it('owner from app.allowed_user is allowed', async (t) => {
    if (db.skip) t.skip();
    const jar = await signedInJar(owner);
    expect(await resolveViewer(deps(jar))).toEqual({ kind: 'allowed', email: OWNER, role: 'owner', userId: expect.any(String) });
  });

  it('e-mail is matched case-insensitively', async (t) => {
    if (db.skip) t.skip();
    const jar = await signedInJar(sellerUpper);
    expect(await resolveViewer(deps(jar))).toEqual({ kind: 'allowed', email: SELLER, role: 'seller', userId: expect.any(String) });
  });

  it('a signed-in user outside app.allowed_user is forbidden', async (t) => {
    if (db.skip) t.skip();
    const jar = await signedInJar(stranger);
    expect(await resolveViewer(deps(jar))).toEqual({ kind: 'forbidden', email: STRANGER });
  });

  it('removal from app.allowed_user takes effect on the next request', async (t) => {
    if (db.skip) t.skip();
    const jar = await signedInJar(owner);
    await db.admin`insert into app.allowed_user (email, role) values ('temp@test.invalid', 'seller')`;
    expect((await resolveViewer({ ...deps(jar), lookup: () => allowedUserByEmail(db.app, 'temp@test.invalid') })).kind).toBe('allowed');
    await db.admin`delete from app.allowed_user where email = 'temp@test.invalid'`;
    expect((await resolveViewer({ ...deps(jar), lookup: () => allowedUserByEmail(db.app, 'temp@test.invalid') })).kind).toBe('forbidden');
  });

  it('no cookie is anonymous', async (t) => {
    if (db.skip) t.skip();
    expect(await resolveViewer(deps(new Jar()))).toEqual({ kind: 'anonymous' });
  });

  it('session cookie is HttpOnly, Secure, SameSite=Lax, path /', async () => {
    const jar = await signedInJar(owner);
    const w = jar.writes.find((c) => c.name.startsWith('sb-mpdash-auth-token') && c.value !== '');
    expect(w).toBeDefined();
    expect(w?.options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    // Same encoding the REST API reads for /api/docs (apps/api/src/session.ts).
    expect(w?.value.startsWith('base64-')).toBe(true);
  });

  async function jarWithToken(token: string): Promise<Jar> {
    const jar = new Jar();
    const session = { access_token: token, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'x', user: { id: owner.id, email: owner.email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {} } };
    jar.store.set('sb-mpdash-auth-token', `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
    return jar;
  }

  it('a token signed by a foreign key is anonymous', async (t) => {
    if (db.skip) t.skip();
    const { privateKey } = await generateKeyPair('ES256');
    const now = Math.floor(Date.now() / 1000);
    // The kid of the real JWKS key, the signature of another key: the JWKS check must fail.
    const real = await gt.token(owner);
    const kid = JSON.parse(Buffer.from(real.split('.')[0] ?? '', 'base64url').toString('utf8')).kid as string;
    const forged = await new SignJWT({ iss: gt.issuer, aud: 'authenticated', sub: owner.id, email: OWNER, role: 'authenticated' })
      .setProtectedHeader({ alg: 'ES256', kid, typ: 'JWT' })
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(privateKey);
    expect(await resolveViewer(deps(await jarWithToken(forged)))).toEqual({ kind: 'anonymous' });
  });

  it('an MCP access token (client_id, aud of MCP) in the cookie is anonymous', async (t) => {
    if (db.skip) t.skip();
    const tok = await gt.token(owner, { aud: 'https://mpdash-mcp.example.com/mcp', client_id: 'c1' });
    expect(await resolveViewer(deps(await jarWithToken(tok)))).toEqual({ kind: 'anonymous' });
  });

  it('a token of another issuer is anonymous', async (t) => {
    if (db.skip) t.skip();
    const tok = await gt.token(owner, { iss: 'https://other.example/auth/v1' });
    expect(await resolveViewer(deps(await jarWithToken(tok)))).toEqual({ kind: 'anonymous' });
  });
});

describe('auth gate: the e-mail of the list is not enough, the account must be the current one', () => {
  // An unexpired, rightly signed session of an account that is gone; its e-mail was given to a new one.
  const deleted: FakeUser = { id: '00000000-0000-4000-8000-0000000000dd', email: OWNER, password: '' };
  const as = async (u: FakeUser): Promise<Jar> => {
    const jar = new Jar();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const session = { access_token: await gt.token(u), token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'x', user: { id: u.id, email: u.email } };
    jar.store.set('sb-mpdash-auth-token', `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
    return jar;
  };
  const unbound = async (run: () => Promise<void>): Promise<void> => {
    await db.admin`update app.allowed_user set auth_user_id = null where email = ${OWNER}`;
    try {
      await run();
    } finally {
      await db.admin`update app.allowed_user set auth_user_id = ${OWNER_ID}::uuid where email = ${OWNER}`;
    }
  };

  it('a row with an account: a session of a deleted account with the same e-mail is forbidden', async (t) => {
    if (db.skip) t.skip();
    expect(await resolveViewer(deps(await as(owner)))).toMatchObject({ kind: 'allowed', userId: OWNER_ID });
    expect(await resolveViewer(deps(await as(deleted)))).toEqual({ kind: 'forbidden', email: OWNER });
  });

  it('a row without an account (an older install): the current account stays signed in, the deleted one is forbidden', async (t) => {
    if (db.skip) t.skip();
    await unbound(async () => {
      expect(await resolveViewer(deps(await as(owner)))).toMatchObject({ kind: 'allowed', userId: OWNER_ID });
      expect(await resolveViewer(deps(await as(deleted)))).toEqual({ kind: 'forbidden', email: OWNER });
    });
  });

  it('a row without an account: forbidden after the account gave the e-mail away, and while GoTrue does not answer', async (t) => {
    if (db.skip) t.skip();
    await unbound(async () => {
      const d = deps(await as(owner));
      expect(await resolveViewer({ ...d, currentAccount: async () => ({ id: OWNER_ID, email: 'new@test.invalid' }) })).toEqual({ kind: 'forbidden', email: OWNER });
      expect(await resolveViewer({ ...d, currentAccount: async () => null })).toEqual({ kind: 'forbidden', email: OWNER });
    });
  });
});

describe('safeNextPath', () => {
  it.each([
    ['/products?period=day', '/products?period=day'],
    ['/oauth/consent?authorization_id=abc', '/oauth/consent?authorization_id=abc'],
    ['https://evil.example/', '/'],
    ['//evil.example/x', '/'],
    ['/\\evil.example', '/'],
    ['javascript:alert(1)', '/'],
    ['/ok\n', '/'],
    // Normalisation turns these into protocol-relative //evil.example.
    ['/.//evil.example', '/'],
    ['/a/..//evil.example', '/'],
    ['/%2e//evil.example', '/'],
    ['/./\\evil.example', '/'],
    ['', '/'],
  ])('%s -> %s', (raw, want) => {
    expect(safeNextPath(raw)).toBe(want);
  });
});
