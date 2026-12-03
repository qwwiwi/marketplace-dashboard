import assert from 'node:assert/strict';

import { it } from 'vitest';

import * as display from '../src/lib/format.ts';
import * as summary from '../src/lib/summary-v3.ts';

it('distinguishes a missing Ozon report from reported history', () => {
  assert.equal(summary.missingAdReport(true, null), true);
  assert.equal(summary.missingAdReport(false, null), false);
  assert.equal(summary.missingAdReport(true, '2026-01-01'), false);
});

it('keeps a missing daily bar and tooltip distinct from zero', () => {
  const row = { orders: 1, orders_rub: 100, buyouts_rub: 50, ads_rub: 0 };
  const view: summary.View = { period: 2, market: '', data: {
    days: ['2026-01-01', '2026-01-02'], wb: [row, row], ozon: [{ ...row, ads_rub: null }, row],
  } };
  assert.equal(summary.daySum(view, 0, 'ads_rub'), null);
  assert.equal(summary.daySum(view, 1, 'ads_rub'), 0);
  assert.match(summary.dailyTip(view, 2, 0), /<b>—<\/b>/);
});

it('shows only a distinct cabinet name beside the marketplace', () => {
  assert.equal(display.cabinetName('ozon', 'Ozon'), '');
  assert.equal(display.cabinetName('ozon', 'Магазин'), 'Магазин');
});

it('formats whole stock days and caps a long estimate', () => {
  assert.deepEqual([null, 0, 2.5, 365, 365.1, 692.6].map(display.stockDays), ['–', '0', '3', '365', 'больше года', 'больше года']);
});

it('shows two decimal places for millions in a tile', () => {
  assert.equal(summary.amount(6_016_604, '₽'), '6,02 млн ₽');
  assert.equal(summary.amount(6_000_000, '₽'), '6,00 млн ₽');
});
