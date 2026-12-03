// The display rules of the cabinet, as pure functions.
import { describe, expect, it } from 'vitest';

import { compact, emptySeries, labelledDays, leftPad } from '../src/components/charts.tsx';
import { historyNotes } from '../src/lib/data-start.ts';
import { fin, int, pct, rub, signedPct } from '../src/lib/format.ts';
import { fmt, LAYOUTS } from '../src/lib/summary-v3.ts';
import { jobName, sourceName } from '../src/lib/sync-labels.ts';
import { type AdValues, adSeries, adTip, campaignDays, campaignHref, campaignStatus, campaignTitle, campaignType, historyStartNote, NOT_COLLECTED } from '../src/lib/ads-dashboard.ts';
import type { AdsOverviewData } from '@mpdash/queries';

const values = (over: Partial<AdValues> = {}): AdValues => ({
  spend: 100, spend_campaigns: 100, views: 1000, clicks: 20, add_to_cart: 5, add_to_cart_partial: false, orders: 1,
  ctr: 0.02, cpc: 5, cpm: 100, cr: 0.05, cart_rate: 0.25, cost_per_cart: 20, cost_per_order: 100,
  orders_sum: null, orders_qty: null, orders_unpriced_qty: 0, orders_unpriced_share: null, drr: null,
  ad_orders_sum: 500, ad_orders_unpriced_qty: 0, ad_orders_unpriced_share: 0, ad_drr: 0.2, charged: null, ...over,
});

describe('ads: days without statistics, names of campaigns', () => {
  it('a campaign day before its statistics is a gap with a note, not 0 ₽', () => {
    const stats = {
      spend: 0, views: null, clicks: null, add_to_cart: null, orders: null, orders_amount: null, orders_sum: null,
      orders_unpriced_qty: null, orders_unpriced_share: null, ctr: null, cpc: null, drr: null, cpm: null, cr: null,
      cart_rate: null, cost_per_cart: null, cost_per_order: null,
    };
    const days = campaignDays({
      campaign: { marketplace: 'ozon', account_id: 2, campaign_id: 'c2', name: null, type: null, status: null, payment_model: null },
      stats,
      previous: null,
      daily: [
        { ...stats, day: '2026-11-19', collected: false, spend: null },
        { ...stats, day: '2026-11-20', collected: true, spend: 150 },
      ],
      history_from: '2026-11-20',
      current_partial: true,
      previous_partial: false,
      change: null,
      products: [],
    });
    expect(adSeries('spend', days, { wb: '', ozon: '', muted: '', ink: '', line: '' }).series[0]).toMatchObject({ data: [null, 150] });
    expect(adTip('spend', days[0] ?? { day: '', total: values() })).toContain(NOT_COLLECTED);
    expect(adTip('spend', days[1] ?? { day: '', total: values() })).not.toContain(NOT_COLLECTED);
  });

  it('a campaign link keeps the cabinet and the period', () => {
    expect(campaignHref({ marketplace: 'wb', campaign_id: 'c 1', account_id: 3 }, '?period=week')).toBe('/ads/wb/c%201?period=week&account_id=3');
    expect(campaignHref({ marketplace: 'ozon', campaign_id: '77', account_id: 2 }, '')).toBe('/ads/ozon/77?account_id=2');
  });

  it('types and statuses in Russian, an unknown code stays visible', () => {
    expect(campaignType('wb', '9')).toBe('Аукцион');
    expect(campaignType('ozon', 'SKU')).toBe('Оплата за клик');
    expect(campaignType('ozon', 'NEW_KIND')).toBe('тип NEW_KIND');
    expect(campaignType('wb', null)).toBe('тип не указан');
    expect(campaignStatus('active')).toBe('Идёт');
    expect(campaignStatus('weird')).toBe('Другое');
  });

  it('a period before the ad statistics is marked «история с»', () => {
    const block = (from: string | null, partial: boolean) => ({ metrics: values(), previous: null, change: null, history_from: from, current_partial: partial, previous_partial: partial });
    const d = { total: block('2026-10-25', true), wb: block('2026-08-31', false), ozon: block('2026-10-25', true) } as unknown as AdsOverviewData;
    expect(historyStartNote(d)).toBe('История рекламы: Ozon – с 25.10. Раньше статистики нет, суммы за период неполные.');
    expect(historyStartNote({ ...d, ozon: block(null, true) } as unknown as AdsOverviewData)).toBe('');
  });

  it('a campaign without a name is «Кампания №id»', () => {
    expect(campaignTitle('', '10000001')).toBe('Кампания №10000001');
    expect(campaignTitle('  ', '1')).toBe('Кампания №1');
    expect(campaignTitle(null, '1')).toBe('Кампания №1');
    expect(campaignTitle('Поиск', '1')).toBe('Поиск');
  });
});

describe('display rules', () => {
  it('no «-0 ₽», one minus sign everywhere', () => {
    expect(rub(-0.4)).toBe('0 ₽');
    expect(rub(-123_456)).toBe('−123 456 ₽');
    expect(rub(-123_456)).not.toContain('-');
    expect(pct(-0.0004)).toBe('0,0 %');
    expect(signedPct(-0.0004)).toBe('0,0 %');
    expect(signedPct(-0.05)).toBe('−5,0 %');
    expect(int(-3)).toBe('−3');
    expect(fmt(-0.004, 2)).toBe('0');
    expect(fmt(-1234.5, 1)).toBe('−1 234,5');
  });

  it('a missing finance field is «нет данных», never 0 ₽', () => {
    expect(fin(null)).toBe('нет данных');
    expect(fin(0)).toBe('0 ₽');
  });

  it('a period before the history says where it starts; a previous one gives no change', () => {
    const h = { orders: { wb: '2026-08-10', ozon: '2026-09-05' }, ads: { wb: '2026-08-10', ozon: '2026-10-25' } };
    expect(historyNotes(h, ['wb', 'ozon'], '2026-08-31', '2026-06-02')).toEqual([
      'История данных: Ozon – с 05.09. Раньше данных нет, суммы за период неполные.',
      'Без сравнения: прошлый период начинается раньше данных (WB – история с 10.08, Ozon – история с 05.09).',
    ]);
    // 30 days: orders are compared, the Ozon ads not.
    expect(historyNotes(h, ['ozon'], '2026-10-30', '2026-09-30')).toEqual(['Реклама и ДРР без сравнения: статистика рекламы собрана позже (Ozon – с 25.10).']);
    expect(historyNotes(h, ['wb'], '2026-10-30', '2026-09-30')).toEqual([]);
    expect(historyNotes({ ...h, orders: { wb: null, ozon: null } }, ['wb'], '2026-10-30', null)).toEqual([]);
  });

  it('the axis field fits «400 тыс», two dates never print over each other', () => {
    expect(compact(400_000, 'rub')).toBe('400 тыс');
    // 7 characters × 13 units at 21 units a character on a phone: 107, not the old 76.
    expect(leftPad(['0', '100 тыс', '400 тыс'])).toBeGreaterThanOrEqual(7 * 13);
    const thirty = [...labelledDays(30)];
    expect(thirty).toEqual([0, 7, 14, 21, 29]);
    expect(labelledDays(8).size).toBe(8);
    expect([...labelledDays(16)].includes(14)).toBe(false);
  });

  it('an empty chart is a text, small axes keep their fractions', () => {
    expect(emptySeries([0, null, 0])).toBe(true);
    expect(emptySeries([0, 1])).toBe(false);
    expect([0, 0.25, 0.5, 0.75, 1].map((v) => compact(v, 'num'))).toEqual(['0', '0,25', '0,5', '0,75', '1']);
  });

  it('«Состояние» names sources and jobs in Russian', () => {
    expect(sourceName('mart')).toBe('Витрины');
    expect(jobName('wb.finance')).toBe('Финансовый отчёт');
    expect(jobName('ozon_perf.ads')).toBe('Статистика рекламы');
    expect(jobName('new.job')).toBe('new.job');
  });

  it('C: the layouts are «Плитки», «Сетка», «WB vs Ozon»', () => {
    expect(LAYOUTS.map(([, n]) => n)).toEqual(['Плитки', 'Сетка', 'WB vs Ozon']);
  });
});
