// Login of the CLI and AI agents by a link and a 6-digit code: OAuth 2.0 Device Authorization
// Grant, RFC 8628 (migration 0025). The web backend (mpdash_app) runs every
// step through the SECURITY DEFINER functions of 0025; this module only draws the random values,
// hashes them and maps the outcomes. Secrets never reach SQL text or logs: the device code,
// the confirm nonce and the issued key are passed as sha256 only.
import { createHash, randomBytes, randomInt } from 'node:crypto';

import type { Db, Sql } from './db.ts';
import { generateApiKey, hashApiKey, keyPrefix } from './keys.ts';
import { addressBucket, addressWide } from './net.ts';

export const DEVICE_CLIENT_ID = 'mpdash-cli';
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const DEVICE_TTL_SEC = 600;
export const DEVICE_INTERVAL_SEC = 5;
export const DEVICE_SCOPE = 'read';
/** Device key lifetime (the 90-day limit of app.api_key). */
export const DEVICE_TOKEN_DAYS = 90;
/** 32 random bytes, base64url without padding. */
export const DEVICE_CODE_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const NONCE_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A GoTrue `sub` that is not a UUID never matches a binding (and never reaches a ::uuid cast). */
const uuidOrNull = (v: string): string | null => (UUID.test(v) ? v.toLowerCase() : null);

const sha256 = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

/**
 * SQLSTATE 55P03 (lock_not_available): a device function of 0025 gave up waiting for a lock
 * after its lock_timeout of 1 s. Callers answer «busy» (503, retry) instead of holding a pool
 * connection behind another login.
 */
export function isLockTimeout(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'code' in e && (e as { code: unknown }).code === '55P03';
}

/** Runs a device query; a lock timeout becomes `busy`, any other error is thrown as is. */
async function orBusy<T>(q: () => Promise<T>): Promise<T | 'busy'> {
  try {
    return await q();
  } catch (e) {
    if (isLockTimeout(e)) return 'busy';
    throw e;
  }
}

export function generateDeviceCode(): string {
  return randomBytes(32).toString('base64url');
}

/** 6 digits, uniform over 000000..999999. */
export function generateUserCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** «123 456», «123-456», full-width or with stray spaces – to 6 digits; anything else – null. */
export function normalizeUserCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 40) return null;
  const s = raw.normalize('NFKC').replace(/[\s   -]/g, '');
  return /^[0-9]{6}$/.test(s) ? s : null;
}

/** «123 456» for people. */
export function formatUserCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/** Values that are credentials whatever surrounds them. */
const SECRET_SHAPES: readonly RegExp[] = [
  /mpd_[0-9a-z]{6}/i, // our API keys, also cut ones
  /eyJ[0-9A-Za-z_-]{8}/, // JWT: base64 of `{"`
  /\bbearer[\s:=]+\S/i,
  /(?:authorization|password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S/i,
  /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i, // UUID: the Ozon Api-Key looks like this
  /(?=[a-z]*[0-9])[0-9a-z]{20}/i, // 20 letters and digits in a row: hex, base62, vendor tokens
];

/**
 * true – the name holds something that looks like a key or a token. Doubtful names count as one:
 * a lost name costs nothing, the journal is read by every allowed user.
 */
function looksSecret(name: string): boolean {
  if (SECRET_SHAPES.some((re) => re.test(name))) return true;
  // base64 / base64url, cut by its own «-», «_», «+», «/»: long, with a digit inside a run of mixed
  // letters or many changes from lower to upper case. Host names («MacBook-Pro-16-Anna», k8s pods)
  // have neither.
  return (name.match(/[0-9A-Za-z_+/=-]{24,}/g) ?? []).some(
    (t) => (/[a-z]/.test(t) && /[A-Z]/.test(t) && /[A-Za-z][0-9]+[A-Za-z]/.test(t)) || (t.match(/[a-z][A-Z]/g) ?? []).length >= 4,
  );
}

// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Device name as the client sent it, made safe to show and to store: control and bidi characters
 * removed, whitespace collapsed, 1..100 characters. Missing, empty, or with a credential in it
 * (a key pasted by mistake) – the default name; the original is never kept.
 */
export function cleanClientName(raw: unknown, fallback = 'mpdash CLI'): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw.replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
  if (s.length === 0) return fallback;
  // The whole name before it is cut; also without the invisible characters, which may split a key.
  if ([raw, s, raw.replace(INVISIBLE, '')].some((v) => looksSecret(v.normalize('NFKC')))) return fallback;
  return s.slice(0, 100);
}

export type StartResult =
  | { ok: true; deviceCode: string; userCode: string; expiresIn: number; interval: number }
  | { ok: false; error: 'invalid_client' | 'invalid_scope' | 'slow_down' | 'busy' };

/** POST /oauth/device/code: a new pending login. */
export async function startDeviceAuth(
  db: Db,
  input: { clientId: string; clientName: string; scope: string | null; ip: string },
): Promise<StartResult> {
  for (let i = 0; i < 8; i += 1) {
    const deviceCode = generateDeviceCode();
    const userCode = generateUserCode();
    const rows = await orBusy(() => db<{ outcome: string; expires_at: Date | null; interval_sec: number | null }[]>`
      select outcome, expires_at, interval_sec
      from app.device_start(${sha256(deviceCode)}, ${userCode}, ${input.clientId}, ${input.clientName},
                            ${input.scope ?? DEVICE_SCOPE}, ${input.ip}, ${addressBucket(input.ip)}, ${addressWide(input.ip)},
                            ${DEVICE_TTL_SEC})`);
    if (rows === 'busy') return { ok: false, error: 'busy' };
    const r = rows[0];
    if (!r) throw new Error('device_start returned nothing');
    if (r.outcome === 'code_taken') continue;
    if (r.outcome === 'ok') {
      return { ok: true, deviceCode, userCode, expiresIn: DEVICE_TTL_SEC, interval: r.interval_sec ?? DEVICE_INTERVAL_SEC };
    }
    if (r.outcome === 'invalid_client' || r.outcome === 'invalid_scope' || r.outcome === 'slow_down' || r.outcome === 'busy') {
      return { ok: false, error: r.outcome };
    }
    throw new Error('device_start: unexpected outcome');
  }
  // Eight collisions in a row: the pending list is full of codes, as good as busy.
  return { ok: false, error: 'busy' };
}

export type PollResult =
  | { ok: true; accessToken: string; keyId: string; expiresAt: Date; clientName: string; scope: string }
  | { ok: false; error: 'authorization_pending' | 'slow_down' | 'expired_token' | 'access_denied' | 'invalid_grant'; interval: number | null }
  /** The row was locked longer than the lock_timeout of 0025: 503, the device polls again. */
  | { ok: false; error: 'busy'; interval: null };

/** POST /oauth/token with the device code. The key exists in plain text only in the answer. */
export async function pollDeviceToken(db: Db, deviceCode: string, ip: string): Promise<PollResult> {
  if (!DEVICE_CODE_FORMAT.test(deviceCode)) return { ok: false, error: 'invalid_grant', interval: null };
  const key = generateApiKey();
  const rows = await orBusy(() => db<
    { outcome: string; interval_sec: number | null; key_id: string | null; key_expires_at: Date | null; client_name: string | null; scope: string | null }[]
  >`
    select outcome, interval_sec, key_id, key_expires_at, client_name, scope
    from app.device_poll(${sha256(deviceCode)}, ${hashApiKey(key)}, ${keyPrefix(key)}, ${ip})`);
  if (rows === 'busy') return { ok: false, error: 'busy', interval: null };
  const r = rows[0];
  if (!r) throw new Error('device_poll returned nothing');
  if (r.outcome === 'issued' && r.key_id && r.key_expires_at) {
    return { ok: true, accessToken: key, keyId: r.key_id, expiresAt: r.key_expires_at, clientName: r.client_name ?? '', scope: r.scope ?? DEVICE_SCOPE };
  }
  switch (r.outcome) {
    case 'authorization_pending':
    case 'slow_down':
    case 'expired_token':
    case 'access_denied':
    case 'invalid_grant':
      return { ok: false, error: r.outcome, interval: r.interval_sec };
    default:
      throw new Error('device_poll: unexpected outcome');
  }
}

export interface PendingDevice {
  id: string;
  /** The 6 digits of the login: shown again on the decision screen to compare (RFC 8628 5.4). */
  userCode: string;
  clientName: string;
  scope: string;
  requestIp: string | null;
  createdAt: Date;
  expiresAt: Date;
}

export type LookupResult =
  | { ok: true; device: PendingDevice; nonce: string }
  | { ok: false; error: 'not_found' | 'locked' | 'forbidden' | 'unbound' | 'busy' };

/**
 * The code typed on /device. `actorId` is the verified `sub` of the web session: the allowed
 * user must be bound to it (0018), the key will belong to it. On success the nonce is the CSRF
 * token of the decision.
 */
export async function lookupUserCode(db: Db, input: { userCode: string; actor: string; actorId: string; ip: string }): Promise<LookupResult> {
  const nonce = randomBytes(32).toString('base64url');
  // A malformed code is passed as is: the function counts it as a wrong attempt.
  const code = normalizeUserCode(input.userCode) ?? 'x';
  const rows = await orBusy(() => db<
    { outcome: string; id: string | null; user_code: string | null; client_name: string | null; scope: string | null; request_ip: string | null; created_at: Date | null; expires_at: Date | null }[]
  >`
    select outcome, id, user_code, client_name, scope, request_ip, created_at, expires_at
    from app.device_lookup(${code}, ${input.actor}, ${uuidOrNull(input.actorId)}::uuid, ${input.ip}, ${addressBucket(input.ip)}, ${sha256(nonce)})`);
  if (rows === 'busy') return { ok: false, error: 'busy' };
  const r = rows[0];
  if (!r) throw new Error('device_lookup returned nothing');
  if (r.outcome === 'ok' && r.id && r.user_code && r.client_name && r.created_at && r.expires_at) {
    return {
      ok: true,
      nonce,
      device: { id: r.id, userCode: r.user_code, clientName: r.client_name, scope: r.scope ?? DEVICE_SCOPE, requestIp: r.request_ip, createdAt: r.created_at, expiresAt: r.expires_at },
    };
  }
  if (r.outcome === 'not_found' || r.outcome === 'locked' || r.outcome === 'forbidden' || r.outcome === 'unbound') return { ok: false, error: r.outcome };
  throw new Error('device_lookup: unexpected outcome');
}

export type DecideOutcome = 'approved' | 'denied' | 'ack_required' | 'invalid' | 'expired' | 'forbidden' | 'busy';

/** «Разрешить» / «Отклонить» with the nonce of the lookup; approving needs `ack` (always). */
export async function decideDevice(
  db: Db,
  input: { id: string; nonce: string; actor: string; actorId: string; approve: boolean; ip: string; ack?: boolean },
): Promise<DecideOutcome> {
  if (!UUID.test(input.id) || !NONCE_FORMAT.test(input.nonce)) return 'invalid';
  const rows = await orBusy(() => db<{ outcome: string }[]>`
    select app.device_decide(${input.id}::uuid, ${sha256(input.nonce)}, ${input.actor}, ${uuidOrNull(input.actorId)}::uuid,
                             ${input.approve}, ${input.ip},
                             ${addressBucket(input.ip)}, ${input.ack === true}) as outcome`);
  if (rows === 'busy') return 'busy';
  const o = rows[0]?.outcome;
  if (o === 'approved' || o === 'denied' || o === 'ack_required' || o === 'invalid' || o === 'expired' || o === 'forbidden') return o;
  throw new Error('device_decide: unexpected outcome');
}

export interface ApprovedDevice {
  id: string;
  clientName: string;
  requestIp: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  expiresAt: Date;
}

/** Approved logins whose key the device has not collected yet («Подключения и API»). */
export async function listApprovedDevices(db: Db): Promise<ApprovedDevice[]> {
  const rows = await db<{ id: string; client_name: string; request_ip: string | null; decided_by: string | null; decided_at: Date | null; expires_at: Date }[]>`
    select id, client_name, request_ip, decided_by, decided_at, expires_at from app.device_approved()`;
  return rows.map((r) => ({ id: r.id, clientName: r.client_name, requestIp: r.request_ip, decidedBy: r.decided_by, decidedAt: r.decided_at, expiresAt: r.expires_at }));
}

export type CancelOutcome = 'cancelled' | 'gone' | 'forbidden' | 'busy';

/**
 * «Отменить» an approved login before the device collects its key: the device then gets
 * access_denied and no key. `gone` – not approved any more (an issued key is switched off with
 * «Отключить»).
 */
export async function cancelApprovedDevice(db: Db, input: { id: string; actor: string; actorId: string; ip: string }): Promise<CancelOutcome> {
  if (!UUID.test(input.id)) return 'gone';
  const rows = await orBusy(() => db<{ outcome: string }[]>`
    select app.device_cancel(${input.id}::uuid, ${input.actor}, ${uuidOrNull(input.actorId)}::uuid, ${input.ip}) as outcome`);
  if (rows === 'busy') return 'busy';
  const o = rows[0]?.outcome;
  if (o === 'cancelled' || o === 'gone' || o === 'forbidden') return o;
  throw new Error('device_cancel: unexpected outcome');
}

/** RFC 7009 revocation by the holder of a key (mpdash_app). true – a valid key was revoked now; busy – its row stayed locked. */
export async function revokeKeyByValue(db: Sql, token: string, ip: string): Promise<boolean | 'busy'> {
  return orBusy(() => db.begin(async (tx) => {
    // A row held by another writer (a REST touch of last_used_at) is waited for 1 s at most.
    await tx`set local lock_timeout = '1s'`;
    const rows = await tx<{ id: string; name: string }[]>`
      update app.api_key set revoked_at = now()
      where key_hash = ${hashApiKey(token)} and revoked_at is null
      returning id, name`;
    const r = rows[0];
    if (!r) return false;
    await tx`select app.log_api_event('token.revoked', 'oauth', ${r.id}::uuid, ${r.name}, '/oauth/revoke', 200, null, ${ip}, null, 'holder')`;
    return true;
  }));
}
