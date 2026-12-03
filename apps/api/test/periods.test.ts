// The periods of the cabinet are «Неделя», «30 дней», «90 дней».
// REST takes period=week|30d|90d; the old values (day, today, month) keep working, month is
// the same range as 30d. The previous period of the same length stays.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { SummaryResponse } from '@mpdash/queries';

import { closeDb, get, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  key = (await seedKeys(db)).valid;
});
beforeEach(() => {
  if (db.skip) return;
  api = testApi(db);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

/** NOW is 2026-11-27 12:00 MSK (helpers.NOW): yesterday 11-26. */
describe.skipIf(inject('pg').skip)('periods week, 30d, 90d', () => {
  it('30d and 90d: full days ending yesterday, compared with the previous period of the same length', async () => {
    const cases = [
      ['30d', { kind: '30d', from: '2026-10-28', to: '2026-11-26', days: 30 }, { from: '2026-09-28', to: '2026-10-27', until: null }],
      ['90d', { kind: '90d', from: '2026-08-29', to: '2026-11-26', days: 90 }, { from: '2026-05-31', to: '2026-08-28', until: null }],
      // The old value stays an alias of 30d.
      ['month', { kind: 'month', from: '2026-10-28', to: '2026-11-26', days: 30 }, { from: '2026-09-28', to: '2026-10-27', until: null }],
    ] as const;
    for (const [p, period, cmp] of cases) {
      const r = await get(api, `/api/v1/summary?period=${p}`, { key });
      expect(r.status, `${p}: ${r.text}`).toBe(200);
      const b = SummaryResponse.parse(r.body);
      expect(b.period, p).toMatchObject({ ...period, partial: false });
      expect(b.compare_period, p).toEqual(cmp);
    }
  });

  it('every endpoint with a period takes 90d; the old day and today still work', async () => {
    for (const path of ['/api/v1/summary', '/api/v1/daily', '/api/v1/products', '/api/v1/ads/campaigns', '/api/v1/finance/breakdown', '/api/v1/reviews']) {
      for (const p of ['week', '30d', '90d', 'day', 'today']) {
        const r = await get(api, `${path}?period=${p}`, { key });
        expect(r.status, `${path} ${p}: ${r.text}`).toBe(200);
      }
    }
    const d = await get(api, '/api/v1/daily?period=90d&compare=false', { key });
    expect((d.body as { data: { series: unknown[] } }).data.series).toHaveLength(90);
  });
});
