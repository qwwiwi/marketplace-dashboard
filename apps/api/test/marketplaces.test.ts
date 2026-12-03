// MPDASH_MARKETPLACES: the parser, every service refusing to start with a broken value, and the
// REST API of an installation with one marketplace on the fixture of both.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, afterEach, describe, expect, inject, it, vi } from 'vitest';

import { marketplaceOfJob, parseMarketplaces } from '@mpdash/queries/marketplaces';

import { closeDb, get, type Got, NOW, seed, seedKeys, type TestDb, testDb } from './helpers.ts';

describe('parseMarketplaces', () => {
  it('both by default, one of them, any order and spaces', () => {
    expect(parseMarketplaces(undefined)).toEqual(['wb', 'ozon']);
    expect(parseMarketplaces('wb,ozon')).toEqual(['wb', 'ozon']);
    expect(parseMarketplaces('ozon, wb')).toEqual(['wb', 'ozon']);
    expect(parseMarketplaces('ozon')).toEqual(['ozon']);
    expect(parseMarketplaces('wb')).toEqual(['wb']);
  });

  it.each(['', ' ', ',', 'wb,', 'ozon,ozon', 'OZON', 'yandex', 'wb,yandex'])('refuses %j and says what is allowed', (value) => {
    expect(() => parseMarketplaces(value)).toThrow(/^MPDASH_MARKETPLACES: .*wb,ozon.*ozon.*wb/);
  });
});

it('a job belongs to the marketplace of its source; two service jobs are about Wildberries', () => {
  expect(marketplaceOfJob('wb', 'wb.orders')).toBe('wb');
  expect(marketplaceOfJob('ozon', 'ozon.stocks')).toBe('ozon');
  expect(marketplaceOfJob('ozon_perf', 'ozon_perf.ads')).toBe('ozon');
  expect(marketplaceOfJob('ops', 'ops.check_keys')).toBe('wb');
  expect(marketplaceOfJob('qa', 'qa.wb_finance_week')).toBe('wb');
  expect(marketplaceOfJob('mart', 'mart.recompute')).toBeNull();
  expect(marketplaceOfJob('qa', 'qa.key_expiry')).toBeNull();
});

describe('start of the services', () => {
  const apps = join(import.meta.dirname, '..', '..');
  it.each([
    ['worker', 'worker/src/main.ts', ['run']],
    ['api', 'api/src/main.ts', []],
    ['mcp', 'mcp/src/main.ts', []],
    ['bot', 'bot/src/main.ts', []],
  ])('%s stops at once with a message on an empty and an unknown value', (_name, file, args) => {
    for (const value of ['', 'yandex']) {
      const r = spawnSync(process.execPath, [join(apps, file), ...args], { env: { PATH: process.env.PATH, MPDASH_MARKETPLACES: value }, encoding: 'utf8', timeout: 20_000 });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`MPDASH_MARKETPLACES: ${JSON.stringify(value)}`);
    }
  });
});

it('compose gives the setting to every service of the app image, the env template has it', () => {
  const read = (f: string): string => readFileSync(new URL(`../../../deploy/shared/${f}`, import.meta.url), 'utf8');
  // «-» and not «:-»: an empty value reaches the service and stops it.
  const line = 'MPDASH_MARKETPLACES: ${MPDASH_MARKETPLACES-wb,ozon}';
  const compose = read('compose.yml');
  expect(compose.split('\nservices:')[0]).toContain(`  ${line}\n`);
  const apps = compose.split(/\n(?=  [a-z-]+:\n)/).filter((s) => s.includes('image: mpdash-app:'));
  expect(apps.map((s) => s.trim().split(':')[0])).toEqual(['worker', 'migrate', 'api', 'mcp', 'web', 'bot']);
  for (const s of apps) expect(s.includes('<<: *app-env') || s.includes(line), s.slice(0, 40)).toBe(true);
  expect(read('env.example')).toMatch(/^MPDASH_MARKETPLACES=wb,ozon$/m);
});

describe.skipIf(inject('pg').skip)('REST API of an installation with one marketplace', () => {
  let db: TestDb;
  let key = '';
  beforeAll(async () => {
    db = testDb();
    await seed(db.admin);
    key = (await seedKeys(db)).valid;
    // The WB sources are the oldest ones: they must not hold the freshness of an Ozon installation.
    await db.admin`insert into ops.sync_run (source, job, mode, started_at, finished_at, status)
      values ('ozon', 'ozon.stocks', 'hourly', '2026-11-27T08:04:00Z', '2026-11-27T08:05:00Z', 'ok'),
             ('ops', 'ops.check_keys', 'nightly', '2026-11-27T00:30:00Z', '2026-11-27T00:31:00Z', 'ok'),
             ('qa', 'qa.wb_finance_week', 'nightly', '2026-11-27T00:32:00Z', '2026-11-27T00:33:00Z', 'ok'),
             ('qa', 'qa.mart_gaps', 'nightly', '2026-11-27T00:34:00Z', '2026-11-27T08:06:00Z', 'ok')`;
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => closeDb(db));

  /** The API as a service with this setting loads it. */
  async function api(marketplaces: string | undefined): Promise<(path: string) => Promise<Got>> {
    vi.resetModules();
    vi.stubEnv('MPDASH_MARKETPLACES', marketplaces);
    const { testApi } = await import('./helpers.ts');
    const a = testApi(db);
    return (path) => get(a, path, { key });
  }
  const dataOf = async (r: Promise<Got>): Promise<Record<string, unknown>> => {
    const got = await r;
    expect(got.status, got.text).toBe(200);
    return (got.body as { data: Record<string, unknown> }).data;
  };

  describe.each([
    { own: 'ozon', other: 'wb', product: 3, foreign: 1, campaign: 'c1' },
    { own: 'wb', other: 'ozon', product: 1, foreign: 3, campaign: 'c2' },
  ] as const)('$own', ({ own, other, product, foreign, campaign }) => {
    it('«all» is the enabled one: the same numbers as its own filter in an installation with both', async () => {
      const both = await api(undefined);
      const one = await api(own);
      for (const path of ['/summary', '/daily', '/products', '/ads/campaigns', '/stocks', '/finance/breakdown', '/reviews']) {
        for (const period of path === '/stocks' ? [''] : ['period=week', 'period=today']) {
          const want = await dataOf(both(`/api/v1${path}?marketplace=${own}&${period}`));
          const got = await dataOf(one(`/api/v1${path}?${period}`));
          if (path === '/summary') expect((got.by_marketplace as { marketplace: string }[]).map((m) => m.marketplace)).toEqual([own]);
          for (const k of Object.keys(want)) {
            if (k === 'by_marketplace') continue;
            if (k === 'history_from') {
              expect(got[k]).toEqual(Object.fromEntries(Object.entries(want[k] as Record<string, Record<string, unknown>>).map(([n, v]) => [n, { [own]: v[own] }])));
            } else expect(got[k], `${path} ${k}`).toEqual(want[k]);
          }
        }
      }
      const want = await dataOf(both(`/api/v1/ads/overview?marketplace=${own}`));
      const got = await dataOf(one('/api/v1/ads/overview'));
      expect(got.total).toEqual(want.total);
      expect(got[own]).toEqual(want[own]);
      expect(Object.keys(got)).not.toContain(other);
      expect(Object.keys((got.daily as object[])[0] ?? {})).toEqual(['day', 'total', own]);
      expect(got.campaigns).toEqual(want.campaigns);
      expect(got.products).toEqual(want.products);
    });

    it('a value of the other marketplace is the usual validation error; its card and campaign are not there', async () => {
      const one = await api(own);
      for (const path of ['/summary', '/daily', '/products', `/products/${product}`, '/ads/overview', '/ads/campaigns', '/stocks', '/finance/breakdown', '/reviews']) {
        const bad = await one(`/api/v1${path}?marketplace=${other}`);
        const unknown = await one(`/api/v1${path}?marketplace=yandex`);
        expect(bad.status, path).toBe(400);
        expect(bad.body).toEqual(unknown.body);
        expect((await one(`/api/v1${path}?marketplace=${own}`)).status, path).toBe(200);
      }
      expect((await one(`/api/v1/ads/campaigns/${other}/${campaign}`)).status).toBe(400);
      expect((await one(`/api/v1/products/${foreign}`)).status).toBe(404);
      expect((await one(`/api/v1/products/${foreign}/daily`)).status).toBe(404);
      expect(((await dataOf(one('/api/v1/reviews?period=30d'))).items as { marketplace: string }[]).every((r) => r.marketplace === own)).toBe(true);
    });
  });

  it('ozon: sync status and data_fresh_at know nothing of Wildberries', async () => {
    const one = await api('ozon');
    const r = await one('/api/v1/sync/status');
    const data = (r.body as { data: { sources: { source: string }[]; jobs: { job: string }[]; keys: { source: string }[] } }).data;
    expect(data.jobs.map((j) => j.job)).toEqual(['mart.recompute', 'ozon.stocks', 'qa.mart_gaps']);
    expect(data.sources.map((s) => s.source)).toEqual(['mart', 'ozon', 'qa']);
    expect(data.keys.map((k) => k.source)).toEqual(['ozon']);
    expect((r.body as { data_fresh_at: string }).data_fresh_at).toBe('2026-11-27T08:03:00.000Z');
  });

  it.each([
    { own: 'ozon', other: 'wb', product: 3, campaign: 'c1' },
    { own: 'wb', other: 'ozon', product: 1, campaign: 'c2' },
  ] as const)('$own: every query itself refuses the other marketplace, whatever called it', async ({ own, other, product, campaign }) => {
    vi.resetModules();
    vi.stubEnv('MPDASH_MARKETPLACES', own);
    const q = await import('@mpdash/queries');
    const ctx = { now: NOW };
    // The schemas refuse the value already: here it goes past them.
    const past = <T extends object>(input: T, marketplace: 'wb' | 'ozon'): T => ({ ...input, marketplace });
    const calls = (m: 'wb' | 'ozon'): [string, () => Promise<unknown>][] => [
      ['getSummary', () => q.getSummary(db.read, past(q.SummaryInput.parse({}), m), ctx)],
      ['getDaily', () => q.getDaily(db.read, past(q.DailyInput.parse({}), m), ctx)],
      ['getProductDaily', () => q.getProductDaily(db.read, product, past(q.ProductDailyInput.parse({}), m), ctx)],
      ['productExists', () => q.productExists(db.read, product, m)],
      ['listProducts', () => q.listProducts(db.read, past(q.ProductsInput.parse({}), m), ctx)],
      ['getProduct', () => q.getProduct(db.read, product, past(q.ProductCardInput.parse({}), m), ctx)],
      ['getAdsOverview', () => q.getAdsOverview(db.read, past(q.AdsOverviewInput.parse({}), m), ctx)],
      ['listCampaigns', () => q.listCampaigns(db.read, past(q.CampaignsInput.parse({}), m), ctx)],
      ['getCampaign (path)', () => q.getCampaign(db.read, { marketplace: m, campaign_id: campaign }, q.CampaignInput.parse({}), ctx)],
      ['getStocks', () => q.getStocks(db.read, past(q.StocksInput.parse({}), m), ctx)],
      ['getFinanceBreakdown', () => q.getFinanceBreakdown(db.read, past(q.FinanceInput.parse({}), m), ctx)],
      ['getReviews', () => q.getReviews(db.read, past(q.ReviewsInput.parse({}), m), ctx)],
    ];
    const answered: string[] = [];
    for (const [name, call] of calls(other)) {
      await call().then(
        () => answered.push(name),
        (e: unknown) => {
          expect(e, name).toBeInstanceOf(q.QueryError);
          expect((e as InstanceType<typeof q.QueryError>).code, name).toBe('invalid_params');
          // The message names what the installation has, not what it does not.
          expect((e as Error).message, name).toBe(`marketplace must be all or ${own}`);
        },
      );
    }
    expect(answered).toEqual([]);
    expect(await q.productExists(db.read, product, own)).toBe(true);
    expect((await q.getDaily(db.read, past(q.DailyInput.parse({}), own), ctx)).data.series.length).toBeGreaterThan(0);
  });

  it.each(['ozon', 'wb'] as const)('%s: an old check of both marketplaces or a service run says nothing about the freshness', async (own) => {
    const monday = '2026-11-23T00:35:00Z';
    // A check and a cleanup that last succeeded when the installation had both marketplaces.
    const old = async (): Promise<void> => {
      await db.admin`insert into ops.sync_run (source, job, mode, started_at, finished_at, status)
        values ('qa', 'qa.stocks_fresh', 'nightly', ${monday}, ${monday}, 'ok'),
               ('ops', 'ops.journal_cleanup', 'nightly', ${monday}, ${monday}, 'ok')`;
    };
    const fresh = async (setting: string | undefined): Promise<string | null> => {
      const r = await (await api(setting))('/api/v1/summary');
      expect(r.status, r.text).toBe(200);
      return (r.body as { data_fresh_at: string | null }).data_fresh_at;
    };
    await db.admin`delete from ops.sync_run`;
    await old();
    // Checks alone are no data: they do not make an answer without data look fresh.
    expect(await fresh(own)).toBeNull();
    await db.admin`insert into ops.sync_run (source, job, mode, started_at, finished_at, status)
      values (${own}, ${`${own}.stocks`}, 'hourly', '2026-11-27T08:04:00Z', '2026-11-27T08:05:00Z', 'ok'),
             ('mart', 'mart.recompute', 'hourly', '2026-11-27T08:06:00Z', '2026-11-27T08:07:00Z', 'ok')`;
    // And they do not make Tuesday's data look like Monday's.
    expect(await fresh(own)).toBe('2026-11-27T08:05:00.000Z');
    // An installation with both counts them as before.
    expect(await fresh(undefined)).toBe('2026-11-23T00:35:00.000Z');
  });
});
