// Journal of API events (migration 0025, app.api_event): who called what with which token,
// device logins, issued and revoked tokens. Written through app.log_api_event (REST, MCP: only
// 'request' events, in an explicit read-write transaction – their sessions are read-only by
// default), read by the web (mpdash_app). No token values, bodies or query strings: endpoint is a
// route template or a tool name.
import { z } from 'zod';

import { connect, type Db, type DbOptions, type Sql } from './db.ts';
import { hashApiKey, KEY_FORMAT } from './keys.ts';

export const EVENT_KINDS = [
  'request', 'device.start', 'device.code_wrong', 'device.locked', 'device.approved', 'device.denied', 'token.issued', 'token.revoked',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export type EventSurface = 'rest' | 'mcp' | 'oauth' | 'web';

export interface ApiEventInput {
  kind: EventKind;
  surface: EventSurface;
  keyId?: string | null;
  clientName?: string | null;
  endpoint?: string | null;
  status?: number | null;
  latencyMs?: number | null;
  ip?: string | null;
  actor?: string | null;
  detail?: string | null;
}

export async function logApiEvent(db: Db, e: ApiEventInput): Promise<void> {
  await db`select app.log_api_event(${e.kind}, ${e.surface}, ${e.keyId ?? null}::uuid, ${e.clientName ?? null},
    ${e.endpoint ?? null}, ${e.status ?? null}::integer, ${e.latencyMs === undefined || e.latencyMs === null ? null : Math.round(e.latencyMs)}::integer,
    ${e.ip ?? null}, ${e.actor ?? null}, ${e.detail ?? null})`;
}

/** Counters of a Journal since its start (tests, logs). */
export interface JournalStats {
  written: number;
  dropped: number;
  failed: number;
}

const MAX_DROP_IDS = 10_000;
/** Connections of a journal's own pool (Journal.open): one writer, never the request pool. */
export const JOURNAL_POOL = 1;

/**
 * Background writer for REST and MCP: a request never waits for its journal row and never fails
 * because of it. At most `maxPending` writes in flight overall and `maxPerClient` per client
 * (key, else device name), so one busy client cannot take the queue from the others. A row past
 * either cap is dropped and counted, never silently: onError('dropped') for the
 * log, and the next row the same client gets written carries a second row
 * `detail = journal_dropped:<n>`, so the journal itself shows the gap. drain() waits for the
 * writes (tests, stop).
 *
 * The services open it with Journal.open: a pool of its
 * own with JOURNAL_POOL connection, so a slow or locked journal table only fills this bounded
 * queue (then drops, counted) and never takes a connection a request is waiting for.
 */
export class Journal {
  private readonly pending = new Set<Promise<void>>();
  private readonly inFlight = new Map<string, number>();
  private readonly drops = new Map<string, number>();
  private readonly sql: Sql;
  private readonly onError: (reason: 'db_error' | 'dropped') => void;
  private readonly maxPending: number;
  private readonly maxPerClient: number;
  readonly stats: JournalStats = { written: 0, dropped: 0, failed: 0 };

  constructor(sql: Sql, onError: (reason: 'db_error' | 'dropped') => void, maxPending = 100, maxPerClient = 10) {
    this.sql = sql;
    this.onError = onError;
    this.maxPending = maxPending;
    this.maxPerClient = Math.max(1, Math.min(maxPerClient, maxPending));
  }

  /** A journal on a pool of its own (JOURNAL_POOL connections); end() closes that pool. */
  static open(o: DbOptions, onError: (reason: 'db_error' | 'dropped') => void, maxPending = 100, maxPerClient = 10): Journal {
    const sql = connect({ ...o, max: JOURNAL_POOL, applicationName: `${o.applicationName ?? 'mpdash'}-journal` });
    const j = new Journal(sql, onError, maxPending, maxPerClient);
    j.owned = true;
    return j;
  }

  private owned = false;

  /** Waits for the writes, then closes the pool if the journal opened it itself. */
  async end(): Promise<void> {
    await this.drain();
    if (this.owned) await this.sql.end({ timeout: 5 });
  }

  record(e: ApiEventInput): void {
    const client = e.keyId ? `key:${e.keyId}` : `name:${e.clientName ?? ''}`;
    const mine = this.inFlight.get(client) ?? 0;
    if (this.pending.size >= this.maxPending || mine >= this.maxPerClient) {
      if (this.drops.has(client) || this.drops.size < MAX_DROP_IDS) this.drops.set(client, (this.drops.get(client) ?? 0) + 1);
      this.stats.dropped += 1;
      this.onError('dropped');
      return;
    }
    const lost = this.drops.get(client) ?? 0;
    this.drops.delete(client);
    this.inFlight.set(client, mine + 1);
    const p: Promise<void> = this.sql
      .begin('read write', async (tx) => {
        await logApiEvent(tx, e);
        if (lost > 0) {
          await logApiEvent(tx, {
            kind: 'request',
            surface: e.surface,
            keyId: e.keyId ?? null,
            clientName: e.clientName ?? null,
            detail: `journal_dropped:${lost}`,
          });
        }
      })
      .then(
        () => {
          this.stats.written += 1;
        },
        () => {
          this.stats.failed += 1;
          // The gap is still to be journaled: the count goes back for the next write.
          if (lost > 0 && (this.drops.has(client) || this.drops.size < MAX_DROP_IDS)) this.drops.set(client, (this.drops.get(client) ?? 0) + lost);
          this.onError('db_error');
        },
      )
      .finally(() => {
        this.pending.delete(p);
        const n = (this.inFlight.get(client) ?? 1) - 1;
        if (n <= 0) this.inFlight.delete(client);
        else this.inFlight.set(client, n);
      });
    this.pending.add(p);
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }
}

export interface AccessToken {
  keyId: string;
  email: string | null;
  role: 'owner' | 'seller' | null;
  /** GoTrue user id of the holder (app.allowed_user.auth_user_id, 0018); null – not bound. */
  userId: string | null;
  /** GoTrue user id the device key was approved by (app.api_key.owner_user_id); null for a manual key. */
  ownerUserId: string | null;
  kind: 'manual' | 'device';
  scope: string;
  name: string;
  createdAt: Date;
  expiresAt: Date;
  valid: boolean;
}

/**
 * The key's holder, also for a revoked or expired key (valid: false) so a refused request can
 * be journaled under the device's name. A malformed key never reaches the database; the lookup
 * is by sha256 (timing does not depend on how much of a valid key matches).
 */
export async function verifyAccessToken(db: Db, token: string): Promise<AccessToken | null> {
  if (!KEY_FORMAT.test(token)) return null;
  const rows = await db<
    { key_id: string; user_email: string | null; user_role: 'owner' | 'seller' | null; user_id: string | null; owner_user_id: string | null; kind: 'manual' | 'device'; scope: string; name: string; created_at: Date; expires_at: Date; valid: boolean }[]
  >`select key_id, user_email, user_role, user_id, owner_user_id, kind, scope, name, created_at, expires_at, valid from app.verify_access_token(${hashApiKey(token)})`;
  const r = rows[0];
  if (!r) return null;
  return {
    keyId: r.key_id,
    email: r.user_email,
    role: r.user_role,
    userId: r.user_id,
    ownerUserId: r.owner_user_id,
    kind: r.kind,
    scope: r.scope,
    name: r.name,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    valid: r.valid,
  };
}

export interface ApiEventRow {
  id: string;
  at: Date;
  kind: EventKind;
  surface: EventSurface;
  keyId: string | null;
  clientName: string | null;
  endpoint: string | null;
  status: number | null;
  latencyMs: number | null;
  ip: string | null;
  actor: string | null;
  detail: string | null;
}

export const JournalQuery = z.object({
  keyId: z.string().uuid().nullable().default(null),
  /** Events with id below this one (the next page). */
  before: z.coerce.bigint().positive().nullable().default(null),
  limit: z.number().int().min(1).max(100).default(30),
});
export type JournalQuery = z.input<typeof JournalQuery>;

/** Latest first; one extra row tells whether there is a next page. */
export async function listApiEvents(db: Db, q: JournalQuery): Promise<{ events: ApiEventRow[]; next: string | null }> {
  const v = JournalQuery.parse(q);
  const rows = await db<
    { id: string; at: Date; kind: EventKind; surface: EventSurface; key_id: string | null; client_name: string | null; endpoint: string | null; status: number | null; latency_ms: number | null; ip: string | null; actor: string | null; detail: string | null }[]
  >`
    select e.id::text as id, e.at, e.kind, e.surface, e.key_id, e.client_name, e.endpoint, e.status, e.latency_ms, e.ip, e.actor, e.detail
    from app.api_event e
    where (${v.keyId}::uuid is null or e.key_id = ${v.keyId}::uuid)
      and (${v.before === null ? null : v.before.toString()}::bigint is null or e.id < ${v.before === null ? null : v.before.toString()}::bigint)
    -- The table's bigint id, not the text column of the output (text would put 10 before 9).
    order by e.id desc
    limit ${v.limit + 1}`;
  const page = rows.slice(0, v.limit);
  return {
    events: page.map((r) => ({
      id: r.id,
      at: r.at,
      kind: r.kind,
      surface: r.surface,
      keyId: r.key_id,
      clientName: r.client_name,
      endpoint: r.endpoint,
      status: r.status,
      latencyMs: r.latency_ms,
      ip: r.ip,
      actor: r.actor,
      detail: r.detail,
    })),
    next: rows.length > v.limit ? (page[page.length - 1]?.id ?? null) : null,
  };
}

export interface Connection {
  id: string;
  name: string;
  kind: 'manual' | 'device';
  scope: string;
  prefix: string;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  status: 'active' | 'expired' | 'revoked';
}

/** Device keys (connected CLIs and agents), newest first (mpdash_app). */
export async function listConnections(db: Db): Promise<Connection[]> {
  const rows = await db<
    { id: string; name: string; kind: 'manual' | 'device'; scope: string; prefix: string; created_by: string; created_at: Date; expires_at: Date; last_used_at: Date | null; revoked_at: Date | null; expired: boolean }[]
  >`
    select id, name, kind, scope, prefix, created_by, created_at, expires_at, last_used_at, revoked_at, expires_at <= now() as expired
    from app.api_key where kind = 'device' order by created_at desc limit 200`;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    scope: r.scope,
    prefix: r.prefix,
    createdBy: r.created_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
    status: r.revoked_at ? 'revoked' : r.expired ? 'expired' : 'active',
  }));
}

/** «Отключить» on the cabinet screen: revoke a device key and journal who did it (mpdash_app). */
export async function revokeConnection(db: Sql, id: string, actor: string): Promise<boolean> {
  return db.begin(async (tx) => {
    const rows = await tx<{ id: string; name: string }[]>`
      update app.api_key set revoked_at = now() where id = ${id}::uuid and kind = 'device' and revoked_at is null returning id, name`;
    const r = rows[0];
    if (!r) return false;
    await logApiEvent(tx, { kind: 'token.revoked', surface: 'web', keyId: r.id, clientName: r.name, endpoint: '/connections', actor });
    return true;
  });
}
