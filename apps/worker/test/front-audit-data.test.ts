// Integration: what the marts say when a source gives less than expected (no Premium Plus, no
// financial report, unknown service types, cards without a name), against Postgres as mpdash_sync.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { analyticsMetricNames, classifyAccrual } from '../src/jobs/ozon.ts';
import { runJob } from '../src/runner.ts';
import { Scheduler, loadSchedule, loadScheduleFile } from '../src/scheduler.ts';
import { OZ, fakeWbKey, fixture, harness, ozonFixture, ozonOnFixtures, resetDb, testDb, wbOnFixtures } from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

describe('Ozon analytics/data without Premium Plus', () => {
  it('two values per row are ordered_units and revenue; views and add_to_cart stay null', async () => {
    const oz = ozonOnFixtures();
    oz.on('POST', `${OZ.seller}/v1/analytics/data`, (c) =>
      (c.body as { offset?: number }).offset ? { json: { result: { data: [] } } } : { json: ozonFixture('analytics-basic') },
    );
    const h = await harness(db, wbOnFixtures(), fakeWbKey(), oz);
    await runJob(h.deps, 'ozon.products', 'nightly');
    expect((await runJob(h.deps, 'ozon.analytics', 'nightly', { days: 8 })).status).toBe('ok');
    const f = await db.admin<{ stat_date: string; views: string | null; add_to_cart: string | null; orders: number | null; orders_amount: string | null }[]>`
      select stat_date::text, views::text, add_to_cart::text, orders, orders_amount from core.funnel_daily order by stat_date`;
    expect(f).toEqual([
      { stat_date: '2026-11-25', views: null, add_to_cart: null, orders: 3, orders_amount: '3600.00' },
      { stat_date: '2026-11-26', views: null, add_to_cart: null, orders: 2, orders_amount: '1600.50' },
    ]);
    expect(h.logs.some((l) => l.includes('"ozon.analytics.basic_metrics"'))).toBe(true);
    // The mart shows no views and no cart for these days, never orders as views.
    await runJob(h.deps, 'mart.recompute', 'manual', { from: '2026-11-25', to: '2026-11-26' });
    const m = await db.admin<{ views: string | null; add_to_cart: string | null }[]>`
      select d.views::text, d.add_to_cart::text from mart.product_day d join core.product p on p.id = d.product_id
      where p.marketplace = 'ozon' and d.day in ('2026-11-25', '2026-11-26')`;
    expect(m.length).toBeGreaterThan(0);
    expect(m.every((r) => r.views === null && r.add_to_cart === null)).toBe(true);
  });

  it('an earlier mislabelled row (views = units, cart = revenue) is corrected by the next run', async () => {
    const oz = ozonOnFixtures();
    oz.on('POST', `${OZ.seller}/v1/analytics/data`, (c) =>
      (c.body as { offset?: number }).offset ? { json: { result: { data: [] } } } : { json: ozonFixture('analytics-basic') },
    );
    const h = await harness(db, wbOnFixtures(), fakeWbKey(), oz);
    await runJob(h.deps, 'ozon.products', 'nightly');
    await runJob(h.deps, 'ozon.analytics', 'nightly', { days: 8 });
    await db.admin`update core.funnel_daily set views = 3, add_to_cart = 3600, orders = null, orders_amount = null where stat_date = '2026-11-25'`;
    expect((await runJob(h.deps, 'ozon.analytics', 'nightly', { days: 8 })).rowsUpserted).toBe(1);
    const f = await db.admin<{ views: string | null; orders: number }[]>`
      select views::text, orders from core.funnel_daily where stat_date = '2026-11-25'`;
    expect(f).toEqual([{ views: null, orders: 3 }]);
  });

  it('a row of another length cannot be labelled: skipped, never guessed; the other rows are written; the run is partial', async () => {
    const oz = ozonOnFixtures();
    const rows = [
      { dimensions: [{ id: '9001' }, { id: '2026-11-25' }], metrics: [500, 3, 3600] },
      { dimensions: [{ id: '9002' }, { id: '2026-11-26' }], metrics: [2, 1600.5] },
    ];
    oz.on('POST', `${OZ.seller}/v1/analytics/data`, (c) =>
      (c.body as { offset?: number }).offset ? { json: { result: { data: [] } } } : { json: { result: { data: rows } } },
    );
    const h = await harness(db, wbOnFixtures(), fakeWbKey(), oz);
    await runJob(h.deps, 'ozon.products', 'nightly');
    expect((await runJob(h.deps, 'ozon.analytics', 'nightly', { days: 8 })).status).toBe('partial');
    const f = await db.admin<{ stat_date: string; views: string | null; orders: number }[]>`
      select stat_date::text, views::text, orders from core.funnel_daily order by stat_date`;
    expect(f).toEqual([{ stat_date: '2026-11-26', views: null, orders: 2 }]);
    expect(h.logs.some((l) => l.includes('"ozon.analytics.unlabelled"') && l.includes('"rows":1'))).toBe(true);
  });

  it('names by count: 4 = the request, 2 = the basic metrics in request order, other = null', () => {
    expect(analyticsMetricNames(4)).toEqual(['hits_view', 'hits_tocart', 'ordered_units', 'revenue']);
    expect(analyticsMetricNames(2)).toEqual(['ordered_units', 'revenue']);
    expect(analyticsMetricNames(3)).toBeNull();
    expect(analyticsMetricNames(0)).toBeNull();
  });
});

const FIN = 'finance-api.wildberries.ru/api/finance/v1/sales-reports';

/** WB of a seller without daily reports: daily list empty, weekly report 900 (16–22.11) with its detail. */
function wbWeeklyOnly(): ReturnType<typeof wbOnFixtures> {
  const wb = wbOnFixtures();
  wb.on('POST', `${FIN}/list`, (c) => {
    const b = c.body as { period?: string; offset?: number };
    return (b.offset ?? 0) > 0 || b.period !== 'weekly' ? { json: [] } : { json: fixture('finance-list-weekly') };
  });
  wb.on('POST', `${FIN}/detailed`, (c) => {
    const b = c.body as { period?: string; rrdId?: number };
    return b.period === 'weekly' && (b.rrdId ?? 0) === 0 ? { json: fixture('finance-detailed-weekly') } : { status: 204 };
  });
  return wb;
}

type MartFin = { day: string; payout: string | null; commission: string | null; logistics: string | null; margin: string | null };

async function wbAccountDays(): Promise<MartFin[]> {
  return db.admin<MartFin[]>`
    select a.day::text, a.payout, a.commission, a.logistics, a.margin from mart.account_day a
    join core.account c on c.id = a.account_id where c.marketplace = 'wb' and a.day between '2026-11-15' and '2026-11-18' order by a.day`;
}

describe('WB finance – no report is null, not 0; weekly ledger without daily reports', () => {
  it('days without a loaded report: fee columns, payout and margin null in all three marts', async () => {
    const h = await harness(db);
    for (const job of ['wb.cards', 'wb.orders', 'wb.sales']) await runJob(h.deps, job, 'nightly');
    expect((await runJob(h.deps, 'wb.finance', 'nightly', { days: 14, period: 'daily' })).status).toBe('ok');
    await runJob(h.deps, 'mart.recompute', 'manual', { from: '2026-11-14', to: '2026-11-27' });
    const a = await wbAccountDays();
    expect(a.map((r) => [r.day, r.payout === null, r.commission === null, r.margin === null])).toEqual([
      ['2026-11-15', true, true, true],
      ['2026-11-16', false, false, false],
      ['2026-11-17', false, false, false],
      ['2026-11-18', true, true, true],
    ]);
    const t = await db.admin<{ day: string; payout: string | null }[]>`
      select day::text, payout from mart.total_day where day in ('2026-11-16', '2026-11-18') order by day`;
    expect(t.map((r) => r.payout === null)).toEqual([false, true]);
    // period_compare: no mart row for the previous period (12–13.11) is no payout, not 0 ₽.
    const pc = await db.admin<{ period: string; payout: string | null }[]>`
      select period, payout from mart.period_compare('2026-11-14', '2026-11-15', 'wb') order by period`;
    expect(pc.map((r) => r.payout)).toEqual([null, null]);
    // A product with orders on an unreported day: no «0 ₽ к перечислению».
    const p = await db.admin<{ n: number }[]>`
      select count(*)::int as n from mart.product_day where day not in ('2026-11-16', '2026-11-17') and (payout is not null or commission is not null)`;
    expect(p[0]?.n).toBe(0);
  });

  it('a seller without daily reports: the weekly report is the ledger, its days are loaded, the choice is kept', async () => {
    const h = await harness(db, wbWeeklyOnly());
    await runJob(h.deps, 'wb.cards', 'nightly');
    expect((await runJob(h.deps, 'wb.finance', 'nightly', { days: 14, period: 'daily' })).status).toBe('ok');
    const det = h.wb.calls.filter((c) => c.path.endsWith('/detailed')).map((c) => (c.body as { period: string }).period);
    expect(det).toEqual(['weekly', 'weekly']); // first page + the closing 204
    const cur = await db.admin<{ cursor: unknown }[]>`select cursor from ops.sync_cursor where source = 'wb' and job = 'wb.finance'`;
    expect(cur[0]?.cursor).toEqual({ ledger: 'weekly' });
    const sum = await db.admin<{ s: string; reports: string[] }[]>`
      select sum(amount)::text as s, array_agg(distinct report_id) as reports from core.finance_line
      where source_type = any(${['retailAmount', 'commission:forPay', 'acquiringFee']}::text[])`;
    expect(sum[0]).toEqual({ s: '2120.35', reports: ['900'] });
    const days = await db.admin<{ day: string }[]>`select day::text from core.finance_day order by day`;
    expect(days.map((d) => d.day)).toEqual(['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22']);
    await runJob(h.deps, 'mart.recompute', 'manual', { from: '2026-11-14', to: '2026-11-27' });
    const a = await wbAccountDays();
    // 16.11 has lines; 18.11 is inside the loaded week without operations: 0, not unknown; 15.11 unknown.
    expect(a.map((r) => [r.day, r.payout === null ? null : r.payout === '0.00' ? 'zero' : 'sum'])).toEqual([
      ['2026-11-15', null], ['2026-11-16', 'sum'], ['2026-11-17', 'sum'], ['2026-11-18', 'zero'],
    ]);
    // The week reconciles against the weekly ledger; the Monday weekly run adds nothing twice.
    expect((await runJob(h.deps, 'qa.wb_finance_week', 'nightly', { from: '2026-11-16', to: '2026-11-22' })).status).toBe('ok');
    const again = await runJob(h.deps, 'wb.finance', 'nightly', { days: 35, period: 'weekly' });
    expect(again.rowsUpserted).toBe(0);
  });

  it('an old backfill window without daily reports does not choose weekly while the last two weeks have daily ones', async () => {
    const wb = wbOnFixtures();
    wb.on('POST', `${FIN}/list`, (c) => {
      const b = c.body as { period?: string; offset?: number; dateFrom?: string };
      if ((b.offset ?? 0) > 0) return { json: [] };
      if (b.period === 'weekly') return { json: fixture('finance-list-weekly') };
      return (b.dateFrom ?? '') >= '2026-11-01' ? { json: fixture('finance-list-daily') } : { json: [] };
    });
    const h = await harness(db, wb);
    expect((await runJob(h.deps, 'wb.finance', 'backfill', { from: '2024-02-01', to: '2024-02-29' })).status).toBe('ok');
    const cur = await db.admin<{ cursor: unknown }[]>`select cursor from ops.sync_cursor where source = 'wb' and job = 'wb.finance'`;
    expect(cur[0]?.cursor).toEqual({ ledger: 'daily' });
    expect(h.wb.calls.filter((c) => c.path.endsWith('/detailed') && (c.body as { period: string }).period === 'weekly')).toHaveLength(0);
  });

  it('a cabinet with daily ledger lines keeps the daily ledger even in a window without daily reports', async () => {
    const h = await harness(db, wbWeeklyOnly());
    await db.admin`insert into ops.sync_cursor (source, job, account_id, cursor, updated_at)
                   values ('wb', 'wb.finance', ${h.deps.accountId}, '{"ledger":"daily"}', now())`;
    expect((await runJob(h.deps, 'wb.finance', 'nightly', { days: 14, period: 'daily' })).status).toBe('ok');
    expect(h.wb.calls.filter((c) => c.path.endsWith('/detailed'))).toHaveLength(0);
    const n = await db.admin<{ n: number }[]>`select count(*)::int as n from core.finance_day`;
    expect(n[0]?.n).toBe(0);
  });

  it('a detail walk that does not end with 204 marks no day as loaded', async () => {
    const wb = wbOnFixtures();
    // The same page again and again: the last rrdId does not move – the walk stops without 204.
    wb.on('POST', `${FIN}/detailed`, () => ({ json: [fixture('finance-detailed-daily') as unknown[]].flat().slice(0, 1) }));
    const h = await harness(db, wb);
    await runJob(h.deps, 'wb.finance', 'nightly', { days: 14, period: 'daily' });
    const n = await db.admin<{ n: number }[]>`select count(*)::int as n from core.finance_day`;
    expect(n[0]?.n).toBe(0);
  });
});

describe('Ozon logistics by service type; unknown types are logged', () => {
  it('Ozon service codes and Russian names map to logistics / reverse logistics', () => {
    const cat = (name: string): string => classifyAccrual('POSTING', name).category;
    expect(cat('MarketplaceServiceItemDirectFlowLogistic')).toBe('logistics');
    expect(cat('MarketplaceServiceItemDelivToCustomer')).toBe('logistics');
    expect(cat('MarketplaceServiceItemDirectFlowTrans')).toBe('logistics');
    expect(cat('MarketplaceServiceItemDropoffPVZ')).toBe('logistics');
    expect(cat('MarketplaceServiceItemFulfillment')).toBe('logistics');
    expect(cat('MarketplaceServiceItemReturnFlowLogistic')).toBe('reverse_logistics');
    expect(cat('MarketplaceServiceItemReturnAfterDelivToCustomer')).toBe('reverse_logistics');
    expect(cat('MarketplaceServiceItemReturnNotDelivToCustomer')).toBe('reverse_logistics');
    expect(cat('Логистика')).toBe('logistics');
    expect(cat('Последняя миля')).toBe('logistics');
    expect(cat('Обработка невыкупа')).toBe('reverse_logistics');
    // Not logistics: the rules above do not swallow other kinds («Delivered», non-buyout penalty).
    expect(cat('MarketplaceItemDeliveredToCustomer')).not.toBe('logistics');
    expect(cat('Штраф за невыкуп')).toBe('penalty');
    expect(cat('Компенсация за невыкуп')).toBe('compensation');
    expect(cat('Эквайринг')).toBe('acquiring');
    expect(cat('Услуга размещения товаров на складе')).toBe('storage');
    expect(cat('Возврат выручки')).toBe('return');
  });

  it('a service type missing from /types and money the components do not explain: logged with type, sum and count', async () => {
    const oz = ozonOnFixtures();
    const accrual = {
      accrual_id: 'acc-9', date: '2026-11-25', unit_number: '1111-0001-1', accrued_category: 'POSTING',
      total_amount: { amount: '-130.00', currency: 'RUB' },
      posting: { products: [{ sku: 9001, quantity: 1 }], delivery: { services: [{ type_id: 99, accrued: { amount: '-100.00', currency: 'RUB' } }] } },
    };
    oz.on('POST', `${OZ.seller}/v1/finance/accrual/by-day`, (c) =>
      (c.body as { date?: string }).date === '2026-11-25' ? { json: { accruals: [accrual], last_id: '' } } : { json: ozonFixture('accrual-empty') },
    );
    const h = await harness(db, wbOnFixtures(), fakeWbKey(), oz);
    await runJob(h.deps, 'ozon.products', 'nightly');
    expect((await runJob(h.deps, 'ozon.finance', 'nightly', { days: 3 })).status).toBe('ok');
    // Days read to the end are loaded, today (27.11) is not: its accruals are still coming.
    const days = await db.admin<{ day: string }[]>`select day::text from core.finance_day order by day`;
    expect(days.map((d) => d.day)).toEqual(['2026-11-25', '2026-11-26']);
    const lines = h.logs.filter((l) => l.includes('"ozon.finance.unmapped"')).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([
      expect.objectContaining({ type_id: '99', type_name: 'type 99', category: 'other', rows: 1, amount: '-100.00' }),
      expect.objectContaining({ type_name: 'unmapped:POSTING', category: 'other', rows: 1, amount: '-30.00' }),
    ]);
  });
});

const ADV = 'advert-api.wildberries.ru/api/advert/v4/fullstats';

describe('WB products without a name', () => {
  it('ad rows of other cards (associated, multicard) create no product; the advertised one (direct) does', async () => {
    const wb = wbOnFixtures();
    const row = (nmId: number, conversionType: string): Record<string, unknown> => ({
      advertId: 77, nmId, date: '2026-11-26', placement: 'search', conversionType, views: 10, clicks: 1, sum: '5.00', atbs: 0, orders: 1, sumPrice: '900.00',
    });
    wb.on('GET', ADV, { json: { rows: [row(1001, 'direct'), row(900000001, 'associated'), row(900000002, 'multicard'), row(1002, 'associated')] } });
    const h = await harness(db, wb);
    await runJob(h.deps, 'wb.cards', 'nightly');
    expect((await runJob(h.deps, 'wb.ads', 'nightly', { days: 2 })).status).toBe('ok');
    const p = await db.admin<{ external_id: string }[]>`select external_id from core.product where marketplace = 'wb' order by external_id`;
    expect(p.map((r) => r.external_id)).toEqual(['1001', '1002']);
    // The associated row of a known card still points at it; the unknown ones keep their nmId only.
    const s = await db.admin<{ product_key: string; linked: boolean }[]>`
      select product_key, product_id is not null as linked from core.ad_stat_daily order by product_key, conversion_type`;
    expect(s).toEqual([
      { product_key: '1001', linked: true },
      { product_key: '1002', linked: true },
      { product_key: '900000001', linked: false },
      { product_key: '900000002', linked: false },
    ]);
  });

  it('a card the content API does not return gets its name from the funnel and its article from orders', async () => {
    const wb = wbOnFixtures();
    wb.on('POST', 'content-api.wildberries.ru/content/v2/get/cards/list', { json: { cards: [], cursor: { total: 0 } } });
    const h = await harness(db, wb);
    await runJob(h.deps, 'wb.orders', 'hourly');
    const before = await db.admin<{ title: string | null; offer_id: string | null; brand: string | null }[]>`
      select title, offer_id, brand from core.product where external_id = '1001'`;
    expect(before).toEqual([{ title: null, offer_id: 'ART-1001', brand: 'DemoBrand' }]);
    await runJob(h.deps, 'wb.funnel', 'nightly', { days: 7 });
    const after = await db.admin<{ external_id: string; title: string | null; category: string | null }[]>`
      select external_id, title, category from core.product where marketplace = 'wb' order by external_id`;
    expect(after).toEqual([
      { external_id: '1001', title: 'Футболка', category: 'Футболки' },
      { external_id: '1002', title: 'Худи', category: 'Футболки' }, // subject of the order row came first
    ]);
  });

  it('a name from the content API is never replaced by the funnel or orders', async () => {
    const wb = wbOnFixtures();
    const funnel = fixture('funnel-history') as { data: { product: { title: string } }[] };
    for (const d of funnel.data) d.product.title = 'Другое имя';
    wb.on('POST', 'seller-analytics-api.wildberries.ru/api/analytics/v3/sales-funnel/products/history', { json: funnel });
    const h = await harness(db, wb);
    await runJob(h.deps, 'wb.cards', 'nightly');
    await runJob(h.deps, 'wb.orders', 'hourly');
    await runJob(h.deps, 'wb.funnel', 'nightly', { days: 7 });
    const p = await db.admin<{ title: string }[]>`select title from core.product where marketplace = 'wb' order by external_id`;
    expect(p.map((r) => r.title)).toEqual(['Футболка', 'Худи']);
  });
});

describe('key expiry is checked and recorded', () => {
  it('03:30 MSK entry has both checks; a worker start without a check in 24 h queues them; they record ops.key_status', async () => {
    const at0330 = loadScheduleFile(join(import.meta.dirname, '..', 'config', 'schedule.json'))
      .due(new Date('2026-11-28T00:30:00Z'))
      .map((r) => r.job);
    expect(at0330.slice(0, 2)).toEqual(['ops.check_keys', 'ozon.key_expiry']);

    const h = await harness(db);
    const dir = mkdtempSync(join(tmpdir(), 'mpdash-key-'));
    const file = join(dir, 'wildberries-api.key');
    writeFileSync(file, h.key);
    const deps = { ...h.deps, wbKeyFile: file };
    const s = new Scheduler(deps, loadSchedule({ entries: [] }));
    expect(await s.catchUpKeyChecks()).toEqual(['ops.check_keys', 'ozon.key_expiry']);
    expect(await s.catchUpKeyChecks()).toEqual([]); // already queued
    while (s.pending() > 0) await s.step();
    rmSync(dir, { recursive: true, force: true });
    const ks = await db.admin<{ source: string; expires_at: Date | null }[]>`select source, expires_at from ops.key_status order by source`;
    expect(ks).toEqual([
      { source: 'ozon', expires_at: new Date('2027-03-31T00:00:00Z') },
      { source: 'wb', expires_at: new Date('2027-06-30T00:00:00Z') },
    ]);
    const runs = await db.admin<{ job: string; status: string }[]>`select job, status from ops.sync_run order by id`;
    expect(runs).toEqual([{ job: 'ops.check_keys', status: 'ok' }, { job: 'ozon.key_expiry', status: 'ok' }]);
    // Checked within 24 h: a restart queues nothing.
    expect(await new Scheduler(deps, loadSchedule({ entries: [] })).catchUpKeyChecks()).toEqual([]);
  });
});

describe('WB: the funnel has 7 days of history; days before it have no views, not 0', () => {
  it('orders before the first funnel day: views and add_to_cart null in product_day, account_day, total_day', async () => {
    const h = await harness(db);
    for (const job of ['wb.cards', 'wb.orders']) await runJob(h.deps, job, 'hourly');
    await runJob(h.deps, 'wb.funnel', 'nightly', { days: 7 });
    await runJob(h.deps, 'mart.recompute', 'manual', { from: '2026-11-14', to: '2026-11-27' });
    const first = await db.admin<{ d: string }[]>`select min(stat_date)::text as d from core.funnel_daily`;
    expect(first[0]?.d).toBe('2026-11-26');
    const before = await db.admin<{ t: string; orders: number; views: string | null; cart: string | null }[]>`
      select 'product' as t, orders_qty as orders, views::text, add_to_cart::text as cart from mart.product_day where day < '2026-11-26' and orders_qty > 0
      union all select 'account', orders_qty, views::text, add_to_cart::text from mart.account_day where day < '2026-11-26' and orders_qty > 0
      union all select 'total', orders_qty, views::text, add_to_cart::text from mart.total_day where day < '2026-11-26' and orders_qty > 0`;
    expect(before.length).toBeGreaterThanOrEqual(3);
    expect(before.every((r) => r.views === null && r.cart === null)).toBe(true);
    const on = await db.admin<{ views: string | null }[]>`select views::text from mart.account_day where day = '2026-11-26'`;
    expect(on[0]?.views).not.toBeNull();
  });
});

describe('migration 0027 relabels the Ozon funnel rows of the positional parse', () => {
  it('views = units -> orders; views and cart null; WB rows and correct Ozon rows untouched; a reapply changes nothing', async () => {
    const h = await harness(db);
    await runJob(h.deps, 'ozon.products', 'nightly');
    await runJob(h.deps, 'wb.cards', 'nightly');
    const pid = async (mp: string, ext: string): Promise<number> =>
      Number((await db.admin<{ id: string }[]>`select id from core.product where marketplace = ${mp} and external_id = ${ext}`)[0]?.id);
    const oz = await pid('ozon', '501');
    const wbp = await pid('wb', '1001');
    await db.admin`
      insert into core.funnel_daily (account_id, product_id, stat_date, views, add_to_cart, orders, orders_amount)
      select p.account_id, p.id, d::date, v, c, o, a from core.product p,
        (values ('2026-08-27', 3, 3600, null::int, null::numeric), ('2026-08-28', 500, 40, 3, 3600.00)) as x(d, v, c, o, a)
      where p.id = ${oz}
      union all
      select p.account_id, p.id, '2026-08-27'::date, 120, 12, null, null from core.product p where p.id = ${wbp}`;
    const sql = readFileSync(join(import.meta.dirname, '..', '..', '..', 'db', 'migrations', '0027_ozon_funnel_relabel.sql'), 'utf8');
    // The test cluster recorded 0027 at setup: the first application is simulated without its
    // ledger row, which is put back afterwards.
    const ledger = await db.admin<{ version: string; checksum: string }[]>`
      select version, checksum from ops.schema_migration where version = '0027_ozon_funnel_relabel.sql'`;
    expect(ledger).toHaveLength(1);
    await db.admin`delete from ops.schema_migration where version = '0027_ozon_funnel_relabel.sql'`;
    try {
      await db.admin.begin(async (tx) => tx.unsafe(sql));
    } finally {
      await db.admin`insert into ops.schema_migration (version, checksum) values (${ledger[0]?.version ?? ''}, ${ledger[0]?.checksum ?? ''})`;
    }
    // A reapply never touches a row written later, even one of the same shape.
    await db.admin`
      insert into core.funnel_daily (account_id, product_id, stat_date, views, add_to_cart, orders, orders_amount)
      select account_id, id, '2026-08-29', 700, null, null, null from core.product where id = ${oz}`;
    await db.admin.begin(async (tx) => tx.unsafe(sql));
    const rows = await db.admin<{ mp: string; d: string; views: string | null; add_to_cart: string | null; orders: number | null }[]>`
      select p.marketplace::text as mp, f.stat_date::text as d, f.views::text, f.add_to_cart::text, f.orders
      from core.funnel_daily f join core.product p on p.id = f.product_id order by 1, 2`;
    expect(rows).toEqual([
      { mp: 'ozon', d: '2026-08-27', views: null, add_to_cart: null, orders: 3 },
      { mp: 'ozon', d: '2026-08-28', views: '500', add_to_cart: '40', orders: 3 },
      { mp: 'ozon', d: '2026-08-29', views: '700', add_to_cart: null, orders: null },
      { mp: 'wb', d: '2026-08-27', views: '120', add_to_cart: '12', orders: null },
    ]);
  });
});
