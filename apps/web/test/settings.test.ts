// «Настройки»: the screen shows only what the app already has – the
// profile from app.allowed_user, the cabinets with their last sync from ops, the theme choice –
// and Telegram's BackButton leads up from it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { upOf } from '../src/lib/list-return.ts';
import { settingsData } from '../src/lib/settings.ts';
import { isDark, storeTheme, THEME_KEY } from '../src/lib/theme.ts';
import { closeDb, NOW, OWNER, seed, type TestDb, testDb } from './helpers.ts';
import { SELLER } from './helpers.ts';

let db: TestDb;

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  await db.admin`update app.allowed_user set telegram_id = 1001 where email = ${OWNER}`;
});
afterAll(async () => {
  if (db) await closeDb(db);
});

describe('settings: data of the screen, read as mpdash_app', () => {
  it('profile of the viewer: role and whether Telegram is bound, never the id itself', async () => {
    if (db.skip) return;
    const owner = await settingsData(db.app, OWNER.toUpperCase(), { now: NOW });
    expect(owner.profile).toEqual({ role: 'owner', telegram: true });
    const seller = await settingsData(db.app, SELLER, { now: NOW });
    expect(seller.profile).toEqual({ role: 'seller', telegram: false });
    expect(JSON.stringify(owner)).not.toContain('1001"');
    expect((await settingsData(db.app, 'nobody@test.invalid', { now: NOW })).profile).toBeNull();
  });

  it('connected cabinets with the last successful sync of their sources', async () => {
    if (db.skip) return;
    const { cabinets } = await settingsData(db.app, OWNER, { now: NOW });
    expect(cabinets).toEqual([
      // helpers.seed: wb.orders 08:01Z today, wb.finance succeeded the night before and failed today.
      { id: 1, marketplace: 'wb', name: 'Wildberries', syncs: [{ source: 'wb', last_success_at: '2026-11-27T08:01:00.000Z', stale: false }] },
      // No Ozon job has run: the cabinet is listed, without a time.
      { id: 2, marketplace: 'ozon', name: 'Ozon', syncs: [] },
    ]);
  });
});

describe('settings: BackButton and theme', () => {
  it('Telegram BackButton leads up: status and keys to «Настройки», «Настройки» to the summary', () => {
    expect(['/settings', '/status', '/keys', '/products/12', '/ads/wb/c1'].map(upOf)).toEqual(['/', '/settings', '/settings', '/products', '/ads']);
    expect(['/', '/products', '/ads', '/stocks'].map(upOf)).toEqual([null, null, null, null]);
  });

  it('system theme follows Telegram inside the Mini App, else the browser; a choice wins', () => {
    expect(isDark('system', 'dark', false)).toBe(true);
    expect(isDark('system', 'light', true)).toBe(false);
    expect(isDark('system', undefined, true)).toBe(true);
    expect(isDark('system', undefined, false)).toBe(false);
    expect(isDark('light', 'dark', true)).toBe(false);
    expect(isDark('dark', 'light', false)).toBe(true);
  });

  it('«Системная» forgets the stored choice, the others keep it; no storage is not an error', () => {
    const store = new Map<string, string>();
    const storage = { setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    storeTheme('dark', () => storage);
    expect(store.get(THEME_KEY)).toBe('dark');
    storeTheme('system', () => storage);
    expect(store.has(THEME_KEY)).toBe(false);
    expect(() =>
      storeTheme('light', () => {
        throw new Error('private mode');
      }),
    ).not.toThrow();
  });
});
