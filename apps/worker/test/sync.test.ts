// Integration: every WB job on recorded responses against Postgres (role mpdash_sync with the
// real grants and RLS of db/migrations): upsert, cursors, repeat of
// the same window -> rows_upserted = 0, closed-week forPay = forPaySum, the key never in logs
// or ops.sync_run, errors as codes of the closed list plus the cleaned answer in error_detail.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { enqueueBackfill, resetStaleBackfill, runNextBackfill } from '../src/backfill.ts';
import { financeWeek } from '../src/jobs/qa.ts';
import type { JobParams, Mode } from '../src/jobs/types.ts';
import { migrate } from '../src/migrate.ts';
import { runJob, type RunResult } from '../src/runner.ts';
import { Scheduler, loadSchedule } from '../src/scheduler.ts';
import { mskDateTime } from '../src/time.ts';
import {
  FakeWb, fakeWbKey, fixture as fixtureCopy, harness, orderFeedRefusal, resetDb, testDb, wbOnFixtures, type Harness,
} from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

const STAT = 'statistics-api.wildberries.ru';

/** The full nightly + hourly set of WB jobs, in a dependency-friendly order. */
const ALL: [string, Mode, JobParams][] = [
  ['wb.cards', 'nightly', {}],
  ['wb.orders', 'hourly', {}],
  ['wb.sales', 'hourly', {}],
  ['wb.order_feed', 'hourly', {}],
  ['wb.stocks', 'hourly', {}],
  ['wb.funnel', 'hourly', { days: 3 }],
  ['wb.ads', 'nightly', { days: 14 }],
  ['wb.ad_costs', 'nightly', { days: 31 }],
  ['wb.finance', 'nightly', { days: 14, period: 'daily' }],
  ['wb.finance', 'nightly', { days: 35, period: 'weekly' }],
  ['wb.storage', 'nightly', { days: 8 }],
  ['wb.returns', 'nightly', { days: 2 }],
  ['wb.prices', 'nightly', {}],
  ['wb.feedbacks', 'nightly', { days: 2 }],
];

async function runAll(h: Harness): Promise<Record<string, RunResult>> {
  const out: Record<string, RunResult> = {};
  for (const [job, mode, params] of ALL) {
    out[`${job}${params.period ? `:${params.period}` : ''}`] = await runJob(h.deps, job, mode, params);
  }
  return out;
}

async function count(table: string): Promise<number> {
  const r = await db.admin.unsafe<{ n: number }[]>(`select count(*)::int as n from ${table}`);
  return r[0]?.n ?? -1;
}

/** One order with a known product on every Moscow day of [from, to]. */
async function seedDailyOrders(h: Harness, from: string, to: string): Promise<void> {
  const p = await db.admin<{ id: string }[]>`
    insert into core.product (account_id, marketplace, external_id) values (${h.deps.accountId}, 'wb', '1') returning id`;
  await db.admin`
    insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_with_disc, status)
    select ${h.deps.accountId}, 'wb', 'd' || g::date, ${p[0]?.id ?? '0'},
           (g::date + time '12:00') at time zone 'Europe/Moscow', 1, 100, 'ordered'
    from generate_series(${from}::date, ${to}::date, interval '1 day') g`;
}

async function seedItemCost(): Promise<void> {
  // mpdash's item with a cost price; wb.cards links product 1001 to it by seller article.
  await db.admin`insert into app.item (name, sku_code) values ('Футболка', 'ART-1001')`;
  await db.admin`insert into app.item_cost (item_id, valid_from, unit_cost) select id, '2026-11-01', 300 from app.item where sku_code = 'ART-1001'`;
}

beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

describe('all WB jobs on recorded responses', () => {
  it('first run writes core rows and cursors; a repeat of the same windows upserts nothing', async () => {
    await seedItemCost();
    const h = await harness(db);
    const first = await runAll(h);
    for (const [name, r] of Object.entries(first)) expect({ name, status: r.status, error: r.error }).toEqual({ name, status: 'ok', error: null });

    expect(await count('core.product')).toBe(2);
    expect(await count('core.order_line')).toBe(5); // o1..o4 + o5 from the order feed
    expect(await count('core.sale_event')).toBe(3);
    expect(await count('core.stock_snapshot')).toBe(2);
    expect(await count('core.funnel_daily')).toBe(3);
    expect(await count('core.ad_campaign')).toBe(2);
    expect(await count('core.ad_stat_daily')).toBe(2); // placements summed; associated kept apart
    expect(await count('core.finance_line')).toBe(18); // 17 non-zero report components + 1 upd
    expect(await count('core.review')).toBe(2);
    expect(await count('core.price_snapshot')).toBe(2);
    expect(await count("core.product_ref where ref_type = 'wb_barcode'")).toBe(3);
    expect(await count("core.product_ref where ref_type = 'wb_chrt'")).toBe(3);

    const upserted = Object.values(first).reduce((s, r) => s + r.rowsUpserted, 0);
    expect(upserted).toBeGreaterThan(40);

    // Same windows again (cursors now set): nothing changes, no new raw rows.
    const second = await runAll(h);
    for (const [name, r] of Object.entries(second)) {
      expect({ name, status: r.status, rows_upserted: r.rowsUpserted, rows_raw: r.rowsRaw }).toEqual({ name, status: 'ok', rows_upserted: 0, rows_raw: 0 });
    }
    // ops.sync_run says the same.
    const runs = await db.admin<{ n: number }[]>`
      select count(*)::int as n from ops.sync_run where id > (select max(id) - ${ALL.length} from ops.sync_run) and rows_upserted = 0 and status = 'ok'`;
    expect(runs[0]?.n).toBe(ALL.length);
  });

  it('orders and sales: values, cancel, return sign, cursor lastChangeDate', async () => {
    const h = await harness(db);
    await runJob(h.deps, 'wb.orders', 'hourly');
    await runJob(h.deps, 'wb.sales', 'hourly');
    const o4 = await db.admin<{ status: string; cancelled_at: Date | null; price_buyer: string; ordered_at: Date }[]>`
      select status, cancelled_at, price_buyer, ordered_at from core.order_line where order_key = 'o4'`;
    expect(o4[0]?.status).toBe('cancelled');
    expect(o4[0]?.cancelled_at?.toISOString()).toBe('2026-11-21T09:00:00.000Z'); // 12:00 MSK
    expect(o4[0]?.ordered_at.toISOString()).toBe('2026-11-20T06:00:00.000Z');
    const o1 = await db.admin<{ status: string; cancelled_at: Date | null }[]>`select status, cancelled_at from core.order_line where order_key = 'o1'`;
    expect(o1[0]).toEqual({ status: 'ordered', cancelled_at: null });
    const ret = await db.admin<{ event_type: string; amount_buyer: string; amount_payout: string }[]>`
      select event_type, amount_buyer, amount_payout from core.sale_event where event_key = 'R0000000003'`;
    expect(ret[0]).toEqual({ event_type: 'return', amount_buyer: '-1000.00', amount_payout: '-850.50' });

    const cur = await db.admin<{ job: string; cursor: unknown }[]>`select job, cursor from ops.sync_cursor order by job`;
    expect(cur).toEqual([
      { job: 'wb.orders', cursor: { lastChangeDate: '2026-11-21T12:00:00' } },
      { job: 'wb.sales', cursor: { lastChangeDate: '2026-11-17T15:00:00' } },
    ]);
    // Pagination: next dateFrom = lastChangeDate of the last row; [] ends it.
    const dates = h.wb.calls.filter((c) => c.path === '/api/v1/supplier/orders').map((c) => c.query.dateFrom);
    expect(dates).toEqual(['2026-08-30T00:00:00', '2026-11-17T09:00:30', '2026-11-21T12:00:00']);

    // Hourly continues from the cursor; an explicit window re-reads and changes nothing.
    h.wb.calls.length = 0;
    const again = await runJob(h.deps, 'wb.orders', 'hourly');
    expect(h.wb.calls.map((c) => c.query.dateFrom)).toEqual(['2026-11-21T12:00:00']);
    expect(again.rowsUpserted).toBe(0);
    const win = await runJob(h.deps, 'wb.orders', 'manual', { from: '2026-11-01', to: '2026-11-27' });
    expect(win).toMatchObject({ status: 'ok', rowsUpserted: 0, rowsRaw: 0 });
    const cur2 = await db.admin<{ cursor: unknown }[]>`select cursor from ops.sync_cursor where job = 'wb.orders'`;
    expect(cur2[0]?.cursor).toEqual({ lastChangeDate: '2026-11-21T12:00:00' }); // never moves back
  });

  it('a changed row is updated once (is distinct from), only it counts', async () => {
    const wb = wbOnFixtures();
    const h = await harness(db, wb);
    await runJob(h.deps, 'wb.orders', 'manual', { from: '2026-11-01' });
    wb.on('GET', `${STAT}/api/v1/supplier/orders`, (c) => {
      if ((c.query.dateFrom ?? '') !== '2026-11-01T00:00:00') return { json: [] };
      const rows = fixtureCopy('orders-page1') as Record<string, unknown>[];
      const first = rows[0];
      if (first) first.finishedPrice = 990;
      return { json: rows };
    });
    const r = await runJob(h.deps, 'wb.orders', 'manual', { from: '2026-11-01' });
    expect(r.rowsUpserted).toBe(1);
    const o1 = await db.admin<{ price_buyer: string }[]>`select price_buyer from core.order_line where order_key = 'o1'`;
    expect(o1[0]?.price_buyer).toBe('990.00');
  });

  it('buyouts and returns of WB at the buyer price finishedPrice, not priceWithDisc', async () => {
    const wb = wbOnFixtures();
    const h = await harness(db, wb);
    wb.on('GET', `${STAT}/api/v1/supplier/sales`, (c) => {
      if ((c.query.dateFrom ?? '') >= '2026-11-17T15:00:00') return { json: [] };
      const rows = fixtureCopy('sales-page1') as Record<string, unknown>[];
      // SPP: the buyer paid less than the seller price.
      for (const r of rows) r.finishedPrice = Number(r.priceWithDisc) * 0.8;
      return { json: rows };
    });
    await runJob(h.deps, 'wb.sales', 'hourly');
    const ev = await db.admin<{ event_key: string; amount_buyer: string }[]>`
      select event_key, amount_buyer from core.sale_event where marketplace = 'wb' order by event_key`;
    expect(ev).toEqual([
      { event_key: 'R0000000003', amount_buyer: '-800.00' },
      { event_key: 'S0000000001', amount_buyer: '800.00' },
      { event_key: 'S0000000002', amount_buyer: '400.00' },
    ]);
  });

  it('cards: cursor updatedAt + nmID, next run sends it; product linked to the item by article', async () => {
    await seedItemCost();
    const h = await harness(db);
    await runJob(h.deps, 'wb.cards', 'nightly');
    const cur = await db.admin<{ cursor: unknown }[]>`select cursor from ops.sync_cursor where job = 'wb.cards'`;
    expect(cur[0]?.cursor).toEqual({ updatedAt: '2026-11-21T10:00:00Z', nmID: 1002 });
    h.wb.calls.length = 0;
    await runJob(h.deps, 'wb.cards', 'nightly');
    expect(h.wb.calls[0]?.body).toMatchObject({ settings: { cursor: { limit: 100, updatedAt: '2026-11-21T10:00:00Z', nmID: 1002 }, sort: { ascending: true } } });
    const p = await db.admin<{ external_id: string; offer_id: string; linked: boolean }[]>`
      select external_id, offer_id, item_id is not null as linked from core.product order by external_id`;
    expect(p).toEqual([
      { external_id: '1001', offer_id: 'ART-1001', linked: true },
      { external_id: '1002', offer_id: 'ART-1002', linked: false },
    ]);
  });

  it('stocks: sizes summed per warehouse; a product gone from the report goes to 0 for today', async () => {
    const wb = wbOnFixtures();
    const h = await harness(db, wb);
    await runJob(h.deps, 'wb.stocks', 'hourly');
    const s = await db.admin<{ warehouse: string; available: number; in_way_to_client: number }[]>`
      select warehouse, available, in_way_to_client from core.stock_snapshot order by warehouse`;
    expect(s).toEqual([
      { warehouse: 'Коледино', available: 15, in_way_to_client: 2 },
      { warehouse: 'Электросталь', available: 7, in_way_to_client: 1 },
    ]);
    wb.on('POST', 'seller-analytics-api.wildberries.ru/api/analytics/v1/stocks-report/wb-warehouses', {
      json: { data: { items: [{ nmId: 1001, chrtId: 5001, warehouseName: 'Коледино', quantity: 15, inWayToClient: 2, inWayFromClient: 1 }] } },
    });
    const r = await runJob(h.deps, 'wb.stocks', 'hourly');
    expect(r.rowsUpserted).toBe(1); // only Электросталь -> 0
    const e = await db.admin<{ available: number }[]>`select available from core.stock_snapshot where warehouse = 'Электросталь'`;
    expect(e[0]?.available).toBe(0);
  });

  it('ads: placements summed, associated conversions apart, campaign statuses', async () => {
    const h = await harness(db);
    await runJob(h.deps, 'wb.ads', 'nightly', { days: 14 });
    const st = await db.admin<{ product_key: string; conversion_type: string; views: string; spend: string; orders: number; orders_amount: string }[]>`
      select product_key, conversion_type, views::text, spend, orders, orders_amount from core.ad_stat_daily order by product_key`;
    expect(st).toEqual([
      { product_key: '1001', conversion_type: 'direct', views: '1500', spend: '130.50', orders: 3, orders_amount: '3000.00' },
      { product_key: '1002', conversion_type: 'associated', views: '0', spend: '0.00', orders: 1, orders_amount: '2000.00' },
    ]);
    const c = await db.admin<{ campaign_id: string; status: string; payment_model: string }[]>`
      select campaign_id, status, payment_model from core.ad_campaign order by campaign_id`;
    expect(c).toEqual([
      { campaign_id: '77', status: 'active', payment_model: 'cpm' },
      { campaign_id: '78', status: 'paused', payment_model: 'cpc' },
    ]);
    const stats = h.wb.calls.filter((x) => x.path === '/api/advert/v4/fullstats');
    expect(stats.map((x) => x.query)).toEqual([{ advertIds: '77,78', beginDate: '2026-11-14', endDate: '2026-11-27' }]);
  });
});

describe('finance and marts', () => {
  it('closed week: forPay of the ledger equals forPaySum of the report list; a broken ledger fails the check', async () => {
    const h = await harness(db);
    await runJob(h.deps, 'wb.finance', 'nightly', { days: 14, period: 'daily' });
    await runJob(h.deps, 'wb.finance', 'nightly', { days: 35, period: 'weekly' });
    // Detailed pagination: rrdId 0, then the last rrdId, until 204.
    const det = h.wb.calls.filter((c) => c.path === '/api/finance/v1/sales-reports/detailed').map((c) => (c.body as { rrdId: number }).rrdId);
    expect(det).toEqual([0, 5]);

    const c = await financeWeek({ sql: db.sql, accountId: h.deps.accountId }, '2026-11-16', '2026-11-22');
    expect(c).toEqual({ from: '2026-11-16', to: '2026-11-22', expected: '2120.35', actual: '2120.35', weeklyReports: 1, dailyReports: 2 });
    // Independent of the code: sum of the forPay field of the recorded detail rows, signed.
    const rows = fixtureCopy('finance-detailed-daily') as { forPay: string; docTypeName: string }[];
    const sum = rows.reduce((s, r) => s + (r.docTypeName === 'Возврат' ? -1 : 1) * Math.round(Number(r.forPay) * 100), 0) / 100;
    expect(sum.toFixed(2)).toBe('2120.35');

    const ok = await runJob(h.deps, 'qa.wb_finance_week', 'nightly');
    expect(ok.status).toBe('ok');
    await db.admin`update core.finance_line set amount = amount + 0.01 where line_key = '5:commission:forPay'`;
    const bad = await runJob(h.deps, 'qa.wb_finance_week', 'nightly');
    expect(bad).toMatchObject({ status: 'error', error: null, rowsUpserted: 1 });
  });

  it('ledger components of a report row; payout and fees in mart.product_day; repeat writes nothing', async () => {
    await seedItemCost();
    const h = await harness(db);
    for (const [job, mode, params] of ALL) await runJob(h.deps, job, mode, params);
    const lines = await db.admin<{ line_key: string; category: string; amount: string }[]>`
      select line_key, category, amount from core.finance_line where line_key like '1:%' order by line_key`;
    expect(lines).toEqual([
      { line_key: '1:acquiringFee', category: 'acquiring', amount: '-15.00' },
      { line_key: '1:commission:forPay', category: 'commission', amount: '-134.50' },
      { line_key: '1:deliveryService', category: 'logistics', amount: '-50.00' },
      { line_key: '1:retailAmount', category: 'sale', amount: '1000.00' },
    ]);

    const m = await runJob(h.deps, 'mart.recompute', 'manual', { from: '2026-11-14', to: '2026-11-27' });
    expect(m.status).toBe('ok');
    const pd = await db.admin<Record<string, string | number | null>[]>`
      select d.orders_qty, d.orders_sum, d.buyouts_qty, d.buyouts_sum, d.commission, d.logistics, d.acquiring, d.payout,
             d.cogs, d.margin, d.margin_pct
      from mart.product_day d join core.product p on p.id = d.product_id
      where p.external_id = '1001' and d.day = '2026-11-16'`;
    expect(pd[0]).toEqual({
      orders_qty: 1, orders_sum: '1000.00', buyouts_qty: 1, buyouts_sum: '1000.00', commission: '134.50', logistics: '50.00',
      acquiring: '15.00', payout: '800.50', cogs: '300.00', margin: '500.50', margin_pct: '0.5005',
    });
    const ret = await db.admin<Record<string, string | number | null>[]>`
      select d.returns_qty, d.returns_sum, d.payout, d.cogs, d.margin
      from mart.product_day d join core.product p on p.id = d.product_id
      where p.external_id = '1001' and d.day = '2026-11-17'`;
    expect(ret[0]).toEqual({ returns_qty: 1, returns_sum: '1000.00', payout: '-900.50', cogs: '-300.00', margin: '-600.50' });

    const acc = await db.admin<Record<string, string | number | null>[]>`
      select storage, storage_unallocated, cogs, ad_spend from mart.account_day where day = '2026-11-17'`;
    // 1002 has no cost price and sold on 11-17: the cabinet day has no cogs (no partial margin).
    expect(acc[0]).toEqual({ storage: '123.45', storage_unallocated: '123.45', cogs: null, ad_spend: '0.00' });
    const ads = await db.admin<{ ad_spend: string; drr: string | null }[]>`select ad_spend, drr from mart.account_day where day = '2026-11-26'`;
    expect(ads[0]).toEqual({ ad_spend: '130.50', drr: null });
    expect(await count('mart.account_day')).toBe(14);
    expect(await count('mart.total_day')).toBe(14);
    const tot = await db.admin<{ payout: string }[]>`select sum(payout)::text as payout from mart.total_day`;
    const led = await db.admin<{ payout: string }[]>`select sum(amount)::text as payout from core.finance_line where category <> 'advertising'`;
    expect(tot[0]?.payout).toBe(led[0]?.payout);

    const again = await runJob(h.deps, 'mart.recompute', 'manual', { from: '2026-11-14', to: '2026-11-27' });
    expect(again.rowsUpserted).toBe(0);
    // Period compare of 0013 works on top of the marts: the days of the daily reports 501, 502.
    const pc = await db.admin<{ period: string; payout: string | null }[]>`select period, payout from mart.period_compare('2026-11-16', '2026-11-17', 'all')`;
    // payout = forPay 2120.35 - logistics 145 - storage 123.45 - penalty 100.
    expect(pc.find((r) => r.period === 'current')?.payout).toBe('1751.90');
    // 0026: 18–22.11 have no daily report – the week's payout is unknown, not the two days' sum.
    const week = await db.admin<{ period: string; payout: string | null }[]>`select period, payout from mart.period_compare('2026-11-16', '2026-11-22', 'all')`;
    expect(week.find((r) => r.period === 'current')?.payout).toBeNull();
  });
});

describe('edge cases', () => {
  it('order feed: a later cancel updates an order known only from the feed', async () => {
    const wb = wbOnFixtures();
    const h = await harness(db, wb);
    await runJob(h.deps, 'wb.order_feed', 'hourly');
    const feed = fixtureCopy('order-feed') as { data: { orders: { srid: string; status: string }[] } };
    for (const o of feed.data.orders) if (o.srid === 'o5') o.status = 'cancel';
    wb.on('POST', 'seller-analytics-api.wildberries.ru/api/analytics/v1/order-feed', { json: feed });
    const r = await runJob(h.deps, 'wb.order_feed', 'hourly');
    expect(r.rowsUpserted).toBe(1);
    const o5 = await db.admin<{ status: string }[]>`select status from core.order_line where order_key = 'o5'`;
    expect(o5[0]?.status).toBe('cancelled');
  });

  it('an updated row points at the response it came from (raw_id refreshed)', async () => {
    const wb = wbOnFixtures();
    const h = await harness(db, wb);
    await runJob(h.deps, 'wb.orders', 'manual', { from: '2026-11-01' });
    wb.on('GET', `${STAT}/api/v1/supplier/orders`, (c) => {
      if ((c.query.dateFrom ?? '') !== '2026-11-01T00:00:00') return { json: [] };
      const rows = fixtureCopy('orders-page1') as Record<string, unknown>[];
      if (rows[0]) rows[0].finishedPrice = 990;
      return { json: rows };
    });
    await runJob(h.deps, 'wb.orders', 'manual', { from: '2026-11-01' });
    const r = await db.admin<{ fresh: boolean; untouched: boolean }[]>`
      select bool_or(order_key = 'o1' and raw_id = (select max(id) from raw.api_response)) as fresh,
             bool_and(order_key = 'o1' or raw_id < (select max(id) from raw.api_response)) as untouched
      from core.order_line`;
    expect(r[0]).toEqual({ fresh: true, untouched: true });
  });

  it('a failed transaction does not count its rows; nothing committed + time limit = error, not partial', async () => {
    const h = await harness(db);
    await db.admin`alter table core.stock_snapshot add constraint t_fail check (available < 10) not valid`;
    try {
      const r = await runJob(h.deps, 'wb.stocks', 'hourly');
      expect(r).toMatchObject({ status: 'error', error: 'db_error', rowsRaw: 0, rowsUpserted: 0 });
    } finally {
      await db.admin`alter table core.stock_snapshot drop constraint t_fail`;
    }
  });

  it('ad charges paid from payouts (deduction for promotion) are advertising, not other fees', async () => {
    const wb = wbOnFixtures();
    const rows = fixtureCopy('finance-detailed-daily') as Record<string, unknown>[];
    rows.push({ ...rows[3], rrdId: 6, deduction: '500.00', paidStorage: '0', bonusTypeName: 'Оказание услуг «ВБ.Продвижение»' });
    wb.on('POST', 'finance-api.wildberries.ru/api/finance/v1/sales-reports/detailed', (c) =>
      (c.body as { rrdId: number }).rrdId > 0 ? { status: 204 } : { json: rows },
    );
    const h = await harness(db, wb);
    await runJob(h.deps, 'wb.finance', 'nightly', { days: 14, period: 'daily' });
    const l = await db.admin<{ category: string }[]>`select category from core.finance_line where line_key = '6:deduction'`;
    expect(l[0]?.category).toBe('advertising');
  });

  it('wb.finance: a detail page that fails the schema keeps why in error_detail – paths, types, rows, no values', async () => {
    const wb = wbOnFixtures();
    const page2 = (fixtureCopy('finance-detailed-daily') as Record<string, unknown>[]).map((r, i): Record<string, unknown> => ({ ...r, rrdId: 10 + i }));
    page2[1] = { ...page2[1], retailAmount: 'VALUE-MARKER' };
    page2[3] = { ...page2[3], nmId: '1003' };
    wb.on('POST', 'finance-api.wildberries.ru/api/finance/v1/sales-reports/detailed', (c) => {
      const rrdId = (c.body as { rrdId: number }).rrdId;
      return rrdId === 0 ? { json: fixtureCopy('finance-detailed-daily') } : rrdId === 5 ? { json: page2 } : { status: 204 };
    });
    const h = await harness(db, wb);
    const r = await runJob(h.deps, 'wb.finance', 'nightly', { days: 14, period: 'daily' });
    expect(r).toMatchObject({ status: 'error', error: 'bad_response', httpStatus: 200 });
    const s = await db.admin<{ error_detail: string | null }[]>`select error_detail from ops.sync_run where id = ${r.runId}`;
    expect(s[0]?.error_detail).toBe(
      `schema: 2 of ${page2.length} rows fail, 2 issues; ` +
        '$[].retailAmount invalid_format expected string(regex) got string rows 1 first 1; ' +
        '$[].nmId invalid_type expected number got string rows 1 first 3',
    );
    expect(s[0]?.error_detail).not.toContain('VALUE-MARKER');
    expect(s[0]?.error_detail).not.toContain('1003');
    expect(h.logs.join('\n')).not.toContain('retailAmount');
  });

  it('backfill: a busy lock does not spin the queue; partial runs are capped by attempts', async () => {
    const h = await harness(db);
    await enqueueBackfill(db.sql, 'wb', 'wb.stocks', '2026-11-27', '2026-11-27', h.deps.now());
    await db.admin`delete from ops.backfill_task where job <> 'wb.stocks'`;
    const holder = await db.admin.reserve();
    try {
      await holder`select pg_advisory_lock(20261127, hashtext('wb.stocks'))`;
      const s = new Scheduler(h.deps, loadSchedule({ entries: [] }));
      expect(await s.step()).toBe(false); // nothing useful done -> the loop sleeps
      await holder`select pg_advisory_unlock(20261127, hashtext('wb.stocks'))`;
    } finally {
      holder.release();
    }
    const t = await db.admin<{ status: string }[]>`select status from ops.backfill_task where job = 'wb.stocks'`;
    expect(t[0]?.status).toBe('pending');
    // A window that always hits the time limit stops after MAX_ATTEMPTS instead of blocking the queue.
    await db.admin`update ops.backfill_task set status = 'pending', attempts = 4 where job = 'wb.stocks'`;
    h.deps.jobTimeoutMs = 1;
    h.wb.on('POST', 'seller-analytics-api.wildberries.ru/api/analytics/v1/stocks-report/wb-warehouses', { json: fixtureCopy('stocks'), delayMs: 200 });
    await runNextBackfill(h.deps);
    const t2 = await db.admin<{ status: string; attempts: number }[]>`select status, attempts from ops.backfill_task where job = 'wb.stocks'`;
    expect(t2[0]).toEqual({ status: 'error', attempts: 5 });
    expect(await runNextBackfill(h.deps)).toBeNull();
  });

  it('qa.mart_gaps fails on a day without any source data even when mart rows exist', async () => {
    const h = await harness(db);
    await runJob(h.deps, 'wb.orders', 'hourly'); // orders only on 16-20.11
    await runJob(h.deps, 'mart.recompute', 'manual', { days: 35 });
    const r = await runJob(h.deps, 'qa.mart_gaps', 'nightly');
    expect(r.status).toBe('error');
    expect(r.rowsUpserted).toBeGreaterThan(0);
  });

  // 30 days recomputed including today, while the check wanted 30 closed
  // days – the oldest one lies before anything the mart was ever computed for.
  it('qa.mart_gaps: days before the first recomputed day are not holes', async () => {
    const h = await harness(db);
    await seedDailyOrders(h, '2026-10-28', '2026-11-27');
    await runJob(h.deps, 'mart.recompute', 'manual', { days: 30 }); // from 29.10 to today 27.11
    const r = await runJob(h.deps, 'qa.mart_gaps', 'manual');
    expect(r).toMatchObject({ status: 'ok', rowsRaw: 29, rowsUpserted: 0 });
    const w = await db.admin<{ f: string; t: string }[]>`
      select (window_from at time zone 'Europe/Moscow')::date::text as f,
             (window_to at time zone 'Europe/Moscow')::date::text as t
      from ops.sync_run where id = ${r.runId}`;
    expect(w[0]).toEqual({ f: '2026-10-29', t: '2026-11-27' }); // checked 29.10 to 26.11
  });

  it('qa.mart_gaps: a lost mart row of a recomputed day is a hole, also the first day', async () => {
    const h = await harness(db);
    await seedDailyOrders(h, '2026-10-28', '2026-11-27');
    await runJob(h.deps, 'mart.recompute', 'manual', { days: 30 });
    await db.admin`delete from mart.account_day where day in ('2026-10-29', '2026-11-10')`;
    const r = await runJob(h.deps, 'qa.mart_gaps', 'manual');
    expect(r).toMatchObject({ status: 'error', rowsRaw: 29, rowsUpserted: 2 });
  });

  it('qa.mart_gaps: orders loaded but the mart never recomputed – all 30 days are holes', async () => {
    const h = await harness(db);
    await seedDailyOrders(h, '2026-10-28', '2026-11-27');
    const r = await runJob(h.deps, 'qa.mart_gaps', 'manual');
    expect(r).toMatchObject({ status: 'error', rowsRaw: 30, rowsUpserted: 30 });
  });

  it('qa.mart_gaps: only today recomputed so far – nothing to check', async () => {
    const h = await harness(db);
    await seedDailyOrders(h, '2026-11-27', '2026-11-27');
    await runJob(h.deps, 'mart.recompute', 'manual', { days: 1 });
    const r = await runJob(h.deps, 'qa.mart_gaps', 'manual');
    expect(r).toMatchObject({ status: 'skipped', rowsRaw: 0, rowsUpserted: 0 });
  });

  it('order feed: selectedPeriod is Moscow date-time, today ends now, an old start is clamped', async () => {
    const h = await harness(db);
    const period = () => (h.wb.calls.at(-1)?.body as { selectedPeriod: unknown }).selectedPeriod;

    expect(await runJob(h.deps, 'wb.order_feed', 'hourly')).toMatchObject({ status: 'ok', error: null });
    expect(period()).toEqual({ start: '2026-11-27T00:00:00+03:00', end: '2026-11-27T12:00:00+03:00' });

    await runJob(h.deps, 'wb.order_feed', 'manual', { from: '2026-11-20', to: '2026-11-21' });
    expect(period()).toEqual({ start: '2026-11-20T00:00:00+03:00', end: '2026-11-21T23:59:59+03:00' });

    // Not earlier than 31 days before now: the window is clamped to today - 30.
    // The fake clock has moved by the waits of the rate limiter.
    const now = `${mskDateTime(h.deps.now())}+03:00`;
    await runJob(h.deps, 'wb.order_feed', 'manual', { from: '2026-01-01' });
    expect(period()).toEqual({ start: '2026-10-28T00:00:00+03:00', end: now });
  });

  it('order feed: pages of 10000 with one period and the snapshotTime of the first answer', async () => {
    const feed = fixtureCopy('order-feed') as { data: { snapshotTime: string; orders: Record<string, unknown>[] } };
    const first = feed.data.orders[0];
    const page = Array.from({ length: 10_000 }, (_, i) => ({ ...first, srid: `p${i}` }));
    const wb = wbOnFixtures();
    const h = await harness(db, wb);
    wb.on('POST', 'seller-analytics-api.wildberries.ru/api/analytics/v1/order-feed', (c, n) => {
      h.clock.t += 75_000; // the period must not move with the clock between pages
      const orders = n === 1 ? page : [{ ...first, srid: 'tail' }];
      return orderFeedRefusal(c.body) ?? { json: { data: { ...feed.data, orders } } };
    });
    const r = await runJob(h.deps, 'wb.order_feed', 'manual', { days: 30 });
    expect(r).toMatchObject({ status: 'ok', rowsRaw: 2, rowsUpserted: 10_001 });
    const bodies = wb.calls.map((c) => c.body as { selectedPeriod: unknown; pagination: unknown });
    expect(bodies.map((b) => b.pagination)).toEqual([
      { offset: 0, limit: 10_000 },
      { offset: 10_000, limit: 10_000, snapshotTime: feed.data.snapshotTime },
    ]);
    expect(bodies[1]?.selectedPeriod).toEqual(bodies[0]?.selectedPeriod);
  });
});

describe('mart edge cases', () => {
  it('a ratio that does not fit numeric(12,4) is null, the recompute still succeeds', async () => {
    const h = await harness(db);
    const p = await db.admin<{ id: string }[]>`
      insert into core.product (account_id, marketplace, external_id) values (${h.deps.accountId}, 'wb', '1') returning id`;
    const pid = p[0]?.id ?? '0';
    await db.admin`insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_with_disc, status)
                   values (${h.deps.accountId}, 'wb', 'x1', ${pid}, '2026-11-20T10:00:00+03', 1, 0.01, 'ordered')`;
    await db.admin`insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, spend)
                   values (${h.deps.accountId}, '1', '2026-11-20', '1', ${pid}, 9999999)`;
    const r = await runJob(h.deps, 'mart.recompute', 'manual', { from: '2026-11-20', to: '2026-11-20' });
    expect(r.status).toBe('ok');
    const d = await db.admin<{ drr: string | null; ad_spend: string }[]>`select drr, ad_spend from mart.product_day`;
    expect(d[0]).toEqual({ drr: null, ad_spend: '9999999.00' });
  });
});

describe('errors, secrets, locks', () => {
  it('the WB key never reaches logs, ops.sync_run or raw; a 5xx is stored as http_error + status, its answer only cleaned', async () => {
    const key = fakeWbKey();
    const wb = wbOnFixtures();
    wb.on('GET', `${STAT}/api/v1/supplier/sales`, { status: 500, body: `internal error, token=${key}, dsn postgres://mpdash_sync:pw@db/postgres` });
    const h = await harness(db, wb, key);
    await runAll(h);
    const r = await runJob(h.deps, 'wb.sales', 'hourly');
    expect(r).toMatchObject({ status: 'error', error: 'http_error', httpStatus: 500 });
    expect(wb.calls.some((c) => c.authorization === key)).toBe(true); // the key was really used

    const all = h.logs.join('\n');
    expect(all).not.toContain('TESTKEYMARKER');
    expect(all).not.toContain(key.split('.')[1] ?? 'x');
    expect(all).not.toContain('postgres://');
    const runs = await db.admin<{ t: string }[]>`select coalesce(string_agg(row_to_json(r)::text, ''), '') as t from ops.sync_run r`;
    expect(runs[0]?.t).not.toContain('TESTKEYMARKER');
    expect(runs[0]?.t).not.toContain(key.split('.')[1] ?? 'x');
    expect(runs[0]?.t).not.toContain('mpdash_sync:pw');
    expect(all).not.toContain('internal error'); // the answer goes to the database only
    const raw = await db.admin<{ t: string }[]>`select coalesce(string_agg(request::text || payload::text, ''), '') as t from raw.api_response`;
    expect(raw[0]?.t).not.toContain('TESTKEYMARKER');
    const codes = await db.admin<{ error: string | null }[]>`select distinct error from ops.sync_run`;
    for (const c of codes) expect([null, 'http_error']).toContain(c.error);
  });

  it('a 400 keeps the WB answer in ops.sync_run.error_detail, closed to the readers', async () => {
    const key = fakeWbKey();
    const wb = wbOnFixtures();
    wb.on('POST', 'seller-analytics-api.wildberries.ru/api/analytics/v1/order-feed', {
      status: 400,
      json: { title: 'Bad Request', detail: `selectedPeriod.start: cannot parse; got ${key}`, origin: 'fake-wb' },
    });
    const h = await harness(db, wb, key);
    const r = await runJob(h.deps, 'wb.order_feed', 'hourly');
    expect(r).toMatchObject({ status: 'error', error: 'http_error', httpStatus: 400 });
    const s = await db.admin<{ error: string; error_detail: string }[]>`
      select error, error_detail from ops.sync_run where id = ${r.runId}`;
    expect(s[0]?.error).toBe('http_error');
    expect(s[0]?.error_detail).toContain('selectedPeriod.start: cannot parse');
    expect(s[0]?.error_detail).toContain('[redacted]');
    expect(s[0]?.error_detail).not.toContain(key.split('.')[1] ?? 'x');
    expect(h.logs.join('\n')).not.toContain('cannot parse');
    for (const role of ['mpdash_read', 'mpdash_app']) {
      await expect(
        db.admin.begin(async (tx) => {
          await tx.unsafe(`set local role ${role}`);
          await tx`select error_detail from ops.sync_run`;
        }),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it('a successful run has no error_detail, also after a retried 429', async () => {
    const wb = wbOnFixtures();
    wb.on('GET', `${STAT}/api/v1/supplier/sales`, (c, n) =>
      n === 1 ? { status: 429, json: { detail: 'slow down' }, headers: { 'X-Ratelimit-Retry': '3' } } : replySales(c.query.dateFrom ?? ''),
    );
    const h = await harness(db, wb);
    const r = await runJob(h.deps, 'wb.sales', 'hourly');
    expect(r.status).toBe('ok');
    const s = await db.admin<{ error_detail: string | null }[]>`select error_detail from ops.sync_run where id = ${r.runId}`;
    expect(s[0]?.error_detail).toBeNull();
  });

  it('401 -> auth_failed; schema failure -> bad_response and nothing written', async () => {
    const wb = new FakeWb()
      .on('GET', `${STAT}/api/v1/supplier/orders`, { status: 401, json: { title: 'unauthorized' } })
      .on('GET', `${STAT}/api/v1/supplier/sales`, { json: [{ saleID: 'S1', nmId: 'not a number' }] });
    const h = await harness(db, wb);
    expect(await runJob(h.deps, 'wb.orders', 'hourly')).toMatchObject({ status: 'error', error: 'auth_failed', httpStatus: 401 });
    expect(await runJob(h.deps, 'wb.sales', 'hourly')).toMatchObject({ status: 'error', error: 'bad_response', httpStatus: 200 });
    expect(await count('raw.api_response')).toBe(0);
    expect(await count('core.sale_event')).toBe(0);
    const s = await db.admin<{ error: string; http_status: number }[]>`select error, http_status from ops.sync_run order by id`;
    expect(s).toEqual([
      { error: 'auth_failed', http_status: 401 },
      { error: 'bad_response', http_status: 200 },
    ]);
  });

  it('429 with X-Ratelimit-Retry inside a job: waits, retries, ok', async () => {
    const wb = wbOnFixtures();
    wb.on('GET', `${STAT}/api/v1/supplier/sales`, (c, n) =>
      n === 1 ? { status: 429, headers: { 'X-Ratelimit-Retry': '3' } } : replySales(c.query.dateFrom ?? ''),
    );
    const h = await harness(db, wb);
    const r = await runJob(h.deps, 'wb.sales', 'hourly');
    expect(r).toMatchObject({ status: 'ok', error: null });
    expect(h.clock.sleeps).toContain(3000);
    expect(await count('core.sale_event')).toBe(3);
  });

  it('advisory lock: a second copy of the job is skipped', async () => {
    const h = await harness(db);
    const holder = await db.admin.reserve();
    try {
      await holder`select pg_advisory_lock(20261127, hashtext('wb.stocks'))`;
      const r = await runJob(h.deps, 'wb.stocks', 'hourly');
      expect(r.status).toBe('skipped');
      expect(h.wb.calls).toHaveLength(0);
      await holder`select pg_advisory_unlock(20261127, hashtext('wb.stocks'))`;
    } finally {
      holder.release();
    }
    expect((await runJob(h.deps, 'wb.stocks', 'hourly')).status).toBe('ok');
  });

  it('time limit: partial, cursor only over committed pages', async () => {
    const wb = wbOnFixtures();
    wb.on('GET', `${STAT}/api/v1/supplier/orders`, (c) => {
      const from = c.query.dateFrom ?? '';
      if (from < '2026-11-17T09:00:30') return { json: fixtureCopy('orders-page1') };
      return { json: fixtureCopy('orders-page2'), delayMs: 5_000 };
    });
    const h = await harness(db, wb);
    h.deps.jobTimeoutMs = 300;
    const r = await runJob(h.deps, 'wb.orders', 'hourly');
    expect(r).toMatchObject({ status: 'partial', error: 'timeout' });
    expect(await count('core.order_line')).toBe(3);
    const cur = await db.admin<{ cursor: unknown }[]>`select cursor from ops.sync_cursor where job = 'wb.orders'`;
    expect(cur[0]?.cursor).toEqual({ lastChangeDate: '2026-11-17T09:00:30' });
  });
});

function replySales(dateFrom: string) {
  return dateFrom < '2026-11-17T15:00:00' ? { json: fixtureCopy('sales-page1') } : { json: [] };
}

describe('backfill, keys, migrate', () => {
  it('windows: finance by month from 29.01.2024, orders 90 days; queue runs to done and survives a restart', async () => {
    const h = await harness(db);
    await enqueueBackfill(db.sql, 'wb', 'wb.finance', '2024-01-01', '2024-04-10', h.deps.now());
    await enqueueBackfill(db.sql, 'wb', 'wb.orders', '2026-01-01', '2026-11-27', h.deps.now());
    const t = await db.admin<{ job: string; window_from: string; window_to: string }[]>`
      select job, window_from::text, window_to::text from ops.backfill_task order by id`;
    expect(t).toEqual([
      // Finance newest month first.
      { job: 'wb.finance', window_from: '2024-04-01', window_to: '2024-04-10' },
      { job: 'wb.finance', window_from: '2024-03-01', window_to: '2024-03-31' },
      { job: 'wb.finance', window_from: '2024-02-01', window_to: '2024-02-29' },
      { job: 'wb.finance', window_from: '2024-01-29', window_to: '2024-01-31' },
      { job: 'mart.recompute', window_from: '2024-03-31', window_to: '2024-04-10' },
      { job: 'mart.recompute', window_from: '2024-02-29', window_to: '2024-03-30' },
      { job: 'mart.recompute', window_from: '2024-01-29', window_to: '2024-02-28' },
      { job: 'wb.orders', window_from: '2026-08-30', window_to: '2026-11-27' },
      { job: 'mart.recompute', window_from: '2026-08-30', window_to: '2026-09-29' },
      { job: 'mart.recompute', window_from: '2026-09-30', window_to: '2026-10-30' },
      { job: 'mart.recompute', window_from: '2026-10-31', window_to: '2026-11-27' },
    ]);
    // A worker stopped mid-task: the task returns to the queue.
    await db.admin`update ops.backfill_task set status = 'running' where id = 1`;
    await resetStaleBackfill(db.sql);
    let n = 0;
    while ((await runNextBackfill(h.deps)) !== null) n += 1;
    expect(n).toBe(11);
    const st = await db.admin<{ status: string; n: number }[]>`select status, count(*)::int as n from ops.backfill_task group by 1`;
    expect(st).toEqual([{ status: 'done', n: 11 }]);
    const detail = h.wb.calls.filter((c) => c.path === '/api/finance/v1/sales-reports/detailed' && (c.body as { rrdId: number }).rrdId === 0);
    expect(detail.map((c) => (c.body as { dateFrom: string }).dateFrom)).toEqual(['2024-04-01', '2024-03-01', '2024-02-01', '2024-01-29']);
    const modes = await db.admin<{ mode: string }[]>`select distinct mode from ops.sync_run`;
    expect(modes).toEqual([{ mode: 'backfill' }]);
    // Asking for the same windows again re-queues them.
    expect(await enqueueBackfill(db.sql, 'wb', 'wb.finance', '2024-01-01', '2024-04-10', h.deps.now())).toBe(7);
  });

  it('wb.finance runs newest month first, also a queue enqueued oldest first; a mart over loaded months does not wait for the rest', async () => {
    const h = await harness(db);
    // As the queue was written before this rule: oldest window first by id.
    await db.admin`
      insert into ops.backfill_task (source, job, window_from, window_to)
      values ('wb', 'wb.finance', '2024-01-29', '2024-01-31'), ('wb', 'wb.finance', '2024-02-01', '2024-02-29'),
             ('wb', 'wb.finance', '2024-03-01', '2024-03-31'), ('mart', 'mart.recompute', '2024-03-01', '2024-03-31'),
             ('mart', 'mart.recompute', '2024-01-29', '2024-02-28')`;
    const order: string[] = [];
    for (;;) {
      const next = await db.admin<{ job: string; window_from: string }[]>`
        select job, window_from::text from ops.backfill_task where status = 'pending' order by id`;
      if (next.length === 0) break;
      const before = new Set(next.map((t) => `${t.job} ${t.window_from}`));
      expect(await runNextBackfill(h.deps)).not.toBeNull();
      const after = await db.admin<{ job: string; window_from: string }[]>`
        select job, window_from::text from ops.backfill_task where status = 'pending'`;
      const left = new Set(after.map((t) => `${t.job} ${t.window_from}`));
      order.push(...[...before].filter((k) => !left.has(k)));
    }
    expect(order).toEqual([
      'wb.finance 2024-03-01',
      'mart.recompute 2024-03-01',
      'wb.finance 2024-02-01',
      'wb.finance 2024-01-29',
      'mart.recompute 2024-01-29',
    ]);
    const st = await db.admin<{ status: string; n: number }[]>`select status, count(*)::int as n from ops.backfill_task group by 1`;
    expect(st).toEqual([{ status: 'done', n: 5 }]);
    // A new request is queued newest first as well.
    await db.admin`truncate ops.backfill_task`;
    await enqueueBackfill(db.sql, 'wb', 'wb.finance', '2024-01-01', '2024-04-10', h.deps.now());
    const t = await db.admin<{ job: string; window_from: string }[]>`select job, window_from::text from ops.backfill_task order by id`;
    expect(t.filter((x) => x.job === 'wb.finance').map((x) => x.window_from)).toEqual(['2024-04-01', '2024-03-01', '2024-02-01', '2024-01-29']);
    expect(t.filter((x) => x.job === 'mart.recompute').map((x) => x.window_from)).toEqual(['2024-03-31', '2024-02-29', '2024-01-29']);
  });

  it('check-keys: expiry and read-only bit from the JWT payload, nothing of the key stored or logged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rk'));
    const file = join(dir, 'wb.key');
    const key = fakeWbKey({ s: 2 ** 1 + 2 ** 2 + 2 ** 5 }); // no read-only bit, categories 3, 6, 7, 13 missing
    writeFileSync(file, `${key}\n`, { mode: 0o600 });
    const h = await harness(db, new FakeWb(), key);
    h.deps.wbKeyFile = file;
    const r = await runJob(h.deps, 'ops.check_keys', 'nightly');
    expect(r.status).toBe('ok');
    const ks = await db.admin<{ source: string; expires_at: Date }[]>`select source, expires_at from ops.key_status`;
    expect(ks[0]?.expires_at.toISOString()).toBe('2027-06-30T00:00:00.000Z');
    const line = h.logs.find((l) => l.includes('keys.checked')) ?? '';
    expect(JSON.parse(line)).toMatchObject({ read_only: false, missing_categories: [3, 6, 7, 13], days_left: 214 });
    expect(h.logs.join('\n')).not.toContain('TESTKEYMARKER');
    expect((await runJob(h.deps, 'qa.key_expiry', 'nightly')).status).toBe('ok');

    writeFileSync(file, fakeWbKey({ exp: new Date('2026-11-01T00:00:00Z') }));
    expect(await runJob(h.deps, 'ops.check_keys', 'nightly')).toMatchObject({ status: 'error', error: 'key_expired' });
    expect((await runJob(h.deps, 'qa.key_expiry', 'nightly')).status).toBe('error');
  });

  it('migrate: a second run applies nothing (same ledger as deploy/scripts/migrate.sh)', async () => {
    const res = await migrate(db.admin, join(import.meta.dirname, '..', '..', '..', 'db', 'migrations'));
    expect(res.applied).toBe(0);
    expect(res.skipped).toBeGreaterThanOrEqual(13);
  });

  it('mpdash_sync cannot rewrite raw (append-only) – the worker never needs to', async () => {
    const h = await harness(db);
    await runJob(h.deps, 'wb.stocks', 'hourly');
    await expect(db.sql`update raw.api_response set payload = '{}'::jsonb`).rejects.toThrow();
  });
});
