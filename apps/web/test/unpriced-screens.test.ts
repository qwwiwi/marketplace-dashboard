// Amounts whose units are all without a price, on the screens: a dash with the note, never 0 ₽; a
// mixed amount keeps its number with the note; the previous period is judged on its own units; a
// chart has a gap on a day without any price and names a partial day. The pages themselves are
// rendered on the real queries.
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { LineChart, pointText } from '../src/components/charts.tsx';
import { DASH, rub } from '../src/lib/format.ts';
import { amount, change, dailyTip, type DayRow, daySum, emptyText, PARTIAL, partialNote, periodHint, shares, total, type View } from '../src/lib/summary-v3.ts';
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
  usePathname: () => '/products',
  useSearchParams: () => new URLSearchParams(),
}));

const { default: ProductsPage } = await import('../src/app/(app)/products/page.tsx');
const { default: ProductPage } = await import('../src/app/(app)/products/[id]/page.tsx');
const { default: SummaryPage } = await import('../src/app/(app)/page.tsx');
const data = await import('../src/lib/data.ts');

const idle: DayRow = { orders: 0, orders_rub: 0, orders_unpriced: 0, buyouts: 0, buyouts_rub: 0, buyouts_unpriced: 0, ads_rub: 0 };
const none: DayRow = { orders: 2, orders_rub: null, orders_unpriced: 2, buyouts: 1, buyouts_rub: null, buyouts_unpriced: 1, ads_rub: 50 };
const full: DayRow = { orders: 1, orders_rub: 1000, orders_unpriced: 0, buyouts: 1, buyouts_rub: 900, buyouts_unpriced: 0, ads_rub: 10 };
const view = (wb: DayRow[], ozon: DayRow[], period = wb.length, market: View['market'] = ''): View => ({
  data: { days: wb.map((_, i) => `2026-11-${20 + i}`), wb, ozon },
  period,
  market,
});

describe('summary: the sums of the day rows', () => {
  it('only unpriced units in the window, idle days next to them: a dash with the note', () => {
    const v = view([idle, none], [idle, idle]);
    for (const k of ['orders_rub', 'buyouts_rub'] as const) {
      for (const m of ['', 'wb'] as const) {
        expect(total(v, k, m)).toBeNull();
        expect(amount(total(v, k, m), '₽', emptyText(v, k, m))).toBe(DASH);
        expect(partialNote(v, k, m)).toBe(PARTIAL);
      }
      // Ozon sold nothing: that is a 0.
      expect(total(v, k, 'ozon')).toBe(0);
    }
    expect(total(v, 'drr')).toBeNull();
    expect(shares(v)).toBeNull();
  });

  it('a mixed window: the known part with the note', () => {
    const v = view([full, none], [full, idle]);
    expect(total(v, 'buyouts_rub')).toBe(1800);
    expect(total(v, 'buyouts_rub', 'wb')).toBe(900);
    expect(partialNote(v, 'buyouts_rub', 'wb')).toBe(PARTIAL);
  });

  it('days that are not computed yet stay «уточняется»', () => {
    const gone: DayRow = { orders: null, orders_rub: null, orders_unpriced: null, buyouts: null, buyouts_rub: null, buyouts_unpriced: null, ads_rub: null };
    expect(emptyText(view([gone], [gone]), 'buyouts_rub')).toBe('уточняется');
  });

  it('a change is not computed against a period without any price', () => {
    for (const rows of [[none, full], [full, none]]) {
      const v = view(rows, [idle, idle], 1);
      expect(change(v, 'orders_rub')).toBe('');
      expect(change(v, 'buyouts_rub')).toBe('');
    }
  });

  it('the day: no total over a day without any price, the tooltip says so', () => {
    const v = view([full, none], [idle, idle]);
    expect(daySum(v, 1, 'orders_rub')).toBeNull();
    const tip = dailyTip(v, 0, 1);
    expect(tip).toContain('<span>WB</span><b>—</b>');
    expect(tip).toContain('<span>Всего</span><b>—</b>');
    expect(tip).toContain(PARTIAL);
  });
});

describe('product chart', () => {
  const series = [
    { label: 'Заказы', values: [100, 100, 100, 100] },
    { label: 'Выкупы', values: [500, null, 300, 200], notes: ['', PARTIAL, 'без цены 1 выкуп (1%)', ''] },
  ];
  const html = renderToStaticMarkup(
    createElement(LineChart, { title: 't', days: ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23'], unit: 'rub', fmt: rub, series }),
  );

  it('a gap on the day without any price: the line starts again after it, no point at 0', () => {
    const line = /class="s2" d="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(line.match(/M/g)).toHaveLength(2);
    expect(html.match(/class="dot2"/g)).toHaveLength(3);
  });

  it('the note of a day is in the hover text, the scrub text and the table', () => {
    expect(pointText(series[1]!, 1, rub)).toBe(`Выкупы: ${DASH} (${PARTIAL})`);
    expect(pointText(series[1]!, 2, rub)).toBe(`Выкупы: ${rub(300)} (без цены 1 выкуп (1%))`);
    expect(pointText(series[1]!, 0, rub)).toBe(`Выкупы: ${rub(500)}`);
    expect(html).toContain(`Выкупы: ${DASH} (${PARTIAL})</title>`);
    const table = html.slice(html.indexOf('<table>'));
    expect(table).toMatch(new RegExp(`${DASH}<div class="muted small">${PARTIAL}</div>`));
    expect(table).toContain('<div class="muted small">без цены 1 выкуп (1%)</div>');
  });

  it('90 days: a priced day between two gaps is still drawn', () => {
    const days = Array.from({ length: 90 }, (_, i) => new Date(Date.UTC(2026, 7, 1 + i)).toISOString().slice(0, 10));
    const lone = renderToStaticMarkup(
      createElement(LineChart, { title: 't', days, unit: 'rub', fmt: rub, series: [{ label: 'Выкупы', values: days.map((_, i) => (i === 40 ? 500 : null)) }] }),
    );
    expect(lone.match(/class="dot1"/g)).toHaveLength(1);
  });
});

let db: TestDb;
beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  h.sql = db.app;
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  if (db) await closeDb(db);
});

type Page = (p: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
async function open(page: unknown, query: string, id = '1'): Promise<string> {
  const searchParams = Promise.resolve(Object.fromEntries(new URLSearchParams(query)));
  return renderToStaticMarkup(await (page as Page)({ params: Promise.resolve({ id }), searchParams }));
}
const text = (html: string): string => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const tile = (html: string, label: string): string => text(html.slice(html.indexOf(`<span class="tile-label">${label}</span>`)).split('<div class="tile">')[0] ?? '');

/** WB without buyer prices on the given days: `units` of each day's buyouts (all of them by default). */
async function unpriced(from: string, to: string): Promise<void> {
  for (const t of ['product_day', 'account_day']) {
    await db.admin.unsafe(`
      update mart.${t} set buyouts_unpriced_qty = buyouts_qty, buyouts_sum = 0
      where account_id = 1 and day between '${from}' and '${to}'`);
  }
}

describe('the pages', () => {
  // NOW is 2026-11-27: the week is 20-26.11, the week before it 13-19.11.
  beforeEach(async (ctx) => {
    if (db.skip) return ctx.skip();
    for (const t of ['product_day', 'account_day']) {
      await db.admin.unsafe(`
        update mart.${t} set buyouts_unpriced_qty = 0,
          buyouts_sum = case when account_id = 2 then 1000 ${t === 'product_day' ? 'when product_id = 1 then 500 else 300' : 'else 500'} end`);
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    data.invalidateScreenData();
  });

  it('product page, nothing priced this week: a dash with the note, «было» keeps its own amount', async () => {
    await unpriced('2026-11-20', '2026-11-26');
    const html = await open(ProductPage, 'period=week');
    expect(tile(html, 'Выкупы, ₽')).toBe(` Выкупы, ₽ ${DASH} ${DASH} было ${rub(3500).replace(/\s/g, ' ')} ${PARTIAL} `);
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
  });

  it('product page, nothing priced the week before: «было –» with its own note, none for this week', async () => {
    await unpriced('2026-11-13', '2026-11-19');
    expect(tile(await open(ProductPage, 'period=week'), 'Выкупы, ₽')).toBe(
      ` Выкупы, ₽ ${rub(3500).replace(/\s/g, ' ')} ${DASH} было ${DASH} прошлый период: ${PARTIAL} `,
    );
  });

  it('product page, a mixed week: the known part, a gap in the chart on the days without a price', async () => {
    await unpriced('2026-11-22', '2026-11-23');
    const html = await open(ProductPage, 'period=week');
    expect(tile(html, 'Выкупы, ₽')).toContain(`${rub(2500).replace(/\s/g, ' ')} `);
    expect(tile(html, 'Выкупы, ₽')).toContain(PARTIAL);
    expect(/class="s2" d="([^"]*)"/.exec(html)?.[1]?.match(/M/g)).toHaveLength(2);
    expect(html.match(new RegExp(`Выкупы: ${DASH} \\(${PARTIAL}\\)</title>`, 'g'))).toHaveLength(2);
  });

  it('product page without a price of anything: the chart says the data is incomplete, not «нет выкупов»', async () => {
    await unpriced('2026-11-20', '2026-11-26');
    await db.admin`update mart.product_day set orders_unpriced_qty = orders_qty where product_id = 1 and day between '2026-11-20' and '2026-11-26'`;
    try {
      const html = await open(ProductPage, 'period=week');
      expect(html).not.toContain('Нет заказов и выкупов за период.');
      expect(html).toContain('Цен за эти дни ещё нет – неполные данные.');
    } finally {
      await db.admin`update mart.product_day set orders_unpriced_qty = 0`;
    }
  });

  it('product list: a dash with the note', async () => {
    await unpriced('2026-11-20', '2026-11-26');
    const html = await open(ProductsPage, 'period=week&marketplace=wb');
    const cells = [...html.matchAll(/<td[^>]*data-label="Выкупы, ₽"[^>]*>(.*?)<\/td>/g)].map((m) => text(m[1] ?? '').trim());
    expect(cells.length).toBeGreaterThan(0);
    for (const c of cells) expect(c).toBe(`${DASH} ${PARTIAL}`);
  });

  it('summary: WB a dash with the note, the total the known part of Ozon', async () => {
    await unpriced('2026-10-01', '2026-11-27');
    const html = await open(SummaryPage, 'period=week');
    const card = html.slice(html.indexOf('data-metric="buyouts_rub"')).split('</article>')[0] ?? '';
    expect(text(card)).toMatch(new RegExp(`7\\s000 ₽ ${PARTIAL}`));
    expect(text(card)).toMatch(new RegExp(`WB\\s+${DASH} · ${PARTIAL}`));
    const wb = await open(SummaryPage, 'period=week&marketplace=wb');
    const only = wb.slice(wb.indexOf('data-metric="buyouts_rub"')).split('</article>')[0] ?? '';
    expect(/class="value">([^<]*)</.exec(only)?.[1]).toBe(DASH);
    expect(text(only)).toContain(PARTIAL);
  });

  it('summary: a link saved with compare=false opens without the change figures', async () => {
    const compared = await open(SummaryPage, 'period=week');
    const plain = await open(SummaryPage, 'period=week&compare=false');
    const figures = (html: string): number => [...html.matchAll(/class="detail">([^<]*)</g)].filter((m) => /\d\s%|п\. п\./.test(m[1] ?? '')).length;
    expect(figures(compared)).toBeGreaterThan(0);
    expect(figures(plain)).toBe(0);
    expect(periodHint({ ...view([full, full], [full, full], 1), compare: false })).toContain('Без сравнения с прошлым периодом.');
  });
});
