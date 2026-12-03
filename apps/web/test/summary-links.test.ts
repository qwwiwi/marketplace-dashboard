// Links to the summary saved from the first published version: `/?period=…&marketplace=…`, the
// same parameters as REST. The page itself is rendered for each of them: the chosen period and
// marketplace are the ones of the link, the numbers are those of the same REST question.
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DailyInput, getDaily, getSummary, SummaryInput } from '@mpdash/queries';

import { openSummary } from '../src/lib/summary-link.ts';
import { amount, change, dailyTip, periodHint, type View } from '../src/lib/summary-v3.ts';
import { closeDb, NOW, seed, type TestDb, testDb } from './helpers.ts';

const h = vi.hoisted(() => ({ sql: null as unknown }));
vi.mock('../src/lib/db.ts', () => ({ db: () => h.sql }));
vi.mock('../src/lib/session.ts', () => ({ requireAllowed: async () => ({ kind: 'allowed', email: 'owner@test.invalid' }) }));
vi.mock('next/script', () => ({ default: () => createElement('i') }));

const { default: SummaryPage } = await import('../src/app/(app)/page.tsx');
const data = await import('../src/lib/data.ts');

let db: TestDb;
beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  h.sql = db.app;
});
beforeEach((ctx) => {
  if (db.skip) ctx.skip();
  data.invalidateScreenData();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  if (db) await closeDb(db);
});

interface Shown {
  html: string;
  /** Text of the pressed buttons: period, marketplace. */
  pressed: string[];
  /** «Выручка в заказах» of the card. */
  revenue: string;
}

async function open(query: string): Promise<Shown> {
  const searchParams = Promise.resolve(Object.fromEntries(new URLSearchParams(query)));
  const page = SummaryPage as unknown as (p: { searchParams: typeof searchParams }) => Promise<ReactElement>;
  const html = renderToStaticMarkup(await page({ searchParams }));
  const card = html.slice(html.indexOf('data-metric="orders_rub"'));
  return {
    html,
    pressed: [...html.matchAll(/aria-pressed="true"[^>]*>([^<]*)</g)].map((m) => m[1] ?? ''),
    revenue: /class="value">([^<]*)</.exec(card)?.[1] ?? '',
  };
}

/**
 * The same question to REST: /summary. It counts the orders of a range that ends today from the raw
 * orders of this minute; the screen is drawn by day, so there it is the sum of /daily (the mart,
 * recomputed hourly). The fixture has different orders in the two.
 */
async function rest(query: string): Promise<string> {
  const q = Object.fromEntries(new URLSearchParams(query));
  const e = await getSummary(db.read, SummaryInput.parse(q), { now: NOW });
  if (!e.period?.partial) return amount(e.data.totals.orders_sum, '₽');
  const d = await getDaily(db.read, DailyInput.parse({ ...q, metrics: 'orders_sum' }), { now: NOW });
  return amount(d.data.series.reduce((s, x) => s + (x.values.orders_sum ?? 0), 0), '₽');
}

describe('saved links of the summary', () => {
  // NOW is 2026-11-27 in Moscow: yesterday is 26.11.
  it.each([
    ['period=day&marketplace=wb', 'Вчера', 'WB'],
    ['period=day', 'Вчера', 'Все'],
    ['period=day&marketplace=ozon&compare=false', 'Вчера', 'Ozon'],
    ['period=today&marketplace=wb', 'Сегодня', 'WB'],
    ['period=week', 'Неделя', 'Все'],
    ['period=month', '30 дней', 'Все'],
    ['period=month&marketplace=ozon', '30 дней', 'Ozon'],
    ['period=custom&from=2026-11-21&to=2026-11-23&marketplace=wb', '21.11–23.11', 'WB'],
    ['period=custom&from=2026-11-22&to=2026-11-22', '22.11', 'Все'],
    ['period=custom&from=2026-11-25&to=2026-11-27', '25.11–27.11', 'Все'],
    ['period=custom&from=2025-12-20&to=2026-11-23', '20.12.25–23.11.26', 'Все'],
    ['period=custom&from=2025-11-27&to=2026-11-27', '27.11.25–27.11.26', 'Все'],
    // A range that is one of the buttons today is that button.
    ['period=custom&from=2026-11-20&to=2026-11-26', 'Неделя', 'Все'],
  ])('/?%s – «%s», «%s», the numbers of that window', async (query, period, market) => {
    const s = await open(query);
    expect(s.pressed).toEqual([period, market]);
    expect(s.revenue).toBe(await rest(query));
  });

  // The published version left its default, the week, out of the link.
  it.each([
    ['marketplace=wb', 'WB'],
    ['compare=false', 'Все'],
  ])('/?%s – the week it meant', async (query, market) => {
    const s = await open(query);
    expect(s.pressed).toEqual(['Неделя', market]);
    expect(s.revenue).toBe(await rest(`${query}&period=week`));
  });

  it.each(['', 'utm_source=x'])('/?%s – the default view with the three usual periods', async (query) => {
    const s = await open(query);
    expect(s.pressed).toEqual(['30 дней', 'Все']);
    expect([...s.html.matchAll(/aria-pressed=/g)]).toHaveLength(6);
    expect(s.html).not.toContain('class="notice"');
  });

  it.each([
    ['period=custom&from=2026-11-23&to=2026-11-21&marketplace=wb', 'WB'],
    ['period=nonsense', 'Все'],
    ['period=custom&from=2026-11-21&to=2027-01-01&marketplace=ozon', 'Ozon'],
  ])('/?%s – a broken link says so and shows the default period', async (query, market) => {
    const s = await open(query);
    expect(s.pressed).toEqual(['30 дней', market]);
    expect(s.html).toMatch(/class="notice">[^<]*показаны 30 дней/);
  });

  it('a day that is not over is named and not compared; a full one is compared with the day before', async () => {
    const view = async (period: string): Promise<View> => {
      const w = openSummary({ period }, NOW).window;
      if (!w) throw new Error('no window');
      return { data: await data.loadSummaryWindow(w, NOW), period: w.days, market: '', partial: w.partial };
    };
    const today = await view('today');
    expect(periodHint(today)).toContain('27.11 – 27.11.2026, сегодняшний день ещё не закончился');
    expect(change(today, 'orders')).toBe('');
    expect(dailyTip(today, 1, today.data.days.length - 1)).toContain('<span>Прирост к вчера</span><b>—</b>');
    const day = await view('day');
    expect(periodHint(day)).toContain('26.11–26.11 к 25.11–25.11');
    expect(change(day, 'orders')).not.toBe('');
  });
});
