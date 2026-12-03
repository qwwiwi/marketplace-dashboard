// The line of the product list about orders that belong to no card.
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { unlinkedNote } from '../src/lib/unlinked-note.ts';
import { closeDb, NOW, seed, type TestDb, testDb } from './helpers.ts';

const h = vi.hoisted(() => ({ sql: null as unknown }));
vi.mock('../src/lib/db.ts', () => ({ db: () => h.sql }));
vi.mock('../src/lib/session.ts', () => ({ requireAllowed: async () => ({ kind: 'allowed', email: 'owner@test.invalid' }) }));
vi.mock('next/script', () => ({ default: () => createElement('i') }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {} }),
  usePathname: () => '/products',
  useSearchParams: () => new URLSearchParams(),
}));

const { default: ProductsPage } = await import('../src/app/(app)/products/page.tsx');

const plain = (s: string): string => s.replace(/[  ]/g, ' ');
const note = (orders_qty: number, orders_sum: number | null, orders_unpriced_qty = 0): string => plain(unlinkedNote({ orders_qty, orders_sum, orders_unpriced_qty }));

describe('the words', () => {
  it('units and roubles; nothing to say without them', () => {
    expect(note(3, 15134)).toBe('Ещё 3 шт. на 15 134 ₽ не привязаны к карточкам: товара нет в списке Ozon или артикул есть у двух товаров.');
    expect(note(0, 0)).toBe('');
  });
  it('an unknown sum is not 0 ₽, a partial one says so', () => {
    expect(note(3, null, 3)).toBe('Ещё 3 шт. не привязаны к карточкам: товара нет в списке Ozon или артикул есть у двух товаров.');
    expect(note(3, 900, 1)).toBe('Ещё 3 шт. на 900 ₽ (неполные данные) не привязаны к карточкам: товара нет в списке Ozon или артикул есть у двух товаров.');
  });
});

describe('the screen', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = testDb();
    if (db.skip) return;
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    await seed(db.admin);
    h.sql = db.app;
    await db.admin`update mart.account_day set orders_qty = orders_qty + 3, orders_sum = orders_sum + 15134 where account_id = 2 and day = '2026-11-24'`;
  });
  afterAll(async () => {
    vi.useRealTimers();
    if (db) await closeDb(db);
  });
  beforeEach((t) => {
    if (db.skip) t.skip();
  });
  const page = async (sp: Record<string, string>): Promise<string> =>
    plain(renderToStaticMarkup((await ProductsPage({ searchParams: Promise.resolve(sp) })) as ReactElement));
  const LINE = 'Ещё 3 шт. на 15 134 ₽ не привязаны к карточкам: товара нет в списке Ozon или артикул есть у двух товаров.';

  // The list grows while the user scrolls: a line under it would keep moving away.
  it('says it once, with the notes above the list', async () => {
    const html = await page({ period: 'week' });
    expect(html.split(LINE)).toHaveLength(2);
    expect(html.indexOf(LINE)).toBeLessThan(html.indexOf('<table'));
  });
  it.each<Record<string, string>>([{ period: 'day' }, { period: 'week', marketplace: 'wb' }, { period: 'week', q: 'кружка' }])('is silent: %j', async (sp) => {
    expect(await page(sp)).not.toContain('не привязаны к карточкам');
  });
});
