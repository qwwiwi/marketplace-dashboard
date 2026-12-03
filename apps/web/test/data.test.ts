// Screens read the same @mpdash/queries functions as REST, as mpdash_app instead of mpdash_read.
// The summary numbers equal GET /api/v1/summary for the same period. The web
// side parses the page's query string with parsePeriod (the period picker's links), the REST side
// gets the same query string through the real HTTP layer.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createItem,
  getProduct,
  getSummary,
  ItemError,
  linkProduct,
  listItems,
  listProducts,
  ProductCardInput,
  ProductsInput,
  setItemCost,
  SummaryInput,
} from '@mpdash/queries';

import { parsePeriod, periodQuery, PICKER_PERIODS, pickerActive } from '../src/lib/params.ts';
import { closeDb, get, NOW, seed, type TestDb, testApi, testDb, seedKeys } from './helpers.ts';

let db: TestDb;
let key = '';
let api: ReturnType<typeof testApi>;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  key = (await seedKeys(db)).valid;
  api = testApi(db);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

function sp(qs: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(qs));
}

describe('summary of the web app = GET /api/v1/summary', () => {
  it.each([
    [''],
    ['period=week'],
    ['period=90d&marketplace=wb'],
    ['period=day'],
    ['period=today'],
    ['period=month&marketplace=wb'],
    ['period=custom&from=2026-11-13&to=2026-11-19'],
    ['compare=false&marketplace=ozon'],
  ])('query "%s"', async (qs) => {
    if (db.skip) return;
    const { state, error } = parsePeriod(sp(qs));
    expect(error).toBeNull();
    const web = await getSummary(db.app, SummaryInput.parse(state), { now: NOW });
    // The picker's own link for this state must ask REST the same question; the period is
    // spelled out, as REST defaults to the week and the cabinet to 30 days.
    const rest = await get(api, `/api/v1/summary${periodQuery(state, { period: state.period })}`, { key });
    expect(rest.status, rest.text).toBe(200);
    const body = rest.body as { data: unknown; period: unknown; compare_period: unknown };
    expect(web.data).toEqual(body.data);
    expect(web.period).toEqual(body.period);
    expect(web.compare_period).toEqual(body.compare_period);
    expect(web.data.totals.orders_sum).not.toBeNull();
  });
});

describe('ratios of integer counts', () => {
  it('buyout rate of a product is a fraction, not integer division', async () => {
    if (db.skip) return;
    // Fixture week: product 1 has 14 orders and 7 buyouts.
    const card = await getProduct(db.app, 1, ProductCardInput.parse({}), { now: NOW });
    expect(card.data.metrics.buyout_rate).toBe(0.5);
    const list = await listProducts(db.app, ProductsInput.parse({}), { now: NOW });
    expect(list.data.items.find((r) => r.id === 1)?.metrics.buyout_rate).toBe(0.5);
  });
});

describe('period parameters', () => {
  it('invalid input falls back to 30 days with a Russian message', () => {
    expect(parsePeriod(sp('period=custom&from=2026-11-20'))).toMatchObject({ state: { period: '30d' }, error: expect.stringContaining('обе даты') });
    expect(parsePeriod(sp('period=custom&from=2026-11-20&to=2026-11-10'))).toMatchObject({ error: expect.stringContaining('раньше') });
    expect(parsePeriod(sp('period=custom&from=2024-01-01&to=2026-01-01'))).toMatchObject({ error: expect.stringContaining('366') });
    expect(parsePeriod(sp('period=day&from=2026-11-20'))).toMatchObject({ state: { period: '30d' }, error: expect.stringContaining('показаны 30 дней') });
    expect(parsePeriod(sp('period=year&marketplace=wb'))).toMatchObject({ state: { period: '30d', marketplace: 'wb' } });
  });
  it('periods «Неделя», «30 дней», «90 дней», 30 days by default; old links keep working', () => {
    expect(PICKER_PERIODS.map((p) => [p.kind, p.label])).toEqual([
      ['week', 'Неделя'],
      ['30d', '30 дней'],
      ['90d', '90 дней'],
    ]);
    expect(parsePeriod(sp('')).state).toEqual({ period: '30d', compare: true, marketplace: 'all' });
    expect(parsePeriod(sp('period=90d')).state.period).toBe('90d');
    expect(parsePeriod(sp('period=week')).state.period).toBe('week');
    // An old link: the same 30 days, «30 дней» is the active option.
    expect(parsePeriod(sp('period=month')).state.period).toBe('month');
    expect(pickerActive('month', '30d')).toBe(true);
    expect(pickerActive('30d', '30d')).toBe(true);
    expect(pickerActive('week', '30d')).toBe(false);
    expect(pickerActive('day', 'week')).toBe(false);
  });
  it('dates without a kind mean a custom range (the GET form)', () => {
    expect(parsePeriod(sp('from=2026-11-01&to=2026-11-07')).state).toMatchObject({ period: 'custom', from: '2026-11-01', to: '2026-11-07' });
  });
  it('links keep only non-default keys', () => {
    expect(periodQuery({ period: '30d', compare: true, marketplace: 'all' })).toBe('');
    expect(periodQuery({ period: 'week', compare: true, marketplace: 'all' })).toBe('?period=week');
    expect(periodQuery({ period: '90d', compare: true, marketplace: 'all' })).toBe('?period=90d');
    expect(periodQuery({ period: 'custom', from: '2026-11-01', to: '2026-11-07', compare: false, marketplace: 'ozon' })).toBe(
      '?period=custom&from=2026-11-01&to=2026-11-07&compare=false&marketplace=ozon',
    );
  });
});

describe('manual input as mpdash_app: unified products, links, cost price', () => {
  it('creates an item, links WB and Ozon cards, keeps the cost history', async (t) => {
    if (db.skip) t.skip();
    const id = await createItem(db.app, { name: 'Кружка белая', sku_code: 'MUG-1' });
    await linkProduct(db.app, { product_id: 1, item_id: id });
    await linkProduct(db.app, { product_id: 3, item_id: id });
    await setItemCost(db.app, { item_id: id, valid_from: '2026-11-01', unit_cost: 200, note: null });
    await setItemCost(db.app, { item_id: id, valid_from: '2026-11-20', unit_cost: 215.5, note: 'новая партия' });
    // The same date again replaces the value instead of failing.
    await setItemCost(db.app, { item_id: id, valid_from: '2026-11-20', unit_cost: 219.99, note: null });
    const item = (await listItems(db.app)).find((i) => i.id === id);
    expect(item?.cards.map((c) => c.product_id).sort()).toEqual([1, 3]);
    expect(item?.costs).toEqual([
      { valid_from: '2026-11-20', unit_cost: 219.99, note: null },
      { valid_from: '2026-11-01', unit_cost: 200, note: null },
    ]);
    const card = await getProduct(db.app, 1, ProductCardInput.parse({}), { now: NOW });
    expect(card.data.product.item_id).toBe(id);
    await linkProduct(db.app, { product_id: 3, item_id: null });
    expect((await listItems(db.app)).find((i) => i.id === id)?.cards.map((c) => c.product_id)).toEqual([1]);
  });

  it('a duplicate article is a conflict, unknown ids are not found, bad input is rejected', async (t) => {
    if (db.skip) t.skip();
    await createItem(db.app, { name: 'Ложка', sku_code: 'SPOON-1' });
    await expect(createItem(db.app, { name: 'Ложка 2', sku_code: 'SPOON-1' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(setItemCost(db.app, { item_id: 999_999, valid_from: '2026-11-01', unit_cost: 1, note: null })).rejects.toBeInstanceOf(ItemError);
    await expect(linkProduct(db.app, { product_id: 999_999, item_id: null })).rejects.toMatchObject({ code: 'not_found' });
    await expect(setItemCost(db.app, { item_id: 1, valid_from: '2026-11-01', unit_cost: 1.234, note: null })).rejects.toThrow();
    await expect(setItemCost(db.app, { item_id: 1, valid_from: '2026-11-01', unit_cost: -5, note: null })).rejects.toThrow();
  });

  it('mpdash_app cannot change anything else of a product', async (t) => {
    if (db.skip) t.skip();
    await expect(db.app`update core.product set title = 'x' where id = 1`).rejects.toThrow(/permission denied/);
  });
});
