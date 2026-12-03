// The seller's own warehouses (FBS) on the stocks screen and the product card: marked, and a name that
// Ozon has too is two rows. A shop without them sees nothing new.
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { closeDb, NOW, seed, type TestDb, testDb } from './helpers.ts';

const h = vi.hoisted(() => ({ sql: null as unknown }));
vi.mock('../src/lib/db.ts', () => ({ db: () => h.sql }));
vi.mock('../src/lib/session.ts', () => ({ requireAllowed: async () => ({ kind: 'allowed', email: 'owner@test.invalid' }) }));
vi.mock('next/script', () => ({ default: () => createElement('i') }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('notFound');
  },
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {} }),
  usePathname: () => '/stocks',
  useSearchParams: () => new URLSearchParams(),
}));

const { default: StocksPage } = await import('../src/app/(app)/stocks/page.tsx');
const { default: ProductPage } = await import('../src/app/(app)/products/[id]/page.tsx');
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
const text = async (page: unknown): Promise<string> =>
  renderToStaticMarkup(await (page as Page)({ params: Promise.resolve({ id: '3' }), searchParams: Promise.resolve({}) }))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');

it('own warehouses are marked on both screens, beside one of Ozon with the same name', async () => {
  for (const page of [StocksPage, ProductPage]) expect(await text(page)).not.toContain('свой склад');
  await db.admin`
    insert into core.stock_snapshot (account_id, product_id, warehouse, snapshot_date, snapshot_at, available, reserved, seller_warehouse)
    values (2, 3, 'Хоругвино', '2026-11-27', '2026-11-27T06:00:00Z', 215, 1, true)`;
  data.invalidateScreenData();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const stocks = await text(StocksPage);
  expect(stocks).toContain('Хоругвино · свой склад 215');
  expect(stocks).toContain('Хоругвино 100');
  expect(stocks).toContain('Все склады 315');
  const card = await text(ProductPage);
  expect(card).toContain('всего 315 шт');
  expect(card).toContain('Хоругвино · свой склад 215');
  expect(card).toContain('Хоругвино 100');
  expect(errors).not.toHaveBeenCalled(); // no two rows with one key
  errors.mockRestore();
});
