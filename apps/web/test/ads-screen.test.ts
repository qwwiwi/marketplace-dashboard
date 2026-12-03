// The ads dashboard, articles that can be copied and the
// link to the product page, no captions and «МСК» on sync times.
import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { articlesOf } from '../src/lib/articles.ts';
import { adPlots, adSeries, adTip, delta, flag, type AdDay, type AdValues } from '../src/lib/ads-dashboard.ts';
import { mskDateTimeMsk } from '../src/lib/format.ts';
import { copyText, openOutside } from '../src/lib/market-link.ts';

const values = (over: Partial<AdValues> = {}): AdValues => ({
  spend: 1820, spend_campaigns: 1750, views: 21_700, clicks: 434, add_to_cart: 35, add_to_cart_partial: true, orders: 21,
  ctr: 0.02, cpc: 4.03, cpm: 80.65, cr: 0.0484, cart_rate: 0.2273, cost_per_cart: 22, cost_per_order: 83.33,
  orders_sum: 19_600, orders_qty: 100, orders_unpriced_qty: 0, orders_unpriced_share: 0, drr: 0.0929,
  ad_orders_sum: 9000, ad_orders_unpriced_qty: 0, ad_orders_unpriced_share: 0, ad_drr: 0.1944, charged: null, ...over,
});
const day: AdDay = { day: '2026-11-20', wb: 110, ozon: 150, total: values() };
const colors = { wb: '#a', ozon: '#b', muted: '#c', ink: '#d', line: '#e' };

describe('ads dashboard', () => {
  it('daily plots: spend stacked by marketplace, ДРР line, views and clicks, CTR and CPC', () => {
    expect(adPlots(false).map((p) => p.id)).toEqual(['spend', 'drr', 'traffic', 'clicks', 'orders']);
    const spend = adSeries('spend', [day], colors);
    expect(spend.series).toMatchObject([{ name: 'WB', stack: 'spend', data: [110] }, { name: 'Ozon', stack: 'spend', data: [150] }]);
    expect(adSeries('drr', [day], colors).series[0]).toMatchObject({ type: 'line', data: [9.29] });
    // A campaign draws its own ДРР.
    expect(adSeries('drr', [day], colors, true).series[0]).toMatchObject({ data: [19.44] });
    expect(adSeries('clicks', [day], colors).series).toMatchObject([{ name: 'CTR', data: [2] }, { name: 'CPC', data: [4.03] }]);
    expect(adTip('clicks', day)).toContain('CPM');
    expect(adTip('orders', day)).toContain('только WB');
    // A day without a base has no point, not 0.
    expect(adSeries('drr', [{ ...day, total: values({ drr: null }) }], colors).series[0]).toMatchObject({ data: [null] });
  });

  it('flags a missing base and says nothing about a full one', () => {
    expect(flag('drr', values())).toBe('');
    expect(flag('drr', values({ orders_unpriced_qty: 1 }))).toBe('без цены 1 заказ (1%)');
    expect(flag('drr', values({ orders_unpriced_qty: 2 }))).toBe('неполные данные');
    expect(flag('add_to_cart', values({ add_to_cart: null }))).toBe('нет данных');
  });

  it('change: relative for sums, percentage points for ratios, the colour by meaning', () => {
    expect(delta({ abs: 700, pct: 0.1 }, { better: 'up' })).toEqual({ text: '+10,0\u00a0%', tone: 'up' });
    expect(delta({ abs: 0.01, pct: 0.5 }, { points: true, better: 'down' })).toMatchObject({ tone: 'down' });
    expect(delta({ abs: 5, pct: 0.1 }, { better: null })).toMatchObject({ tone: null });
    expect(delta({ abs: null, pct: null }, { better: 'up' })).toBeNull();
  });
});

describe('articles and the product page', () => {
  it('copies the seller article, the Ozon SKU and the marketplace id', () => {
    expect(articlesOf({ marketplace: 'ozon', external_id: '77', offer_id: 'MUG-1', ozon_sku: '1700000001' })).toEqual([
      { label: 'артикул', value: 'MUG-1' }, { label: 'SKU', value: '1700000001' }, { label: 'ID', value: '77' },
    ]);
  });

  it('opens the page with Telegram.WebApp.openLink inside Telegram only', () => {
    const openLink = vi.fn();
    const app = { platform: 'ios', initData: 'x', isVersionAtLeast: () => true, ready: () => {}, expand: () => {}, openLink };
    expect(openOutside({ Telegram: { WebApp: app } }, 'https://www.ozon.ru/product/1/')).toBe(true);
    expect(openLink).toHaveBeenCalledWith('https://www.ozon.ru/product/1/');
    expect(openOutside({}, 'https://www.ozon.ru/product/1/')).toBe(false);
    expect(openOutside({ Telegram: { WebApp: app } }, 'javascript:alert(1)')).toBe(false);
  });

  it('copies through the Clipboard API, else the old way; reports a failure', async () => {
    const write = vi.fn(async () => {});
    expect(await copyText({ write, fallback: () => false }, 'A')).toBe(true);
    expect(await copyText({ write: async () => { throw new Error('denied'); }, fallback: () => true }, 'A')).toBe(true);
    expect(await copyText({ write: null, fallback: () => false }, 'A')).toBe(false);
  });
});

describe('captions and sync times', () => {
  const read = (f: string): string => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

  it('every update time names МСК', () => {
    expect(mskDateTimeMsk('2026-11-28T22:03:00Z')).toBe('29.11, 01:03\u00a0МСК');
    expect(read('app/(app)/page.tsx')).toContain('`Обновлено ${mskDateTimeMsk(last)}`');
    for (const f of ['app/(app)/status/page.tsx', 'app/(app)/keys/page.tsx', 'app/(app)/settings/page.tsx', 'components/freshness.tsx']) {
      expect(read(f), f).toContain('mskDateTimeMsk(');
      expect(read(f), f).not.toMatch(/mskDateTime\(/);
    }
  });

  it('no date subtitle or chart caption is left', () => {
    const summary = read('app/(app)/summary-v3.tsx');
    expect(summary).not.toMatch(/Данные за|className="sub"|CAPTIONS|comparisonCaption/);
    for (const f of ['app/(app)/ads/page.tsx', 'app/(app)/products/page.tsx']) expect(read(f), f).not.toMatch(/PeriodCaption|className="sub"/);
  });
});
