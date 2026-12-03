// Orders at the limit price, summary side: no ДРР or total from a partial base anywhere – cards,
// the ДРР line, the day tooltip and the donut agree.
import { describe, expect, it } from 'vitest';

import { change, dailyTip, drrSeries, emptyText, fmt, PARTIAL, partialNote, shares, total, type View } from '../src/lib/summary-v3.ts';

// WB 1 000 ₽ known, a second order without a seller price; spend 100.
const unpriced: View = {
  data: {
    days: ['2026-11-25', '2026-11-26'],
    wb: [
      { orders: 1, orders_rub: 1000, orders_unpriced: 0, buyouts_rub: 0, ads_rub: 100 },
      { orders: 2, orders_rub: 1000, orders_unpriced: 1, buyouts_rub: 0, ads_rub: 100 },
    ],
    ozon: [
      { orders: 0, orders_rub: 0, orders_unpriced: 0, buyouts_rub: 0, ads_rub: 0 },
      { orders: 0, orders_rub: 0, orders_unpriced: 0, buyouts_rub: 0, ads_rub: 0 },
    ],
  },
  period: 1,
  market: '',
};

describe('orders at the limit price with unpriced orders', () => {
  it('the sum is shown with «неполные данные», ДРР is not', () => {
    expect(total(unpriced, 'orders_rub')).toBe(1000);
    expect(partialNote(unpriced, 'orders_rub')).toBe(PARTIAL);
    expect(partialNote(unpriced, 'orders')).toBe('');
    expect(total(unpriced, 'drr')).toBeNull();
    expect(emptyText(unpriced, 'drr')).toBe(PARTIAL);
    expect(change({ ...unpriced, period: 1 }, 'orders_rub')).toBe('');
    // The day before is complete.
    expect(total({ ...unpriced, data: { ...unpriced.data, days: unpriced.data.days.slice(0, 1), wb: unpriced.data.wb.slice(0, 1), ozon: unpriced.data.ozon.slice(0, 1) } }, 'drr')).toBe(10);
  });

  it('ДРР line, tooltip and donut follow the same rule', () => {
    expect(drrSeries(unpriced)).toEqual([null]);
    const ads = dailyTip(unpriced, 2, 1);
    expect(ads).toContain('<span>ДРР</span><b>—</b>');
    expect(ads).toContain(PARTIAL);
    const rev = dailyTip(unpriced, 0, 1);
    expect(rev).toContain(`<span>Всего</span><b>${fmt(1000)} ₽</b>`);
    expect(rev).toContain(PARTIAL);
    expect(shares(unpriced)).toBeNull();
  });
});
