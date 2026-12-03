// Ozon gives a product a new sku when its card is made again or its scheme changes. Sales under the
// old sku belong to the product of the same article (offer_id), whatever is loaded first, and the
// list of products plus what is in no list is the summary. Every figure here is invented.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { getSummary, listProducts, ProductsInput, SummaryInput } from '../../../packages/queries/src/index.ts';
import { migrate } from '../src/migrate.ts';
import { runJob } from '../src/runner.ts';
import { FakeWb, harness, NOW, OZ, ozonOnFixtures, resetDb, testDb, type Harness } from './helpers.ts';
import { ingestHarness } from './ingest-helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});
beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

const DAY = '2026-11-25';
const WIN = { from: '2026-11-24', to: '2026-11-26' };
const rub = (n: number): object => ({ amount: String(n), currency: 'RUB' });

interface Card { id: number; offer: string; sku: number }
interface Sale { n: string; offer?: string; sku: number; price: number; at?: string; fbo?: boolean; qty?: number }
interface Shop { cards: Card[]; sales: Sale[]; accruals: object[]; returns: object[]; analytics: object[]; stocks: { sku: number }[]; perPage: number }

const posting = (s: Sale): object => ({
  posting_number: s.n, status: 'delivered', in_process_at: s.at ?? `${DAY}T09:00:00Z`,
  products: [{ sku: s.sku, offer_id: s.offer, quantity: s.qty ?? 1, price: String(s.price) }],
  financial_data: { products: [{ product_id: s.sku, quantity: s.qty ?? 1, price: rub(s.price) }] },
});
const accrual = (id: number, n: string, sku: number, amount: number): object => ({
  accrual_id: id, date: DAY, total_amount: rub(amount), unit_number: n, accrued_category: 'POSTING',
  posting: { posting_number: n, products: [{ sku, quantity: 1, commission: { sale_amount: rub(amount) } }] },
});
/** A fee of a container: it names the sku and no posting. */
const container = (id: number, sku: number, amount: number): object => ({
  accrual_id: id, date: DAY, total_amount: rub(amount), accrued_category: 'CONTAINER_FEES',
  container_fees: { fees: [{ type_id: 1, sku, quantity: 1, accrued: rub(amount) }] },
});
const refund = (id: number, n: string, sku: number, price: number): object => ({
  id, type: 'ClientReturn', posting_number: n, product: { sku, quantity: 1, price: { price, currency_code: 'RUB' } }, logistic: { return_date: `${DAY}T12:00:00Z` },
});

/** A shop the test changes between two loads. */
function shopOf(x: Partial<Shop>): { shop: Shop; oz: FakeWb } {
  const shop: Shop = { cards: [], sales: [], accruals: [], returns: [], analytics: [], stocks: [], perPage: 1000, ...x };
  const list = (fbo: boolean) => () => ({ json: { postings: shop.sales.filter((s) => (s.fbo ?? false) === fbo).map(posting), cursor: '', has_next: false } });
  const oz = ozonOnFixtures()
    .on('POST', `${OZ.seller}/v3/product/list`, (c) => {
      const from = Number((c.body as { last_id?: string }).last_id || 0);
      const items = shop.cards.slice(from, from + shop.perPage);
      return { json: { result: { items: items.map((p) => ({ product_id: p.id, offer_id: p.offer })), last_id: items.length > 0 ? String(from + items.length) : '' } } };
    })
    .on('POST', `${OZ.seller}/v3/product/info/list`, (c) => {
      const ids = (c.body as { product_id: (string | number)[] }).product_id.map(Number);
      return { json: { items: shop.cards.filter((p) => ids.includes(p.id)).map((p) => ({ id: p.id, offer_id: p.offer, name: `Товар ${p.id}`, sku: p.sku })) } };
    })
    .on('POST', `${OZ.seller}/v4/posting/fbs/list`, list(false))
    .on('POST', `${OZ.seller}/v3/posting/fbo/list`, list(true))
    .on('POST', `${OZ.seller}/v1/finance/accrual/by-day`, (c) => ({ json: { accruals: (c.body as { date: string }).date === DAY ? shop.accruals : [], last_id: '' } }))
    .on('POST', `${OZ.seller}/v1/returns/list`, () => ({ json: { returns: shop.returns, has_next: false } }))
    .on('POST', `${OZ.seller}/v1/analytics/data`, () => ({ json: { result: { data: shop.analytics } } }))
    .on('POST', `${OZ.seller}/v1/analytics/stocks`, (c) => {
      const asked = (c.body as { skus: (string | number)[] }).skus.map(String);
      return { json: { items: shop.stocks.filter((s) => asked.includes(String(s.sku))) } };
    });
  return { shop, oz };
}

const JOB = { products: 'ozon.products', fbs: 'ozon.postings_fbs', fbo: 'ozon.postings_fbo', finance: 'ozon.finance', returns: 'ozon.returns', mart: 'mart.recompute' } as const;
type Step = keyof typeof JOB;
async function run(h: Harness, ...steps: Step[]): Promise<void> {
  for (const s of steps) expect(await runJob(h.deps, JOB[s], 'manual', s === 'products' ? {} : WIN), s).toMatchObject({ status: 'ok', error: null });
}
const on = (oz: FakeWb): Promise<Harness> => harness(db, undefined, undefined, oz);

/** What every stored row belongs to: key -> product id of Ozon (null: no product). */
async function links(): Promise<Record<string, string | null>> {
  const rows = await db.admin<{ k: string; p: string | null }[]>`
    select x.k, p.external_id as p from (
      select 'order ' || order_key as k, product_id from core.order_line
      union all select event_type || ' ' || order_key, product_id from core.sale_event
      union all select 'money ' || line_key, product_id from core.finance_line
    ) x left join core.product p on p.id = x.product_id order by 1`;
  return Object.fromEntries(rows.map((r) => [r.k, r.p]));
}
const orders = async (): Promise<Record<string, string | null>> =>
  Object.fromEntries(Object.entries(await links()).filter(([k]) => k.startsWith('order ')).map(([k, v]) => [k.slice(6), v]));

/** The invariant: the rows of the list and the unlinked line are the summary of the same days. */
async function listEqualsSummary(): Promise<{ orders_qty: number; orders_sum: number | null }> {
  const q = { period: 'custom', from: WIN.from, to: WIN.to, marketplace: 'ozon' } as const;
  const at = { now: NOW };
  const list = (await listProducts(db.admin, ProductsInput.parse({ ...q, limit: 200 }), at)).data;
  const sum = (await getSummary(db.admin, SummaryInput.parse(q), at)).data.totals;
  expect(list.items.length).toBe(list.page.total);
  const of = (m: 'orders_qty' | 'orders_sum'): number => list.items.reduce((s, i) => s + (i.metrics[m] ?? 0), list.unlinked[m] ?? 0);
  expect({ qty: of('orders_qty'), sum: of('orders_sum') }).toEqual({ qty: sum.orders_qty, sum: sum.orders_sum });
  return { orders_qty: list.unlinked.orders_qty, orders_sum: list.unlinked.orders_sum };
}

const MUG: Card = { id: 601, offer: 'MUG-1', sku: 7001 };
const CAP: Card = { id: 602, offer: 'CAP-1', sku: 7002 };

describe('a sale under an old sku', () => {
  it('belongs to the product with the same article; two old skus of one article too', async () => {
    const { shop, oz } = shopOf({
      cards: [MUG, CAP],
      sales: [
        { n: '1-1-1', offer: 'MUG-1', sku: 7001, price: 100 },
        { n: '1-2-1', offer: 'MUG-1', sku: 6001, price: 200 },
        { n: '1-3-1', offer: 'MUG-1', sku: 5001, price: 400, fbo: true },
        { n: '1-4-1', offer: 'CAP-1', sku: 7002, price: 800 },
      ],
    });
    const h = await on(oz);
    await run(h, 'products', 'fbs', 'fbo', 'mart');
    expect(await orders()).toEqual({ '1-1-1:7001': '601', '1-2-1:6001': '601', '1-3-1:5001': '601', '1-4-1:7002': '602' });
    expect(await listEqualsSummary()).toEqual({ orders_qty: 0, orders_sum: 0 });
    // A repeat changes nothing.
    for (const j of [JOB.products, JOB.fbs, JOB.fbo]) expect((await runJob(h.deps, j, 'manual', j === JOB.products ? {} : WIN)).rowsUpserted, j).toBe(0);
    // What names only the old sku finds the product from now on.
    shop.analytics = [
      { dimensions: [{ id: '7001' }, { id: DAY }], metrics: [10, 1, 1, 100] },
      { dimensions: [{ id: '6001' }, { id: DAY }], metrics: [20, 2, 1, 200] },
    ];
    const stock = (sku: number, n: number) => ({ sku, warehouse_name: 'Тверь', available_stock_count: n });
    shop.stocks = [stock(7001, 3), stock(6001, 4)];
    await runJob(h.deps, 'ozon.analytics', 'manual', WIN);
    await runJob(h.deps, 'ozon.stocks', 'hourly');
    expect(await db.admin`select p.external_id, f.views::int as views, f.orders from core.funnel_daily f join core.product p on p.id = f.product_id`)
      .toEqual([{ external_id: '601', views: 30, orders: 2 }]);
    expect(await db.admin`select p.external_id, s.available from core.stock_snapshot s join core.product p on p.id = s.product_id`)
      .toEqual([{ external_id: '601', available: 7 }]);
  });

  const full = (): Partial<Shop> => ({
    cards: [MUG, CAP],
    sales: [{ n: '1-2-1', offer: 'MUG-1', sku: 6001, price: 200 }, { n: '1-4-1', offer: 'CAP-1', sku: 7002, price: 800 }],
    accruals: [accrual(1, '1-2-1', 6001, 200), accrual(2, '1-4-1', 7002, 800), container(3, 6001, -15)],
    returns: [refund(1, '1-2-1', 6001, 200)],
  });
  it.each<{ steps: Step[] }>([
    { steps: ['products', 'fbs', 'finance', 'returns'] },
    { steps: ['products', 'finance', 'returns', 'fbs'] },
    { steps: ['finance', 'returns', 'fbs', 'products'] },
    { steps: ['fbs', 'products', 'finance', 'returns'] },
    { steps: ['fbs', 'finance', 'returns', 'products'] },
  ])('the order of loading does not matter: $steps', async ({ steps }) => {
    const h = await on(shopOf(full()).oz);
    await run(h, ...steps, 'mart');
    const got = await links();
    expect(Object.keys(got).length).toBe(8);
    for (const [k, p] of Object.entries(got)) expect(p, k).toBe(k.endsWith(':7002') ? '602' : '601');
    expect(await db.admin`
      select p.external_id, sum(m.buyouts_qty)::int as buyouts, sum(m.returns_qty)::int as returns
      from mart.product_day m join core.product p on p.id = m.product_id group by 1 order by 1`)
      .toEqual([{ external_id: '601', buyouts: 1, returns: 1 }, { external_id: '602', buyouts: 1, returns: 0 }]);
    expect(await listEqualsSummary()).toEqual({ orders_qty: 0, orders_sum: 0 });
  });

  it('ad statistics that name the old sku are linked with it', async () => {
    const h = await on(shopOf(full()).oz);
    await run(h, 'products');
    const id = h.deps.ozonAccountId as number;
    await db.admin`
      insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, spend)
      values (${id}, 'c1', ${DAY}, '6001', 5), (${id}, 'c1', ${DAY}, '9', 5)`;
    await run(h, 'fbs');
    expect(await db.admin`select s.product_key, p.external_id from core.ad_stat_daily s left join core.product p on p.id = s.product_id order by 1`)
      .toEqual([{ product_key: '6001', external_id: '601' }, { product_key: '9', external_id: null }]);
  });

  it('a posting loaded again without its article keeps the one it had', async () => {
    const { shop, oz } = shopOf({ cards: [CAP], sales: [{ n: '1-2-1', offer: 'MUG-1', sku: 6001, price: 200 }] });
    const h = await on(oz);
    await run(h, 'products', 'fbs');
    const article = async (): Promise<unknown[]> => [...(await db.admin`select quantity, offer_id from core.order_line`)];
    // Whatever else changes with it.
    shop.sales = [{ n: '1-2-1', sku: 6001, price: 200 }, { n: '1-2-1', sku: 6001, price: 200 }];
    await run(h, 'fbs');
    shop.sales = [{ n: '1-2-1', sku: 6001, price: 200, qty: 2 }];
    await run(h, 'fbs');
    expect(await article()).toEqual([{ quantity: 2, offer_id: 'MUG-1' }]);
    shop.cards = [CAP, MUG];
    await run(h, 'products');
    expect(await orders()).toEqual({ '1-2-1:6001': '601' });
    // Another article is news.
    shop.sales = [{ n: '1-2-1', offer: 'MUG-2', sku: 6001, price: 200 }];
    await run(h, 'fbs');
    expect(await article()).toEqual([{ quantity: 1, offer_id: 'MUG-2' }]);
  });

  it('the same from a collector', async () => {
    const h = await ingestHarness(db, shopOf(full()).oz);
    try {
      await h.collector.run(NOW, { only: ['seller.product_list', 'seller.product_info', 'seller.postings_fbs'] });
      await h.drain();
      expect(await orders()).toEqual({ '1-2-1:6001': '601', '1-4-1:7002': '602' });
    } finally {
      h.clean();
    }
  });
});

describe('no guess', () => {
  it.each([1000, 1])('an article of two products of one cabinet is not linked (%i cards a page)', async (perPage) => {
    const h = await on(shopOf({ cards: [MUG, { id: 603, offer: 'MUG-1', sku: 7003 }], sales: [{ n: '1-2-1', offer: 'MUG-1', sku: 6001, price: 200 }], perPage }).oz);
    await run(h, 'fbs', 'products', 'fbs', 'mart');
    expect(await orders()).toEqual({ '1-2-1:6001': null });
    expect(await listEqualsSummary()).toEqual({ orders_qty: 1, orders_sum: 200 });
  });

  it('the same article in two cabinets: each cabinet has its own product', async () => {
    const a = await on(shopOf({ cards: [MUG], sales: [{ n: '1-2-1', offer: 'MUG-1', sku: 6001, price: 200 }] }).oz);
    const b = await on(shopOf({ cards: [{ id: 901, offer: 'MUG-1', sku: 8001 }], sales: [{ n: '2-2-1', offer: 'MUG-1', sku: 6001, price: 300 }] }).oz);
    b.deps.ozonAccountKey = () => 'SECONDCABINET';
    await run(a, 'products');
    await run(b, 'products');
    await run(a, 'fbs');
    await run(b, 'fbs', 'mart');
    expect(await orders()).toEqual({ '1-2-1:6001': '601', '2-2-1:6001': '901' });
    expect(await listEqualsSummary()).toEqual({ orders_qty: 0, orders_sum: 0 });
    // An article that only other cabinets have says nothing here.
    const c = await on(shopOf({ sales: [{ n: '3-2-1', offer: 'MUG-1', sku: 6001, price: 300 }] }).oz);
    c.deps.ozonAccountKey = () => 'THIRDCABINET';
    await run(c, 'fbs');
    expect((await orders())['3-2-1:6001']).toBeNull();
  });

  it('sku 0 is no sku: neither remembered nor taken from a card', async () => {
    const { shop, oz } = shopOf({
      cards: [MUG, CAP],
      sales: [{ n: '1-1-1', offer: 'MUG-1', sku: 0, price: 100 }, { n: '1-2-1', offer: 'CAP-1', sku: 0, price: 200 }],
      accruals: [accrual(1, '1-1-1', 0, 100)],
    });
    const h = await on(oz);
    await run(h, 'products', 'fbs', 'finance', 'products');
    const nothing = async (): Promise<void> => {
      expect(new Set(Object.values(await links()))).toEqual(new Set([null]));
      expect(await db.admin`select 1 from core.product_ref where ref_value = '0'`).toHaveLength(0);
    };
    await nothing();
    shop.cards = [{ ...MUG, sku: 0 }, { ...CAP, sku: 0 }];
    await run(h, 'products', 'fbs', 'finance');
    await nothing();
  });

  it('an article in no list stays in the totals without a product, and no card is made', async () => {
    const h = await on(shopOf({
      cards: [MUG],
      sales: [
        { n: '1-1-1', offer: 'MUG-1', sku: 7001, price: 100 }, { n: '1-5-1', offer: 'GONE-1', sku: 4001, price: 5000 }, { n: '1-6-1', offer: 'GONE-2', sku: 4002, price: 34 },
      ],
    }).oz);
    await run(h, 'products', 'fbs', 'products', 'mart');
    expect(await orders()).toEqual({ '1-1-1:7001': '601', '1-5-1:4001': null, '1-6-1:4002': null });
    expect(await db.admin`select external_id from core.product`).toEqual([{ external_id: '601' }]);
    expect(await listEqualsSummary()).toEqual({ orders_qty: 2, orders_sum: 5034 });
  });
});

describe('whose sku it is', () => {
  const sale: Sale = { n: '1-2-1', offer: 'MUG-1', sku: 6001, price: 200 };

  it('the sku a card has now wins over a remembered old one, and its stored sales follow', async () => {
    const { shop, oz } = shopOf({ cards: [MUG, CAP], sales: [sale], accruals: [accrual(1, '1-2-1', 6001, 200)] });
    const h = await on(oz);
    await run(h, 'products', 'fbs', 'finance');
    expect(await orders()).toEqual({ '1-2-1:6001': '601' });
    shop.cards = [MUG, { ...CAP, sku: 6001 }];
    await run(h, 'products');
    for (const [k, p] of Object.entries(await links())) expect(p, k).toBe('602');
    // The postings still name the article of the mug: the card wins again.
    await run(h, 'fbs', 'products', 'fbs');
    expect(await orders()).toEqual({ '1-2-1:6001': '602' });
    expect((await runJob(h.deps, JOB.products, 'manual')).rowsUpserted).toBe(0);
  });

  it('a sku that left one card for another follows the cards', async () => {
    const { shop, oz } = shopOf({ cards: [MUG, CAP], sales: [{ ...sale, sku: 7001 }] });
    const h = await on(oz);
    await run(h, 'products', 'fbs');
    expect(await orders()).toEqual({ '1-2-1:7001': '601' });
    shop.cards = [{ ...MUG, sku: 7009 }, { ...CAP, sku: 7001 }];
    await run(h, 'products');
    expect(await orders()).toEqual({ '1-2-1:7001': '602' });
  });

  it('an article given to another product: the old sales follow the present list, and the log says so', async () => {
    const { shop, oz } = shopOf({ cards: [MUG, CAP], sales: [sale] });
    const h = await on(oz);
    await run(h, 'products', 'fbs');
    expect(h.logs.join('\n')).not.toContain('ozon.sku.moved');
    shop.cards = [{ ...MUG, offer: 'MUG-1-OLD' }, { ...CAP, offer: 'MUG-1' }];
    await run(h, 'products');
    expect(await orders()).toEqual({ '1-2-1:6001': '602' });
    expect(h.logs.filter((l) => l.includes('ozon.sku.moved')).map((l) => JSON.parse(l) as object)).toMatchObject([{ job: 'ozon.products', rows: 1 }]);
  });

  it('a card made again: the product that is in the list now, not the one that left it', async () => {
    const { shop, oz } = shopOf({ cards: [MUG], sales: [{ ...sale, sku: 7001 }] });
    const h = await on(oz);
    await run(h, 'products', 'fbs');
    // The first card is gone from the list, the new one has its article; a third sku is unknown to both.
    shop.cards = [{ id: 701, offer: 'MUG-1', sku: 7701 }];
    shop.sales.push({ ...sale, n: '1-3-1', sku: 6001 });
    await run(h, 'products', 'fbs');
    // The sku the first card had itself stays with it: that is known, not guessed.
    expect(await orders()).toEqual({ '1-2-1:7001': '601', '1-3-1:6001': '701' });
  });

  it('a product that left the list and has no successor keeps its article', async () => {
    const { shop, oz } = shopOf({ cards: [MUG, CAP] });
    const h = await on(oz);
    await run(h, 'products');
    shop.cards = [CAP];
    shop.sales = [sale];
    await run(h, 'products', 'fbs');
    expect(await orders()).toEqual({ '1-2-1:6001': '601' });
    // An empty answer is no list: nothing is taken for gone.
    shop.cards = [];
    await run(h, 'products');
    expect(await db.admin`select external_id, listed from core.product order by 1`).toEqual([{ external_id: '601', listed: false }, { external_id: '602', listed: true }]);
  });
});

describe('what was stored before the update', () => {
  it('migration 0034 takes the articles of unlinked lines from the stored answers; the next product list links them', async () => {
    const pg = inject('pg');
    const name = 'mig0034';
    const dir = mkdtempSync(join(tmpdir(), 'mig'));
    const migrations = join(import.meta.dirname, '..', '..', '..', 'db', 'migrations');
    const files = readdirSync(migrations);
    const mine = files.find((f) => f.startsWith('0034_')) ?? '';
    expect(mine).not.toBe('');
    await db.admin.unsafe(`drop database if exists ${name} with (force)`);
    await db.admin.unsafe(`create database ${name}`);
    const sql = postgres({ host: pg.host, port: pg.port, database: name, username: 'supabase_admin', max: 4, onnotice: () => {} });
    try {
      for (const f of files) if (f < '0034') copyFileSync(join(migrations, f), join(dir, f));
      await migrate(sql, dir);
      const page = {
        postings: [
          { posting_number: '1-2-1', products: [{ sku: 6001, offer_id: 'MUG-1' }, { sku: 4001, offer_id: 'GONE-1' }] },
          { posting_number: '1-3-1', products: [{ sku: 6001 }] },
        ],
      };
      const wrapped = (n: string) => ({ postings: [{ posting_number: n, products: [{ sku: 6001, offer_id: 'MUG-1' }] }] });
      await sql`insert into core.account (id, marketplace, name, external_id) values (1, 'ozon', 'Ozon', 'CLIENTIDMARKER'), (2, 'wb', 'WB', null)`;
      await sql`
        insert into raw.api_response (id, source, account_id, endpoint, request, http_status, payload, payload_sha) overriding system value
        values (77, 'ozon', 1, 'api-seller:/v4/posting/fbs/list', '{}', 200, (${JSON.stringify(page)}::text)::jsonb, sha256('a')),
               (78, 'ozon', 1, 'api-seller:/v4/posting/fbs/list', '{}', 200, '{"postings": null}', sha256('b')),
               (79, 'ozon', 1, 'api-seller:/v4/posting/fbs/list', '{}', 200, (${JSON.stringify({ result: wrapped('1-4-1') })}::text)::jsonb, sha256('c')),
               (80, 'ozon', 1, 'api-seller:/v3/posting/fbo/list', '{}', 200, (${JSON.stringify({ result: wrapped('1-5-1').postings })}::text)::jsonb, sha256('d')),
               (81, 'ozon', 1, 'api-seller:/v3/posting/fbo/list', '{}', 200, '{"result": "x", "postings": [7, {"products": [8]}]}', sha256('e')),
               (82, 'ozon', 1, 'api-seller:/v3/posting/fbo/list', '{}', 200, '[]', sha256('f'))`;
      const at = `${DAY}T09:00:00Z`;
      await sql`
        insert into core.order_line (account_id, marketplace, order_key, ordered_at, quantity, price_seller, status, raw_id)
        values (1, 'ozon', '1-2-1:6001', ${at}, 1, 200, 'delivered', 77), (1, 'ozon', '1-2-1:4001', ${at}, 1, 300, 'delivered', 77),
               (1, 'ozon', '1-3-1:6001', ${at}, 1, 200, 'delivered', 77), (1, 'ozon', '1-8-1:6001', ${at}, 1, 200, 'delivered', null),
               (1, 'ozon', '1-9-1:6001', ${at}, 1, 200, 'delivered', 78),
               (1, 'ozon', '1-4-1:6001', ${at}, 1, 200, 'delivered', 79), (1, 'ozon', '1-5-1:6001', ${at}, 1, 200, 'delivered', 80),
               (1, 'ozon', '1-6-1:6001', ${at}, 1, 200, 'delivered', 81), (1, 'ozon', '1-7-1:6001', ${at}, 1, 200, 'delivered', 82), (2, 'wb', 'srid', ${at}, 1, 200, 'ordered', null)`;
      copyFileSync(join(migrations, mine), join(dir, mine));
      expect((await migrate(sql, dir)).applied).toBe(1);
      const offers = () => sql`select order_key, offer_id from core.order_line where offer_id is not null order by order_key`;
      const WANT = [
        { order_key: '1-2-1:4001', offer_id: 'GONE-1' }, { order_key: '1-2-1:6001', offer_id: 'MUG-1' },
        { order_key: '1-4-1:6001', offer_id: 'MUG-1' }, { order_key: '1-5-1:6001', offer_id: 'MUG-1' },
      ];
      expect(await offers()).toEqual(WANT);
      // Only the product list runs: no posting is asked for again.
      const h = await on(shopOf({ cards: [MUG] }).oz);
      expect(await runJob({ ...h.deps, sql }, JOB.products, 'nightly')).toMatchObject({ status: 'ok', error: null });
      expect(await sql`select order_key from core.order_line where product_id is null order by 1`).toEqual([{ order_key: '1-2-1:4001' }, { order_key: 'srid' }]);
      // Applied once more it changes nothing.
      await sql.begin(async (tx) => {
        await tx.file(join(migrations, mine));
      });
      expect(await offers()).toEqual(WANT);
    } finally {
      await sql.end();
      rmSync(dir, { recursive: true, force: true });
      await db.admin.unsafe(`drop database if exists ${name} with (force)`);
    }
  }, 60_000);

  it('a row without an article is linked by the next load of its postings', async () => {
    const h = await on(shopOf({ cards: [MUG], sales: [{ n: '1-2-1', offer: 'MUG-1', sku: 6001, price: 200 }], accruals: [accrual(1, '1-2-1', 6001, 200)] }).oz);
    await run(h, 'fbs', 'finance');
    await db.admin`update core.order_line set offer_id = null`;
    await run(h, 'products');
    expect(await orders()).toEqual({ '1-2-1:6001': null });
    await run(h, 'fbs');
    for (const [k, p] of Object.entries(await links())) expect(p, k).toBe('601');
  });
});
