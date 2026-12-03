// REST API keys (docs/architecture.md 5.2, app.api_key): `mpd_` + 32 random bytes in base62.
// Only sha256 of the key is stored and sent to SQL. Issue/revoke/list run as mpdash_app (the web
// backend and the operator CLI); verify/touch run as mpdash_read through the SECURITY DEFINER
// functions app.verify_api_key (0009) and app.touch_api_key (0014).
import { createHash, randomBytes } from 'node:crypto';

import { z } from 'zod';

import type { Db, Sql } from './db.ts';

export const KEY_PREFIX = 'mpd_';
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** 62^43 > 2^256: every 32-byte value fits in 43 characters. */
const B62_LEN = 43;
export const KEY_FORMAT = /^mpd_[0-9A-Za-z]{43}$/;
export const MAX_KEY_DAYS = 90;

function base62(buf: Buffer): string {
  let n = BigInt(`0x${buf.toString('hex')}`);
  let out = '';
  while (n > 0n) {
    out = B62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(B62_LEN, '0');
}

export function generateApiKey(): string {
  return KEY_PREFIX + base62(randomBytes(32));
}

export function hashApiKey(key: string): Buffer {
  return createHash('sha256').update(key, 'utf8').digest();
}

/** Prefix shown in lists: the first 8 characters (`mpd_` + 4). */
export function keyPrefix(key: string): string {
  return key.slice(0, 8);
}

export interface VerifiedKey {
  keyId: string;
  email: string;
  role: 'owner' | 'seller';
}

/**
 * Checks a presented key (mpdash_read). A malformed key never reaches the database. The lookup
 * is by sha256, so the time it takes does not depend on how much of a valid key matches.
 */
export async function verifyApiKey(db: Db, key: string): Promise<VerifiedKey | null> {
  if (!KEY_FORMAT.test(key)) return null;
  const rows = await db<{ key_id: string; user_email: string; user_role: 'owner' | 'seller' }[]>`
    select key_id, user_email, user_role from app.verify_api_key(${hashApiKey(key)})`;
  const r = rows[0];
  return r ? { keyId: r.key_id, email: r.user_email, role: r.user_role } : null;
}

/**
 * Records use of a key (at most once a minute, also enforced in SQL). mpdash_read sessions are
 * read-only by default, so this one statement runs in an explicit read-write transaction; the
 * role still has no table privilege – only the function writes, and only last_used_at.
 */
export async function touchApiKey(sql: Sql, keyId: string): Promise<void> {
  await sql.begin('read write', async (tx) => {
    await tx`select app.touch_api_key(${keyId}::uuid)`;
  });
}

export const IssueKeyInput = z.object({
  name: z.string().trim().min(1).max(100),
  createdBy: z.string().email().max(320),
  days: z.number().int().min(1).max(MAX_KEY_DAYS),
});
export type IssueKeyInput = z.infer<typeof IssueKeyInput>;

export interface IssuedKey {
  id: string;
  /** Full key: show once, never store or log. */
  key: string;
  prefix: string;
  expiresAt: Date;
}

/** Issues a key (mpdash_app). The 90-day limit is also a CHECK in the database (0004). */
export async function issueApiKey(db: Db, input: IssueKeyInput): Promise<IssuedKey> {
  const v = IssueKeyInput.parse(input);
  const key = generateApiKey();
  const rows = await db<{ id: string; expires_at: Date }[]>`
    insert into app.api_key (name, prefix, key_hash, created_by, expires_at)
    values (${v.name}, ${keyPrefix(key)}, ${hashApiKey(key)}, ${v.createdBy}, now() + make_interval(days => ${v.days}))
    returning id, expires_at`;
  const r = rows[0];
  if (!r) throw new Error('api key insert returned nothing');
  return { id: r.id, key, prefix: keyPrefix(key), expiresAt: r.expires_at };
}

/**
 * Revokes a key at once; revocation is final (trigger of 0004). manualOnly – the «Ключи API»
 * screen: device keys are revoked there only by revokeConnection / RFC 7009, which journal it.
 * The operator's key CLI (apps/api/src/cli.ts) may revoke any key.
 */
export async function revokeApiKey(db: Db, id: string, o: { manualOnly?: boolean } = {}): Promise<boolean> {
  const manualOnly = o.manualOnly === true;
  const rows = await db<{ id: string }[]>`
    update app.api_key set revoked_at = now()
    where id = ${id}::uuid and (not ${manualOnly} or kind = 'manual') and revoked_at is null returning id`;
  return rows.length > 0;
}

export interface ApiKeyInfo {
  id: string;
  name: string;
  prefix: string;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  status: 'active' | 'expired' | 'revoked';
}

/** Keys, newest first; manualOnly – only the keys of «Ключи API» (not device keys). */
export async function listApiKeys(db: Db, o: { manualOnly?: boolean } = {}): Promise<ApiKeyInfo[]> {
  const manualOnly = o.manualOnly === true;
  const rows = await db<
    { id: string; name: string; prefix: string; created_by: string; created_at: Date; expires_at: Date; last_used_at: Date | null; revoked_at: Date | null; expired: boolean }[]
  >`
    select id, name, prefix, created_by, created_at, expires_at, last_used_at, revoked_at, expires_at <= now() as expired
    from app.api_key where (not ${manualOnly} or kind = 'manual') order by created_at desc`;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    createdBy: r.created_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
    status: r.revoked_at ? 'revoked' : r.expired ? 'expired' : 'active',
  }));
}
