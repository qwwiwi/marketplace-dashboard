// Incomplete seller-price base, MCP side: list_products,
// get_product, list_ad_campaigns and get_daily_series say when the seller-price base is
// incomplete, in the data and in the one-line summary an agent reads first.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { callTool, closeDb, ownerClaims, seed, type Signer, signer, type TestDb, testDb, testMcp } from './helpers.ts';

let db: TestDb;
let s: Signer;
let token = '';
let app: ReturnType<typeof testMcp>['app'];

beforeAll(async () => {
  db = testDb();
  s = await signer();
  if (db.skip) return;
  await seed(db.admin);
  // 2026-11-26 («day»): product 1 has 2 pcs without a seller price; the WB cabinet row and the
  // total were not recomputed since 0022 (null counter).
  await db.admin.unsafe(`
    update mart.product_day set orders_sum = 0, orders_unpriced_qty = 2, drr = null where product_id = 1 and day = '2026-11-26';
    update mart.account_day set orders_unpriced_qty = null where account_id = 1 and day = '2026-11-26';
    update mart.total_day set orders_unpriced_qty = null where day = '2026-11-26';`);
  token = await s.sign(ownerClaims(), { expSec: 3600 });
  app = testMcp(db, s).app;
});
afterAll(async () => {
  if (db) await closeDb(db);
});

async function summary(name: string, args: Record<string, unknown>): Promise<{ text: string; data: unknown }> {
  const r = await callTool(app, token, name, args);
  expect(r.isError).toBeUndefined();
  return { text: r.content[0]?.text ?? '', data: r.structuredContent };
}

describe.skipIf(inject('pg').skip)('incomplete seller-price base in the tools and their summaries (MCP)', () => {
  it('list_products / get_product: orders_unpriced_qty in the data, «unknown» and DRR n/a in the summary', async () => {
    const l = await summary('list_products', { period: 'day', marketplace: 'wb', sort: 'orders_qty' });
    expect(l.text).toMatch(/first by orders_qty: #1 .*orders unknown \(none of 2 pcs has a seller price yet\)/);
    expect((l.data as { data: { items: { id: number; metrics: Record<string, unknown> }[] } }).data.items.find((x) => x.id === 1)?.metrics)
      .toMatchObject({ orders_unpriced_qty: 2, drr: null });
    const p = await summary('get_product', { product_id: 1, period: 'day' });
    expect(p.text).toMatch(/orders unknown \(none of 2 pcs has a seller price yet\), buyouts 500 RUB, DRR n\/a,/);
  });

  it('list_ad_campaigns: totals with orders_unpriced_qty, summary «unknown», DRR n/a', async () => {
    const c = await summary('list_ad_campaigns', { period: 'day', marketplace: 'wb' });
    expect(c.text).toMatch(/orders unknown \(none of 3 pcs has a seller price yet\), DRR n\/a\.$/);
    expect((c.data as { data: { totals: unknown } }).data.totals).toMatchObject({ orders_unpriced_qty: 3, drr: null });
  });

  it('get_summary and get_ads_overview: the one-line summary says how many orders the sum misses', async () => {
    const t = await summary('get_summary', { period: 'day', marketplace: 'wb' });
    expect(t.text).toMatch(/orders 3 pcs \/ unknown \(none of 3 pcs has a seller price yet\), buyouts 800 RUB,/);
    const a = await summary('get_ads_overview', { period: 'day', marketplace: 'wb' });
    expect(a.text).toMatch(/DRR n\/a \(partial: 3 pcs without a seller price yet\), views/);
    expect((a.data as { data: { total: { metrics: unknown } } }).data.total.metrics).toMatchObject({ orders_unpriced_qty: 3, drr: null });
    // A complete day: no «partial» in either line.
    for (const tool of ['get_summary', 'get_ads_overview']) {
      expect((await summary(tool, { period: 'custom', from: '2026-11-25', to: '2026-11-25', marketplace: 'wb' })).text).not.toContain('partial');
    }
  });

  it('get_daily_series with the default metrics: incomplete per day and a count in the summary', async () => {
    const d = await summary('get_daily_series', { period: 'custom', from: '2026-11-25', to: '2026-11-26' });
    expect(d.text).toContain('; orders_sum is unknown on 1 of 2 days (no order has a seller price yet): 2026-11-26');
    expect((d.data as { data: { series: { incomplete: boolean | null }[] } }).data.series.map((x) => x.incomplete)).toEqual([false, true]);
  });

  // Under 2% of unpriced orders DRR is valid: the line must not call it «n/a».
  it('get_daily_series: partial sums and DRR are reported apart, DRR from its own values', async () => {
    const q = { period: 'custom', from: '2026-11-24', to: '2026-11-26', marketplace: 'wb' };
    const before = await db.admin<{ orders_qty: number; orders_unpriced_qty: number | null }[]>`
      select orders_qty, orders_unpriced_qty from mart.account_day where account_id = 1 and day = '2026-11-25'`;
    const set = (qty: number, unpriced: number | null) => db.admin`
      update mart.account_day set orders_qty = ${qty}, orders_unpriced_qty = ${unpriced} where account_id = 1 and day = '2026-11-25'`;
    try {
      await set(100, 1);
      const d = await summary('get_daily_series', { ...q, to: '2026-11-25', metrics: ['orders_sum', 'drr'] });
      const day = (d.data as { data: { series: { incomplete: boolean | null; orders_unpriced_share: number; values: { drr: number | null } }[] } }).data.series[1];
      expect(day).toMatchObject({ incomplete: true, orders_unpriced_share: 0.01 });
      expect(day?.values.drr).toBeGreaterThan(0);
      expect(d.text).toContain('orders_sum is partial on 1 of 2 days');
      expect(d.text).not.toMatch(/DRR|drr n\/a/);
      // The 26th has no seller prices at all: its DRR is missing, the one of the 25th is not.
      const both = await summary('get_daily_series', { ...q, metrics: ['orders_sum', 'drr'] });
      expect(both.text).toContain('orders_sum is unknown on 1 of 3 days (no order has a seller price yet): 2026-11-26');
      expect(both.text).toContain('orders_sum is partial on 1 of 3 days (some orders without a seller price yet): 2026-11-25');
      expect(both.text).toContain('drr is n/a on 1 of 3 days');
      // Not asked for: nothing is said about it.
      expect((await summary('get_daily_series', { ...q, metrics: ['orders_sum'] })).text).not.toMatch(/drr/i);
    } finally {
      await set(before[0]?.orders_qty ?? 0, before[0]?.orders_unpriced_qty ?? null);
    }
  });

  it('buyouts without a buyer price: unknown or partial in the texts, null in the data, the days named', async () => {
    // WB: 20-22.11 nothing is priced, on the 24th one buyout of two, on the 25th only a return is not.
    const keep = await db.admin<{ day: string }[]>`
      select day::text, buyouts_qty, buyouts_sum, returns_qty from mart.account_day where account_id = 1 and day between '2026-11-20' and '2026-11-25'`;
    await db.admin.unsafe(`
      update mart.account_day set buyouts_unpriced_qty = buyouts_qty, buyouts_sum = 0 where account_id = 1 and day between '2026-11-20' and '2026-11-22';
      update mart.account_day set buyouts_unpriced_qty = 1 where account_id = 1 and day = '2026-11-24';
      update mart.account_day set returns_qty = 1, returns_unpriced_qty = 1 where account_id = 1 and day = '2026-11-25';`);
    try {
      const q = { period: 'custom', from: '2026-11-20', to: '2026-11-25', marketplace: 'wb' };
      const d = await summary('get_daily_series', { ...q, metrics: ['buyouts_sum'] });
      expect(d.text).toContain('; buyouts_sum is unknown on 3 of 6 days (no buyout has a buyer price yet): 2026-11-20..2026-11-22');
      expect(d.text).toContain('; buyouts_sum is partial on 1 of 6 days (some buyouts without a buyer price yet): 2026-11-24');
      expect(d.text).not.toContain('returns_sum');
      const series = (d.data as { data: { series: { values: { buyouts_sum: number | null }; buyouts_unpriced_qty: number; returns_unpriced_qty: number }[] } }).data.series;
      expect(series.map((x) => x.values.buyouts_sum === null)).toEqual([true, true, true, false, false, false]);
      expect(series.map((x) => [x.buyouts_unpriced_qty, x.returns_unpriced_qty])).toEqual([[2, 0], [2, 0], [2, 0], [0, 0], [1, 0], [0, 1]]);
      const r = await summary('get_daily_series', { ...q, metrics: ['returns_sum'] });
      expect(r.text).toContain('; returns_sum is unknown on 1 of 6 days (no return has a buyer price yet): 2026-11-25');
      expect(r.text).not.toContain('buyouts_sum');

      const none = await summary('get_summary', { ...q, to: '2026-11-22' });
      expect(none.text).toContain('buyouts unknown (none of 6 pcs has a buyer price yet)');
      expect((none.data as { data: { totals: unknown } }).data.totals).toMatchObject({ buyouts_sum: null, buyouts_unpriced_qty: 6, drr_buyouts: null });
      expect((await summary('get_summary', q)).text).toMatch(/buyouts [\d,]+ RUB \(partial: 7 pcs without a buyer price yet\)/);
    } finally {
      for (const k of keep) await db.admin`update mart.account_day set ${db.admin({ ...k, buyouts_unpriced_qty: 0, returns_unpriced_qty: 0 })} where account_id = 1 and day = ${k.day}`;
    }
  });

  it('fetch: the product text carries null with its counter', async () => {
    const before = await db.admin`select day::text, buyouts_sum from mart.product_day where product_id = 2`;
    await db.admin`update mart.product_day set buyouts_sum = 0, buyouts_unpriced_qty = buyouts_qty where product_id = 2`;
    try {
      const r = await callTool(app, token, 'fetch', { id: 'product:2' });
      const doc = JSON.parse(r.content[0]?.text ?? '{}') as { text: string };
      const m = (JSON.parse(doc.text) as { data: { metrics: Record<string, number | null> } }).data.metrics;
      expect(m.buyouts_sum).toBeNull();
      expect(m.buyouts_unpriced_qty).toBe(m.buyouts_qty);
      expect(m.buyouts_qty).toBeGreaterThan(0);
    } finally {
      for (const k of before) await db.admin`update mart.product_day set buyouts_sum = ${k.buyouts_sum}, buyouts_unpriced_qty = 0 where product_id = 2 and day = ${k.day}`;
    }
  });

  it('get_ads_overview: a period that starts before the ad history is called partial, with the first day', async () => {
    const full = await summary('get_ads_overview', { period: 'week', marketplace: 'wb' });
    expect(full.text).not.toContain('PARTIAL');
    const first = (full.data as { data: { total: { history_from: string } } }).data.total.history_from;
    const cut = await summary('get_ads_overview', { period: 'custom', from: '2026-01-01', to: '2026-11-25', marketplace: 'wb' });
    expect((cut.data as { data: { total: unknown } }).data.total).toMatchObject({ current_partial: true, history_from: first });
    expect(cut.text).toContain(`PARTIAL totals, ad history starts on ${first}: ad spend `);
    // No statistics at all: no date to name. The last test of the file, nothing is put back.
    await db.admin`truncate core.ad_stat_daily cascade`;
    const none = await summary('get_ads_overview', { period: 'week', marketplace: 'wb' });
    expect((none.data as { data: { total: unknown } }).data.total).toMatchObject({ current_partial: true, history_from: null });
    expect(none.text).toContain('PARTIAL totals, no ad statistics collected yet: ad spend ');
  });
});
