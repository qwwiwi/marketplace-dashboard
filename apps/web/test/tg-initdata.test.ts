// Telegram Mini App initData (core.telegram.org/bots/webapps, «Validating data received via
// the Mini App»): vectors are generated here with an independent signer that follows the
// documented algorithm word for word, and the one-time login link of the bot.
import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { LINK_TTL_SEC, loginTokenDigest, mintLoginToken, verifyLoginToken } from '@mpdash/queries/login-link';

import { validateInitData } from '../src/lib/tg-initdata.ts';
import { respell } from './helpers.ts';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
const OTHER_TOKEN = '987654321:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
const NOW = 1_795_880_000;
const USER = JSON.stringify({ id: 100000001, first_name: 'Тест', username: 'test_user', language_code: 'ru' });

/** Signs fields like Telegram: data-check-string of sorted key=value lines, HMAC with HMAC("WebAppData", token). */
function sign(fields: [string, string][], token = TOKEN): string {
  const dcs = [...fields]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  return createHmac('sha256', secret).update(dcs).digest('hex');
}

function initData(fields: [string, string][], hash = sign(fields)): string {
  const p = new URLSearchParams(fields);
  p.append('hash', hash);
  return p.toString();
}

const base = (authDate = NOW - 60): [string, string][] => [
  ['query_id', 'AAHdF6IQAAAAAN0XohDhrOrc'],
  ['user', USER],
  ['auth_date', String(authDate)],
  ['signature', 'abc-_def'],
];

describe('validateInitData', () => {
  it('accepts data signed with the bot token', () => {
    expect(validateInitData(initData(base()), TOKEN, NOW, 3600)).toMatchObject({ ok: true, telegramId: 100000001, authDate: NOW - 60 });
  });

  it('rejects a wrong hash', () => {
    const bad = initData(base(), sign(base(), OTHER_TOKEN));
    expect(validateInitData(bad, TOKEN, NOW, 3600)).toEqual({ ok: false, reason: 'signature' });
  });

  it('rejects data older than the window', () => {
    expect(validateInitData(initData(base(NOW - 3601)), TOKEN, NOW, 3600)).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects auth_date in the future', () => {
    expect(validateInitData(initData(base(NOW + 600)), TOKEN, NOW, 3600)).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects a tampered field (another user id under the original hash)', () => {
    const hash = sign(base());
    const forged = base().map(([k, v]): [string, string] => [k, k === 'user' ? v.replace('100000001', '100000003') : v]);
    expect(validateInitData(initData(forged, hash), TOKEN, NOW, 3600)).toEqual({ ok: false, reason: 'signature' });
  });

  it('rejects missing hash', () => {
    expect(validateInitData(new URLSearchParams(base()).toString(), TOKEN, NOW, 3600)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('rejects a duplicate field even when one copy is signed', () => {
    const raw = `${initData(base())}&user=${encodeURIComponent(USER)}`;
    expect(validateInitData(raw, TOKEN, NOW, 3600)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('rejects signed data without user or auth_date', () => {
    const noUser = base().filter(([k]) => k !== 'user');
    expect(validateInitData(initData(noUser), TOKEN, NOW, 3600)).toEqual({ ok: false, reason: 'malformed' });
    const noDate = base().filter(([k]) => k !== 'auth_date');
    expect(validateInitData(initData(noDate), TOKEN, NOW, 3600)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('rejects garbage and oversized input', () => {
    expect(validateInitData('', TOKEN, NOW, 3600).ok).toBe(false);
    expect(validateInitData('hash=zz', TOKEN, NOW, 3600).ok).toBe(false);
    expect(validateInitData(`a=${'x'.repeat(10_000)}`, TOKEN, NOW, 3600).ok).toBe(false);
  });
});

describe('one-time login link token', () => {
  it('a non-canonical spelling of the same signature is refused', () => {
    const t = mintLoginToken(TOKEN, 100000001, NOW);
    const other = respell(t);
    expect(other).not.toBe(t);
    // Decodes to the same MAC bytes, so a check on bytes alone would accept it.
    expect(Buffer.from(other.split('.').at(-1) ?? '', 'base64url').equals(Buffer.from(t.split('.').at(-1) ?? '', 'base64url'))).toBe(true);
    expect(verifyLoginToken(TOKEN, other, NOW)).toEqual({ ok: false, reason: 'malformed' });
    const ok = verifyLoginToken(TOKEN, t, NOW);
    expect(ok.ok && ok.digest.equals(loginTokenDigest(t))).toBe(true);
  });

  it('round trip: bound to the Telegram id, expires after the TTL', () => {
    const t = mintLoginToken(TOKEN, 100000001, NOW);
    expect(t).toMatch(/^[A-Za-z0-9._-]+$/);
    const ok = verifyLoginToken(TOKEN, t, NOW + 1);
    expect(ok).toMatchObject({ ok: true, telegramId: 100000001, expiresAt: NOW + LINK_TTL_SEC });
    expect(verifyLoginToken(TOKEN, t, NOW + LINK_TTL_SEC)).toEqual({ ok: false, reason: 'expired' });
  });

  it('two tokens differ (128-bit random part) and have different digests', () => {
    const a = mintLoginToken(TOKEN, 1, NOW);
    const b = mintLoginToken(TOKEN, 1, NOW);
    expect(a).not.toBe(b);
    expect(loginTokenDigest(a).equals(loginTokenDigest(b))).toBe(false);
  });

  it('rejects a wrong key, a changed id and garbage', () => {
    const t = mintLoginToken(TOKEN, 100000001, NOW);
    expect(verifyLoginToken(OTHER_TOKEN, t, NOW)).toEqual({ ok: false, reason: 'signature' });
    expect(verifyLoginToken(TOKEN, t.replace('100000001', '100000003'), NOW)).toEqual({ ok: false, reason: 'signature' });
    expect(verifyLoginToken(TOKEN, 'v1.1.2.3.4', NOW)).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyLoginToken(TOKEN, '', NOW)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('a link MAC is not an initData hash: keys are separated', () => {
    // The same bot token signs both; a value from one scheme must never verify in the other.
    const t = mintLoginToken(TOKEN, 100000001, NOW);
    const mac = t.split('.').at(-1) ?? '';
    const hex = Buffer.from(mac, 'base64url').toString('hex');
    const fields = base();
    expect(validateInitData(initData(fields, hex), TOKEN, NOW, 3600).ok).toBe(false);
  });
});
