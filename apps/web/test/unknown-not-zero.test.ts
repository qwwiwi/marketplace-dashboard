// Data that is not loaded is named so on the screens, never shown as 0 or «нет»: buyouts of Ozon on
// days without sale accruals, ads and reviews of a cabinet that does not collect them. And the time
// next to the stocks is the time of the stocks. The pages are rendered on the real queries.
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { accrualsNote } from '../src/lib/data-start.ts';
import { amount, buyoutsNote, change, DEFAULT_DAYS, emptyText, PARTIAL, partialNote, total, type View } from '../src/lib/summary-v3.ts';
import { closeDb, get, NOW, seed, seedKeys, type TestDb, testApi, testDb } from './helpers.ts';

const h = vi.hoisted(() => ({ sql: null as unknown }));
vi.mock('../src/lib/db.ts', () => ({ db: () => h.sql }));
vi.mock('../src/lib/session.ts', () => ({ requireAllowed: async () => ({ kind: 'allowed', email: 'owner@test.invalid' }) }));
vi.mock('next/script', () => ({ default: () => createElement('i') }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('notFound');
  },
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {} }),
  usePathname: () => '/products',
  useSearchParams: () => new URLSearchParams(),
}));

const { default: SummaryPage } = await import('../src/app/(app)/page.tsx');
const { default: ProductsPage } = await import('../src/app/(app)/products/page.tsx');
const { default: ProductPage } = await import('../src/app/(app)/products/[id]/page.tsx');
const { default: StocksPage } = await import('../src/app/(app)/stocks/page.tsx');
const data = await import('../src/lib/data.ts');

let db: TestDb;
beforeAll(() => {
  db = testDb();
  h.sql = db.app;
});
beforeEach(async (ctx) => {
  if (db.skip) return ctx.skip();
  await seed(db.admin);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  data.invalidateScreenData();
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  if (db) await closeDb(db);
});

type Page = (p: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
async function html(page: unknown, query: Record<string, string> = {}, id = '3'): Promise<string> {
  data.invalidateScreenData();
  return renderToStaticMarkup(await (page as Page)({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) }));
}
const plain = (markup: string): string => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const text = async (page: unknown, query: Record<string, string> = {}, id = '3'): Promise<string> => plain(await html(page, query, id));
const run = (source: string, job: string, status: string, at: string) =>
  db.admin`insert into ops.sync_run (source, job, mode, started_at, finished_at, status) values (${source}, ${job}, 'hourly', ${at}, ${at}, ${status})`;

const NOTE = 'Начисления Ozon загружены с 23.11 по 26.11. За другие дни периода выкупы неизвестны (это не ноль), поэтому сумма не показана.';

describe('buyouts of Ozon on days without accruals', () => {
  beforeEach(async () => {
    await db.admin`delete from core.finance_day where account_id = 2 and not (day between '2026-11-23' and '2026-11-26')`;
  });

  it('summary: the same answer as REST – no number for Ozon and for the total, WB keeps its own', async () => {
    const view = (market: View['market']): View => ({ data: days, period: 7, market });
    const days = await data.loadSummaryDays();
    const key = (await seedKeys(db)).valid;
    const rest = await get(testApi(db), '/api/v1/summary?period=week', { key });
    const body = (rest.body as { data: { totals: { buyouts_sum: number | null }; by_marketplace: { marketplace: string; totals: { buyouts_sum: number | null } }[] } }).data;
    expect(total(view(''), 'buyouts_rub')).toBe(body.totals.buyouts_sum);
    for (const m of ['wb', 'ozon'] as const) {
      expect(total(view(m), 'buyouts_rub'), m).toBe(body.by_marketplace.find((b) => b.marketplace === m)?.totals.buyouts_sum);
    }
    expect(total(view('ozon'), 'buyouts_rub')).toBeNull();
    expect(total(view('wb'), 'buyouts_rub')).toBe(5600);
    for (const m of ['', 'ozon'] as const) {
      expect(partialNote(view(m), 'buyouts_rub')).toBe(PARTIAL);
      expect(amount(null, '₽', emptyText(view(m), 'buyouts_rub'))).toBe('–');
      expect(change(view(m), 'buyouts_rub')).toBe('');
      expect(buyoutsNote(view(m))).toBe(NOTE);
    }
    expect(buyoutsNote(view('wb'))).toBe('');
    // Inside the loaded days everything is known.
    expect(total({ ...view(''), period: 4 }, 'buyouts_rub')).toBe(4 * 1800);
    expect(buyoutsNote({ ...view(''), period: 4 })).toBe('');
    expect(DEFAULT_DAYS).toBe(30);
    expect(await text(SummaryPage)).toContain(NOTE);
  });

  it('product list: a dash with «неполные данные», the days of the accruals above the table', async () => {
    const page = await html(ProductsPage, { period: 'week', marketplace: 'ozon' });
    for (const label of ['Выкупы, ₽', 'Выкупы, шт', 'Выкуп', 'Себестоимость']) {
      expect(plain(page.split(`data-label="${label}"`)[1]?.split('</td>')[0]?.replace(/^[^>]*>/, '') ?? ''), label).toBe('– неполные данные ');
    }
    expect(plain(page)).toContain(NOTE);
    expect(await text(ProductsPage, { period: 'week', marketplace: 'wb' })).not.toContain('Начисления Ozon');
  });

  it('product card: tiles, figures, funnel and chart', async () => {
    const page = await html(ProductPage, { period: 'week' });
    const card = plain(page);
    expect(card).toContain(NOTE);
    expect(card).toMatch(/Выкупы, ₽ – .{0,60}?неполные данные/);
    expect(card).toMatch(/Процент выкупа – .{0,60}?неполные данные/);
    expect(card).toContain('Выкупы, шт неполные данные');
    expect(card).toContain('Себестоимость неполные данные');
    expect(card).toContain('Выкупы – неполные данные');
    expect(card).toContain('Выкупы: неполные данные');
    // The chart: three days without a value, one line over the four loaded ones.
    expect(page.match(/Выкупы: – \(неполные данные\)<\/title>/g)).toHaveLength(3);
    const line = /class="s2" d="([^"]*)"/.exec(page)?.[1] ?? '';
    expect([line.match(/M/g)?.length, line.match(/L/g)?.length]).toEqual([1, 3]);
    const full = await text(ProductPage, { period: 'custom', from: '2026-11-23', to: '2026-11-26' });
    expect(full).not.toContain('Начисления Ozon');
    expect(full).toMatch(/Выкупы, ₽ 4\s000\s₽/u);
  });

  it('the note without any loaded day', () => {
    expect(accrualsNote(null)).toBe('Начисления Ozon ещё не загружены: выкупы неизвестны (это не ноль).');
  });
});

describe('ads of Ozon on days without a report', () => {
  // The data comes from a collector: the seeded day rows hold the 0 or the known part of the marts.
  beforeEach(async () => {
    await db.admin`insert into ops.sync_cursor (source, job, account_id, cursor) values ('ozon', 'ingest', 0, '{}') on conflict do nothing`;
    const report = (from: string, to: string) => db.admin`
      insert into ops.sync_run (source, job, mode, started_at, finished_at, status, window_from, window_to)
      values ('ozon_perf', 'ozon_perf.ads', 'nightly', '2026-11-26T09:00:00Z', '2026-11-26T09:00:00Z', 'ok', ${`${from}T00:00:00+03:00`}, ${`${to}T00:00:00+03:00`}::timestamptz + interval '1 day')`;
    await report('2026-11-01', '2026-11-22');
    await report('2026-11-24', '2026-11-26');
  });
  afterEach(async () => {
    if (!db.skip) await db.admin`delete from ops.sync_cursor where source = 'ozon' and job = 'ingest'`;
  });

  it('summary: the same answer as REST – one unknown day, and neither Ozon nor the total has a sum or ДРР', async () => {
    const days = await data.loadSummaryDays();
    const view = (market: View['market'], period = 7): View => ({ data: days, period, market });
    const rest = await get(testApi(db), '/api/v1/summary?period=week', { key: (await seedKeys(db)).valid });
    type T = { ad_spend: number | null; drr: number | null };
    const body = (rest.body as { data: { totals: T; previous: T; by_marketplace: { marketplace: string; totals: T; previous: T }[] } }).data;
    for (const m of ['', 'wb', 'ozon'] as const) {
      const r = m ? body.by_marketplace.find((b) => b.marketplace === m) : body;
      expect([total(view(m), 'ads_rub'), total(view(m), 'ads_rub', m, true)], m).toEqual([r?.totals.ad_spend, r?.previous.ad_spend]);
    }
    expect(total(view('ozon'), 'ads_rub')).toBeNull();
    expect(total(view('wb'), 'ads_rub')).not.toBeNull();
    for (const m of ['', 'ozon'] as const) {
      expect(total(view(m), 'drr')).toBeNull();
      expect(partialNote(view(m), 'ads_rub')).toBe(PARTIAL);
      expect(change(view(m), 'ads_rub')).toBe('');
    }
    // 24.11–26.11 are all in a report.
    expect(total(view('ozon', 3), 'ads_rub')).toBe(450);
    const page = await html(SummaryPage, { period: 'week' });
    expect(plain(page.split('data-metric="ads_rub"')[1]?.split('</article>')[0] ?? '')).toContain(PARTIAL);
  });
});

describe('ads and reviews that are not collected', () => {
  const NO_ADS = 'Рекламные отчёты для этого кабинета не подключены. Это не значит, что расход нулевой.';
  const NO_REVIEWS = 'Отзывы для этого кабинета не подключены. Это не значит, что их нет.';

  it('never collected: «не подключены», not «нет»', async () => {
    await db.admin`delete from core.ad_stat_daily where account_id = 2`;
    await db.admin`delete from core.ad_campaign where account_id = 2`;
    await db.admin`delete from core.review where account_id = 2`;
    // The marketplace refused the reviews (no subscription): the job ran, nothing was read.
    await run('ozon', 'ozon.reviews', 'skipped', '2026-11-27T00:40:00Z');
    await run('ozon_perf', 'ozon_perf.ads', 'error', '2026-11-27T08:00:00Z');
    const card = await text(ProductPage, { period: 'week' });
    expect(card).toContain(NO_ADS);
    expect(card).toContain(NO_REVIEWS);
    expect(card).not.toContain('Нет рекламы за период.');
    expect(card).not.toContain('Отзывов нет.');
    expect(card).not.toContain('всего 0 · средняя оценка');
  });

  it('collected for the period and empty: «нет»', async () => {
    await db.admin`delete from core.ad_stat_daily where account_id = 2`;
    await db.admin`delete from core.review where account_id = 2`;
    await run('ozon', 'ozon.reviews', 'ok', '2026-11-27T00:40:00Z');
    await run('ozon_perf', 'ozon_perf.ads', 'ok', '2026-11-19T08:00:00Z');
    await run('ozon_perf', 'ozon_perf.ads', 'ok', '2026-11-27T08:00:00Z');
    const card = await text(ProductPage, { period: 'week' });
    expect(card).toContain('Нет рекламы за период.');
    expect(card).toContain('Отзывов нет.');
    expect(card).not.toContain('не подключены');
  });

  it('ads collected for a part of the period: neither «нет» nor «не подключены»', async () => {
    // Product 2 is not advertised; the statistics of its cabinet start on 11-13.
    expect(await text(ProductPage, { period: 'week' }, '2')).toContain('Нет рекламы за период.');
    const month = await text(ProductPage, { period: '30d' }, '2');
    expect(month).toContain('Рекламные отчёты загружены не за все дни периода: была ли реклама в остальные дни, неизвестно.');
    expect(month).not.toContain('Нет рекламы за период.');
  });
});

describe('the time of the stocks', () => {
  it('stocks page and product card show when the stocks were read, not the orders', async () => {
    await run('ozon', 'ozon.postings_fbo', 'ok', '2026-11-27T08:55:00Z'); // 11:55 МСК
    const stocks = await text(StocksPage);
    expect(stocks).toContain('Остатки обновлены: Ozon 27.11, 10:00 МСК WB 27.11, 11:00 МСК');
    expect(stocks).not.toContain('11:55');
    expect(await text(ProductPage)).toContain('всего 100 шт · обновлено 27.11, 10:00 МСК');
    expect(await text(StocksPage, { marketplace: 'ozon' })).toContain('Остатки обновлены: Ozon 27.11, 10:00 МСК');
  });

  it('two kinds of warehouses: the older one that has goods', async () => {
    await db.admin`
      insert into core.stock_snapshot (account_id, product_id, warehouse, snapshot_date, snapshot_at, available, reserved, seller_warehouse)
      values (2, 3, 'Мой склад', '2026-11-26', '2026-11-26T06:00:00Z', 5, 0, true)`;
    expect(await text(StocksPage, { marketplace: 'ozon' })).toContain('Остатки обновлены: Ozon 26.11, 09:00 МСК');
    expect(await text(ProductPage)).toContain('обновлено 26.11, 09:00 МСК');
    await db.admin`update core.stock_snapshot set available = 0 where warehouse = 'Мой склад'`;
    expect(await text(StocksPage, { marketplace: 'ozon' })).toContain('Остатки обновлены: Ozon 27.11, 10:00 МСК');
    expect(await text(ProductPage)).toContain('обновлено 27.11, 10:00 МСК');
  });
});
