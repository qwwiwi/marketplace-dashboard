// Device login (RFC 8628, migration 0025, docs/api/cli-login.md) end to end on the real database
// and roles: the HTTP handlers of /oauth/device/code, /oauth/token, /oauth/revoke as the web
// backend (mpdash_app) runs them, the code typed on /device and the decision, the journal.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import {
  cancelApprovedDevice,
  connect,
  decideDevice,
  DEVICE_GRANT,
  listApiEvents,
  listApiKeys,
  listApprovedDevices,
  listConnections,
  lookupUserCode,
  revokeApiKey,
  revokeConnection,
  type Sql,
  verifyAccessToken,
} from '@mpdash/queries';

import { deviceCodeEndpoint, type DeviceFlowDeps, Gate, MAX_REVOKES_EXACT, newDeviceLimiters, revokeEndpoint, tokenEndpoint } from '../src/lib/device-flow.ts';
import { LoginLimiter } from '../src/lib/login-limit.ts';
import { closeDb, OWNER, OWNER_ID, SELLER, SELLER_ID, seed, type TestDb, testDb } from './helpers.ts';

let db: TestDb;
let deps: DeviceFlowDeps;
let ipSeq = 0;
/** A new client address per test: the per-address start limit does not leak between tests. */
const nextIp = (): string => `198.51.100.${(ipSeq += 1)}`;
/** A new client network per call (another /24): the per-network start limit does not apply. */
let netSeq = 0;
const nextNet = (): string => `10.${Math.floor((netSeq += 1) / 250)}.${netSeq % 250}.1`;
const STRANGER_ID = '33333333-3333-4333-8333-333333333333';
const ID: Record<string, string> = { [OWNER]: OWNER_ID, [SELLER]: SELLER_ID };
const idOf = (actor: string): string => ID[actor] ?? STRANGER_ID;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
});
beforeEach(async (ctx) => {
  if (db.skip) ctx.skip();
  await db.admin`truncate app.device_auth, app.device_attempt, app.api_event, app.api_key restart identity`;
  deps = { db: db.app, publicUrl: 'https://cabinet.test.invalid', mcpUrl: 'https://mcp.test.invalid/mcp', edgeSecret: undefined, limiters: newDeviceLimiters() };
});
afterAll(async () => {
  if (db) await closeDb(db);
});

function post(path: string, params: Record<string, string>, ip: string, type: 'form' | 'json' = 'form'): Request {
  const body = type === 'form' ? new URLSearchParams(params).toString() : JSON.stringify(params);
  return new Request(`https://cabinet.test.invalid${path}`, {
    method: 'POST',
    headers: { 'content-type': type === 'form' ? 'application/x-www-form-urlencoded' : 'application/json', 'x-forwarded-for': ip },
    body,
  });
}

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

interface Started {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

async function start(ip: string, name = 'mpdash CLI – test-mac'): Promise<Started> {
  const res = await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli', scope: 'read', client_name: name }, ip), deps);
  expect(res.status).toBe(200);
  return (await res.json()) as Started;
}

async function poll(deviceCode: string, ip: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli', device_code: deviceCode }, ip), deps);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return { status: res.status, body: await body(res) };
}

/** The interval passed: the next poll is not a slow_down. */
async function waitInterval(deviceCode: string): Promise<void> {
  const h = createHash('sha256').update(deviceCode).digest();
  await db.admin`update app.device_auth set last_poll_at = now() - interval '61 seconds' where device_code_hash = ${h}`;
}

async function approveAs(actor: string, userCode: string, ip: string, approve = true, ack = true): Promise<string> {
  const l = await lookupUserCode(db.app, { userCode, actor, actorId: idOf(actor), ip });
  if (!l.ok) throw new Error(`lookup: ${l.error}`);
  return decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor, actorId: idOf(actor), approve, ip, ack });
}

/** The promise, or a rejection after `ms`: a call that waits for a lock fails the test instead of hanging. */
async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function kinds(): Promise<string[]> {
  const rows = await db.admin<{ kind: string }[]>`select kind from app.api_event order by id`;
  return rows.map((r) => r.kind);
}

describe('device login', () => {
  it('POST /oauth/device/code: 6-digit code, links, 10 minutes, interval 5; the device code is stored only as sha256', async () => {
    const s = await start(nextIp());
    expect(s.user_code).toMatch(/^[0-9]{6}$/);
    expect(s.device_code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.verification_uri).toBe('https://cabinet.test.invalid/device');
    expect(s.verification_uri_complete).toBe(`https://cabinet.test.invalid/device?code=${s.user_code}`);
    expect(s.expires_in).toBe(600);
    expect(s.interval).toBe(5);
    const rows = await db.admin<{ device_code_hash: Buffer; ttl: number; client_name: string }[]>`
      select device_code_hash, extract(epoch from expires_at - created_at)::int as ttl, client_name from app.device_auth`;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.device_code_hash.equals(createHash('sha256').update(s.device_code).digest())).toBe(true);
    expect(rows[0]?.ttl).toBe(600);
    expect(rows[0]?.client_name).toBe('mpdash CLI – test-mac');
    const dump = JSON.stringify(await db.admin`select * from app.device_auth`);
    expect(dump).not.toContain(s.device_code);
  });

  it('pending -> approve on /device -> token once; the key is a read-only device key of the approver', async () => {
    const ip = nextIp();
    const s = await start(ip);
    const p1 = await poll(s.device_code, ip);
    expect(p1).toMatchObject({ status: 400, body: { error: 'authorization_pending' } });
    await waitInterval(s.device_code);
    expect(await approveAs(OWNER, `${s.user_code.slice(0, 3)} ${s.user_code.slice(3)}`, '203.0.113.50')).toBe('approved');
    await waitInterval(s.device_code);
    const ok = await poll(s.device_code, ip);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ token_type: 'Bearer', scope: 'read', mcp_url: 'https://mcp.test.invalid/mcp' });
    const token = String(ok.body.access_token);
    expect(token).toMatch(/^mpd_[0-9A-Za-z]{43}$/);
    expect(Number(ok.body.expires_in)).toBeGreaterThan(89 * 86400);
    expect(ok.body).not.toHaveProperty('refresh_token');
    // Single issue: the device code is spent.
    await waitInterval(s.device_code);
    expect(await poll(s.device_code, ip)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    const v = await verifyAccessToken(db.read, token);
    expect(v).toMatchObject({ valid: true, kind: 'device', scope: 'read', email: OWNER, name: 'mpdash CLI – test-mac' });
    const conns = await listConnections(db.app);
    expect(conns.map((c) => c.name)).toEqual(['mpdash CLI – test-mac']);
    expect(await kinds()).toEqual(['device.start', 'device.approved', 'token.issued']);
    const { events } = await listApiEvents(db.app, {});
    expect(events[0]).toMatchObject({ kind: 'token.issued', surface: 'oauth', keyId: v?.keyId, actor: OWNER });
    expect(events[1]).toMatchObject({ kind: 'device.approved', actor: OWNER, ip: '203.0.113.50' });
    // The journal never holds the token or the device code.
    const dump = JSON.stringify(await db.admin`select * from app.api_event`);
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(s.device_code);
  });

  it('JSON bodies work like form bodies', async () => {
    const ip = nextIp();
    const res = await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, ip, 'json'), deps);
    expect(res.status).toBe(200);
    const s = (await res.json()) as Started;
    const t = await tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli', device_code: s.device_code }, ip, 'json'), deps);
    expect((await body(t)).error).toBe('authorization_pending');
  });

  it('polling faster than the interval: slow_down, interval grows by 5 s', async () => {
    const ip = nextIp();
    const s = await start(ip);
    expect((await poll(s.device_code, ip)).body.error).toBe('authorization_pending');
    const fast = await poll(s.device_code, ip);
    expect(fast).toMatchObject({ status: 400, body: { error: 'slow_down', interval: 10 } });
    const faster = await poll(s.device_code, ip);
    expect(faster.body).toMatchObject({ error: 'slow_down', interval: 15 });
  });

  it('deny: access_denied, no key', async () => {
    const ip = nextIp();
    const s = await start(ip);
    expect(await approveAs(SELLER, s.user_code, ip, false)).toBe('denied');
    expect(await poll(s.device_code, ip)).toMatchObject({ status: 400, body: { error: 'access_denied' } });
    expect(await listConnections(db.app)).toHaveLength(0);
    expect(await kinds()).toEqual(['device.start', 'device.denied']);
  });

  it('expiry: expired_token for the device, the code is unknown on /device', async () => {
    const ip = nextIp();
    const s = await start(ip);
    await db.admin`update app.device_auth set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'`;
    expect(await poll(s.device_code, ip)).toMatchObject({ status: 400, body: { error: 'expired_token' } });
    const l = await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip });
    expect(l).toEqual({ ok: false, error: 'not_found' });
  });

  // The lookup checks the time itself: nothing polled, so the row is still «pending».
  it('an expired code that nobody polled is unknown on /device', async () => {
    const ip = nextIp();
    const s = await start(ip);
    await db.admin`update app.device_auth set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 second'`;
    expect(await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip })).toEqual({ ok: false, error: 'not_found' });
    expect([...(await db.admin`select status from app.device_auth`)]).toEqual([{ status: 'pending' }]);
  });

  it('a code that expires between the lookup and «Разрешить» is not approved', async () => {
    const ip = nextIp();
    const s = await start(ip);
    const l = await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip });
    if (!l.ok) throw new Error(`lookup: ${l.error}`);
    await db.admin`update app.device_auth set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 second'`;
    expect(await decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: OWNER, actorId: OWNER_ID, approve: true, ip, ack: true })).toBe('expired');
    expect((await poll(s.device_code, ip)).body.error).toBe('expired_token');
    expect(await listConnections(db.app)).toHaveLength(0);
    expect(await kinds()).not.toContain('device.approved');
  });

  it('a device name that is a key never reaches the journal, the approval page or the key list', async () => {
    const ip = nextIp();
    const secret = `mpd_${'a1B2c3D4e5F'.repeat(4).slice(0, 43)}`;
    const s = await start(ip, `laptop ${secret}`);
    const l = await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip });
    if (!l.ok) throw new Error(`lookup: ${l.error}`);
    expect(l.device.clientName).toBe('mpdash CLI');
    expect(await decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: OWNER, actorId: OWNER_ID, approve: true, ip, ack: true })).toBe('approved');
    expect((await listApprovedDevices(db.app)).map((d) => d.clientName)).toEqual(['mpdash CLI']);
    await waitInterval(s.device_code);
    expect((await poll(s.device_code, ip)).status).toBe(200);
    expect((await listConnections(db.app)).map((c) => c.name)).toEqual(['mpdash CLI']);
    expect(await kinds()).toEqual(['device.start', 'device.approved', 'token.issued']);
    const dump = JSON.stringify([await db.admin`select * from app.device_auth`, await db.admin`select * from app.api_event`, await db.admin`select * from app.api_key`]);
    expect(dump).not.toContain(secret.slice(4, 20));
  });

  it('approved just before expiry: collected within 60 s of grace, not later', async () => {
    const ip = nextIp();
    const s = await start(ip);
    expect(await approveAs(OWNER, s.user_code, ip)).toBe('approved');
    await db.admin`update app.device_auth set created_at = now() - interval '10 minutes 30 seconds', expires_at = now() - interval '30 seconds'`;
    expect((await poll(s.device_code, ip)).status).toBe(200);
    const late = await start(ip);
    expect(await approveAs(OWNER, late.user_code, ip)).toBe('approved');
    await db.admin`update app.device_auth set created_at = now() - interval '12 minutes', expires_at = now() - interval '2 minutes' where status = 'approved'`;
    expect((await poll(late.device_code, ip)).body.error).toBe('expired_token');
    expect(await listConnections(db.app)).toHaveLength(1);
  });

  it('approving always needs the «я запустил этот вход сам» box – also from the same address and the same /64', async () => {
    const ip = nextIp();
    const s = await start(ip);
    const l = await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip: '2001:db8:1:2::5' });
    if (!l.ok) throw new Error('lookup');
    // The decision screen gets the code back to compare with the terminal.
    expect(l.device.userCode).toBe(s.user_code);
    const base = { id: l.device.id, nonce: l.nonce, actor: OWNER, actorId: OWNER_ID, ip: '2001:db8:1:2::5' };
    expect(await decideDevice(db.app, { ...base, approve: true })).toBe('ack_required');
    expect(await decideDevice(db.app, { ...base, approve: true, ack: true })).toBe('approved');
    // Same /64 as the device, even the same address: still no approval without the box.
    const v6 = await start('2001:db8:9:9::1');
    await expect(approveAs(OWNER, v6.user_code, '2001:db8:9:9::abcd', true, false)).resolves.toBe('ack_required');
    const same = await start('203.0.113.201');
    await expect(approveAs(OWNER, same.user_code, '203.0.113.201', true, false)).resolves.toBe('ack_required');
    // Denying never needs it.
    const other = await start(nextIp());
    expect(await approveAs(OWNER, other.user_code, '203.0.113.200', false, false)).toBe('denied');
  });

  it('the key belongs to the approver\'s GoTrue id – re-binding the e-mail never moves it', async () => {
    const ip = nextIp();
    const s = await start(ip);
    // A session whose sub is not the one bound to the e-mail sees nothing.
    expect(await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: STRANGER_ID, ip })).toEqual({ ok: false, error: 'forbidden' });
    expect(await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: 'not-a-uuid', ip })).toEqual({ ok: false, error: 'forbidden' });
    const l = await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip });
    if (!l.ok) throw new Error('lookup');
    // The decision checks the id again.
    expect(await decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: OWNER, actorId: STRANGER_ID, approve: true, ip, ack: true })).toBe('forbidden');
    expect(await decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: OWNER, actorId: OWNER_ID, approve: true, ip, ack: true })).toBe('approved');
    await waitInterval(s.device_code);
    const token = String((await poll(s.device_code, ip)).body.access_token);
    const owner = await db.admin<{ owner_user_id: string; created_by: string }[]>`select owner_user_id, created_by from app.api_key where kind = 'device'`;
    expect(owner).toEqual([{ owner_user_id: OWNER_ID, created_by: OWNER }]);
    expect(await verifyAccessToken(db.read, token)).toMatchObject({ valid: true, userId: OWNER_ID, ownerUserId: OWNER_ID, email: OWNER });
    try {
      // The operator binds the e-mail to another GoTrue account: the key has no holder any more.
      await db.admin`update app.allowed_user set auth_user_id = ${STRANGER_ID}::uuid where email = ${OWNER}`;
      expect(await verifyAccessToken(db.read, token)).toMatchObject({ valid: false, userId: null });
      // The old id under another e-mail inherits nothing either.
      await db.admin`insert into app.allowed_user (email, role, auth_user_id) values ('moved@test.invalid', 'owner', ${OWNER_ID}::uuid)`;
      expect((await verifyAccessToken(db.read, token))?.valid).toBe(false);
    } finally {
      await db.admin`delete from app.allowed_user where email = 'moved@test.invalid'`;
      await db.admin`update app.allowed_user set auth_user_id = ${OWNER_ID}::uuid where email = ${OWNER}`;
    }
    expect((await verifyAccessToken(db.read, token))?.valid).toBe(true);
    // An allowed user not yet bound to a GoTrue id cannot approve devices.
    await db.admin`insert into app.allowed_user (email, role) values ('unbound@test.invalid', 'seller')`;
    try {
      const u = await start(nextIp());
      expect(await lookupUserCode(db.app, { userCode: u.user_code, actor: 'unbound@test.invalid', actorId: STRANGER_ID, ip })).toEqual({ ok: false, error: 'unbound' });
    } finally {
      await db.admin`delete from app.allowed_user where email = 'unbound@test.invalid'`;
    }
    // A database writer cannot store a device key without an owner id.
    await expect(
      db.admin`insert into app.api_key (name, prefix, key_hash, created_by, expires_at, kind) values ('x', 'mpd_x', ${createHash('sha256').update('k').digest()}, ${OWNER}, now() + interval '1 day', 'device')`,
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('a login approved under one id is not issued once the e-mail is bound to another', async () => {
    const ip = nextIp();
    const s = await start(ip);
    expect(await approveAs(OWNER, s.user_code, ip)).toBe('approved');
    try {
      await db.admin`update app.allowed_user set auth_user_id = ${STRANGER_ID}::uuid where email = ${OWNER}`;
      expect((await poll(s.device_code, ip)).body.error).toBe('access_denied');
    } finally {
      await db.admin`update app.allowed_user set auth_user_id = ${OWNER_ID}::uuid where email = ${OWNER}`;
    }
    expect(await listConnections(db.app)).toHaveLength(0);
  });

  it('brute force: 5 wrong codes lock the user for 10 minutes, the right code included', async () => {
    const ip = nextIp();
    const s = await start(ip);
    const wrong = s.user_code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 4; i += 1) {
      expect(await lookupUserCode(db.app, { userCode: wrong, actor: OWNER, actorId: OWNER_ID, ip: '203.0.113.9' })).toEqual({ ok: false, error: 'not_found' });
    }
    expect(await lookupUserCode(db.app, { userCode: 'abc', actor: OWNER, actorId: OWNER_ID, ip: '203.0.113.9' })).toEqual({ ok: false, error: 'locked' });
    expect(await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip: '203.0.113.9' })).toEqual({ ok: false, error: 'locked' });
    // Another user is not locked by the first one's mistakes.
    expect((await lookupUserCode(db.app, { userCode: s.user_code, actor: SELLER, actorId: SELLER_ID, ip: '203.0.113.10' })).ok).toBe(true);
    const k = await kinds();
    expect(k.filter((x) => x === 'device.code_wrong')).toHaveLength(5);
    expect(k.filter((x) => x === 'device.locked')).toHaveLength(1);
    // The lock ends with the window.
    await db.admin`update app.device_attempt set at = now() - interval '11 minutes'`;
    expect((await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip: '203.0.113.9' })).ok).toBe(true);
  });

  it('brute force: 20 wrong codes from one address lock the address for everyone', async () => {
    const ip = nextIp();
    const s = await start(ip);
    await db.admin`insert into app.device_attempt (actor, ip, at) select 'someone@test.invalid', '203.0.113.77', now() from generate_series(1, 20)`;
    expect(await lookupUserCode(db.app, { userCode: s.user_code, actor: SELLER, actorId: SELLER_ID, ip: '203.0.113.77' })).toEqual({ ok: false, error: 'locked' });
    expect((await lookupUserCode(db.app, { userCode: s.user_code, actor: SELLER, actorId: SELLER_ID, ip: '203.0.113.78' })).ok).toBe(true);
  });

  it('the decision needs the nonce of the same user\'s lookup (CSRF), once', async () => {
    const ip = nextIp();
    const s = await start(ip);
    const l = await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip });
    if (!l.ok) throw new Error('lookup');
    const forged = `${l.nonce.slice(0, -1)}${l.nonce.endsWith('A') ? 'B' : 'A'}`;
    expect(await decideDevice(db.app, { id: l.device.id, nonce: forged, actor: OWNER, actorId: OWNER_ID, approve: true, ip })).toBe('invalid');
    expect(await decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: SELLER, actorId: SELLER_ID, approve: true, ip })).toBe('invalid');
    expect(await decideDevice(db.app, { id: l.device.id, nonce: 'short', actor: OWNER, actorId: OWNER_ID, approve: true, ip })).toBe('invalid');
    expect(await decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: 'stranger@test.invalid', actorId: STRANGER_ID, approve: true, ip })).toBe('forbidden');
    expect(await decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: OWNER, actorId: OWNER_ID, approve: true, ip, ack: true })).toBe('approved');
    expect(await decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: OWNER, actorId: OWNER_ID, approve: false, ip })).toBe('invalid');
  });

  it('only an allowed user may look up a code', async () => {
    const ip = nextIp();
    const s = await start(ip);
    expect(await lookupUserCode(db.app, { userCode: s.user_code, actor: 'stranger@test.invalid', actorId: STRANGER_ID, ip })).toEqual({ ok: false, error: 'forbidden' });
  });

  it('starts: 2 pending per address (IPv6 by /64) – then 503 busy; 5 in 10 minutes – then 429 slow_down', async () => {
    const refused = async (ip: string, status: number, error: string): Promise<void> => {
      const r = await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, ip), deps);
      expect(r.status).toBe(status);
      expect((await body(r)).error).toBe(error);
      if (status === 503) expect(r.headers.get('retry-after')).toBe('60');
    };
    const ip = nextIp();
    const first = await start(ip);
    await start(ip);
    await refused(ip, 503, 'temporarily_unavailable');
    // A pending login that ends frees its slot; the 10-minute count stays.
    await approveAs(OWNER, first.user_code, ip, false);
    for (let i = 0; i < 2; i += 1) {
      const s = await start(ip);
      await approveAs(OWNER, s.user_code, ip, false);
    }
    await start(ip);
    await refused(ip, 429, 'slow_down');
    // Another address of the same IPv6 /64 is the same client.
    await start('2001:db8:aa:bb::1');
    await start('2001:db8:aa:bb::2');
    await refused('2001:db8:aa:bb:ffff::3', 503, 'temporarily_unavailable');
  });

  it('per wider network – 6 pending per IPv6 /48 or IPv4 /24, whatever the /64 or the address – then 503 busy', async () => {
    const busy = async (ip: string): Promise<void> => {
      const r = await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, ip), deps);
      expect(r.status).toBe(503);
    };
    for (let i = 1; i <= 3; i += 1) {
      await start(`2001:db8:77:${i}::1`);
      await start(`2001:db8:77:${i}::2`);
    }
    await busy('2001:db8:77:ffff::1');
    expect((await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, '2001:db8:78:1::1'), deps)).status).toBe(200);
    for (let i = 1; i <= 6; i += 1) await start(`192.0.2.${i}`);
    await busy('192.0.2.200');
  });

  it('50 pending overall, nothing is evicted – the 51st start gets 503; every accepted login lives its full TTL', async () => {
    const all: Started[] = [];
    for (let i = 0; i < 50; i += 1) all.push(await start(nextNet()));
    const pending = async (): Promise<number> => (await db.admin<{ n: number }[]>`select count(*)::int as n from app.device_auth where status = 'pending'`)[0]?.n ?? 0;
    expect(await pending()).toBe(50);
    // Full: honest 503 for the newcomer, nobody's code is cut short – also not the oldest one
    // that nobody has opened on /device yet.
    for (let i = 0; i < 3; i += 1) {
      const r = await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, nextNet()), deps);
      expect(r.status).toBe(503);
      expect((await body(r)).error).toBe('temporarily_unavailable');
      expect(r.headers.get('retry-after')).toBe('60');
    }
    expect(await pending()).toBe(50);
    const oldest = all[0];
    if (!oldest) throw new Error('no start');
    expect((await poll(oldest.device_code, nextIp())).body.error).toBe('authorization_pending');
    expect(await approveAs(OWNER, oldest.user_code, nextIp())).toBe('approved');
    // A slot frees only when a login ends (approved, denied) or its time is up.
    expect(await pending()).toBe(49);
    await start(nextNet());
    expect((await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, nextNet()), deps)).status).toBe(503);
    await db.admin`update app.device_auth set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'
                   where user_code = ${all[1]?.user_code ?? ''} and status = 'pending'`;
    await start(nextNet());
  });

  it('a start the database refuses with 503 gives its in-memory slots back – retrying every minute never ends in 429', async () => {
    const tight = { ...deps, limiters: { ...newDeviceLimiters(), starts: new LoginLimiter(3) } };
    const ip = nextIp();
    for (let i = 0; i < 2; i += 1) expect((await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, ip), tight)).status).toBe(200);
    // The 2 pending of the address: the queue is full. Five retries – each one 503, never 429.
    for (let i = 0; i < 5; i += 1) {
      const r = await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, ip), tight);
      expect(r.status).toBe(503);
    }
  });

  it('a start waits for the start lock at most 1 s – then 503, the pool connection is free again', async () => {
    await db.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended('app.device_start', 0))`;
      const t0 = Date.now();
      const r = await within(5000, deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, nextIp()), deps));
      expect(r.status).toBe(503);
      expect((await body(r)).error).toBe('temporarily_unavailable');
      expect(Date.now() - t0).toBeLessThan(3000);
    });
    expect(await db.admin`select count(*)::int as n from app.device_auth`).toEqual([{ n: 0 }]);
    // The lock is free: the next start goes through.
    await start(nextIp());
  });

  it('a poll, a lookup and a decision wait for a locked row or lock at most 1 s – then busy, nothing changed', async () => {
    const ip = nextIp();
    const s = await start(ip);
    const h = createHash('sha256').update(s.device_code).digest();
    await db.admin.begin(async (tx) => {
      await tx`select id from app.device_auth where device_code_hash = ${h} for update`;
      const t0 = Date.now();
      const r = await within(5000, tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli', device_code: s.device_code }, ip), deps));
      expect(r.status).toBe(503);
      expect((await body(r)).error).toBe('temporarily_unavailable');
      expect(Date.now() - t0).toBeLessThan(3000);
    });
    // The busy poll was no invalid grant: the quota of the address is untouched.
    expect((await poll(s.device_code, ip)).body.error).toBe('authorization_pending');
    await db.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${'app.device_attempt:actor:' + OWNER}, 0))`;
      const l = await within(5000, lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip }));
      expect(l).toEqual({ ok: false, error: 'busy' });
    });
    const l = await lookupUserCode(db.app, { userCode: s.user_code, actor: OWNER, actorId: OWNER_ID, ip });
    if (!l.ok) throw new Error(`lookup: ${l.error}`);
    await db.admin.begin(async (tx) => {
      await tx`select id from app.device_auth where id = ${l.device.id}::uuid for update`;
      const d = await within(5000, decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: OWNER, actorId: OWNER_ID, approve: true, ip, ack: true }));
      expect(d).toBe('busy');
    });
    // The nonce stays after a busy decision: pressing again works.
    expect(await decideDevice(db.app, { id: l.device.id, nonce: l.nonce, actor: OWNER, actorId: OWNER_ID, approve: true, ip, ack: true })).toBe('approved');
  });

  it('past the in-memory gate of the OAuth endpoints – 503 at once, before the body and the database', async () => {
    const gate = new Gate(1);
    expect(gate.enter()).toBe(true);
    const full = { ...deps, limiters: { ...newDeviceLimiters(), db: gate } };
    const r = await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, nextIp()), full);
    expect(r.status).toBe(503);
    expect((await tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli', device_code: 'A'.repeat(43) }, nextIp()), full)).status).toBe(503);
    expect((await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'q'.repeat(43) }, nextIp()), full)).status).toBe(503);
    expect(await db.admin`select count(*)::int as n from app.device_auth`).toEqual([{ n: 0 }]);
    gate.leave();
    expect(gate.inFlight).toBe(0);
    expect((await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, nextIp()), full)).status).toBe(200);
    expect(gate.inFlight).toBe(0);
  });

  it('the OAuth routes use the device login\'s own pool, never the cabinet\'s', () => {
    for (const route of ['device/code', 'token', 'revoke']) {
      const src = readFileSync(new URL(`../src/app/oauth/${route}/route.ts`, import.meta.url), 'utf8');
      expect(src).toContain('db: deviceDb()');
      expect(src).not.toMatch(/\bdb\(\)/);
    }
    const lib = readFileSync(new URL('../src/lib/db.ts', import.meta.url), 'utf8');
    expect(lib).toMatch(/export const DEVICE_DB_POOL = 2;/);
    expect(lib).toMatch(/max: DEVICE_DB_POOL/);
  });

  it('an approved login whose key is not collected yet is listed; «Отменить» – the device gets access_denied and no key', async () => {
    const ip = nextIp();
    const s = await start(ip, 'mpdash CLI – wrong-mac');
    expect(await approveAs(OWNER, s.user_code, ip)).toBe('approved');
    const list = await listApprovedDevices(db.app);
    expect(list).toHaveLength(1);
    const a = list[0];
    if (!a) throw new Error('not listed');
    expect(a).toMatchObject({ clientName: 'mpdash CLI – wrong-mac', decidedBy: OWNER, requestIp: ip });
    // Only an allowed user bound to the GoTrue id; any of the two may cancel (like «Отключить»).
    expect(await cancelApprovedDevice(db.app, { id: a.id, actor: OWNER, actorId: SELLER_ID, ip })).toBe('forbidden');
    expect(await cancelApprovedDevice(db.app, { id: a.id, actor: SELLER, actorId: SELLER_ID, ip })).toBe('cancelled');
    expect(await cancelApprovedDevice(db.app, { id: a.id, actor: SELLER, actorId: SELLER_ID, ip })).toBe('gone');
    expect((await poll(s.device_code, ip)).body.error).toBe('access_denied');
    expect(await listApiKeys(db.app)).toHaveLength(0);
    expect(await listApprovedDevices(db.app)).toEqual([]);
    const denied = (await listApiEvents(db.app, {})).events.find((e) => e.kind === 'device.denied');
    expect(denied).toMatchObject({ surface: 'web', actor: SELLER, endpoint: '/connections', detail: 'cancelled' });
    // Collected already: nothing to cancel, the key is switched off with «Отключить».
    const ip2 = nextIp();
    const s2 = await start(ip2);
    expect(await approveAs(OWNER, s2.user_code, ip2)).toBe('approved');
    expect((await poll(s2.device_code, ip2)).status).toBe(200);
    expect(await listApprovedDevices(db.app)).toEqual([]);
    const rows = await db.admin<{ id: string }[]>`select id from app.device_auth where status = 'issued'`;
    expect(await cancelApprovedDevice(db.app, { id: rows[0]?.id ?? '', actor: OWNER, actorId: OWNER_ID, ip: ip2 })).toBe('gone');
    expect(await cancelApprovedDevice(db.app, { id: 'not-a-uuid', actor: OWNER, actorId: OWNER_ID, ip: ip2 })).toBe('gone');
  });

  it('parallel starts and parallel wrong codes cannot exceed the limits (advisory locks)', async () => {
    // A pool of its own with 4 connections (the shared mpdash_app pool has 2): calls really overlap.
    const pg = inject('pg');
    const wide = connect({ host: pg.host, port: pg.port, database: 'postgres', user: 'mpdash_app', password: pg.appPassword, max: 4 });
    try {
      await burst(wide);
    } finally {
      await wide.end();
    }
  });

  async function burst(wide: Sql): Promise<void> {
    const ip = '203.0.113.150';
    const res = await Promise.all(
      Array.from({ length: 12 }, () => deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, ip), { ...deps, db: wide, limiters: newDeviceLimiters() })),
    );
    expect(res.filter((r) => r.status === 200)).toHaveLength(2);
    const rows = await db.admin<{ n: number }[]>`select count(*)::int as n from app.device_auth where request_bucket = ${ip}`;
    expect(rows[0]?.n).toBe(2);
    const wrong = await Promise.all(
      Array.from({ length: 12 }, () => lookupUserCode(wide, { userCode: 'x', actor: SELLER, actorId: SELLER_ID, ip: '203.0.113.151' })),
    );
    expect(wrong.filter((r) => !r.ok && r.error === 'not_found')).toHaveLength(4);
    const tries = await db.admin<{ n: number }[]>`select count(*)::int as n from app.device_attempt where actor = ${SELLER}`;
    expect(tries[0]?.n).toBe(5);
    // In-memory grant limit: parallel guesses cannot pass it together (slot before the await).
    const tight = { ...deps, db: wide, limiters: { ...newDeviceLimiters(), grants: new LoginLimiter(3) } };
    const guesses = await Promise.all(
      Array.from({ length: 10 }, (_, i) => tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli', device_code: `${String(i).padStart(2, '0')}${'G'.repeat(41)}` }, '203.0.113.152'), tight)),
    );
    expect(guesses.filter((r) => r.status === 400)).toHaveLength(3);
    expect(guesses.filter((r) => r.status === 429)).toHaveLength(7);
  }

  it('the OAuth endpoints check the edge secret before the body and the database; starts are limited in memory first', async () => {
    const edged = { ...deps, edgeSecret: 'E'.repeat(40) };
    const plain = post('/oauth/device/code', { client_id: 'mpdash-cli' }, nextIp());
    const r = await deviceCodeEndpoint(plain, edged);
    expect(r.status).toBe(404);
    expect(plain.bodyUsed).toBe(false);
    expect((await tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli', device_code: 'A'.repeat(43) }, nextIp()), edged)).status).toBe(404);
    expect((await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'x'.repeat(43) }, nextIp()), edged)).status).toBe(404);
    expect(await db.admin`select count(*)::int as n from app.device_auth`).toEqual([{ n: 0 }]);
    const ok = post('/oauth/device/code', { client_id: 'mpdash-cli' }, nextIp());
    ok.headers.set('x-mpdash-edge', 'E'.repeat(40));
    expect((await deviceCodeEndpoint(ok, edged)).status).toBe(200);
    // In-memory start window per bucket: refused before the body is read or the database is asked.
    const tight = { ...deps, limiters: { ...newDeviceLimiters(), starts: new LoginLimiter(1) } };
    const ip = nextIp();
    expect((await deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli' }, ip), tight)).status).toBe(200);
    const second = post('/oauth/device/code', { client_id: 'mpdash-cli' }, ip);
    expect((await deviceCodeEndpoint(second, tight)).status).toBe(429);
    expect(second.bodyUsed).toBe(false);
    expect(await db.admin`select count(*)::int as n from app.device_auth where request_ip = ${ip}`).toEqual([{ n: 1 }]);
  });

  it('bad requests: unknown client, other scope, other grant, repeated parameter, unknown device code', async () => {
    const ip = nextIp();
    const bad = async (r: Promise<Response>) => {
      const res = await r;
      return { status: res.status, error: (await body(res)).error };
    };
    expect(await bad(deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'evil' }, ip), deps))).toEqual({ status: 400, error: 'invalid_client' });
    expect(await bad(deviceCodeEndpoint(post('/oauth/device/code', { client_id: 'mpdash-cli', scope: 'write' }, ip), deps))).toEqual({ status: 400, error: 'invalid_scope' });
    const twice = new Request('https://cabinet.test.invalid/oauth/device/code', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
      body: 'client_id=mpdash-cli&client_id=mpdash-cli',
    });
    expect(await bad(deviceCodeEndpoint(twice, deps))).toEqual({ status: 400, error: 'invalid_request' });
    expect(await bad(tokenEndpoint(post('/oauth/token', { grant_type: 'password', client_id: 'mpdash-cli', device_code: 'x' }, ip), deps))).toEqual({ status: 400, error: 'unsupported_grant_type' });
    expect(await bad(tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli', device_code: 'A'.repeat(43) }, ip), deps))).toEqual({ status: 400, error: 'invalid_grant' });
    expect(await bad(tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli' }, ip), deps))).toEqual({ status: 400, error: 'invalid_request' });
  });

  it('a body over 4 KB is refused also without Content-Length (chunked), and «Отключить» never touches manual keys', async () => {
    const big = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 10; i += 1) c.enqueue(new TextEncoder().encode(`client_name=${'x'.repeat(1000)}&`));
        c.close();
      },
    });
    const req = new Request('https://cabinet.test.invalid/oauth/device/code', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': nextIp() },
      body: big,
      duplex: 'half',
    } as RequestInit);
    const res = await deviceCodeEndpoint(req, deps);
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe('invalid_request');
    const manual = await db.app<{ id: string }[]>`insert into app.api_key (name, prefix, key_hash, created_by, expires_at)
      values ('manual', 'mpd_test', ${createHash('sha256').update('manual-key').digest()}, ${OWNER}, now() + interval '1 day') returning id`;
    expect(await revokeConnection(db.app, manual[0]?.id ?? '', OWNER)).toBe(false);
  });

  it('guessing device codes: 30 invalid grants from an address bucket (IPv6 /64), then 429; /oauth/revoke keeps its own quota', async () => {
    for (let i = 0; i < 30; i += 1) {
      // every guess from another address of the same /64.
      expect((await poll(`${String(i).padStart(2, '0')}${'B'.repeat(41)}`, `2001:db8:5:5::${(i + 1).toString(16)}`)).body.error).toBe('invalid_grant');
    }
    const res = await tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli', device_code: 'C'.repeat(43) }, '2001:db8:5:5::ffff'), deps);
    expect(res.status).toBe(429);
    // the same client can still revoke its own key.
    const rv = await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'y'.repeat(43) }, '2001:db8:5:5::ffff'), deps);
    expect(rv.status).toBe(200);
    // Failed revocations are limited per /64 on their own.
    for (let i = 0; i < 29; i += 1) await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'z'.repeat(43) }, `2001:db8:6:6::${i + 1}`), deps);
    expect((await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'z'.repeat(43) }, '2001:db8:6:6::aaaa'), deps)).status).toBe(200);
    // The /64 is used up: one exact address has MAX_REVOKES_EXACT more failed tries.
    for (let i = 0; i < MAX_REVOKES_EXACT; i += 1) {
      expect((await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'z'.repeat(43) }, '2001:db8:6:6::bbbb'), deps)).status).toBe(200);
    }
    expect((await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'z'.repeat(43) }, '2001:db8:6:6::bbbb'), deps)).status).toBe(429);
    expect((await tokenEndpoint(post('/oauth/token', { grant_type: DEVICE_GRANT, client_id: 'mpdash-cli', device_code: 'C'.repeat(43) }, '2001:db8:6:6::bbbb'), deps)).status).toBe(400);
  });

  it('neighbours of a /64 that used up the failed-revocation quota cannot stop a valid key from being revoked', async () => {
    const ip = nextIp();
    const s = await start(ip);
    await approveAs(OWNER, s.user_code, ip);
    const token = String((await poll(s.device_code, ip)).body.access_token);
    // 30 made-up tokens from all over the /64, then even the exact address of the holder used up.
    for (let i = 0; i < 30; i += 1) await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'n'.repeat(43) }, `2001:db8:44:44::${(i + 1).toString(16)}`), deps);
    for (let i = 0; i < MAX_REVOKES_EXACT; i += 1) await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'n'.repeat(43) }, '2001:db8:44:44::face'), deps);
    expect((await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'n'.repeat(43) }, '2001:db8:44:44::face'), deps)).status).toBe(429);
    // The holder on another address of the same /64: revoked, 200.
    const r = await revokeEndpoint(post('/oauth/revoke', { token }, '2001:db8:44:44::beef'), deps);
    expect(r.status).toBe(200);
    expect((await verifyAccessToken(db.read, token))?.valid).toBe(false);
    // A really revoked key gave its slot back: the same address still has all its tries.
    for (let i = 0; i < MAX_REVOKES_EXACT; i += 1) {
      expect((await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'n'.repeat(43) }, '2001:db8:44:44::beef'), deps)).status).toBe(200);
    }
    expect((await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'n'.repeat(43) }, '2001:db8:44:44::beef'), deps)).status).toBe(429);
  });

  it('revocation: POST /oauth/revoke by the holder and «Отключить» in the cabinet; both journaled', async () => {
    const issue = async (): Promise<string> => {
      const ip = nextIp();
      const s = await start(ip);
      await approveAs(OWNER, s.user_code, ip);
      await waitInterval(s.device_code);
      return String((await poll(s.device_code, ip)).body.access_token);
    };
    const a = await issue();
    const res = await revokeEndpoint(post('/oauth/revoke', { token: a }, '203.0.113.60'), deps);
    expect(res.status).toBe(200);
    expect((await verifyAccessToken(db.read, a))?.valid).toBe(false);
    // Unknown token: 200 as well (RFC 7009 2.2).
    expect((await revokeEndpoint(post('/oauth/revoke', { token: 'mpd_' + 'x'.repeat(43) }, '203.0.113.60'), deps)).status).toBe(200);
    const b = await issue();
    const bId = (await verifyAccessToken(db.read, b))?.keyId ?? '';
    // the «Ключи API» screen neither lists nor revokes device keys (unjournaled path);
    // the operator's key CLI still sees and revokes every key.
    expect((await listApiKeys(db.app, { manualOnly: true })).some((k) => k.id === bId)).toBe(false);
    expect((await listApiKeys(db.app)).some((k) => k.id === bId)).toBe(true);
    expect(await revokeApiKey(db.app, bId, { manualOnly: true })).toBe(false);
    expect((await verifyAccessToken(db.read, b))?.valid).toBe(true);
    expect(await revokeConnection(db.app, bId, OWNER)).toBe(true);
    expect(await revokeConnection(db.app, bId, OWNER)).toBe(false);
    expect((await verifyAccessToken(db.read, b))?.valid).toBe(false);
    const revoked = (await listApiEvents(db.app, {})).events.filter((e) => e.kind === 'token.revoked');
    expect(revoked.map((e) => [e.surface, e.actor])).toEqual([
      ['web', OWNER],
      ['oauth', null],
    ]);
  });

  it('journal: pages by id, filter by key, 90-day retention; REST/MCP roles write only request events', async () => {
    const keyId = '00000000-0000-4000-8000-0000000000aa';
    for (let i = 0; i < 5; i += 1) {
      await db.read.begin('read write', (tx) => tx`select app.log_api_event('request', 'rest', ${i % 2 === 0 ? keyId : null}::uuid, 'agent', '/api/v1/summary', 200, 12, '203.0.113.1', null, null)`);
    }
    const p1 = await listApiEvents(db.app, { limit: 2 });
    expect(p1.events).toHaveLength(2);
    expect(p1.next).not.toBeNull();
    const p2 = await listApiEvents(db.app, { limit: 2, before: p1.next });
    expect(Number(p2.events[0]?.id)).toBeLessThan(Number(p1.events[1]?.id));
    expect((await listApiEvents(db.app, { keyId })).events).toHaveLength(3);
    // Past id 9: numeric order, not text order ("10" < "9"); no latency stays null, not 0.
    for (let i = 0; i < 8; i += 1) {
      await db.app`select app.log_api_event('token.revoked', 'web', null, 'x', '/connections', null, null, null, 'owner@test.invalid', null)`;
    }
    const all = (await listApiEvents(db.app, { limit: 100 })).events;
    expect(all.map((e) => Number(e.id))).toEqual([...all.map((e) => Number(e.id))].sort((a, b) => b - a));
    expect(Number(all[0]?.id)).toBeGreaterThanOrEqual(13);
    expect(all[0]?.latencyMs).toBeNull();
    // retention by time, not by traffic – writing an event removes nothing; the
    // nightly job (mpdash_sync) does; no other service role may call it.
    await db.admin`insert into app.api_event (kind, surface, at) values ('request', 'rest', now() - interval '91 days')`;
    await db.read.begin('read write', (tx) => tx`select app.log_api_event('request', 'rest', null, null, '/api/v1/metrics', 200, 1, null, null, null)`);
    const old = async (): Promise<number | undefined> => (await db.admin<{ n: number }[]>`select count(*)::int as n from app.api_event where at < now() - interval '90 days'`)[0]?.n;
    expect(await old()).toBe(1);
    await expect(db.app`select app.purge_api_journal()`).rejects.toMatchObject({ code: '42501' });
    await expect(db.read.begin('read write', (tx) => tx`select app.purge_api_journal()`)).rejects.toMatchObject({ code: '42501' });
    await db.admin`set role mpdash_sync`;
    try {
      expect(await db.admin`select app.purge_api_journal() as n`).toEqual([{ n: 1 }]);
    } finally {
      await db.admin`reset role`;
    }
    expect(await old()).toBe(0);
    await expect(
      db.read.begin('read write', (tx) => tx`select app.log_api_event('token.issued', 'oauth', null, null, null, null, null, null, null, null)`),
    ).rejects.toMatchObject({ code: '42501' });
    // No direct access to the tables for any service role.
    await expect(db.app`insert into app.api_event (kind, surface) values ('request', 'web')`).rejects.toMatchObject({ code: '42501' });
    await expect(db.app`select * from app.device_auth`).rejects.toMatchObject({ code: '42501' });
    await expect(db.read`select * from app.api_event`).rejects.toMatchObject({ code: '42501' });
  });
});
