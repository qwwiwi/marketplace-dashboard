// Ozon buyouts of days without sale accruals, MCP side: the same numbers as REST, and the one-line
// text says «unknown» with the loaded days, never 0.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { get, testApi } from '../../api/test/helpers.ts';
import { callTool, closeDb, ownerClaims, seed, seedKeys, type Signer, signer, type TestDb, testDb, testMcp } from './helpers.ts';

let db: TestDb;
let s: Signer;
let token = '';
let key = '';
let app: ReturnType<typeof testMcp>['app'];

beforeAll(async () => {
  db = testDb();
  s = await signer();
  if (db.skip) return;
  await seed(db.admin);
  key = (await seedKeys(db)).valid;
  await db.admin`delete from core.finance_day where account_id = 2 and not (day between '2026-11-23' and '2026-11-26')`;
  token = await s.sign(ownerClaims(), { expSec: 3600 });
  app = testMcp(db, s).app;
});
afterAll(async () => {
  if (db) await closeDb(db);
});

const LOADED = 'unknown (Ozon sale accruals are loaded only for 2026-11-23..2026-11-26)';

describe.skipIf(inject('pg').skip)('Ozon buyouts of days without accruals (MCP)', () => {
  it.each([
    ['get_summary', { period: 'week' }, '/summary?period=week', `buyouts ${LOADED}, payout n/a`],
    ['get_summary', { period: 'week', marketplace: 'wb' }, '/summary?period=week&marketplace=wb', 'buyouts 5,600 RUB, '],
    ['get_summary', { period: 'day', marketplace: 'ozon' }, '/summary?period=day&marketplace=ozon', 'buyouts 1,000 RUB, '],
    ['get_daily_series', { period: 'week' }, '/daily?period=week', '; buyouts are unknown on 3 of 7 days (no Ozon sale accruals loaded): 2026-11-20..2026-11-22'],
    ['list_products', { period: 'week', sort: 'buyouts_sum' }, '/products?period=week&sort=buyouts_sum', `; buyouts of Ozon products: ${LOADED}`],
    ['get_product', { product_id: 3, period: 'week' }, '/products/3?period=week', `buyouts ${LOADED}, DRR`],
  ])('%s %j: the data of REST, the text names the unknown', async (tool, args, path, text) => {
    const r = await callTool(app, token, tool, args);
    expect(r.isError).toBeUndefined();
    const rest = await get(testApi(db), `/api/v1${path}`, { key });
    expect(rest.status, rest.text).toBe(200);
    expect((r.structuredContent as { data: { accruals_loaded?: unknown } }).data).toHaveProperty('accruals_loaded');
    const mcp = (r.structuredContent as { data: Record<string, unknown> }).data;
    // A buyer's text is wrapped for a model, the rest is the same answer.
    const { reviews: _a, ...got } = mcp;
    const { reviews: _b, ...want } = (rest.body as { data: Record<string, unknown> }).data;
    expect(got).toEqual(want);
    expect(r.content[0]?.text).toContain(text);
  });

  it('no accruals at all: the text does not invent a day', async () => {
    await db.admin`delete from core.finance_day where account_id = 2`;
    const r = await callTool(app, token, 'get_summary', { period: 'day', marketplace: 'ozon' });
    expect(r.content[0]?.text).toContain('buyouts unknown (Ozon sale accruals are not loaded), ');
  });
});
