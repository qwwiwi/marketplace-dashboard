import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.ts';

const TOKEN = '123456:TEST-token_0123456789abcdefghij';
const WEB = 'https://mpdash.example.com';
const dir = mkdtempSync(join(tmpdir(), 'mpdash-bot-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = join(dir, 'telegram-bot.token');
writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });

describe('config', () => {
  it('reads the token from the secret file; defaults for the rest', () => {
    const c = loadConfig({ MPDASH_BOT_TOKEN_FILE: file, MPDASH_WEB_URL: WEB });
    expect(c.token).toBe(TOKEN);
    expect(c.webUrl).toBe(WEB);
    expect([...c.allowed]).toEqual([]);
    expect([...c.admins]).toEqual([]);
    expect(c.heartbeatFile).toBe('/tmp/bot-heartbeat');
  });

  it('takes MPDASH_BOT_TOKEN for a local run, ids as comma lists, a custom web URL', () => {
    const c = loadConfig({
      MPDASH_BOT_TOKEN: TOKEN,
      MPDASH_WEB_URL: 'https://cabinet.example',
      MPDASH_BOT_ALLOWED_TG_IDS: ' 100000001, 42 ,',
      MPDASH_BOT_ADMIN_TG_IDS: '100000001',
    });
    expect(c.token).toBe(TOKEN);
    expect(c.webUrl).toBe('https://cabinet.example');
    expect([...c.allowed]).toEqual([100000001, 42]);
    expect([...c.admins]).toEqual([100000001]);
  });

  it.each(['abc', '-100123', '1.5', '0', '12 34', '99999999999999999999'])('refuses the id %s, naming the variable', (bad) => {
    expect(() => loadConfig({ MPDASH_BOT_TOKEN: TOKEN, MPDASH_WEB_URL: WEB, MPDASH_BOT_ALLOWED_TG_IDS: `1,${bad}` })).toThrow(/MPDASH_BOT_ALLOWED_TG_IDS/);
    expect(() => loadConfig({ MPDASH_BOT_TOKEN: TOKEN, MPDASH_WEB_URL: WEB, MPDASH_BOT_ADMIN_TG_IDS: bad })).toThrow(/MPDASH_BOT_ADMIN_TG_IDS/);
  });

  it.each(['http://cabinet.example', 'not a url', undefined])('refuses the web URL %s', (url) => {
    expect(() => loadConfig({ MPDASH_BOT_TOKEN: TOKEN, MPDASH_WEB_URL: url })).toThrow(/MPDASH_WEB_URL/);
  });

  it('refuses a malformed token without printing it, and a missing file', () => {
    let text = '';
    try {
      loadConfig({ MPDASH_BOT_TOKEN: 'SECRET-but-wrong', MPDASH_WEB_URL: WEB });
    } catch (e) {
      text = String(e);
    }
    expect(text).toMatch(/token/);
    expect(text).not.toContain('SECRET-but-wrong');
    expect(() => loadConfig({ MPDASH_BOT_TOKEN_FILE: join(dir, 'absent'), MPDASH_WEB_URL: WEB })).toThrow(/token file/);
  });
});
