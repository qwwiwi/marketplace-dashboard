// What the answers of a real shop have and the recorded ones did not: a buyer who pays in another
// currency, the delivery money under each product of an accrual, the stocks of the seller's own
// warehouses. Every figure here is invented. Both sources run the same jobs: the API path and the
// outbox of a collector.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runJob } from '../src/runner.ts';
import { FakeWb, harness, NOW, OZ, ozonOnFixtures, resetDb, testDb, type Harness } from './helpers.ts';
import { bigShop, hours, ingestHarness, later, type IngestHarness } from './ingest-helpers.ts';

const db = testDb();
const open: IngestHarness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.clean();
});
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});
beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

async function collector(oz: FakeWb): Promise<IngestHarness> {
  const h = await ingestHarness(db, oz);
  open.push(h);
  return h;
}
const apiOn = (oz: FakeWb): Promise<Harness> => harness(db, undefined, undefined, oz);

describe('a buyer who pays in another currency', () => {
  const WIN = { from: '2026-11-25', to: '2026-11-26' };
  const order = (n: string, at: string, sku: number, price: unknown, customer: unknown): object => ({
    posting_number: n, status: 'delivering', in_process_at: at,
    products: [{ sku, quantity: 1, price: { amount: '999', currency: 'RUB' } }],
    financial_data: { products: [{ product_id: sku, quantity: 1, price, customer_price: customer }] },
  });
  const rub = (amount: string): object => ({ amount, currency: 'RUB' });
  const page = [
    order('7-1-1', '2026-11-25T09:00:00Z', 9001, rub('1000'), rub('900')),
    order('7-2-1', '2026-11-25T10:00:00Z', 9001, rub('500'), { amount: '17.4', currency: 'BYN' }),
    order('7-3-1', '2026-11-26T10:00:00Z', 9001, rub('1000'), rub('880')),
  ];
  const shop = (postings: unknown[]): FakeWb =>
    ozonOnFixtures().on('POST', `${OZ.seller}/v4/posting/fbs/list`, { json: { postings, cursor: '', has_next: false } });
  const lines = () => db.admin`select order_key, price_seller, price_buyer from core.order_line where scheme = 'FBS' order by order_key`;
  const WANT = [
    { order_key: '7-1-1:9001', price_seller: '1000.00', price_buyer: '900.00' },
    { order_key: '7-2-1:9001', price_seller: '500.00', price_buyer: null },
    { order_key: '7-3-1:9001', price_seller: '1000.00', price_buyer: '880.00' },
  ];

  it('the page is loaded: the seller price is known, the buyer price is unknown, never 17.40 roubles', async () => {
    const h = await apiOn(shop(page));
    await runJob(h.deps, 'ozon.products', 'nightly');
    expect(await runJob(h.deps, 'ozon.postings_fbs', 'manual', WIN)).toMatchObject({ status: 'ok', error: null });
    expect(await lines()).toEqual(WANT);
    // The sums: the day with an unknown buyer price has no sum at it and no ДРР by it (not a smaller
    // sum), and no order «без цены», because that counts the seller price.
    expect((await runJob(h.deps, 'mart.recompute', 'manual', WIN)).status).toBe('ok');
    for (const t of ['product_day', 'account_day', 'total_day']) {
      expect(
        await db.admin.unsafe(`
          select day::text, orders_sum, orders_sum_buyer, orders_unpriced_qty, drr, drr_buyer from mart.${t}
          where day between '2026-11-25' and '2026-11-26' and orders_qty > 0 order by day`),
        t,
      ).toEqual([
        { day: '2026-11-25', orders_sum: '1500.00', orders_sum_buyer: null, orders_unpriced_qty: 0, drr: '0.0000', drr_buyer: null },
        { day: '2026-11-26', orders_sum: '1000.00', orders_sum_buyer: '880.00', orders_unpriced_qty: 0, drr: '0.0000', drr_buyer: '0.0000' },
      ]);
    }
  });

  it('the same from a collector', async () => {
    const h = await collector(shop(page));
    await h.collector.run(NOW, { only: ['seller.product_list', 'seller.product_info', 'seller.postings_fbs'] });
    await h.drain();
    expect(await lines()).toEqual(WANT);
  });

  it.each([
    ['financial price', order('7-4-1', '2026-11-25T09:00:00Z', 9001, { amount: '30', currency: 'BYN' }, rub('900'))],
    ['list price', { posting_number: '7-5-1', status: 'delivering', in_process_at: '2026-11-25T09:00:00Z', products: [{ sku: 9001, quantity: 1, price: { amount: '30', currency: 'BYN' } }] }],
  ])("the seller's own money in another currency still fails: %s", async (_n, posting) => {
    const h = await apiOn(shop([page[0], posting]));
    expect(await runJob(h.deps, 'ozon.postings_fbs', 'manual', WIN)).toMatchObject({ status: 'error', error: 'bad_response' });
    expect(await lines()).toEqual([]);
  });

  it('a return priced in another currency is a return without a price, not a sum in roubles', async () => {
    const ret = (id: number, price: object): object => ({
      id, type: 'ClientReturn', posting_number: `7-${id}-1`, product: { sku: 9001, quantity: 1, price }, logistic: { return_date: '2026-11-25T12:00:00Z' },
    });
    const h = await apiOn(
      ozonOnFixtures().on('POST', `${OZ.seller}/v1/returns/list`, {
        json: { returns: [ret(1, { price: 900, currency_code: 'RUB' }), ret(2, { price: 17.4, currency_code: 'BYN' }), ret(3, { price: 800 })], has_next: false },
      }),
    );
    await runJob(h.deps, 'ozon.products', 'nightly');
    expect((await runJob(h.deps, 'ozon.returns', 'nightly', { days: 14 })).status).toBe('ok');
    expect(await db.admin`select event_key, quantity, amount_buyer from core.sale_event order by event_key`).toEqual([
      { event_key: 'ret:1', quantity: 1, amount_buyer: '-900.00' },
      { event_key: 'ret:2', quantity: 1, amount_buyer: null },
      { event_key: 'ret:3', quantity: 1, amount_buyer: '-800.00' },
    ]);
    await runJob(h.deps, 'mart.recompute', 'manual', WIN);
    expect(await db.admin`select returns_qty, returns_sum, returns_unpriced_qty from mart.product_day where day = '2026-11-25' and returns_qty > 0`).toEqual([
      { returns_qty: 3, returns_sum: '1700.00', returns_unpriced_qty: 1 },
    ]);
  });
});

describe('delivery money under each product of an accrual', () => {
  type Acc = Record<string, unknown>;
  const DAY = '2026-11-26';
  const m = (amount: string): object => ({ amount, currency: 'RUB' });
  // Names invented for the ids of the example; the last four are the ones a real shop had in «Прочее».
  const TYPES = [
    { id: 32, name: 'LastMile' }, { id: 16, name: 'DropoffProcessing' }, { id: 29, name: 'DirectFlowLogistic' }, { id: 7, name: 'ReturnFlowLogistic' },
    { id: 41, name: 'PackingFee' }, { id: 42, name: 'PackageCost' }, { id: 43, name: 'Placements' }, { id: 44, name: 'AcceleratedReviewCollection' },
  ];
  const services = (...xs: [number, string][]): object => ({ services: xs.map(([type_id, a]) => ({ type_id, accrued: m(a) })) });
  const product = (sku: number, sale: string, commission: string, delivery?: object): Acc => ({
    sku, quantity: 1, ...(delivery ? { delivery } : {}),
    commission: { seller_price: m(sale), sale_price: m('1'), sale_commission: m(commission), commission: m(commission), commission_ratio: 'value:"0.155000"', sale_amount: m(sale), coinvestment: m('0'), bonus: m('33.92') },
  });
  const accrual = (id: number, total: string, products: Acc[], posting: Acc = {}): Acc => ({
    accrual_id: id, date: DAY, total_amount: m(total), unit_number: `${id}-1-1`, accrued_category: 'POSTING',
    posting: { delivery_schema: 'Fbs', products, posting_number: `${id}-1-1`, ...posting }, item_fees: null, non_item_fee: null, container_fees: null,
  });
  const REAL = accrual(1, '405.88', [product(9001, '699', '-108.35', { total_accrued: m('-184.77'), ...services([32, '-152'], [16, '-10'], [29, '-22.77']) })]);

  const shop = (accruals: () => Acc[]): FakeWb =>
    ozonOnFixtures()
      .on('POST', `${OZ.seller}/v1/finance/accrual/types`, { json: { accrual_types: TYPES } })
      .on('POST', `${OZ.seller}/v1/finance/accrual/by-day`, (c) => ({ json: { accruals: (c.body as { date?: string }).date === DAY ? accruals() : [], last_id: '' } }));
  const lines = () => db.admin<{ category: string; type: string; sku: string | null; amount: string }[]>`
    select f.category, f.source_type as type, (select r.ref_value from core.product_ref r where r.product_id = f.product_id and r.ref_value in ('9001', '9002')) as sku, f.amount
    from core.finance_line f where f.amount <> 0 order by f.line_key`;
  const total = async (): Promise<string | undefined> => (await db.admin<{ s: string }[]>`select sum(amount)::text as s from core.finance_line`)[0]?.s;
  const load = async (h: Harness): Promise<void> => {
    await runJob(h.deps, 'ozon.products', 'nightly');
    expect((await runJob(h.deps, 'ozon.finance', 'manual', { from: DAY, to: DAY })).status).toBe('ok');
  };
  const WANT = [
    { category: 'commission', type: 'commission.sale_commission', sku: '9001', amount: '-108.35' },
    { category: 'logistics', type: 'DropoffProcessing', sku: '9001', amount: '-10.00' },
    { category: 'logistics', type: 'DirectFlowLogistic', sku: '9001', amount: '-22.77' },
    { category: 'logistics', type: 'LastMile', sku: '9001', amount: '-152.00' },
    { category: 'sale', type: 'commission.sale_amount', sku: '9001', amount: '699.00' },
  ];

  it('each service is a line of its product, nothing is left in «Прочее», and the marts have the logistics', async () => {
    const h = await apiOn(shop(() => [REAL]));
    await load(h);
    expect(await lines()).toEqual(WANT);
    expect(await total()).toBe('405.88');
    await runJob(h.deps, 'mart.recompute', 'manual', { from: DAY, to: DAY });
    for (const t of ['product_day', 'account_day'])
      expect(await db.admin.unsafe(`select logistics, other_fees, commission, payout from mart.${t} where day = '${DAY}' and payout <> 0`), t).toEqual([
        { logistics: '184.77', other_fees: '0.00', commission: '108.35', payout: '405.88' },
      ]);
  });

  it('the same from a collector', async () => {
    const h = await collector(shop(() => [REAL]));
    await h.collector.run(NOW, { only: ['seller.product_list', 'seller.product_info', 'seller.accrual_types', 'seller.accrual_by_day'], financeDays: 1 });
    await h.drain();
    expect(await lines()).toEqual(WANT);
  });

  it('two products and two rows of one sku: every product has its own delivery, rows of one sku add up', async () => {
    const h = await apiOn(
      shop(() => [
        accrual(2, '1500', [
          product(9001, '1000', '-100', services([32, '-50'], [29, '-20'])),
          product(9001, '1000', '-100', services([32, '-50'], [29, '-30'])),
          product(9002, '500', '-400', services([32, '-200'], [7, '-50'])),
        ]),
      ]),
    );
    await load(h);
    expect(await lines()).toEqual([
      { category: 'commission', type: 'commission.sale_commission', sku: '9001', amount: '-200.00' },
      { category: 'commission', type: 'commission.sale_commission', sku: '9002', amount: '-400.00' },
      { category: 'logistics', type: 'DirectFlowLogistic', sku: '9001', amount: '-50.00' },
      { category: 'logistics', type: 'LastMile', sku: '9001', amount: '-100.00' },
      { category: 'logistics', type: 'LastMile', sku: '9002', amount: '-200.00' },
      { category: 'reverse_logistics', type: 'ReturnFlowLogistic', sku: '9002', amount: '-50.00' },
      { category: 'sale', type: 'commission.sale_amount', sku: '9001', amount: '2000.00' },
      { category: 'sale', type: 'commission.sale_amount', sku: '9002', amount: '500.00' },
    ]);
    expect(await total()).toBe('1500.00');
    expect(await db.admin`select order_key, quantity from core.sale_event order by 1`).toEqual([{ order_key: '2-1-1:9001', quantity: 2 }, { order_key: '2-1-1:9002', quantity: 1 }]);
  });

  it('the place of the documentation is read when no product has services, and never both', async () => {
    const own = services([32, '-50']);
    const h = await apiOn(
      shop(() => [
        accrual(3, '850', [product(9001, '1000', '-100')], { delivery: own }),
        accrual(4, '850', [product(9001, '1000', '-100', { services: [] })], { delivery: own }),
        accrual(5, '850', [product(9001, '1000', '-100', own)], { delivery: own }),
      ]),
    );
    await load(h);
    expect((await lines()).filter((l) => l.category !== 'sale' && l.category !== 'commission')).toEqual(
      [3, 4, 5].map(() => ({ category: 'logistics', type: 'LastMile', sku: '9001', amount: '-50.00' })),
    );
    expect(await total()).toBe('2550.00');
  });

  it('packing belongs to the logistics, placement to the storage, the paid reviews stay in «Прочее»', async () => {
    const h = await apiOn(
      shop(() => [
        accrual(6, '870', [product(9001, '1000', '-100', services([41, '-20'], [42, '-10']))]),
        { accrual_id: 7, accrued_category: 'NON_ITEM', total_amount: m('-5'), non_item_fee: { type_id: 43, accrued: m('-5') } },
        { accrual_id: 8, accrued_category: 'NON_ITEM', total_amount: m('-6'), non_item_fee: { type_id: 44, accrued: m('-6') } },
      ]),
    );
    await load(h);
    expect((await lines()).map((l) => [l.type, l.category]).filter(([t]) => !String(t).startsWith('commission'))).toEqual([
      ['PackingFee', 'logistics'], ['PackageCost', 'logistics'], ['Placements', 'storage'], ['AcceleratedReviewCollection', 'other'],
    ]);
  });

  it('from a collector: sets forgotten by hand are read again from the directory (docs/deploy-shared.md)', async () => {
    const h = await collector(shop(() => [REAL]));
    await h.collector.run(NOW, { only: ['seller.product_list', 'seller.product_info', 'seller.accrual_types', 'seller.accrual_by_day'], financeDays: 1 });
    await h.drain();
    await db.admin`update core.finance_line set category = 'other', amount = 1`;
    h.restart();
    await h.drain();
    expect(await lines()).not.toEqual(WANT);
    await db.admin`delete from ops.ingest_unit where job = 'ozon.finance'`;
    h.restart();
    await h.drain();
    expect(await lines()).toEqual(WANT);
  });

  // commission.commission is what Ozon deducted, signed; sale_commission may be null or only a part of it.
  const priced = (sku: number, c: { seller: string; sale: string; part: string | null; full?: string | null }, delivery?: object): Acc => ({
    sku, quantity: 1, ...(delivery ? { delivery } : {}),
    commission: {
      seller_price: m(c.seller), sale_price: m('1'), sale_commission: c.part === null ? null : m(c.part),
      ...(c.full === undefined ? {} : { commission: c.full === null ? null : m(c.full) }), commission_ratio: '', sale_amount: m(c.sale), coinvestment: m('0'), bonus: m('0'),
    },
  });
  const short = async (): Promise<string[]> => (await lines()).map((l) => `${l.category} ${l.type} ${l.amount}`);
  const sales = () => db.admin`select order_key, quantity, amount_buyer from core.sale_event where event_type = 'sale' and quantity <> 0 order by 1`;

  it('sale_commission null: commission.commission is the commission, with the sign as sent', async () => {
    const h = await apiOn(
      shop(() => [
        accrual(11, '1650', [priced(9001, { seller: '2100', sale: '1900', part: null, full: '-200' }, services([32, '-50']))]),
        accrual(12, '-1700', [priced(9001, { seller: '-2100', sale: '-1900', part: null, full: '200' })]),
      ]),
    );
    await load(h);
    expect(await short()).toEqual([
      'commission commission.commission -200.00', 'logistics LastMile -50.00', 'sale commission.sale_amount 1900.00',
      'commission commission.commission 200.00', 'sale commission.sale_amount -1900.00',
    ]);
    expect(await total()).toBe('-50.00');
    expect(await sales()).toEqual([{ order_key: '11-1-1:9001', quantity: 1, amount_buyer: '1900.00' }]);
  });

  it('sold above the seller price: the mark-up Ozon takes back lowers the sale, not raises the commission', async () => {
    const h = await apiOn(shop(() => [accrual(13, '1660', [priced(9001, { seller: '2000', sale: '3000', part: '-290', full: '-1290' }, services([32, '-50']))])]));
    await load(h);
    expect(await short()).toEqual([
      'commission commission.sale_commission -290.00', 'logistics LastMile -50.00', 'sale commission.markup -1000.00', 'sale commission.sale_amount 3000.00',
    ]);
    expect(await total()).toBe('1660.00');
    await runJob(h.deps, 'mart.recompute', 'manual', { from: DAY, to: DAY });
    for (const t of ['product_day', 'account_day'])
      expect(await db.admin.unsafe(`select buyouts_qty, buyouts_sum, commission, other_fees, payout from mart.${t} where day = '${DAY}' and payout <> 0`), t).toEqual([
        { buyouts_qty: 1, buyouts_sum: '3000.00', commission: '290.00', other_fees: '0.00', payout: '1660.00' },
      ]);
  });

  // The sign of seller_price on a reversed sale is not known from an answer: both are read.
  it.each(['-2000', '2000'])('the same sale reversed (seller_price %s): the mark-up comes back and is not a new sale', async (seller) => {
    const h = await apiOn(shop(() => [accrual(14, '-1710', [priced(9001, { seller, sale: '-3000', part: '290', full: '1290' })])]));
    await load(h);
    expect(await short()).toEqual(['commission commission.sale_commission 290.00', 'sale commission.markup 1000.00', 'sale commission.sale_amount -3000.00']);
    expect(await total()).toBe('-1710.00');
    expect(await sales()).toEqual([]);
  });

  it('a difference of another shape stays in the rest; without commission.commission nothing changes', async () => {
    const h = await apiOn(
      shop(() => [
        accrual(15, '1700', [priced(9001, { seller: '2000', sale: '3000', part: '-290', full: '-1300' })]), // not the mark-up to the kopeck
        accrual(16, '1800', [priced(9001, { seller: '2000', sale: '1900', part: '-200', full: '-100' })]), // sold below the seller price
        accrual(17, '1700', [priced(9001, { seller: '2000', sale: '1900', part: null })]),
        accrual(18, '1700', [priced(9001, { seller: '2000', sale: '1900', part: '-190', full: null })]),
      ]),
    );
    await load(h);
    expect(await short()).toEqual([
      'commission commission.sale_commission -290.00', 'other unmapped:POSTING -1010.00', 'sale commission.sale_amount 3000.00',
      'commission commission.sale_commission -200.00', 'other unmapped:POSTING 100.00', 'sale commission.sale_amount 1900.00',
      'other unmapped:POSTING -200.00', 'sale commission.sale_amount 1900.00',
      'commission commission.sale_commission -190.00', 'other unmapped:POSTING -10.00', 'sale commission.sale_amount 1900.00',
    ]);
    expect(await total()).toBe('6900.00');
  });

  it('commission.commission or seller_price in another currency: the rest line, the day is loaded', async () => {
    const other = { amount: '-50', currency: 'BYN' };
    const base = { sale_amount: m('3000'), sale_commission: m('-290'), commission: m('-1290'), seller_price: m('2000') };
    const h = await apiOn(
      shop(() => [
        accrual(19, '1710', [{ sku: 9001, quantity: 1, commission: { ...base, seller_price: other } }]),
        accrual(20, '1710', [{ sku: 9001, quantity: 1, commission: { ...base, sale_commission: null, commission: other } }]),
      ]),
    );
    await load(h);
    expect((await short()).filter((l) => !l.startsWith('sale commission.sale_amount'))).toEqual([
      'commission commission.sale_commission -290.00', 'other unmapped:POSTING -1000.00', 'other unmapped:POSTING -1290.00',
    ]);
    expect(await total()).toBe('3420.00');
  });

  it('a day the earlier version loaded is put right when it is loaded again', async () => {
    // What the version before left: the whole delivery as one line without an explanation.
    const old = accrual(1, '405.88', [product(9001, '699', '-108.35')]);
    let accruals = [old];
    const h = await apiOn(shop(() => accruals));
    await load(h);
    expect((await lines()).find((l) => l.category === 'other')).toMatchObject({ type: 'unmapped:POSTING', amount: '-184.77' });
    accruals = [REAL];
    await load(h);
    expect(await lines()).toEqual(WANT);
    expect(await total()).toBe('405.88');
    expect((await runJob(h.deps, 'ozon.finance', 'manual', { from: DAY, to: DAY })).rowsUpserted).toBe(0);
  });
});

describe("stocks of the seller's own warehouses", () => {
  const FBO = `${OZ.seller}/v1/analytics/stocks`;
  const FBS = `${OZ.seller}/v2/product/info/stocks-by-warehouse/fbs`;
  const fbs = (sku: number, id: number, name: string, present: number | string, reserved: number | string, x: object = {}): object => ({
    sku, offer_id: `A-${sku}`, warehouse_id: id, warehouse_name: name, present, reserved, ...x,
  });
  const fbo = (sku: number, name: string, n: number): object => ({ sku, warehouse_name: name, available_stock_count: n, return_from_customer_stock_count: 0 });
  /** What the shop has now; changed between the runs of a test. */
  let own: object[];
  let ozon: object[];
  beforeEach(() => {
    own = [];
    ozon = [];
  });
  const shop = (): FakeWb =>
    ozonOnFixtures()
      .on('POST', FBO, () => ({ json: { items: ozon } }))
      .on('POST', FBS, () => ({ json: { products: own, cursor: '', has_next: false } }));
  const rows = () => db.admin<Record<string, unknown>[]>`
    select (select min(ref_value) from core.product_ref r where r.product_id = s.product_id and ref_type = 'ozon_sku') as sku, warehouse,
           seller_warehouse as own, snapshot_date::text as day, available, reserved
    from core.stock_snapshot s order by sku, own, warehouse, day`;
  const row = (sku: string, warehouse: string, isOwn: boolean, day: string, available: number, reserved: number | null) => ({ sku, warehouse, own: isOwn, day, available, reserved });
  /** A worker whose clock the test moves. */
  async function worker(oz = shop()): Promise<{ h: Harness; at: (d: Date) => void; run: (...jobs: string[]) => Promise<void> }> {
    const h = await apiOn(oz);
    let now = NOW;
    h.deps.now = () => now;
    await runJob(h.deps, 'ozon.products', 'nightly');
    return {
      h,
      at: (d) => void (now = d),
      run: async (...jobs) => {
        for (const j of jobs) expect(await runJob(h.deps, j, 'hourly'), j).toMatchObject({ status: 'ok', error: null });
      },
    };
  }
  const T = '2026-11-27';
  const N = '2026-11-28';

  it('available = present minus reserved, never below 0; the same name as an Ozon warehouse is another warehouse', async () => {
    ozon = [fbo(9001, 'Хоругвино', 5)];
    own = [
      fbs(9001, 301, 'Хоругвино', 40, 3),
      fbs(9001, 302, 'Гараж', 2, 5),
      // Two warehouses of the seller under one name are one line.
      fbs(9002, 303, 'Гараж', '10', '1'), fbs(9002, 304, 'Гараж', 7, 0),
      fbs(7777, 301, 'Хоругвино', 99, 0), // not a product of the cabinet (yet)
    ];
    const w = await worker();
    await w.run('ozon.stocks', 'ozon.stocks_fbs');
    const want = [
      row('9001', 'Хоругвино', false, T, 5, null), row('9001', 'Гараж', true, T, 0, 5), row('9001', 'Хоругвино', true, T, 37, 3),
      row('9002', 'Гараж', true, T, 16, 1),
    ];
    expect(await rows()).toEqual(want);
    expect(w.h.oz.calls.filter((c) => c.path.endsWith('/fbs') && c.path.includes('stocks')).map((c) => c.body)).toEqual([{ sku: ['9001', '9002', '9012'], cursor: '', limit: 1000 }]);
    // A repeat changes nothing, whichever goes first.
    for (const j of ['ozon.stocks_fbs', 'ozon.stocks']) expect((await runJob(w.h.deps, j, 'hourly')).rowsUpserted, j).toBe(0);
    expect(await rows()).toEqual(want);
  });

  it('two skus of one product in one warehouse are one stock, not two', async () => {
    own = [fbs(9002, 301, 'Гараж', 10, 1), fbs(9012, 301, 'Гараж', 10, 1)];
    const w = await worker();
    await w.run('ozon.stocks_fbs');
    expect(await rows()).toEqual([row('9002', 'Гараж', true, T, 9, 1)]);
  });

  it('each job zeroes only its own rows', async () => {
    ozon = [fbo(9001, 'Хоругвино', 5), fbo(9002, 'Тверь', 4)];
    own = [fbs(9001, 301, 'Гараж', 40, 3), fbs(9002, 301, 'Гараж', 20, 0)];
    const w = await worker();
    await w.run('ozon.stocks', 'ozon.stocks_fbs');
    ozon = [fbo(9002, 'Тверь', 4)];
    await w.run('ozon.stocks');
    own = [fbs(9001, 301, 'Гараж', 40, 3)];
    await w.run('ozon.stocks_fbs');
    const want = [
      row('9001', 'Хоругвино', false, T, 0, null), row('9001', 'Гараж', true, T, 37, 3),
      row('9002', 'Тверь', false, T, 4, null), row('9002', 'Гараж', true, T, 0, 0),
    ];
    expect(await rows()).toEqual(want);
    ozon = [];
    own = [];
    await w.run('ozon.stocks', 'ozon.stocks_fbs');
    expect((await rows()).map((r) => r.available)).toEqual([0, 0, 0, 0]);
  });

  it('a product that is gone the next day gets one zero of that day, in its own rows only', async () => {
    ozon = [fbo(9001, 'Хоругвино', 5), fbo(9002, 'Тверь', 4)];
    own = [fbs(9001, 301, 'Гараж', 40, 3), fbs(9002, 301, 'Гараж', 20, 2)];
    const w = await worker();
    await w.run('ozon.stocks', 'ozon.stocks_fbs');
    w.at(later(hours(24)));
    ozon = [fbo(9002, 'Тверь', 4)];
    own = [fbs(9001, 301, 'Гараж', 40, 3)];
    await w.run('ozon.stocks', 'ozon.stocks_fbs');
    expect((await rows()).filter((r) => r.day === N)).toEqual([
      row('9001', 'Хоругвино', false, N, 0, null), row('9001', 'Гараж', true, N, 37, 3),
      row('9002', 'Тверь', false, N, 4, null), row('9002', 'Гараж', true, N, 0, 0),
    ]);
    // The day after: nothing to say about it any more.
    w.at(later(hours(48)));
    await w.run('ozon.stocks', 'ozon.stocks_fbs');
    expect((await rows()).filter((r) => r.day === '2026-11-29').map((r) => [r.sku, r.own])).toEqual([['9001', true], ['9002', false]]);
  });

  it('500 skus a request, every page by its cursor', async () => {
    const oz = bigShop(1200);
    const w = await worker(oz);
    await w.run('ozon.stocks_fbs');
    const calls = oz.calls.filter((c) => c.path.includes('stocks-by-warehouse')).map((c) => c.body as { sku: string[]; cursor: string });
    expect(calls.map((b) => [b.sku.length, b.cursor])).toEqual([[500, ''], [500, '1000'], [500, ''], [500, '1000'], [200, '']]);
    expect(await db.admin`select count(*)::int as n, count(distinct product_id)::int as p from core.stock_snapshot where seller_warehouse`).toEqual([{ n: 3600, p: 1200 }]);
  });

  it.each([
    ['a page that fails', { status: 403, json: {} }, 'error'],
    ['more promised without a cursor', { json: { products: [], cursor: '', has_next: true } }, 'partial'],
    ['no answer', { status: 204 }, 'partial'],
  ])('only a complete set is written: %s', async (_n, reply, status) => {
    const oz = bigShop(700);
    const w = await worker(oz);
    await w.run('ozon.stocks_fbs');
    const before = await rows();
    w.at(later(hours(24)));
    oz.on('POST', FBS, (c) => ((c.body as { sku: string[] }).sku.length === 200 ? reply : { json: { products: [], cursor: '', has_next: false } }));
    expect((await runJob(w.h.deps, 'ozon.stocks_fbs', 'hourly')).status).toBe(status);
    expect(await rows()).toEqual(before);
  });

  it('without products there is nothing to ask', async () => {
    const h = await apiOn(shop());
    expect((await runJob(h.deps, 'ozon.stocks_fbs', 'hourly')).status).toBe('skipped');
  });

  it('the freshness check: own warehouses are watched once they were loaded', async () => {
    const w = await worker();
    w.at(new Date());
    await w.run('ozon.stocks');
    const fresh = async (): Promise<string> => (await runJob(w.h.deps, 'qa.stocks_fresh', 'nightly')).status;
    await db.admin`insert into ops.sync_run (source, job, mode, status, finished_at) values ('wb', 'wb.stocks', 'hourly', 'ok', now())`;
    expect(await fresh()).toBe('ok');
    await db.admin`insert into ops.sync_run (source, job, mode, status, finished_at) values ('ozon', 'ozon.stocks_fbs', 'hourly', 'ok', now() - interval '3 hours')`;
    expect(await fresh()).toBe('error');
  });

  describe('from a collector', () => {
    const SNAP = ['seller.product_list', 'seller.product_info', 'seller.stocks_analytics', 'seller.stocks_fbs'];
    const units = () => db.admin<{ s: string }[]>`
      select concat_ws(' ', status, reason) as s from ops.ingest_unit where job = 'ozon.stocks_fbs' order by fetched_at`.then((r) => r.map((x) => x.s));
    const sum = async (): Promise<number> => Number((await db.admin<{ n: string }[]>`select sum(available) as n from core.stock_snapshot where seller_warehouse`)[0]?.n);

    it.each([['one unit for the set', false], ['a unit for every answer', true]])('with a manifest, %s: the rows of the API path', async (_n, split) => {
      const w = await worker(bigShop(700));
      await w.run('ozon.stocks', 'ozon.stocks_fbs');
      const want = await rows();
      expect(want).toHaveLength(700 * 4);
      await resetDb(db.admin);
      const h = await collector(bigShop(700));
      await h.collector.run(NOW, {
        only: SNAP,
        units: (u) => u.flatMap((x) => (split && x.dataset === 'seller.stocks_fbs' ? x.keys.map((k) => ({ ...x, keys: [k] })) : [x])),
      });
      await h.drain();
      expect(await units()).toEqual(['applied']);
      expect(await rows()).toEqual(want);
    });

    it.each([['the second page', 1], ['the last chunk', 2]])('a set without %s changes nothing', async (_n, missing) => {
      const h = await collector(bigShop(700));
      await h.collector.run(NOW, { only: SNAP });
      await h.drain();
      const before = await rows();
      expect(await sum()).toBeGreaterThan(0);
      // The collector calls it complete all the same: the pages say it is not.
      await h.collector.run(later(hours(1)), { only: ['seller.stocks_fbs'], units: (u) => u.map((x) => ({ ...x, keys: x.keys.filter((_k, i) => i !== missing) })) });
      await h.drain();
      expect(await units()).toEqual(['applied', 'refused incomplete']);
      expect(await rows()).toEqual(before);
    });

    it('a product the collector did not ask about keeps its stock on another day too', async () => {
      const oz = shop();
      ozon = [fbo(9001, 'Хоругвино', 5), fbo(9002, 'Тверь', 4)];
      own = [fbs(9001, 301, 'Гараж', 40, 3), fbs(9002, 301, 'Гараж', 20, 2)];
      const h = await collector(oz);
      await h.collector.run(NOW, { only: SNAP });
      await h.drain();
      h.collector.skus = ['9001'];
      ozon = [];
      own = [];
      h.clock.now = later(hours(25));
      await h.collector.run(later(hours(24)), { only: ['seller.stocks_analytics', 'seller.stocks_fbs'] });
      await h.drain();
      expect((await rows()).filter((r) => r.day === N)).toEqual([row('9001', 'Хоругвино', false, N, 0, null), row('9001', 'Гараж', true, N, 0, 0)]);
    });

    it('without a manifest: a whole run is applied, one with pages that did not change is not', async () => {
      const oz = bigShop(700);
      const h = await collector(oz);
      const OLD = { manifest: false, oldAnalytics: true } as const;
      await h.collector.run(NOW, { ...OLD, only: SNAP });
      await h.drain();
      expect(await units()).toEqual(['applied']);
      const before = await rows();
      expect(before).toHaveLength(700 * 4);
      // Only the last chunk changed: the store keeps the first two answers under the first run.
      oz.on('POST', FBS, (c) => {
        const b = c.body as { sku: string[] };
        if (b.sku.length === 200) return { json: { products: [], cursor: '', has_next: false } };
        throw new Error('not asked in this test');
      });
      const skus = h.collector.skus;
      h.collector.skus = skus.slice(500);
      await h.collector.run(later(hours(1)), { ...OLD, only: ['seller.stocks_fbs'] });
      await h.drain();
      expect(await units()).toEqual(['applied', 'waiting incomplete']);
      expect(await rows()).toEqual(before);
    });

    it('without a manifest: pages without the last one are not a set', async () => {
      const h = await collector(bigShop(700));
      await h.collector.run(NOW, { manifest: false, oldAnalytics: true, only: SNAP });
      const second = h.outbox.batches.filter((b) => b.dataset === 'seller.stocks_fbs')[1]?.id;
      const put = h.outbox.hold((b) => b.id === second);
      await h.drain();
      expect(await units()).toEqual(['waiting incomplete']);
      expect((await rows()).filter((r) => r.own)).toEqual([]);
      put();
      await h.drain();
      expect(await units()).toEqual(['applied']);
    });
  });
});
