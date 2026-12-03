// MCP with a key of the device login (`mpdash login`, migration 0025): accepted for an allowed,
// bound user in the MCP allowlist; keys of «Ключи API» and revoked keys refused; every request of
// a known caller goes to the journal app.api_event (tool name, status, latency, address).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { Journal, revokeConnection } from '@mpdash/queries';

import {
  callTool,
  CLIENT_ID,
  closeDb,
  issueDeviceKey,
  OWNER,
  OWNER_ID,
  ownerClaims,
  post,
  seed,
  seedKeys,
  SELLER_ID,
  type Signer,
  signer,
  type TestDb,
  testDb,
  testMcp,
} from './helpers.ts';

let db: TestDb;
let s: Signer;
let manual = '';

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  s = await signer();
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

interface Row {
  key_id: string | null;
  client_name: string | null;
  endpoint: string | null;
  status: number | null;
  ip: string | null;
  detail: string | null;
  latency_ms: number | null;
}
const rows = (): Promise<Row[]> =>
  db.admin<Row[]>`select key_id, client_name, endpoint, status, ip, detail, latency_ms from app.api_event where surface = 'mcp' order by id`;

describe('device keys on the MCP server', () => {
  it('a device key calls tools; each request is journaled with the tool, status and address', async () => {
    const journal = new Journal(db.read, () => {});
    const { app } = testMcp(db, s, { journal });
    const { token, keyId } = await issueDeviceKey(db, 'Claude Code – MacBook');
    const init = await post(app, token, { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, { ip: '203.0.113.30' });
    expect(init.status).toBe(200);
    const r = await callTool(app, token, 'get_summary', { period: 'week' });
    expect(r.isError).toBeFalsy();
    const bad = await callTool(app, token, 'get_product', { id: 999999 });
    expect(bad.isError).toBe(true);
    await journal.drain();
    // Background writes: the order of the rows is not the order of the requests.
    const got = (await rows()).sort((x, y) => String(x.endpoint).localeCompare(String(y.endpoint)));
    expect(got.map((x) => [x.key_id, x.client_name, x.endpoint, x.status, x.detail])).toEqual([
      [keyId, 'Claude Code – MacBook', 'initialize', 200, null],
      [keyId, 'Claude Code – MacBook', 'tools/call get_product', 200, 'tool_error'],
      [keyId, 'Claude Code – MacBook', 'tools/call get_summary', 200, null],
    ]);
    expect(got[0]?.ip).toBe('203.0.113.30');
    expect(got.every((x) => typeof x.latency_ms === 'number')).toBe(true);
  });

  it('an e-mail re-bound to another GoTrue id does not take the device key with it', async () => {
    const { app } = testMcp(db, s);
    const { token } = await issueDeviceKey(db, 'agent of the owner');
    expect((await callTool(app, token, 'get_summary', { period: 'week' })).isError).toBeFalsy();
    try {
      // The operator binds the owner's e-mail to another GoTrue account (ids are unique: the
      // seller's row gives its id up first). The old key must not follow the e-mail.
      await db.admin`update app.allowed_user set auth_user_id = null where email = 'seller@test.invalid'`;
      await db.admin`update app.allowed_user set auth_user_id = ${SELLER_ID}::uuid where email = ${OWNER}`;
      const r = await post(app, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(r.status).toBe(401);
    } finally {
      await db.admin`update app.allowed_user set auth_user_id = ${OWNER_ID}::uuid where email = ${OWNER}`;
      await db.admin`update app.allowed_user set auth_user_id = ${SELLER_ID}::uuid where email = 'seller@test.invalid'`;
    }
    expect((await post(app, token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).status).toBe(200);
  });

  it('a revoked device key: 401 at once, journaled under its name', async () => {
    const journal = new Journal(db.read, () => {});
    const { app } = testMcp(db, s, { journal });
    const { token, keyId } = await issueDeviceKey(db, 'to revoke');
    expect((await post(app, token, { method: 'tools/list' })).status).toBe(200);
    await revokeConnection(db.app, keyId, OWNER);
    const r = await post(app, token, { method: 'tools/list' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('invalid_token');
    await journal.drain();
    expect((await rows()).map((x) => [x.key_id, x.endpoint, x.status]).sort((x, y) => Number(x[2]) - Number(y[2]))).toEqual([
      [keyId, 'tools/list', 200],
      [keyId, null, 401],
    ]);
  });

  it('a manual REST key is refused by MCP (401), a made-up key too – the latter is not journaled', async () => {
    const journal = new Journal(db.read, () => {});
    const { app } = testMcp(db, s, { journal });
    const r = await post(app, manual, { method: 'tools/list' });
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).toContain('REST');
    expect((await post(app, `mpd_${'Q'.repeat(43)}`, { method: 'tools/list' })).status).toBe(401);
    await journal.drain();
    expect((await rows()).map((x) => [x.client_name, x.status])).toEqual([['agent', 401]]);
  });

  it('the issuer outside the MCP allowlist: 403', async () => {
    const { app } = testMcp(db, s, { allowedUsers: ['22222222-2222-4222-8222-222222222222'] });
    const { token } = await issueDeviceKey(db, 'not in the allowlist');
    expect((await post(app, token, { method: 'tools/list' })).status).toBe(403);
  });

  it('OAuth tokens keep working and are journaled under the client id, without a key id', async () => {
    const journal = new Journal(db.read, () => {});
    const { app } = testMcp(db, s, { journal });
    const jwt = await s.sign(ownerClaims());
    expect((await post(app, jwt, { method: 'tools/list' })).status).toBe(200);
    await journal.drain();
    expect((await rows()).map((x) => [x.key_id, x.client_name, x.endpoint])).toEqual([[null, CLIENT_ID, 'tools/list']]);
  });
});
