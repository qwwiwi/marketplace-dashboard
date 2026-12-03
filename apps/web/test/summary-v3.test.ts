// Numbers of the v3 summary: totals per period and marketplace, ДРР, «уточняется» for a period
// without data, change to the previous period, the day tooltip (classes only – strict CSP).
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import * as summary from '../src/lib/summary-v3.ts';
import { amount, change, dailyTip, dayChange, emptyText, hint, PARTIAL, METRICS, total, type DayRow, type View, CHARTS, partialNote, periodHint, SHARE_HINT, SHARE_TITLE, shares } from '../src/lib/summary-v3.ts';

const day = (orders: number, rub: number, ads: number): DayRow => ({ orders, orders_rub: rub, buyouts_rub: rub / 2, ads_rub: ads });
const days = Array.from({ length: 31 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`.replace('2026-11-31', '2026-12-01'));
const data = {
  days,
  wb: days.map((_, i) => day(10, 1000 + i, 100)),
  ozon: days.map((_, i) => (i < 30 ? day(5, 500, 50) : { orders: null, orders_rub: null, buyouts_rub: null, ads_rub: null })),
};
const v = (period: number, market: View['market'] = ''): View => ({ data, period, market });

describe('summary v3 numbers', () => {
  it('30 days: sums of both marketplaces, ДРР = ads / orders revenue × 100', () => {
    expect(total(v(30), 'orders')).toBe(30 * 10 + 29 * 5);
    const wbRub = Array.from({ length: 30 }, (_, i) => 1001 + i).reduce((a, b) => a + b, 0);
    expect(total(v(30), 'orders_rub')).toBe(wbRub + 29 * 500);
    expect(total(v(30), 'drr')).toBeCloseTo((100 * (30 * 100 + 29 * 50)) / (wbRub + 29 * 500), 10);
    expect(total(v(30, 'wb'), 'orders')).toBe(300);
    expect(change(v(30), 'orders')).toBe('');
  });

  it('a marketplace without any value in the period is «уточняется», not 0', () => {
    expect(total(v(1), 'orders', 'ozon')).toBeNull();
    expect(amount(total(v(1), 'orders_rub', 'ozon'), '₽')).toBe('уточняется');
    expect(total(v(1), 'orders')).toBe(10);
  });

  it('week: change against the 7 days before, ДРР in percentage points', () => {
    expect(change(v(7, 'wb'), 'orders')).toBe(' · 0 %');
    expect(change(v(7, 'wb'), 'orders_rub')).toMatch(/^ · \+0,\d %$/);
    expect(change(v(7, 'ozon'), 'drr')).toBe(' · 0 п. п.');
  });

  it('orders have one base, the limit price; ДРР from it; buyouts «Выкупы» at the buyer price', () => {
    // WB 24.11: 500 at the limit price; the buyer paid 380 for a buyout (SPP); ad spend 100.
    const spp = {
      days: ['2026-11-23', '2026-11-24'],
      wb: [
        { orders: 1, orders_rub: 400, buyouts_rub: 320, ads_rub: 40 },
        { orders: 1, orders_rub: 500, buyouts_rub: 380, ads_rub: 100 },
      ],
      ozon: [
        { orders: 0, orders_rub: 0, buyouts_rub: 0, ads_rub: 0 },
        { orders: 0, orders_rub: 0, buyouts_rub: 0, ads_rub: 0 },
      ],
    };
    const view: View = { data: spp, period: 1, market: 'wb' };
    expect(total(view, 'orders_rub')).toBe(500);
    expect(total(view, 'drr')).toBe(20);
    expect(total(view, 'buyouts_rub')).toBe(380);
    // A period: Σ spend / Σ orders at the limit price.
    expect(total({ ...view, period: 2, market: '' }, 'drr')).toBeCloseTo((100 * 140) / 900, 10);
    expect(METRICS.find(([k]) => k === 'buyouts_rub')?.[1]).toBe('Выкупы');
    // No captions under titles and no notes in tooltips: the meaning is in the «?».
    expect(dailyTip(view, 0, 1)).not.toContain('tip-note');
    expect(CHARTS[0]?.hint).toContain('по предельной цене');
    expect(periodHint(view)).toContain('Полные дни по МСК: 24.11 – 24.11.2026');
    expect(dailyTip(view, 2, 1)).toContain('<b>20%</b>');
    // No second base of orders anywhere: no toggle, no «Обычные».
    expect('BASES' in summary).toBe(false);
    expect('BUYER_PENDING' in summary).toBe(false);
    const page = readFileSync(new URL('../src/app/(app)/summary-v3.tsx', import.meta.url), 'utf8');
    expect(page).not.toMatch(/Обычные|База суммы|цене покупателя/);
  });

  it('«?» names the formula and the base of every sum', () => {
    expect(hint('orders_rub')).toContain('предельной цене');
    expect(hint('orders_rub')).toContain('цена продавца из ленты заказов');
    expect(hint('orders_rub')).toContain('цена товара в отправлении');
    expect(hint('orders_rub')).toContain('Другой базы у заказов нет');
    expect(hint('buyouts_rub')).toContain('по цене покупателя');
    // No API field names in a «?».
    for (const k of METRICS.map(([key]) => key)) expect(hint(k), k).not.toMatch(/sellerPrice|priceWithDisc|financial_data|finishedPrice/);
    expect(hint('drr')).toContain('расход на рекламу / сумма заказов по предельной цене');
  });

  it('periods «Неделя», «30 дней», «90 дней», 30 by default, 91 days loaded', () => {
    expect(summary.PERIODS).toEqual([
      [7, 'Неделя'],
      [30, '30 дней'],
      [90, '90 дней'],
    ]);
    expect(summary.DEFAULT_DAYS).toBe(30);
    expect(summary.LOADED_DAYS).toBe(91);
    const long = Array.from({ length: 91 }, (_, i) => `d${i}`);
    const d = { days: long, wb: long.map(() => day(2, 1000, 100)), ozon: long.map(() => day(1, 500, 0)) };
    const q = (period: number): View => ({ data: d, period, market: '' });
    expect(total(q(90), 'orders')).toBe(270);
    expect(total(q(90), 'orders_rub')).toBe(135_000);
    expect(total(q(90), 'drr')).toBeCloseTo((100 * 9000) / 135_000, 10);
    expect(total(q(30), 'orders')).toBe(90);
    // As v3: no comparison for the long periods; the week is compared with the week before.
    expect(change(q(90), 'orders')).toBe('');
    expect(change(q(7), 'orders')).toBe(' · 0 %');
    expect(summary.drrSeries(q(90))).toHaveLength(90);
  });

  it('the window ends yesterday as on every screen: all loaded days are full and compared', () => {
    // 14 full days ending yesterday, a stable 1 000 ₽ a day.
    const d = Array.from({ length: 14 }, (_, i) => `2026-11-${String(i + 14).padStart(2, '0')}`);
    const stable = { orders: 1, orders_rub: 1000, buyouts_rub: 800, ads_rub: 100 };
    const none = { orders: null, orders_rub: null, buyouts_rub: null, ads_rub: null };
    const view: View = { data: { days: d, wb: d.map(() => stable), ozon: d.map(() => none) }, period: 7, market: 'wb' };
    for (const k of ['orders', 'orders_rub', 'buyouts_rub', 'ads_rub'] as const) expect(change(view, k), k).toBe(' · 0 %');
    expect(change(view, 'drr')).toBe(' · 0 п. п.');
    // The totals are the same 7 days as the change.
    expect(total(view, 'orders_rub')).toBe(7000);
    expect(summary.comparisonCaption(view)).toBe('изменение: 21.11–27.11 к 14.11–20.11');
    // The last day is a full one: it has its growth.
    expect(dailyTip(view, 0, 13)).toContain('<span>Прирост к вчера</span><b>→ 0 %</b>');
    expect(periodHint(view)).toContain('сегодняшний день не входит');
    // 13 days: no comparison.
    const short: View = { ...view, data: { days: d.slice(1), wb: view.data.wb.slice(1), ozon: view.data.ozon.slice(1) } };
    expect(change(short, 'orders')).toBe('');
    expect(summary.comparisonCaption(short)).toBe('');
    expect(summary.comparisonCaption({ ...view, period: 30 })).toBe('');
  });

  it('a window that starts before the history: no change, «история с DD.MM»', () => {
    // Orders only from the 5th of 14 loaded days: the server says the history starts there.
    const d = Array.from({ length: 14 }, (_, i) => `2026-11-${String(i + 14).padStart(2, '0')}`);
    const row = (i: number) => (i < 4 ? { orders: 0, orders_rub: 0, buyouts_rub: 0, ads_rub: 0 } : { orders: 1, orders_rub: 1000, buyouts_rub: 800, ads_rub: 100 });
    const rows = d.map((_, i) => row(i));
    const view: View = { data: { days: d, wb: rows, ozon: rows, history: { wb: '2026-11-13', ozon: '2026-11-18' } }, period: 7, market: '' };
    expect(summary.historyFrom(view)).toBe('2026-11-18');
    // WB alone started earlier: compared; days without orders never move the start.
    expect(change({ ...view, market: 'wb' }, 'orders')).not.toBe('');
    expect(summary.historyFrom({ ...view, data: { ...view.data, history: undefined } })).toBeNull();
    expect(change(view, 'orders')).toBe('');
    expect(summary.comparisonCaption(view)).toBe('');
    // The week itself is after the start: no note; 14 days would start before it.
    expect(summary.historyNote(view)).toBe('');
    expect(summary.historyNote({ ...view, period: 14 })).toBe('история с 18.11: раньше данных нет, суммы за период неполные');
    // Without the server's history nothing is guessed from the loaded rows.
    expect(summary.historyNote(v(30))).toBe('');
  });

  it('buyouts with an unknown buyer price: «неполные данные», no change over them', () => {
    const d = Array.from({ length: 15 }, (_, i) => `2026-11-${String(i + 14).padStart(2, '0')}`);
    const wb: DayRow[] = d.map((_, i) => ({ orders: 1, orders_rub: 1000, buyouts_rub: 800, ads_rub: 100, buyouts_unpriced: i === 10 ? 1 : 0 }));
    const view: View = { data: { days: d, wb, ozon: wb.map((r) => ({ ...r, buyouts_unpriced: 0 })) }, period: 7, market: '' };
    expect(summary.partialNote(view, 'buyouts_rub')).toBe(summary.PARTIAL);
    expect(summary.partialNote(view, 'buyouts_rub', 'ozon')).toBe('');
    expect(change(view, 'buyouts_rub')).toBe('');
    expect(change(view, 'buyouts_rub', 'ozon')).toBe(' · 0 %');
    // Orders keep their own flag.
    expect(summary.partialNote(view, 'orders_rub')).toBe('');
    expect(change(view, 'orders_rub')).toBe(' · 0 %');
  });

  it('amounts as in v3', () => {
    expect(amount(12_345_678, '₽')).toBe('12,35 млн ₽');
    expect(amount(3.4567, '%')).toBe('3,46 %');
    expect(dayChange(95, 100)).toBe('↓ 5 %');
    expect(dayChange(1, 0)).toBe('База равна нулю');
  });

  it('day tooltip: WB, Ozon, Всего, Прирост к вчера; colours by class, no inline style', () => {
    const html = dailyTip(v(30), 0, 30);
    expect(html).toContain('<div class="tip-title">01.12</div>');
    expect(html).toMatch(/<i class="wb"><\/i><span>WB<\/span><b>1[\s ]030 ₽<\/b>/);
    expect(html).toContain('<span>Ozon</span><b>—</b>');
    expect(html).toContain('Прирост к вчера');
    expect(html).not.toContain('style=');
  });
});

// one unpriced order of thousands must not hide the numbers.
describe('orders without a price: the 2% rule', () => {
  const view = (unpriced: number): View => ({
    data: {
      days: ['2026-11-24'],
      wb: [{ orders: 1000, orders_unpriced: unpriced, orders_rub: 3000, buyouts: 100, buyouts_unpriced: 1, buyouts_rub: 900, ads_rub: 300 }],
      ozon: [{ orders: 500, orders_unpriced: 0, orders_rub: 1000, buyouts: 100, buyouts_unpriced: 0, buyouts_rub: 500, ads_rub: 100 }],
    },
    period: 1,
    market: '',
  });

  it('under 2%: shares and ДРР are computed on the priced orders, with «без цены N заказов (X%)»', () => {
    const v = view(1);
    expect(shares(v)).toEqual([3000, 1000]);
    expect(total(v, 'drr')).toBe(10);
    expect(partialNote(v, 'orders_rub')).toBe('без цены 1 заказ (меньше 0,1%)');
    expect(partialNote(v, 'drr', 'wb')).toBe('без цены 1 заказ (0,1%)');
    expect(partialNote(v, 'orders_rub', 'ozon')).toBe('');
    expect(partialNote(v, 'buyouts_rub', 'wb')).toBe('без цены 1 выкуп (1%)');
    expect(dailyTip(v, 2, 0)).toContain('без цены 1 заказ');
  });

  it('from 2% of a marketplace: no share and no ДРР of it, «неполные данные»', () => {
    const v = view(20);
    expect(shares(v)).toBeNull();
    expect(total(v, 'drr', 'wb')).toBeNull();
    expect(partialNote(v, 'orders_rub', 'wb')).toBe('неполные данные');
    // Over both marketplaces the window has 20 of 1 500, under the limit – as REST counts it.
    expect(total(v, 'drr')).toBe(10);
    expect(partialNote(v, 'orders_rub')).toBe('без цены 20 заказов (1,3%)');
  });

  it('the share card has its new title and «?»', () => {
    expect(SHARE_TITLE).toBe('Доля WB и Ozon в заказах');
    expect(SHARE_HINT).toBe('Какая часть суммы заказов по предельной цене пришлась на WB и на Ozon за период');
    expect(CHARTS[3]).toEqual({ title: SHARE_TITLE, hint: SHARE_HINT });
  });
});

describe('days of unknown Ozon ad spend', () => {
  // ₽1000 of orders on each of two days, ₽150 of spend on one of them, nobody knows how much on the other.
  const known: DayRow = { orders: 1, orders_rub: 1000, buyouts_rub: 900, ads_rub: 150 };
  const unknown: DayRow = { ...known, ads_rub: null, ads_unknown: true };
  const view = (ozon: DayRow[], market: View['market'] = 'ozon', period = 2): View => ({
    data: { days: ozon.map((_, i) => `2026-11-${10 + i}`), wb: ozon.map(() => known), ozon },
    period,
    market,
  });

  it('a period with one of them has no sum and no ДРР, but «неполные данные»; WB keeps its own', () => {
    for (const m of ['ozon', ''] as const) {
      const v = view([known, unknown], m);
      expect([total(v, 'ads_rub'), total(v, 'drr')], m).toEqual([null, null]);
      expect([emptyText(v, 'ads_rub'), emptyText(v, 'drr')]).toEqual(['–', PARTIAL]);
      expect([partialNote(v, 'ads_rub'), partialNote(v, 'drr')]).toEqual([PARTIAL, PARTIAL]);
      // What does not rest on the ads stays.
      expect(total(v, 'orders_rub')).toBe(m ? 2000 : 4000);
      expect(partialNote(v, 'orders_rub')).toBe('');
    }
    const all = view([known, unknown], '');
    expect([total(all, 'ads_rub', 'ozon'), total(all, 'ads_rub', 'wb'), total(all, 'drr', 'wb')]).toEqual([null, 300, 15]);
    expect([partialNote(all, 'ads_rub', 'ozon'), partialNote(all, 'ads_rub', 'wb')]).toEqual([PARTIAL, '']);
  });

  it('only the days of the period count, and a known 0 is a number', () => {
    expect(total(view([unknown, known], 'ozon', 1), 'ads_rub')).toBe(150);
    expect(total(view([{ ...known, ads_rub: 0 }, known]), 'ads_rub')).toBe(150);
    // A day the marts do not have (before the history) is no unknown one.
    expect(total(view([{ ...known, ads_rub: null }, known]), 'ads_rub')).toBe(150);
  });

  it('nothing is compared with a period that has one, nor the other way round', () => {
    const v = view([known, unknown, known, known]);
    expect(total(v, 'ads_rub', 'ozon', true)).toBeNull();
    expect(total(v, 'drr', 'ozon', true)).toBeNull();
    for (const days of [[known, unknown, known, known], [known, known, unknown, known]]) {
      for (const m of ['ozon', ''] as const) for (const k of ['ads_rub', 'drr'] as const) expect(change(view(days, m), k), `${m} ${k}`).toBe('');
    }
    expect(change(view([known, known, known, known]), 'ads_rub')).toMatch(/^ · 0\s%$/);
  });
});
