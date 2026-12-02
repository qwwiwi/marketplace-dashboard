// Database access of the worker (role mpdash_sync). postgres.js errors are never logged or
// stored: they may hold values or connection details; callers map them to 'db_error'.
import { createHash } from 'node:crypto';

import postgres from 'postgres';

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;
export type Db = Sql | Tx;
export type Row = Record<string, string | number | boolean | null>;

export interface DbOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  max?: number;
}

export function connect(o: DbOptions): Sql {
  return postgres({
    host: o.host,
    port: o.port,
    database: o.database,
    username: o.user,
    password: o.password,
    max: o.max ?? 4,
    idle_timeout: 60,
    connect_timeout: 15,
    onnotice: () => {},
    connection: { application_name: 'mpdash-worker' },
  });
}

// --- raw ------------------------------------------------------------------------------
// JSON goes in as text cast to jsonb: postgres.js learns a jsonb parameter type from the
// statement and would JSON-encode a string again (a JSON string instead of the object).

export interface RawInput {
  source: 'wb' | 'ozon' | 'ozon_perf';
  accountId: number;
  endpoint: string;
  request: unknown;
  httpStatus: number;
  runId: number | null;
  payload: unknown;
}

/**
 * Appends an API response to raw.api_response (dedupe by sha256 of the payload per cabinet
 * and endpoint). Returns its id and whether a new row was written.
 */
export async function insertRaw(db: Db, r: RawInput): Promise<{ id: number; inserted: boolean }> {
  const text = JSON.stringify(r.payload ?? null);
  const sha = createHash('sha256').update(text).digest();
  const ins = await db<{ id: string }[]>`
    insert into raw.api_response (source, account_id, endpoint, request, http_status, sync_run_id, payload, payload_sha)
    values (${r.source}, ${r.accountId}, ${r.endpoint}, (${JSON.stringify(r.request)}::text)::jsonb, ${r.httpStatus},
            ${r.runId}, (${text}::text)::jsonb, ${sha})
    on conflict (source, account_id, endpoint, payload_sha) do nothing
    returning id`;
  if (ins[0]) return { id: Number(ins[0].id), inserted: true };
  const got = await db<{ id: string }[]>`
    select id from raw.api_response
    where source = ${r.source} and account_id = ${r.accountId} and endpoint = ${r.endpoint} and payload_sha = ${sha}`;
  if (!got[0]) throw new Error('raw row vanished');
  return { id: Number(got[0].id), inserted: false };
}

// --- idempotent upsert ------------------------------------------------------------------

export interface UpsertSpec {
  table: string;
  conflict: readonly string[];
  /** Columns compared to decide whether the row changed (raw_id, timestamps of the fetch excluded). */
  compare: readonly string[];
  /** Columns written on update; default = compare. */
  update?: readonly string[];
  /** Extra SET items on update, e.g. 'updated_at = now()'. Constant SQL only. */
  extraSet?: readonly string[];
}

const IDENT = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;

function ident(s: string): string {
  if (!IDENT.test(s)) throw new Error('bad identifier');
  return s;
}

/**
 * insert ... on conflict do update ... where (new) is distinct from (old) returning 1:
 * a repeat with the same values changes nothing and returns 0 (architecture 3.4).
 */
export async function upsert(db: Db, spec: UpsertSpec, rows: readonly Row[]): Promise<number> {
  if (rows.length === 0) return 0;
  const first = rows[0];
  if (!first) return 0;
  const cols = Object.keys(first).map(ident);
  // raw_id follows the values: a changed row points at the response it came from.
  const update = (spec.update ?? [...spec.compare, ...(cols.includes('raw_id') ? ['raw_id'] : [])]).map(ident);
  const set = [...update.map((c) => `${c} = excluded.${c}`), ...(spec.extraSet ?? [])].join(', ');
  // The existing row is referenced by the bare table name (an alias would turn the
  // postgres.js fragment after it into a SELECT list).
  const self = ident(spec.table).split('.').pop() ?? '';
  const cmpOld = spec.compare.map((c) => `${self}.${ident(c)}`).join(', ');
  const cmpNew = spec.compare.map((c) => `excluded.${ident(c)}`).join(', ');
  const tail =
    spec.compare.length === 0
      ? `on conflict (${spec.conflict.map(ident).join(', ')}) do nothing returning 1`
      : `on conflict (${spec.conflict.map(ident).join(', ')}) do update set ${set} ` +
        `where (${cmpOld}) is distinct from (${cmpNew}) returning 1`;
  let n = 0;
  for (let i = 0; i < rows.length; i += 1000) {
    const chunk = rows.slice(i, i + 1000) as Row[];
    const res = await db`insert into ${db(ident(spec.table))} ${db(chunk, ...cols)} ${db.unsafe(tail)}`;
    n += res.count;
  }
  return n;
}

// --- accounts and products ------------------------------------------------------------

/** The WB cabinet row (created on first run). One WB cabinet per installation for now. */
export async function ensureAccount(db: Db, marketplace: 'wb' | 'ozon', name: string): Promise<number> {
  const got = await db<{ id: number }[]>`select id from core.account where marketplace = ${marketplace} order by id limit 1`;
  if (got[0]) return Number(got[0].id);
  const ins = await db<{ id: number }[]>`insert into core.account (marketplace, name) values (${marketplace}, ${name}) returning id`;
  if (!ins[0]) throw new Error('account insert');
  return Number(ins[0].id);
}

/**
 * The cabinet with this stable external id (Ozon: Seller Client-Id, core.account comment), created
 * atomically: unique (marketplace, external_id) decides between concurrent first
 * runs, the id is read by a separate statement that sees the winner's row. A row of the same
 * marketplace left without external_id by an earlier version is claimed instead of duplicated.
 */
export async function ensureAccountByKey(db: Db, marketplace: 'wb' | 'ozon', externalId: string, name: string): Promise<number> {
  if (externalId === '') throw new Error('account key');
  await db`
    update core.account set external_id = ${externalId}
    where id = (select min(id) from core.account where marketplace = ${marketplace} and external_id is null)
      and external_id is null
      and not exists (select 1 from core.account where marketplace = ${marketplace} and external_id = ${externalId})`;
  await db`
    insert into core.account (marketplace, name, external_id) values (${marketplace}, ${name}, ${externalId})
    on conflict (marketplace, external_id) do nothing`;
  const got = await db<{ id: number }[]>`
    select id from core.account where marketplace = ${marketplace} and external_id = ${externalId}`;
  if (!got[0]) throw new Error('account insert');
  return Number(got[0].id);
}

/**
 * Product ids for WB nmIds; unknown nmIds get a stub product (filled by wb.cards later),
 * so stock, funnel and price rows (product_id not null) are never dropped.
 */
export async function ensureWbProducts(db: Db, accountId: number, nmIds: readonly number[]): Promise<Map<number, number>> {
  const ids = [...new Set(nmIds.filter((n) => Number.isInteger(n) && n > 0))].map(String);
  const map = new Map<number, number>();
  if (ids.length === 0) return map;
  await db`
    insert into core.product (account_id, marketplace, external_id)
    select ${accountId}, 'wb', x from unnest(${ids}::text[]) as x
    on conflict (account_id, external_id) do nothing`;
  const got = await db<{ id: string; external_id: string }[]>`
    select id, external_id from core.product where account_id = ${accountId} and external_id = any(${ids}::text[])`;
  for (const r of got) map.set(Number(r.external_id), Number(r.id));
  await db`
    insert into core.product_ref (account_id, ref_type, ref_value, product_id)
    select ${accountId}, 'wb_nm', p.external_id, p.id from core.product p
    where p.account_id = ${accountId} and p.external_id = any(${ids}::text[])
    on conflict (account_id, ref_type, ref_value) do nothing`;
  return map;
}

// --- runs, cursors, locks -------------------------------------------------------------

export async function readCursor<T>(db: Db, source: string, job: string, accountId: number): Promise<T | null> {
  const got = await db<{ cursor: T }[]>`
    select cursor from ops.sync_cursor where source = ${source} and job = ${job} and account_id = ${accountId}`;
  return got[0] ? got[0].cursor : null;
}

export async function writeCursor(db: Db, source: string, job: string, accountId: number, cursor: unknown): Promise<void> {
  await db`
    insert into ops.sync_cursor (source, job, account_id, cursor, updated_at)
    values (${source}, ${job}, ${accountId}, (${JSON.stringify(cursor)}::text)::jsonb, now())
    on conflict (source, job, account_id) do update set cursor = excluded.cursor, updated_at = now()
    where ops.sync_cursor.cursor is distinct from excluded.cursor`;
}
