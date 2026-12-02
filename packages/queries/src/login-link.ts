// One-time web login link of the bot (docs/web/README.md, «Вход через Telegram»). The bot has
// no database and no route to it, so it does not store the token: it signs it. The web app
// checks the signature and the expiry and marks the token used in app.login_nonce (0019), so
// a link works once. Signing key = HMAC-SHA256(key "mpdash-login-link-v1", bot token): the bot
// token is the secret both services already need (the web app checks Mini App initData with
// it), and the label keeps this key apart from Telegram's initData key HMAC("WebAppData", token).
// Not part of the package barrel: the bot imports `@mpdash/queries/login-link` without the DB layer.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Lifetime of a link: 10 minutes (the bot says so in its message). */
export const LINK_TTL_SEC = 600;
/** The verifier refuses a token that claims a longer life than this. */
const MAX_TTL_SEC = 900;
const LABEL = 'mpdash-login-link-v1';
// v1.<telegram id>.<expiry, unix s>.<128-bit random, base64url>.<HMAC-SHA256, base64url>
const FORMAT = /^v1\.([1-9][0-9]{0,15})\.([1-9][0-9]{9})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

export type LoginTokenCheck =
  | { ok: true; telegramId: number; expiresAt: number; digest: Buffer }
  | { ok: false; reason: 'malformed' | 'signature' | 'expired' };

function mac(botToken: string, payload: string): Buffer {
  const key = createHmac('sha256', LABEL).update(botToken).digest();
  return createHmac('sha256', key).update(payload).digest();
}

/** A new token for this Telegram account, valid `ttlSec` from `nowSec`. Never log it. */
export function mintLoginToken(botToken: string, telegramId: number, nowSec: number, ttlSec = LINK_TTL_SEC): string {
  if (!Number.isSafeInteger(telegramId) || telegramId <= 0) throw new Error('bad telegram id');
  const payload = `v1.${telegramId}.${nowSec + ttlSec}.${randomBytes(16).toString('base64url')}`;
  return `${payload}.${mac(botToken, payload).toString('base64url')}`;
}

/** Signature (constant time) and expiry; single use is the caller's job (app.consume_login_nonce). */
export function verifyLoginToken(botToken: string, token: string, nowSec: number): LoginTokenCheck {
  const m = FORMAT.exec(token);
  if (!m) return { ok: false, reason: 'malformed' };
  const [, id = '', exp = '', nonce = '', sig = ''] = m;
  // One token = one string: base64url has spare bits in the last character, so several strings
  // decode to the same bytes. Only the canonical encoding is accepted (else a used link could be
  // redeemed again under another spelling of the same signature).
  if (Buffer.from(nonce, 'base64url').toString('base64url') !== nonce) return { ok: false, reason: 'malformed' };
  const got = Buffer.from(sig, 'base64url');
  if (got.toString('base64url') !== sig) return { ok: false, reason: 'malformed' };
  const payload = token.slice(0, token.lastIndexOf('.'));
  const want = mac(botToken, payload);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: 'signature' };
  const telegramId = Number(id);
  const expiresAt = Number(exp);
  if (!Number.isSafeInteger(telegramId)) return { ok: false, reason: 'malformed' };
  if (expiresAt <= nowSec || expiresAt > nowSec + MAX_TTL_SEC) return { ok: false, reason: 'expired' };
  // The used-mark is the hash of the canonical form, built from the verified bytes.
  return { ok: true, telegramId, expiresAt, digest: loginTokenDigest(`${payload}.${want.toString('base64url')}`) };
}

/** What the database keeps of a used token: its SHA-256, never the token. */
export function loginTokenDigest(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}
