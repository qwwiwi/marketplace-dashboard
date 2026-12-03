// The rules behind the phone cabinet: which card photos may
// load, the way back to a list, and the finger on a chart. The screens themselves are checked in
// a browser (e2e/mobile-ui.ts); long lists in chunks.test.ts, Telegram's «back» in
// history-marks.test.ts.
import { describe, expect, it } from 'vitest';

import { nearestDay } from '../src/components/chart-scrub.tsx';
import { buildCsp } from '../src/lib/csp.ts';
import { dayAxis } from '../src/lib/echart-scrub.ts';
import { createScrubTick, type HapticsEnv, TICK_GAP_MS } from '../src/lib/haptics.ts';
import { backHref, parentOf, parsePlace } from '../src/lib/list-return.ts';
import { photoUrl } from '../src/lib/photo-hosts.ts';
import { EDGE, placePopover } from '../src/lib/popover.ts';
import { gestureOf } from '../src/lib/scrub.ts';
import { backButtonOf } from '../src/lib/telegram.ts';

describe('card photos', () => {
  it('loads only https URLs of a host under a marketplace CDN', () => {
    expect(photoUrl('https://basket-01.wbbasket.ru/vol1/1.webp')).toBe('https://basket-01.wbbasket.ru/vol1/1.webp');
    expect(photoUrl('https://ir.ozone.ru/s3/1.jpg')).toBe('https://ir.ozone.ru/s3/1.jpg');
    for (const bad of [
      'http://ir.ozone.ru/1.jpg',
      'https://ozone.ru.evil.example/1.jpg',
      'https://evilozone.ru/1.jpg',
      'https://user@ir.ozone.ru/1.jpg',
      'https://ir.ozone.ru:8443/1.jpg',
      'data:image/png;base64,AAAA',
      'not a url',
      '',
      null,
    ]) {
      expect(photoUrl(bad), String(bad)).toBeNull();
    }
  });

  it('the CSP allows the same CDNs on every response: subdomains only, no global wildcard', () => {
    for (const upgradeInsecure of [true, false]) {
      const csp = buildCsp('n', { dev: false, upgradeInsecure });
      expect(csp.split('; ').find((d) => d.startsWith('img-src '))).toBe("img-src 'self' data: https://*.wbbasket.ru https://*.ozone.ru");
    }
  });
});

describe('the way back to a list', () => {
  const place = { href: '/products?q=a&show=200', top: 900, left: 0 };

  it('knows the screens under a list', () => {
    expect([parentOf('/products/12'), parentOf('/ads/wb/c1'), parentOf('/products'), parentOf('/ads'), parentOf('/')]).toEqual(['/products', '/ads', null, null, null]);
  });

  it('goes to the list as it was left, only for the list of that card', () => {
    expect(backHref('/products/12', place, '/products')).toBe(place.href);
    expect(backHref('/ads/wb/c1', place, '/ads')).toBe('/ads');
    expect(backHref('/products/12', null, '/products?period=month')).toBe('/products?period=month');
  });

  it('follows nothing from storage but a list of this cabinet', () => {
    expect(parsePlace(JSON.stringify(place))).toEqual(place);
    for (const href of ['https://evil.example/products', '//evil.example', '/keys', 'javascript:alert(1)', '/products/12']) {
      expect(parsePlace(JSON.stringify({ ...place, href })), href).toBeNull();
    }
    expect(parsePlace('{')).toBeNull();
    expect(parsePlace(null)).toBeNull();
  });

  it('uses Telegram BackButton only inside Telegram on Bot API 6.1+', () => {
    const f = () => {};
    const BackButton = { show: f, hide: f, onClick: f, offClick: f };
    const win = (platform: string, version: boolean) => ({ Telegram: { WebApp: { platform, BackButton, isVersionAtLeast: () => version, ready: f, expand: f } } });
    expect(backButtonOf(win('ios', true))).toBe(BackButton);
    expect(backButtonOf(win('ios', false))).toBeNull();
    expect(backButtonOf(win('unknown', true))).toBeNull();
    expect(backButtonOf({})).toBeNull();
  });
});

describe('the window of a «?»', () => {
  const view = { width: 390, bottom: 760 };
  const size = { width: 280, height: 150 };
  const at = (left: number, top: number) => placePopover({ left, top, width: 15, height: 15 }, size, view);

  it('opens to the right and below where there is room', () => {
    expect(at(40, 100)).toEqual({ left: 32, top: 121, maxHeight: 627 });
  });

  it('turns left near the right edge and up near the bottom', () => {
    expect(at(340, 700)).toMatchObject({ left: 340 + 15 + 8 - 280, top: 700 - 6 - 150 });
  });

  it('takes the roomier side when it fits on neither', () => {
    expect(at(143, 100).left).toBe(390 - 280 - 12);
    expect(at(230, 100).left).toBe(12);
  });

  it('never comes closer than 12px to an edge, and scrolls a text that does not fit', () => {
    for (const [left, top] of [[0, 0], [375, 0], [0, 745], [375, 745], [190, 380]] as const) {
      const p = at(left, top);
      expect(p.left).toBeGreaterThanOrEqual(EDGE);
      expect(p.left + size.width).toBeLessThanOrEqual(view.width - EDGE);
      expect(p.top).toBeGreaterThanOrEqual(EDGE);
      expect(p.top + Math.min(size.height, p.maxHeight)).toBeLessThanOrEqual(view.bottom - EDGE);
    }
    const tall = placePopover({ left: 100, top: 300, width: 15, height: 15 }, { width: 280, height: 900 }, view);
    expect(tall).toMatchObject({ top: 321, maxHeight: 427 });
  });
});

describe('a finger on a chart', () => {
  it('a sideways drag is the chart, a vertical one the page', () => {
    expect([gestureOf(3, 2), gestureOf(12, 5), gestureOf(-12, 5), gestureOf(4, -20), gestureOf(10, 10)]).toEqual(['pending', 'scrub', 'scrub', 'scroll', 'scroll']);
  });

  it('keeps to the days in view and skips charts without days', () => {
    const days = { xAxis: [{ data: ['1', '2', '3', '4'] }] };
    expect(dayAxis(days)).toEqual({ from: 0, to: 3 });
    expect(dayAxis({ ...days, dataZoom: [{ startValue: 1, endValue: 2 }] })).toEqual({ from: 1, to: 2 });
    expect(dayAxis({ series: [{ type: 'pie' }] })).toBeNull();
    expect(nearestDay([{ x: 10, text: 'a' }, { x: 20, text: 'b' }], 16)).toBe(1);
    expect(nearestDay([], 5)).toBeNull();
  });

  const env = (over: Partial<HapticsEnv>): HapticsEnv => ({
    window: () => ({}),
    userAgent: () => 'Mozilla/5.0',
    vibrate: () => null,
    reducedMotion: () => false,
    now: () => 0,
    later: () => () => {},
    ...over,
  });

  it('ticks with Telegram selectionChanged, else vibrate(5), else silently', () => {
    const got: unknown[] = [];
    let now = 0;
    const f = () => {};
    const telegram = { Telegram: { WebApp: { platform: 'ios', isVersionAtLeast: () => true, ready: f, expand: f, HapticFeedback: { selectionChanged: () => got.push('tg'), impactOccurred: f, notificationOccurred: f } } } };
    const inTelegram = createScrubTick(env({ window: () => telegram, vibrate: () => (p) => got.push(p), now: () => now }));
    inTelegram();
    inTelegram(); // the same instant: throttled
    now += TICK_GAP_MS;
    inTelegram();
    expect(got).toEqual(['tg', 'tg']);
    got.length = 0;
    createScrubTick(env({ vibrate: () => (p) => got.push(p) }))();
    expect(got).toEqual([5]);
    expect(() => createScrubTick(env({}))()).not.toThrow(); // iOS Safari
    createScrubTick(env({ vibrate: () => (p) => got.push(p), reducedMotion: () => true }))();
    expect(got).toEqual([5]);
  });
});
