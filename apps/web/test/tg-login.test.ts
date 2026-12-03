// Login by Telegram end to end below the HTTP layer: signed initData / a bot link -> the real
// grants of mpdash_app on the fixture DB (app.allowed_user_by_telegram, app.consume_login_nonce
// of 0019) -> admin magic link + verify against the stand-in GoTrue -> session cookie in the
// request's jar -> the same auth gate the pages use.
import { createHmac } from 'node:crypto';

import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { mintLoginToken } from '@mpdash/queries/login-link';

import { allowedUserByEmail, resolveViewer } from '../src/lib/auth.ts';
import type { AuthConfig } from '../src/lib/env.ts';
import { LoginLimiter } from '../src/lib/login-limit.ts';
import { currentAccount, supabaseServer, verifiedClaims } from '../src/lib/supabase.ts';
import { linkLoginRedirect, sameOrigin, telegramLoginReply, type TgLoginDeps } from '../src/lib/tg-login.ts';
import { type FakeGoTrue, type FakeUser, startFakeGoTrue } from './fake-gotrue.ts';
import { closeDb, Jar, OWNER, respell, seed, STRANGER, type TestDb, testDb } from './helpers.ts';

const BOT_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
const OWNER_TG = 100000001;
const STRANGER_TG = 5550001;
const owner: FakeUser = { id: '00000000-0000-4000-8000-000000000001', email: OWNER, password: 'owner-pass-1' };
const stranger: FakeUser = { id: '00000000-0000-4000-8000-000000000003', email: STRANGER, password: 'stranger-pass-1' };

let db: TestDb;
let gt: FakeGoTrue;
let cfg: AuthConfig;

beforeAll(async () => {
  db = testDb();
  if (!db.skip) {
    await seed(db.admin);
    await db.admin`update app.allowed_user set telegram_id = ${OWNER_TG}, auth_user_id = ${owner.id} where email = ${OWNER}`;
  }
  gt = await startFakeGoTrue({ users: [owner, stranger] });
  cfg = { supabaseUrl: gt.url, supabaseKey: gt.anonKey, issuer: gt.issuer, cookieName: 'sb-mpdash-auth-token', secureCookies: true };
});
afterAll(async () => {
  await gt?.close();
  if (db && !db.skip) {
    await db.admin`update app.allowed_user set telegram_id = null, auth_user_id = null where email = ${OWNER}`;
    await db.admin`delete from app.allowed_user where email in ('ghost@test.invalid', 'nouuid@test.invalid')`;
  }
  if (db) await closeDb(db);
});

function initDataFor(id: number, authDate = Math.floor(Date.now() / 1000) - 5, token = BOT_TOKEN): string {
  const fields: [string, string][] = [
    ['auth_date', String(authDate)],
    ['query_id', `q${Math.random().toString(36).slice(2)}`],
    ['user', JSON.stringify({ id, first_name: 'T' })],
  ];
  const dcs = fields.map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const p = new URLSearchParams(fields);
  p.append('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
  return p.toString();
}

function deps(jar: Jar): TgLoginDeps {
  return {
    botToken: BOT_TOKEN,
    initDataMaxAgeSec: 3600,
    db: db.app,
    admin: createClient(gt.url, gt.serviceKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }),
    client: supabaseServer(cfg, jar),
    now: () => new Date(),
  };
}

function sessionCookie(jar: Jar) {
  return jar.writes.find((c) => c.name.startsWith('sb-mpdash-auth-token') && c.value !== '');
}

async function viewerOf(jar: Jar) {
  const client = supabaseServer(cfg, jar);
  return resolveViewer({ getClaims: () => verifiedClaims(client), lookup: (e) => allowedUserByEmail(db.app, e), currentAccount: () => currentAccount(client), issuer: cfg.issuer, now: () => new Date() });
}

describe('POST /login/telegram (Mini App initData)', () => {
  it('a linked Telegram id gets the session of its cabinet user', async (t) => {
    if (db.skip) t.skip();
    const jar = new Jar();
    const r = await telegramLoginReply({ initData: initDataFor(OWNER_TG), next: '/stocks' }, '198.51.100.1', new LoginLimiter(20), deps(jar), true);
    expect(r).toEqual({ status: 200, body: { ok: true, next: '/stocks' } });
    expect(sessionCookie(jar)?.options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    expect(await viewerOf(jar)).toEqual({ kind: 'allowed', email: OWNER, role: 'owner', userId: expect.any(String) });
  });

  it('an unknown Telegram id gets 403 and no session, GoTrue is not asked', async (t) => {
    if (db.skip) t.skip();
    const jar = new Jar();
    const before = gt.magicLinks.length;
    const r = await telegramLoginReply({ initData: initDataFor(STRANGER_TG) }, '198.51.100.2', new LoginLimiter(20), deps(jar), true);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ ok: false, reason: 'not_allowed' });
    expect(sessionCookie(jar)).toBeUndefined();
    expect(gt.magicLinks.length).toBe(before);
  });

  it('no session when the stored auth user is missing or no UUID is stored; GoTrue gets no link request', async (t) => {
    if (db.skip) t.skip();
    // A deleted GoTrue user: the allowed user keeps its old id, GoTrue has no such user.
    await db.admin`insert into app.allowed_user (email, role, auth_user_id, telegram_id) values ('ghost@test.invalid', 'seller', '00000000-0000-4000-8000-0000000000ff', 7770001)`;
    await db.admin`insert into app.allowed_user (email, role, telegram_id) values ('nouuid@test.invalid', 'seller', 7770002)`;
    const before = gt.magicLinks.length;
    const ghost = new Jar();
    expect(await telegramLoginReply({ initData: initDataFor(7770001) }, '198.51.100.4', new LoginLimiter(20), deps(ghost), true)).toMatchObject({ status: 503, body: { reason: 'unavailable' } });
    const noUuid = new Jar();
    expect(await telegramLoginReply({ initData: initDataFor(7770002) }, '198.51.100.4', new LoginLimiter(20), deps(noUuid), true)).toMatchObject({ status: 403, body: { reason: 'not_allowed' } });
    expect(gt.magicLinks.length).toBe(before);
    expect(sessionCookie(ghost)).toBeUndefined();
    expect(sessionCookie(noUuid)).toBeUndefined();
  });

  it('valid initData without the same-browser nonce cookie gets 401, no session, GoTrue not asked', async (t) => {
    if (db.skip) t.skip();
    const jar = new Jar();
    const before = gt.magicLinks.length;
    const r = await telegramLoginReply({ initData: initDataFor(OWNER_TG) }, '198.51.100.5', new LoginLimiter(20), deps(jar), false);
    expect(r).toMatchObject({ status: 401, body: { reason: 'invalid' } });
    expect(sessionCookie(jar)).toBeUndefined();
    expect(gt.magicLinks.length).toBe(before);
  });

  it('the same initData is refused the second time', async (t) => {
    if (db.skip) t.skip();
    const raw = initDataFor(OWNER_TG);
    expect((await telegramLoginReply({ initData: raw }, '198.51.100.3', new LoginLimiter(20), deps(new Jar()), true)).status).toBe(200);
    const jar = new Jar();
    const again = await telegramLoginReply({ initData: raw }, '198.51.100.3', new LoginLimiter(20), deps(jar), true);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ reason: 'used' });
    expect(sessionCookie(jar)).toBeUndefined();
  });

  it('initData signed by another bot, or too old, gets 401', async (t) => {
    if (db.skip) t.skip();
    const foreign = await telegramLoginReply({ initData: initDataFor(OWNER_TG, undefined, '987654321:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0') }, 'x', new LoginLimiter(20), deps(new Jar()), true);
    expect(foreign).toMatchObject({ status: 401, body: { reason: 'invalid' } });
    const old = await telegramLoginReply({ initData: initDataFor(OWNER_TG, Math.floor(Date.now() / 1000) - 3700) }, 'x', new LoginLimiter(20), deps(new Jar()), true);
    expect(old).toMatchObject({ status: 401, body: { reason: 'expired' } });
  });

  it('every attempt counts: the 21st within 10 minutes gets 429', async () => {
    const limiter = new LoginLimiter(20);
    for (let i = 0; i < 20; i++) expect((await telegramLoginReply({}, '198.51.100.9', limiter, null, true)).status).toBe(401);
    expect((await telegramLoginReply({ initData: initDataFor(OWNER_TG) }, '198.51.100.9', limiter, null, true)).status).toBe(429);
  });

  it('without bot token / service key configured: 503, the e-mail form stays', async () => {
    expect((await telegramLoginReply({ initData: initDataFor(OWNER_TG) }, 'y', new LoginLimiter(20), null, true)).status).toBe(503);
  });

  it('a mark in app.login_nonce cannot be read or removed by mpdash_app', async (t) => {
    if (db.skip) t.skip();
    await expect(db.app`select * from app.login_nonce`).rejects.toThrow(/permission denied/);
    await expect(db.app`delete from app.login_nonce`).rejects.toThrow(/permission denied/);
    // An expired credential is never accepted, even if its mark is gone.
    const [r] = await db.app<{ ok: boolean }[]>`select app.consume_login_nonce(${Buffer.alloc(32, 7)}, 'link', now() - interval '1 second') as ok`;
    expect(r?.ok).toBe(false);
  });
});

describe('POST /login/link/confirm (one-time link of the bot)', () => {
  it('a fresh link signs in once; the second use is refused', async (t) => {
    if (db.skip) t.skip();
    const token = mintLoginToken(BOT_TOKEN, OWNER_TG, Math.floor(Date.now() / 1000));
    const jar = new Jar();
    expect(await linkLoginRedirect(token, '203.0.113.1', new LoginLimiter(20), deps(jar))).toBe('/');
    expect(await viewerOf(jar)).toEqual({ kind: 'allowed', email: OWNER, role: 'owner', userId: expect.any(String) });
    const jar2 = new Jar();
    expect(await linkLoginRedirect(token, '203.0.113.1', new LoginLimiter(20), deps(jar2))).toBe('/login/link?e=used');
    expect(sessionCookie(jar2)).toBeUndefined();
    // The same signature spelled differently is not a second use.
    const jar3 = new Jar();
    expect(await linkLoginRedirect(respell(token), '203.0.113.1', new LoginLimiter(20), deps(jar3))).toBe('/login/link?e=invalid');
    expect(sessionCookie(jar3)).toBeUndefined();
  });

  it('an expired link, a wrong token and an unlinked id get no session', async (t) => {
    if (db.skip) t.skip();
    const old = mintLoginToken(BOT_TOKEN, OWNER_TG, Math.floor(Date.now() / 1000) - 601);
    expect(await linkLoginRedirect(old, 'z', new LoginLimiter(20), deps(new Jar()))).toBe('/login/link?e=expired');
    const forged = mintLoginToken('987654321:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0', OWNER_TG, Math.floor(Date.now() / 1000));
    expect(await linkLoginRedirect(forged, 'z', new LoginLimiter(20), deps(new Jar()))).toBe('/login/link?e=invalid');
    expect(await linkLoginRedirect('garbage', 'z', new LoginLimiter(20), deps(new Jar()))).toBe('/login/link?e=invalid');
    const unlinked = mintLoginToken(BOT_TOKEN, STRANGER_TG, Math.floor(Date.now() / 1000));
    expect(await linkLoginRedirect(unlinked, 'z', new LoginLimiter(20), deps(new Jar()))).toBe('/login/link?e=not_allowed');
  });
});

describe('sameOrigin', () => {
  it('accepts only the host the request came to', () => {
    expect(sameOrigin('https://mpdash.example.com', 'mpdash.example.com', 'web:3000')).toBe(true);
    expect(sameOrigin('https://evil.example', 'mpdash.example.com', null)).toBe(false);
    expect(sameOrigin(null, 'mpdash.example.com', null)).toBe(false);
    expect(sameOrigin('null', 'mpdash.example.com', null)).toBe(false);
  });
});
