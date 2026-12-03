// REST API with a key of the device login (migration 0025, docs/api/cli-login.md): the key works
// like a manual one, GET /api/v1/whoami names it, every request with a known key – accepted or
// refused – goes to the journal app.api_event, a revoked key is refused at once.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { connect, DEVICE_GRANT, Journal, JOURNAL_POOL, revokeConnection } from '@mpdash/queries';

import { closeDb, get, issueDeviceKey, OWNER, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';
import { KEY_LIMIT_PER_MIN } from '../src/app.ts';

let db: TestDb;
let manual = '';

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  manual = (await seedKeys(db)).valid;
});
beforeEach(async (ctx) => {
  if (db.skip) ctx.skip();
  await db.admin`truncate app.api_event restart identity`;
});
afterAll(async () => {
  if (db) await closeDb(db);
});

interface EventRow {
  kind: string;
  surface: string;
  key_id: string | null;
  client_name: string | null;
  endpoint: string | null;
  status: number | null;
  latency_ms: number | null;
  ip: string | null;
}

/** Background writes: rows sorted by what they hold, not by the order of the requests. */
async function requests(): Promise<EventRow[]> {
  return db.admin<EventRow[]>`select kind, surface, key_id, client_name, endpoint, status, latency_ms, ip from app.api_event where kind = 'request' order by endpoint, status`;
}

describe('device keys on the REST API', () => {
  it('a device key reads data; whoami names the device; each request is journaled with route, status, latency and address', async () => {
    const journal = new Journal(db.read, () => {});
    const api = testApi(db, { journal });
    const { token, keyId } = await issueDeviceKey(db, 'Claude Code – MacBook');
    const r = await get(api, '/api/v1/summary?period=week&product_id=1', { key: token, ip: '203.0.113.20' });
    expect(r.status).toBe(200);
    const w = await get(api, '/api/v1/whoami', { key: token, ip: '203.0.113.20' });
    expect(w.status).toBe(200);
    expect(w.body).toMatchObject({
      data: { auth: 'key', token_id: keyId, name: 'Claude Code – MacBook', kind: 'device', scope: 'read', email: OWNER },
    });
    await journal.drain();
    const rows = await requests();
    expect(rows.map((x) => [x.surface, x.key_id, x.client_name, x.endpoint, x.status, x.ip])).toEqual([
      ['rest', keyId, 'Claude Code – MacBook', '/api/v1/summary', 200, '203.0.113.20'],
      ['rest', keyId, 'Claude Code – MacBook', '/api/v1/whoami', 200, '203.0.113.20'],
    ]);
    expect(rows.every((x) => typeof x.latency_ms === 'number' && x.latency_ms >= 0)).toBe(true);
    // Never the query string or the key.
    const dump = JSON.stringify(await db.admin`select * from app.api_event`);
    expect(dump).not.toContain('product_id');
    expect(dump).not.toContain(token);
  });

  it('a revoked device key is refused at once (401) and the refusal is journaled under its name', async () => {
    const journal = new Journal(db.read, () => {});
    const api = testApi(db, { journal });
    const { token, keyId } = await issueDeviceKey(db, 'agent to revoke');
    expect((await get(api, '/api/v1/metrics', { key: token })).status).toBe(200);
    expect(await revokeConnection(db.app, keyId, OWNER)).toBe(true);
    const r = await get(api, '/api/v1/metrics', { key: token });
    expect(r.status).toBe(401);
    expect((await get(api, '/api/v1/whoami', { key: token })).status).toBe(401);
    await journal.drain();
    const rows = await requests();
    expect(rows.map((x) => [x.key_id, x.endpoint, x.status])).toEqual([
      [keyId, '/api/v1/metrics', 200],
      [keyId, '/api/v1/metrics', 401],
      [keyId, '/api/v1/whoami', 401],
    ]);
  });

  it('a made-up key gets 401 and no journal row; a manual key is journaled too and whoami says manual', async () => {
    const journal = new Journal(db.read, () => {});
    const api = testApi(db, { journal });
    expect((await get(api, '/api/v1/metrics', { key: `mpd_${'Z'.repeat(43)}` })).status).toBe(401);
    expect((await get(api, '/api/v1/metrics', { key: 'garbage' })).status).toBe(401);
    const w = await get(api, '/api/v1/whoami', { key: manual });
    expect(w.body).toMatchObject({ data: { kind: 'manual', name: 'agent', scope: 'read' } });
    await journal.drain();
    const rows = await requests();
    expect(rows.map((x) => [x.client_name, x.endpoint, x.status])).toEqual([['agent', '/api/v1/whoami', 200]]);
  });

  it('a key over its quota gets 429 before any database work and leaves no journal row', async () => {
    const journal = new Journal(db.read, () => {});
    const api = testApi(db, { journal });
    const { token, keyId } = await issueDeviceKey(db, 'busy agent');
    for (let i = 0; i < KEY_LIMIT_PER_MIN; i += 1) expect((await get(api, '/api/v1/whoami', { key: token })).status).toBe(200);
    // Revoked in the database now: a lookup would answer 401. 429 proves none was made.
    expect(await revokeConnection(db.app, keyId, OWNER)).toBe(true);
    const r = await get(api, '/api/v1/whoami', { key: token });
    expect(r.status).toBe(429);
    expect(r.body).toMatchObject({ error: { code: 'rate_limited' } });
    await journal.drain();
    const rows = await requests();
    expect(rows).toHaveLength(KEY_LIMIT_PER_MIN);
    expect(rows.every((x) => x.status === 200)).toBe(true);
    // A made-up key gives its quota slot back after the failed check: past the key quota it is
    // still 401 (unknown), never 429 rate_limited (addresses vary: the failure limit is per address).
    const fake = `mpd_${'Q'.repeat(43)}`;
    for (let i = 0; i < KEY_LIMIT_PER_MIN + 5; i += 1) {
      expect((await get(api, '/api/v1/metrics', { key: fake, ip: `198.18.${Math.floor(i / 200)}.${i % 200}` })).status).toBe(401);
    }
  });

  it('one busy client cannot take the journal queue from others; drops are counted and journaled', async () => {
    const drops: string[] = [];
    const journal = new Journal(db.read, (e) => drops.push(e), 4, 2);
    const a = '00000000-0000-4000-8000-00000000000a';
    const b = '00000000-0000-4000-8000-00000000000b';
    const ev = (keyId: string, endpoint: string) => ({ kind: 'request' as const, surface: 'rest' as const, keyId, clientName: keyId.slice(-1), endpoint, status: 200 });
    journal.record(ev(a, '/a1'));
    journal.record(ev(a, '/a2'));
    journal.record(ev(a, '/a3'));
    journal.record(ev(b, '/b1'));
    await journal.drain();
    expect(drops).toEqual(['dropped']);
    expect(journal.stats).toMatchObject({ dropped: 1, written: 3 });
    journal.record(ev(a, '/a4'));
    await journal.drain();
    const rows = await db.admin<{ key_id: string; endpoint: string | null; detail: string | null }[]>`
      select key_id, endpoint, detail from app.api_event order by key_id, endpoint nulls last`;
    expect(rows).toEqual([
      { key_id: a, endpoint: '/a1', detail: null },
      { key_id: a, endpoint: '/a2', detail: null },
      { key_id: a, endpoint: '/a4', detail: null },
      { key_id: a, endpoint: null, detail: 'journal_dropped:1' },
      { key_id: b, endpoint: '/b1', detail: null },
    ]);
  });

  it('a stuck journal never holds the request pool – it writes on a pool of its own and drops past its queue', async () => {
    const pg = inject('pg');
    const opts = { host: pg.host, port: pg.port, database: 'postgres', user: 'mpdash_read', password: pg.readPassword };
    // One connection for the requests: if the journal shared it, the second request would wait.
    const read = connect({ ...opts, max: 1 });
    const drops: string[] = [];
    const journal = Journal.open({ ...opts, applicationName: 'test' }, (e) => drops.push(e), 3, 3);
    expect(JOURNAL_POOL).toBe(1);
    const api = testApi(db, { read, journal });
    const { token } = await issueDeviceKey(db, 'agent with a stuck journal');
    let wait: () => void = () => {};
    const release = new Promise<void>((r) => {
      wait = r;
    });
    const locked = new Promise<void>((ready) => {
      void db.admin.begin(async (tx) => {
        await tx`lock table app.api_event in access exclusive mode`;
        ready();
        await release;
      });
    });
    await locked;
    try {
      for (let i = 0; i < 5; i += 1) {
        const t0 = Date.now();
        const r = await get(api, '/api/v1/whoami', { key: token, ip: '203.0.113.30' });
        expect(r.status).toBe(200);
        expect(Date.now() - t0).toBeLessThan(2000);
      }
      // Queue of 3: the 4th and 5th rows are dropped and counted, not queued without end.
      expect(drops).toEqual(['dropped', 'dropped']);
    } finally {
      wait();
    }
    await journal.end();
    await read.end();
    const rows = await requests();
    expect(rows.filter((x) => x.endpoint === '/api/v1/whoami')).toHaveLength(3);
  });

  it('a journal that cannot write never fails the request', async () => {
    const errors: string[] = [];
    const dead = testDb();
    await dead.read.end();
    const journal = new Journal(dead.read, (e) => errors.push(e));
    const api = testApi(db, { journal });
    expect((await get(api, '/api/v1/metrics', { key: manual })).status).toBe(200);
    await journal.drain();
    expect(errors).toEqual(['db_error']);
    await Promise.all([dead.app.end(), dead.admin.end()]);
  });

  it('the grant type constant is the RFC 8628 one', () => {
    expect(DEVICE_GRANT).toBe('urn:ietf:params:oauth:grant-type:device_code');
  });
});
