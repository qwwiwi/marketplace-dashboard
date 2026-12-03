// Seller price of Ozon orders: a repeated answer without
// financial_data price never replaces a known seller price with the products[].price fallback;
// lines of one sku with different quantities are matched by sku and quantity before position.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { financialLines } from '../src/jobs/ozon.ts';
import { runJob } from '../src/runner.ts';
import { OZ, harness, resetDb, testDb } from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

const WIN = { from: '2026-11-25', to: '2026-11-25' };

/** One FBS posting with the given products and financial lines. */
function fbsOf(products: Record<string, unknown>[], fin: Record<string, unknown>[]): Record<string, unknown> {
  return {
    postings: [
      { posting_number: '5555-0004-1', status: 'awaiting_deliver', in_process_at: '2026-11-25T09:00:00Z', products, financial_data: { products: fin } },
    ],
    has_next: false,
  };
}

const product = (quantity: number, price = '1200.00') => ({ sku: 9001, offer_id: 'ART-1001', quantity, price });

/** The job harness with an FBS list that answers whatever was set last. */
async function fbsHarness() {
  const h = await harness(db);
  let answer: Record<string, unknown> = { postings: [], has_next: false };
  h.oz.on('POST', `${OZ.seller}/v4/posting/fbs/list`, () => ({ json: answer }));
  await runJob(h.deps, 'ozon.products', 'nightly');
  return async (next: Record<string, unknown>): Promise<number> => {
    answer = next;
    const r = await runJob(h.deps, 'ozon.postings_fbs', 'manual', WIN);
    expect(r.status).toBe('ok');
    return r.rowsUpserted;
  };
}

const lines = () => db.admin`select order_key, quantity, price_seller, price_buyer from core.order_line order by order_key`;
const line = (quantity: number, seller: string, buyer: string | null) => [
  { order_key: '5555-0004-1:9001', quantity, price_seller: seller, price_buyer: buyer },
];

describe('the products[].price fallback never replaces a known Ozon seller price', () => {
  it('2 pcs at financial price 1100, then the answer without it (products[].price 1200): 2200 stays, ДРР on 2200', async () => {
    const send = await fbsHarness();
    await send(fbsOf([product(2)], [{ product_id: 9001, price: '1100.00', customer_price: '1000.00' }]));
    expect(await lines()).toEqual(line(2, '2200.00', '2000.00'));
    // The financial line without a price: nothing changes, nothing is written.
    expect(await send(fbsOf([product(2)], [{ product_id: 9001 }]))).toBe(0);
    expect(await lines()).toEqual(line(2, '2200.00', '2000.00'));
    // No financial line at all.
    expect(await send(fbsOf([product(2)], []))).toBe(0);
    expect(await lines()).toEqual(line(2, '2200.00', '2000.00'));
    const [p] = await db.admin<{ account_id: string; id: string }[]>`
      select account_id, id from core.product where marketplace = 'ozon' and id = (select product_id from core.order_line)`;
    await db.admin`insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, spend)
                   values (${p?.account_id ?? 0}, 'c1', '2026-11-25', ${p?.id ?? ''}, ${p?.id ?? 0}, 220)`;
    const h = await harness(db);
    expect((await runJob(h.deps, 'mart.recompute', 'manual', WIN)).status).toBe('ok');
    expect(await db.admin`select orders_sum, drr from mart.total_day`).toEqual([{ orders_sum: '2200.00', drr: '0.1000' }]);
  });

  it('a financial price of a later answer still replaces the stored one, the fallback included', async () => {
    const send = await fbsHarness();
    // First answer without financial data: the fallback is all there is.
    await send(fbsOf([product(2)], []));
    expect(await lines()).toEqual(line(2, '2400.00', null));
    expect(await send(fbsOf([product(2)], [{ product_id: 9001, price: '1100.00', customer_price: '1000.00' }]))).toBe(1);
    expect(await lines()).toEqual(line(2, '2200.00', '2000.00'));
    expect(await send(fbsOf([product(2)], [{ product_id: 9001, price: '1050.00', customer_price: '1000.00' }]))).toBe(1);
    expect(await lines()).toEqual(line(2, '2100.00', '2000.00'));
  });

  it('another quantity: the known price is not kept, the fallback of the new answer is written', async () => {
    const send = await fbsHarness();
    await send(fbsOf([product(2)], [{ product_id: 9001, price: '1100.00', customer_price: '1000.00' }]));
    await send(fbsOf([product(1)], []));
    expect(await lines()).toEqual(line(1, '1200.00', null));
  });

  it('the same sku twice, one of the two financial prices missing in the repeat: the known total stays', async () => {
    const send = await fbsHarness();
    const two = [product(1), product(1)];
    await send(fbsOf(two, [{ product_id: 9001, price: '1100.00' }, { product_id: 9001, price: '1000.00' }]));
    expect(await lines()).toEqual(line(2, '2100.00', null));
    await send(fbsOf(two, [{ product_id: 9001, price: '1100.00' }, { product_id: 9001 }]));
    expect(await lines()).toEqual(line(2, '2100.00', null));
  });
});

describe('financial lines of one sku are matched by sku and quantity, then by position', () => {
  it('products [A×1, A×2], financial [A×2 100/80, A×1 200/160]: 400 / 320, not 500 / 400', async () => {
    const send = await fbsHarness();
    await send(
      fbsOf(
        [product(1), product(2)],
        [
          { product_id: 9001, quantity: 2, price: '100.00', customer_price: '80.00' },
          { product_id: 9001, quantity: 1, price: '200.00', customer_price: '160.00' },
        ],
      ),
    );
    expect(await lines()).toEqual(line(3, '400.00', '320.00'));
  });

  const f = (product_id: string | null, quantity: number | null, price: string) => ({ product_id, quantity, price });
  const prices = (fin: ReturnType<typeof f>[], products: [string, number][]) =>
    financialLines(fin, products.map(([sku, quantity]) => ({ sku, quantity }))).map((x) => x?.price ?? null);

  it('equal quantities keep the position order; other skus do not steal a line', () => {
    expect(prices([f('A', 1, '100'), f('A', 1, '200')], [['A', 1], ['A', 1]])).toEqual(['100', '200']);
    expect(prices([f('B', 1, '50'), f('A', 2, '100'), f('A', 1, '200')], [['A', 1], ['A', 2], ['B', 1]])).toEqual(['200', '100', '50']);
    // Three lines of one sku, two with the same quantity: those two stay in position order.
    expect(prices([f('A', 2, '10'), f('A', 1, '20'), f('A', 1, '30')], [['A', 1], ['A', 1], ['A', 2]])).toEqual(['20', '30', '10']);
  });

  it('a quantity match comes first: a product without one takes what is left of its sku', () => {
    // Nobody has quantity 5: the product of quantity 1 still gets its own line, the other the rest.
    expect(prices([f('A', 1, '100'), f('A', 5, '200')], [['A', 3], ['A', 1]])).toEqual(['200', '100']);
    expect(prices([f('A', 3, '100')], [['A', 1], ['A', 3]])).toEqual([null, '100']);
  });

  it('lines without quantity (FBO) are matched as before: by position, else by sku', () => {
    expect(prices([f('A', null, '100'), f('A', null, '200')], [['A', 1], ['A', 2]])).toEqual(['100', '200']);
    expect(prices([f('B', null, '50'), f('A', null, '100'), f('A', null, '200')], [['A', 1], ['A', 1], ['B', 1]])).toEqual(['100', '200', '50']);
  });

  it('a line without product_id at its position keeps working beside quantities', () => {
    expect(prices([f('B', 1, '50'), f('A', 1, '100'), f(null, 1, '30')], [['A', 1], ['B', 1], ['C', 1]])).toEqual(['100', '50', '30']);
  });
});

describe('Ozon line without a seller price', () => {
  it('keeps its buyer price when a later answer has no prices', async () => {
    const send = await fbsHarness();
    const unpriced = { sku: 9001, offer_id: 'ART-1001', quantity: 1 };
    await send(fbsOf([unpriced], [{ product_id: 9001, customer_price: '800.00' }]));
    const stored = [{ order_key: '5555-0004-1:9001', quantity: 1, price_seller: null, price_buyer: '800.00' }];
    expect(await lines()).toEqual(stored);
    expect(await send(fbsOf([unpriced], [{ product_id: 9001 }]))).toBe(0);
    expect(await lines()).toEqual(stored);
  });
});
