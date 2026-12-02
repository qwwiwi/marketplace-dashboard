// Server-side check of Telegram.WebApp.initData, exactly as core.telegram.org/bots/webapps
// «Validating data received via the Mini App» describes it: data-check-string = every field
// but `hash` as key=value, sorted by key, joined by "\n"; secret_key = HMAC_SHA256(bot_token,
// key "WebAppData"); valid when hex(HMAC_SHA256(data-check-string, secret_key)) == hash.
// The hash is compared in constant time, repeated fields are refused before anything else,
// auth_date must lie inside the window. Pure: no I/O, the bot token is passed in.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

/** initData of a real Mini App is well under 1 KiB; anything far larger is not Telegram's. */
const MAX_LENGTH = 4096;
/** Clock skew allowed for an auth_date slightly ahead of the server's clock. */
const FUTURE_SKEW_SEC = 60;

const TgUser = z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });

export type InitDataCheck =
  | { ok: true; telegramId: number; authDate: number; digest: Buffer }
  | { ok: false; reason: 'malformed' | 'signature' | 'expired' };

export function validateInitData(raw: string, botToken: string, nowSec: number, maxAgeSec: number): InitDataCheck {
  if (raw.length === 0 || raw.length > MAX_LENGTH) return { ok: false, reason: 'malformed' };
  const fields = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(raw)) {
    // A repeated key would make "which copy was signed" ambiguous: refuse it.
    if (fields.has(key)) return { ok: false, reason: 'malformed' };
    fields.set(key, value);
  }
  const hash = fields.get('hash');
  if (hash === undefined || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: 'malformed' };
  fields.delete('hash');

  // Code-unit order (not locale order): the same order Telegram uses for ASCII keys.
  const dataCheckString = [...fields.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const want = createHmac('sha256', secretKey).update(dataCheckString).digest();
  if (!timingSafeEqual(want, Buffer.from(hash, 'hex'))) return { ok: false, reason: 'signature' };

  // Only signed data is parsed from here on.
  const authRaw = fields.get('auth_date') ?? '';
  if (!/^[1-9][0-9]{0,11}$/.test(authRaw)) return { ok: false, reason: 'malformed' };
  const authDate = Number(authRaw);
  if (authDate > nowSec + FUTURE_SKEW_SEC || nowSec - authDate > maxAgeSec) return { ok: false, reason: 'expired' };
  let user: unknown;
  try {
    user = JSON.parse(fields.get('user') ?? '');
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const u = TgUser.safeParse(user);
  if (!u.success) return { ok: false, reason: 'malformed' };
  // Replay key: the signature is unique per initData (app.consume_login_nonce, 0019).
  return { ok: true, telegramId: u.data.id, authDate, digest: createHash('sha256').update(hash, 'utf8').digest() };
}
