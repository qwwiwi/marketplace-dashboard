// The MCP server of an installation with one marketplace, on the fixture of both: a value of the
// other one is the usual validation error, search and fetch do not know its products and campaigns.
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';

import { closeDb, type TestDb, testDb } from './helpers.ts';

let db: TestDb;
beforeAll(() => {
  db = testDb();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await closeDb(db);
});

describe.skipIf(inject('pg').skip).each([
  { own: 'ozon', other: 'wb', foreign: 'product:1', campaign: 'c1' },
  { own: 'wb', other: 'ozon', foreign: 'product:3', campaign: 'c2' },
] as const)('$own only', ({ own, other, foreign, campaign }) => {
  it('refuses the other marketplace as any unknown value and finds only its own', async () => {
    vi.resetModules();
    vi.stubEnv('MPDASH_MARKETPLACES', own);
    const h = await import('./helpers.ts');
    await h.seed(db.admin);
    const s = await h.signer();
    const token = await s.sign(h.ownerClaims());
    const { app } = h.testMcp(db, s);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await h.post(app, token, { method: 'tools/call', params: { name, arguments: args } });
      const b = r.body as { result?: { isError?: boolean; content: { text: string }[] }; error?: { message: string } };
      return { error: b.error?.message ?? (b.result?.isError ? b.result.content[0]?.text : undefined), text: b.result?.content[0]?.text ?? '' };
    };
    for (const name of ['get_summary', 'list_products', 'get_stocks', 'get_ads_overview']) {
      const bad = await call(name, { marketplace: other });
      expect(bad.error, name).toBeTruthy();
      expect(bad.error).toBe((await call(name, { marketplace: 'yandex' })).error);
      expect((await call(name, { marketplace: own })).error, name).toBeUndefined();
      expect((await call(name, {})).error, name).toBeUndefined();
    }
    const found = (JSON.parse((await call('search', { query: 'Кружк' })).text) as { results: { id: string; title: string }[] }).results;
    expect(found).toHaveLength(2);
    expect(found.every((r) => r.title.includes(`(${own}`))).toBe(true);
    expect((await call('fetch', { id: `campaign:${other}:${campaign}` })).error).toBeTruthy();
    expect((await call('fetch', { id: foreign })).error).toBeTruthy();
    for (const r of found) expect((await call('fetch', { id: r.id })).error).toBeUndefined();
  });
});
