// Telegram Mini App: the pinned script URL; the app is initialised only inside Telegram.
import { describe, expect, it } from 'vitest';

import { initMiniApp, miniAppTheme, TELEGRAM_SCRIPT_SRC, telegramWebApp } from '../src/lib/telegram.ts';

describe('Telegram script', () => {
  it('the loaded URL is the allowed file with a pinned version', () => {
    expect(TELEGRAM_SCRIPT_SRC).toMatch(/^https:\/\/telegram\.org\/js\/telegram-web-app\.js\?\d+$/);
  });
});

function app(platform: string, version: number, initData = '') {
  const calls: string[] = [];
  const webApp = {
    platform,
    initData,
    isVersionAtLeast: (v: string) => {
      const [major = 0, minor = 0] = v.split('.').map(Number);
      return version >= major + minor / 100;
    },
    ready: () => calls.push('ready'),
    expand: () => calls.push('expand'),
    setHeaderColor: (c: string) => calls.push(`header:${c}`),
    setBackgroundColor: (c: string) => calls.push(`background:${c}`),
    setBottomBarColor: (c: string) => calls.push(`bottom:${c}`),
  };
  return { window: { Telegram: { WebApp: webApp } }, calls };
}

describe('Mini App', () => {
  it.each([
    ['no window', undefined],
    ['no script', {}],
    ['garbage', { Telegram: { WebApp: 'x' } }],
    ['no methods', { Telegram: { WebApp: { platform: 'ios' } } }],
    ['a normal browser with the script', app('unknown', 6).window],
  ])('is not detected: %s', (_name, win) => {
    expect(telegramWebApp(win)).toBeNull();
  });

  it('is detected by the platform or by initData', () => {
    expect(telegramWebApp(app('android', 8).window)).not.toBeNull();
    expect(telegramWebApp(app('unknown', 8, 'query_id=x').window)).not.toBeNull();
  });

  it('calls ready and expand and paints the Telegram chrome in the app colours', () => {
    const a = app('ios', 8);
    const found = telegramWebApp(a.window);
    if (!found) throw new Error('not detected');
    initMiniApp(found);
    expect(a.calls).toEqual(['ready', 'expand', 'background:#f6f6f6', 'header:#fafafa', 'bottom:#f6f6f6']);
  });

  it('the light background of brand.json, read from the page, colours the background and the bottom bar', () => {
    const a = app('ios', 8);
    const found = telegramWebApp(a.window);
    if (!found) throw new Error('not detected');
    initMiniApp(found, false, '#eef4ff');
    expect(a.calls).toEqual(['ready', 'expand', 'background:#eef4ff', 'header:#fafafa', 'bottom:#eef4ff']);
  });

  it('dark theme paints the chrome dark; colorScheme decides only the first start', () => {
    const a = app('ios', 8);
    const found = telegramWebApp(a.window);
    if (!found) throw new Error('not detected');
    initMiniApp(found, true);
    expect(a.calls).toEqual(['ready', 'expand', 'background:#111112', 'header:#171718', 'bottom:#111112']);
    expect(miniAppTheme({ ...found, colorScheme: 'dark' }, null)).toBe('dark');
    expect(miniAppTheme({ ...found, colorScheme: 'dark' }, 'light')).toBeNull();
    expect(miniAppTheme({ ...found, colorScheme: 42 }, null)).toBeNull();
  });

  it.each([
    [6, ['ready', 'expand']],
    [6.01, ['ready', 'expand', 'background:#f6f6f6']],
    [7, ['ready', 'expand', 'background:#f6f6f6', 'header:#fafafa']],
  ])('client %s gets only what it supports', (version, expected) => {
    const a = app('android', version);
    const found = telegramWebApp(a.window);
    if (!found) throw new Error('not detected');
    initMiniApp(found);
    expect(a.calls).toEqual(expected);
  });
});

describe('initDataOf', () => {
  it('only Telegram.WebApp.initData counts, never the URL fragment (login CSRF)', async () => {
    const { initDataOf } = await import('../src/lib/telegram.ts');
    expect(initDataOf({ Telegram: { WebApp: { initData: 'a=1&hash=x' } }, location: { hash: '' } })).toBe('a=1&hash=x');
    const fragment = `#tgWebAppData=${encodeURIComponent('auth_date=1&hash=y')}&tgWebAppVersion=8.0`;
    expect(initDataOf({ location: { hash: fragment } })).toBeNull();
    expect(initDataOf({ Telegram: { WebApp: { initData: '' } }, location: { hash: '#x=1' } })).toBeNull();
    expect(initDataOf(null)).toBeNull();
  });
});
