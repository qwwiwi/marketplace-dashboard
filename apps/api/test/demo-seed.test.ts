// scripts/demo-seed.ts on a throwaway Postgres 17 with all migrations: the printed SQL is piped
// into psql as the superuser, exactly as on an installation. Checks the figures the cabinet,
// the REST API and the MCP tools read, the worker's own mart recompute over the same window,
// the refusal on foreign rows and the removal.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import {
  AdsOverviewInput,
  CampaignInput,
  CampaignsInput,
  DailyInput,
  FinanceInput,
  getAdsOverview,
  getCampaign,
  getDaily,
  getFinanceBreakdown,
  getProduct,
  getReviews,
  getStocks,
  getSummary,
  getSyncStatus,
  listCampaigns,
  listProducts,
  mskDate,
  ProductCardInput,
  ProductsInput,
  ReviewsInput,
  StocksInput,
  SummaryInput,
} from '@mpdash/queries';

import { demoSeedSql, demoWindow } from '../../../scripts/demo/sql.ts';
import { recomputeMarts } from '../../worker/src/jobs/mart.ts';
import { closeDb, testDb, type TestDb } from './helpers.ts';

const SCRIPT = join(import.meta.dirname, '..', '..', '..', 'scripts', 'demo-seed.ts');
/** A fixed past end date: every order of it is in the past, whatever the clock says. */
const END = '2026-06-30';
/** Noon in Moscow of the end date: «yesterday» of the queries is the day before it. */
const NOW = new Date(`${END}T12:00:00+03:00`);

const CORE = [
  'core.account', 'core.product', 'core.product_ref', 'core.order_line', 'core.sale_event', 'core.stock_snapshot',
  'core.finance_line', 'core.finance_day', 'core.ad_campaign', 'core.ad_stat_daily', 'core.funnel_daily', 'core.review',
  'core.price_snapshot',
] as const;
const ALL = [
  ...CORE, 'mart.product_day', 'mart.account_day', 'mart.total_day', 'app.item', 'app.item_cost', 'ops.sync_run',
] as const;

const bin = [process.env.PG_BIN, '/opt/homebrew/opt/postgresql@17/bin', '/usr/local/opt/postgresql@17/bin', '/usr/lib/postgresql/17/bin']
  .find((d) => d !== undefined && existsSync(join(d, 'psql')));

let db: TestDb;

function cli(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** The script's SQL, as the CLI prints it. */
function sqlOf(...args: string[]): string {
  const r = cli(...args);
  if (r.status !== 0) throw new Error(`demo-seed exit ${r.status}: ${r.stderr}`);
  return r.stdout;
}

/** psql as the superuser reading the script from stdin – no -v flags: the SQL stands alone. */
function psql(sql: string): { status: number | null; stderr: string } {
  if (!bin) throw new Error('psql not found (PG_BIN)');
  const pg = inject('pg');
  const r = spawnSync(join(bin, 'psql'), ['-X', '-q', '-h', pg.host, '-p', String(pg.port), '-U', 'supabase_admin', '-d', 'postgres'], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: r.status, stderr: r.stderr };
}

function load(sql: string): void {
  const r = psql(sql);
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
}

async function count(table: string, where = 'true'): Promise<number> {
  const r = await db.admin.unsafe<{ n: string }[]>(`select count(*) as n from ${table} where ${where}`);
  return Number(r[0]?.n);
}

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of ALL) out[t] = await count(t);
  return out;
}

async function emptyDb(): Promise<void> {
  await db.admin.unsafe(`truncate ${ALL.join(', ')}, app.allowed_user, ops.key_status restart identity cascade`);
}

const MART_KEYS = { 'mart.product_day': 'day, account_id, product_id', 'mart.account_day': 'day, account_id', 'mart.total_day': 'day' } as const;

/** Every mart figure as text, without the time of the computation. */
async function martDump(): Promise<string> {
  const parts: string[] = [];
  for (const [t, key] of Object.entries(MART_KEYS)) {
    const rows = await db.admin.unsafe<{ j: string }[]>(`select (to_jsonb(m) - 'computed_at')::text as j from ${t} m order by ${key}`);
    parts.push(`${t} ${rows.length}`, ...rows.map((r) => r.j));
  }
  return parts.join('\n');
}

const sum = <T>(list: readonly T[], f: (x: T) => number | null | undefined): number =>
  Math.round(list.reduce((s, x) => s + (f(x) ?? 0), 0) * 100) / 100;

beforeAll(async () => {
  db = testDb();
  if (!db.skip) await emptyDb();
});
afterAll(async () => {
  if (!db.skip) await emptyDb();
  await closeDb(db);
});

describe('demo-seed CLI', () => {
  it('prints the same SQL for the same seed and end date, other data for another seed', async () => {
    const a = sqlOf('--end', END, '--seed', '5');
    expect(a.length).toBeGreaterThan(100_000);
    expect(sqlOf('--end', END, '--seed', '5')).toBe(a);
    expect(sqlOf('--end', END, '--seed', '6')).not.toBe(a);
    expect(await demoSeedSql({ end: END, seed: 5 })).toBe(a);
  });

  it('ends today in Moscow by default', () => {
    const before = mskDate(new Date());
    const out = sqlOf();
    const after = mskDate(new Date());
    const head = out.split('\n', 3).join('\n');
    expect([before, after].some((d) => head.includes(`end ${d}, seed 1`))).toBe(true);
  });

  it.each([
    [['--end', '2026-13-01']],
    [['--end', 'yesterday']],
    [['--seed', 'x']],
    [['--end']],
    [['--nope']],
    [['--remove', '--seed', '2']],
  ])('refuses the arguments %j and prints no SQL', (args) => {
    const r = cli(...args);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('usage:');
  });
});

describe('demo data on a migrated database', () => {
  beforeAll(async () => {
    if (db.skip) return;
    await emptyDb();
    load(sqlOf('--end', END));
  });

  it('is one Ozon cabinet with about 40 products and 90 full days, without Wildberries', async () => {
    expect(await count('core.account')).toBe(1);
    expect(await count('core.account', `marketplace = 'ozon'`)).toBe(1);
    const products = await count('core.product');
    expect(products).toBeGreaterThanOrEqual(36);
    expect(products).toBeLessThanOrEqual(45);
    expect(await count('core.product', `image_url is not null or title !~ '[А-Яа-я]'`)).toBe(0);
    for (const t of ['core.product', 'core.order_line', 'core.sale_event', 'core.finance_line', 'mart.product_day', 'mart.account_day']) {
      expect(await count(t, `marketplace <> 'ozon'`), t).toBe(0);
    }
    const w = demoWindow(END);
    expect(w).toEqual({ from: '2026-04-01', to: END });
    const days = await db.admin<{ lo: string; hi: string; n: string }[]>`
      select min(day)::text as lo, max(day)::text as hi, count(*) as n from mart.total_day`;
    expect(days[0]).toEqual({ lo: w.from, hi: END, n: '91' });
    // Orders never in the future, and only the end day is without a financial report.
    expect(await count('core.order_line', 'ordered_at > now()')).toBe(0);
    expect(await count('core.finance_day')).toBe(90);
    expect(await count('core.finance_day', `day = '${END}'`)).toBe(0);
  });

  it('has a weekly rhythm, a growing trend and one promotion peak', async () => {
    const r = await getDaily(db.read, DailyInput.parse({ period: '90d', compare: false, metrics: 'orders_qty' }), { now: NOW });
    const days = r.data.series.map((p) => ({ day: p.day, n: p.values.orders_qty ?? 0 }));
    expect(days).toHaveLength(90);
    expect(Math.min(...days.map((d) => d.n))).toBeGreaterThan(10);
    const sorted = days.map((d) => d.n).sort((a, b) => a - b);
    const median = sorted[45] ?? 0;
    const peak = days.filter((d) => d.n > median * 1.5);
    expect(peak.length).toBeGreaterThanOrEqual(3);
    expect(peak.length).toBeLessThanOrEqual(9);
    // One peak, not several: the high days lie within ten days of each other.
    const idx = peak.map((p) => days.findIndex((d) => d.day === p.day));
    expect(Math.max(...idx) - Math.min(...idx)).toBeLessThan(10);
    expect(sum(days.slice(60), (d) => d.n)).toBeGreaterThan(sum(days.slice(0, 30), (d) => d.n) * 1.15);
    const weekday = (w: number) => sum(days.filter((d) => new Date(`${d.day}T00:00:00Z`).getUTCDay() === w), (d) => d.n);
    expect(weekday(0)).toBeGreaterThan(weekday(5) * 1.08);
  });

  it('summary, products and finance agree on the same figures', async () => {
    for (const period of ['week', '30d', '90d'] as const) {
      const [s, p, f] = await Promise.all([
        getSummary(db.read, SummaryInput.parse({ period }), { now: NOW }),
        listProducts(db.read, ProductsInput.parse({ period, limit: 200 }), { now: NOW }),
        getFinanceBreakdown(db.read, FinanceInput.parse({ period }), { now: NOW }),
      ]);
      const t = s.data.totals;
      expect(s.data.by_marketplace.map((m) => m.marketplace)).toEqual(['ozon']);
      for (const k of ['orders_qty', 'orders_sum', 'buyouts_qty', 'buyouts_sum', 'returns_qty', 'cancels_qty', 'ad_spend', 'ad_orders', 'payout', 'cogs', 'margin'] as const) {
        expect(t[k], `${period} ${k}`).toBeGreaterThan(0);
      }
      expect(t.orders_unpriced_qty).toBe(0);
      expect(t.buyouts_unpriced_qty).toBe(0);
      expect(t.drr ?? 0).toBeGreaterThan(0.03);
      expect(t.drr ?? 1).toBeLessThan(0.18);
      expect(t.margin_pct ?? 0).toBeGreaterThan(0.08);
      expect(t.margin_pct ?? 1).toBeLessThan(0.45);
      expect(t.avg_check ?? 0).toBeGreaterThan(400);
      expect(t.avg_check ?? 1e9).toBeLessThan(2500);
      expect(t.payout ?? 0).toBeLessThan(t.buyouts_sum ?? 0);
      expect(t.payout ?? 0).toBeGreaterThan((t.buyouts_sum ?? 0) * 0.45);

      const rows = p.data.items;
      expect(p.data.page.total).toBe(rows.length);
      expect(rows.length).toBeGreaterThanOrEqual(36);
      for (const k of ['orders_qty', 'orders_sum', 'buyouts_qty', 'buyouts_sum', 'returns_qty', 'ad_spend'] as const) {
        expect(sum(rows, (x) => x.metrics[k]), `${period} products ${k}`).toBeCloseTo(t[k] ?? 0, 2);
      }
      for (const row of rows) {
        expect(row.metrics.payout, row.offer_id ?? '').not.toBeNull();
        expect(row.metrics.margin, row.offer_id ?? '').not.toBeNull();
        expect(row.finance_incomplete).toBe(false);
      }

      const cat = (c: string): number => f.data.categories.find((x) => x.category === c)?.amount ?? 0;
      expect(f.data.totals.payout, `${period} payout`).toBeCloseTo(t.payout ?? 0, 2);
      expect(cat('sale')).toBeCloseTo(t.buyouts_sum ?? 0, 2);
      expect(-cat('return')).toBeCloseTo(t.returns_sum ?? 0, 2);
      expect(-cat('advertising')).toBeCloseTo(t.ad_spend ?? 0, 2);
      for (const c of ['commission', 'logistics', 'reverse_logistics', 'storage', 'acquiring']) expect(cat(c), c).toBeLessThan(0);
      // The comparison with the previous period is believable, not a jump from an empty one.
      if (period !== '90d') {
        expect(Math.abs(s.data.change?.orders_sum.pct ?? 9), `${period} change`).toBeLessThan(0.6);
      }
    }
  });

  it('every ordered, bought and returned unit is consistent with its source rows', async () => {
    expect(await count('core.sale_event', `event_type = 'sale'`)).toBeGreaterThan(2000);
    expect(await count('core.sale_event', `event_type = 'return'`)).toBeGreaterThan(50);
    // Funnel orders of a full day = ordered units of the same product and day.
    const funnel = await db.admin<{ n: string }[]>`
      select count(*) as n from core.funnel_daily f
      left join lateral (
        select coalesce(sum(o.quantity), 0) as q, coalesce(sum(o.price_seller), 0) as s from core.order_line o
        where o.product_id = f.product_id and (o.ordered_at at time zone 'Europe/Moscow')::date = f.stat_date) o on true
      where f.stat_date < ${END} and (f.orders <> o.q or f.orders_amount <> o.s or f.add_to_cart < f.orders or f.views < f.add_to_cart)`;
    expect(funnel[0]?.n).toBe('0');
    // Every buyout and return has its ledger line of the same day, order and amount.
    const events = await db.admin<{ n: string }[]>`
      select count(*) as n from core.sale_event e
      where not exists (
        select 1 from core.finance_line f
        where f.account_id = e.account_id and f.order_key = e.order_key and f.category = e.event_type
          and f.amount = e.amount_buyer and f.operation_date = (e.event_at at time zone 'Europe/Moscow')::date)`;
    expect(events[0]?.n).toBe('0');
    // An order of the window that was never delivered has no buyout.
    const cancelled = await db.admin<{ n: string }[]>`
      select count(*) as n from core.order_line o join core.sale_event e on e.account_id = o.account_id and e.order_key = o.order_key
      where o.status in ('cancelled', 'ordered')`;
    expect(cancelled[0]?.n).toBe('0');
    // No ad report claims more orders than the product had that day.
    const ads = await db.admin<{ n: string }[]>`
      select count(*) as n from (
        select a.product_id, a.stat_date, sum(a.orders) as q from core.ad_stat_daily a where a.stat_date < ${END} group by 1, 2) a
      left join mart.product_day m on m.product_id = a.product_id and m.day = a.stat_date
      where a.q > coalesce(m.orders_qty, 0)`;
    expect(ads[0]?.n).toBe('0');
  });

  it('advertising: campaigns, overview and one campaign add up with the summary', async () => {
    const [s, list, overview] = await Promise.all([
      getSummary(db.read, SummaryInput.parse({ period: '30d' }), { now: NOW }),
      listCampaigns(db.read, CampaignsInput.parse({ period: '30d', limit: 200 }), { now: NOW }),
      getAdsOverview(db.read, AdsOverviewInput.parse({ period: '30d' }), { now: NOW }),
    ]);
    const spend = s.data.totals.ad_spend ?? 0;
    expect(list.data.items.length).toBeGreaterThanOrEqual(5);
    expect(new Set(list.data.items.map((c) => c.status))).toContain('active');
    expect(new Set(list.data.items.map((c) => c.status)).size).toBeGreaterThan(1);
    expect(list.data.totals.ad_spend).toBeCloseTo(spend, 2);
    expect(list.data.totals.ad_spend_unallocated).toBe(0);
    expect(sum(list.data.items, (c) => c.stats.spend)).toBeCloseTo(spend, 2);
    expect(overview.data.total.metrics.spend).toBeCloseTo(spend, 2);
    expect(overview.data.total.metrics.spend_campaigns).toBeCloseTo(spend, 2);
    expect(overview.data.wb?.metrics.spend ?? null).toBeNull();
    const m = overview.data.total.metrics;
    expect(m.ctr ?? 0).toBeGreaterThan(0.01);
    expect(m.ctr ?? 1).toBeLessThan(0.08);
    expect(m.cr ?? 0).toBeGreaterThan(0.015);
    expect(m.cr ?? 1).toBeLessThan(0.15);
    expect(m.cpc ?? 0).toBeGreaterThan(5);
    expect(m.cpc ?? 999).toBeLessThan(40);
    expect(m.ad_drr ?? 0).toBeGreaterThan(0.06);
    expect(m.ad_drr ?? 1).toBeLessThan(0.4);
    expect(m.orders ?? 0).toBeLessThan(m.orders_qty ?? 0);
    expect(overview.data.campaigns.items.length).toBeGreaterThan(0);
    expect(overview.data.products.items.length).toBeGreaterThan(0);

    const first = list.data.items[0];
    if (!first) throw new Error('no campaign');
    const one = await getCampaign(db.read, { marketplace: 'ozon', campaign_id: first.campaign_id }, CampaignInput.parse({ period: '30d' }), { now: NOW });
    expect(one.data.stats.spend).toBeCloseTo(first.stats.spend ?? 0, 2);
    expect(one.data.daily.length).toBe(30);
    expect(one.data.products.length).toBeGreaterThan(1);
  });

  it('stocks: several warehouses, a few products about to run out, one out of stock', async () => {
    const [stocks, products] = await Promise.all([
      getStocks(db.read, StocksInput.parse({ limit: 200 }), { now: NOW }),
      listProducts(db.read, ProductsInput.parse({ period: '30d', limit: 200 }), { now: NOW }),
    ]);
    const items = stocks.data.items;
    expect(items.length).toBe(products.data.items.length);
    expect(new Set(items.flatMap((i) => i.warehouses.map((w) => w.warehouse))).size).toBeGreaterThanOrEqual(3);
    // Some products lie at the seller's own place too.
    const own = items.flatMap((i) => i.warehouses.filter((w) => w.seller_warehouse));
    expect(own.length).toBeGreaterThanOrEqual(3);
    expect(own.length).toBeLessThan(items.length / 2);
    expect(new Set(own.map((w) => w.warehouse))).toEqual(new Set(['Склад продавца']));
    const low = items.filter((i) => i.low);
    expect(low.length).toBeGreaterThanOrEqual(3);
    expect(low.length).toBeLessThanOrEqual(8);
    expect(items.filter((i) => i.out_of_stock_with_demand).length).toBe(1);
    for (const i of items) {
      expect(i.available).toBe(sum(i.warehouses, (w) => w.available));
      expect(products.data.items.find((p) => p.id === i.product_id)?.stock_available).toBe(i.available);
      expect(i.days_of_stock ?? 0).toBeLessThan(200);
    }
    expect(stocks.data.totals).toHaveLength(1);
    expect(stocks.data.totals[0]?.available).toBe(sum(items, (i) => i.available));
  });

  it('reviews and the product card are filled', async () => {
    const reviews = await getReviews(db.read, ReviewsInput.parse({ period: '90d', limit: 200 }), { now: NOW });
    expect(reviews.data.page.total).toBeGreaterThan(80);
    const ratings = reviews.data.items.map((r) => r.rating ?? 0);
    expect(sum(ratings, (r) => r) / ratings.length).toBeGreaterThan(4);
    expect(sum(ratings, (r) => r) / ratings.length).toBeLessThan(4.9);
    expect(ratings.some((r) => r <= 2)).toBe(true);
    expect(reviews.data.items.some((r) => r.is_answered === false)).toBe(true);

    const top = (await listProducts(db.read, ProductsInput.parse({ period: '30d', limit: 1 }), { now: NOW })).data.items[0];
    if (!top) throw new Error('no product');
    const card = await getProduct(db.read, top.id, ProductCardInput.parse({ period: '30d' }), { now: NOW });
    expect(card.data.funnel.views ?? 0).toBeGreaterThan(card.data.funnel.add_to_cart ?? 0);
    expect(card.data.funnel.add_to_cart ?? 0).toBeGreaterThan(card.data.funnel.orders_qty);
    expect(card.data.stocks.warehouses.length).toBeGreaterThan(1);
    expect(card.data.campaigns.length).toBeGreaterThan(0);
    expect(card.data.finance?.length ?? 0).toBeGreaterThan(3);
    expect(card.data.reviews.count).toBeGreaterThan(0);
  });

  it('shows a fresh sync history of Ozon sources only, without errors', async () => {
    const r = await getSyncStatus(db.read, {}, { now: new Date() });
    expect(r.data.sources.map((s) => s.source).sort()).toEqual(['mart', 'ozon', 'ozon_perf']);
    for (const s of r.data.sources) {
      expect(s.stale, s.source).toBe(false);
      expect(s.failing_jobs, s.source).toBe(0);
    }
    expect(r.data.jobs.length).toBeGreaterThanOrEqual(8);
    expect(r.data.jobs.every((j) => j.status === 'ok' && j.error_code === null)).toBe(true);
    expect(await count('ops.sync_run', 'started_at > now() or finished_at > now() or finished_at < started_at')).toBe(0);
    expect(r.data_fresh_at).not.toBeNull();
  });

  it('the worker recompute over the seeded window leaves every mart figure as it is', async () => {
    const before = await martDump();
    expect(before).toContain('mart.total_day 91');
    const w = demoWindow(END);
    expect(await recomputeMarts({ sql: db.admin }, w.from, w.to)).toBe(0);
    expect(await martDump()).toBe(before);
  });

  it('a repeated run replaces its own data and nothing else', async () => {
    await db.admin`insert into app.item (name, sku_code) values ('Товар владельца', 'OWN-1')`;
    await db.admin`insert into ops.sync_run (source, job, mode, status, finished_at) values ('mart', 'mart.recompute', 'manual', 'ok', now())`;
    const before = await counts();
    expect(before['core.order_line']).toBeGreaterThan(2000);
    const mart = await martDump();
    load(sqlOf('--end', END));
    expect(await counts()).toEqual(before);
    expect(await count('app.item', `sku_code = 'OWN-1'`)).toBe(1);
    expect(await count('ops.sync_run', `mode = 'manual'`)).toBe(1);
    // Product ids are new, the figures are the same.
    const strip = (s: string): string => s.replace(/"(account_id|product_id)": \d+/g, '');
    expect(strip(await martDump()).split('\n').sort()).toEqual(strip(mart).split('\n').sort());
    await db.admin`delete from app.item where sku_code = 'OWN-1'`;
    await db.admin`delete from ops.sync_run where mode = 'manual'`;
  });

  it.each([
    ['a product of the owner in the demo cabinet', `insert into core.product (account_id, marketplace, external_id) select id, 'ozon', '1' from core.account`],
    ['an order line the seed did not write', `insert into core.order_line (account_id, marketplace, order_key, ordered_at, quantity, status) select id, 'ozon', 'x', now(), 1, 'ordered' from core.account`],
    ['a second cabinet', `insert into core.account (marketplace, name, external_id) values ('ozon', 'Ozon', '12345')`],
  ])('refuses and changes nothing with %s', async (_what, insert) => {
    load(sqlOf('--end', END));
    await db.admin.unsafe(insert);
    const before = await counts();
    const mart = await martDump();
    const r = psql(sqlOf('--end', '2026-05-31', '--seed', '3'));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('demo-seed: refused, nothing changed');
    expect(await counts()).toEqual(before);
    expect(await martDump()).toBe(mart);
    await emptyDb();
  });

  it('refuses with the empty WB cabinet of a started worker, and fills after the documented cleanup', async () => {
    await emptyDb();
    // What a started worker without keys leaves: the WB cabinet of `worker run` and its marts.
    await db.admin`insert into core.account (marketplace, name) values ('wb', 'Wildberries')`;
    await recomputeMarts({ sql: db.admin }, '2026-06-28', END);
    const before = await counts();
    const r = psql(sqlOf('--end', END));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('core.account: 1');
    expect(await counts()).toEqual(before);
    // The SQL of docs/demo-data.md, taken from the document itself.
    const doc = readFileSync(join(import.meta.dirname, '..', '..', '..', 'docs', 'demo-data.md'), 'utf8');
    const cleanup = /<!-- worker-cleanup -->\s*```sql\n([\s\S]*?)```/.exec(doc)?.[1];
    expect(cleanup).toBeDefined();
    load(cleanup ?? '');
    load(sqlOf('--end', END));
    expect(await count('core.account')).toBe(1);
    expect(await count('mart.account_day', `marketplace = 'wb'`)).toBe(0);
    await emptyDb();
  });

  it('--remove leaves empty tables, and can be repeated', async () => {
    await emptyDb();
    load(sqlOf('--end', END));
    expect(await count('core.order_line')).toBeGreaterThan(2000);
    const remove = sqlOf('--remove');
    load(remove);
    const empty = Object.fromEntries(ALL.map((t) => [t, 0]));
    expect(await counts()).toEqual(empty);
    load(remove);
    expect(await counts()).toEqual(empty);
  });

  it('--remove keeps the rows of others, with the totals of what is left', async () => {
    await emptyDb();
    load(sqlOf('--end', END));
    // A real cabinet connected later: its rows and the worker's marts stay.
    await db.admin.unsafe(`
      insert into core.account (marketplace, name) values ('wb', 'Wildberries');
      insert into core.product (account_id, marketplace, external_id, title) select id, 'wb', '77', 'Свой товар' from core.account where marketplace = 'wb';
      insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_seller, price_buyer, status)
      select account_id, 'wb', 'own-1', id, '2026-06-10T09:00:00Z', 2, 700, 600, 'ordered' from core.product where external_id = '77';
      insert into app.item (name, sku_code) values ('Товар владельца', 'OWN-1');
      insert into ops.sync_run (source, job, mode, status, finished_at) values ('wb', 'wb.orders', 'hourly', 'ok', now());`);
    const w = demoWindow(END);
    await recomputeMarts({ sql: db.admin }, w.from, w.to);
    load(sqlOf('--remove'));
    expect(await count('core.account')).toBe(1);
    expect(await count('core.product')).toBe(1);
    expect(await count('core.order_line')).toBe(1);
    expect(await count('app.item')).toBe(1);
    expect(await count('app.item_cost')).toBe(0);
    expect(await count('ops.sync_run')).toBe(1);
    expect(await count('mart.product_day')).toBe(1);
    const total = await db.admin<{ q: string; s: string }[]>`select sum(orders_qty) as q, sum(orders_sum)::numeric(14,2) as s from mart.total_day`;
    expect(total[0]).toEqual({ q: '2', s: '700.00' });
    // The marts left are exactly what the worker computes.
    const mart = await martDump();
    expect(await recomputeMarts({ sql: db.admin }, w.from, w.to)).toBe(0);
    expect(await martDump()).toBe(mart);
  });
});
