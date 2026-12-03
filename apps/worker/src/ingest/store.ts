// ops.ingest_unit and ops.ingest_batch (migration 0031): what was applied, and the answers units
// name. An answer that does not change is sent once, while the units of the next weeks go on
// naming it and the directory drops it after 14 days: it is kept here while it is used.
import { gunzipSync, gzipSync } from 'node:zlib';

import type { Sql } from '../db/index.ts';
import { withoutBuyerData } from '../jobs/ozon.ts';
import { isObject, type Batch, type OutboxReader } from './outbox.ts';
import { rowsOf, type Page, type Reason, type Unit, type UnitMode } from './units.ts';

export type UnitStatus = 'waiting' | 'loaded' | 'applied' | 'skipped' | 'stale' | 'refused';

/** The closed list of ops.ingest_unit.reason: what the check of a set says, and what the worker adds. */
export type UnitReason = Reason | 'too_big' | 'not_back';

export interface UnitRow {
  unit_key: string;
  job: string;
  scope: string;
  mode: UnitMode;
  fetched_at: Date;
  status: UnitStatus;
  reason: UnitReason | null;
  keys: string[];
  run_id: string | null;
  day_from: string | null;
  day_to: string | null;
  attempts: number;
  updated_at: Date;
}

const COLUMNS = 'unit_key, job, scope, mode, fetched_at, status, reason, keys, run_id, day_from::text, day_to::text, attempts, updated_at';

export async function unitRows(sql: Sql, keys: readonly string[]): Promise<Map<string, UnitRow>> {
  const rows = await sql<UnitRow[]>`
    select ${sql.unsafe(COLUMNS)}
    from ops.ingest_unit where unit_key = any(${[...keys]}::text[])`;
  return new Map(rows.map((r) => [r.unit_key, r]));
}

/** Units that have waited since before `before`. */
export async function waitingSince(sql: Sql, before: Date): Promise<UnitRow[]> {
  return sql<UnitRow[]>`
    select ${sql.unsafe(COLUMNS)}
    from ops.ingest_unit where status = 'waiting' and first_seen_at < ${before.toISOString()}::timestamptz`;
}

export interface Outcome {
  status: UnitStatus;
  reason?: UnitReason | null;
  runId?: number | null;
  /** It failed for a reason of the worker's own and may go through later: one attempt less. */
  attempt?: boolean;
  from?: string | null;
  to?: string | null;
}

/**
 * Counts a start before any work on the unit, in a statement of its own: a process that dies on the
 * unit (out of memory) has tried it too. Returns how many starts have failed, this one included.
 */
export async function beginUnit(sql: Sql, u: Unit, now: Date): Promise<number> {
  const rows = await sql<{ attempts: number }[]>`
    insert into ops.ingest_unit (unit_key, job, scope, mode, fetched_at, keys, status, attempts, first_seen_at)
    values (${u.key}, ${u.job}, ${u.scope}, ${u.mode}, ${u.fetchedAt.toISOString()}, ${u.keys}::text[], 'waiting', 1, ${now.toISOString()})
    on conflict (unit_key) do update set attempts = ops.ingest_unit.attempts + 1
    returning attempts`;
  return rows[0]?.attempts ?? 1;
}

/** The start came to an end without a failure of the worker: it does not count. */
export async function endUnit(sql: Sql, u: Unit): Promise<void> {
  await sql`update ops.ingest_unit set attempts = attempts - 1 where unit_key = ${u.key} and attempts > 0`;
}

/** The job of the unit writes these days: whatever becomes of it, newer units and the marts follow. */
export async function markWriting(sql: Sql, u: Unit, from: string, to: string): Promise<void> {
  await sql`
    update ops.ingest_unit set day_from = ${from}, day_to = ${to},
      wrote_no = (select max(m.wrote_no) + 1 from ops.ingest_unit m where m.job = ${u.job})
    where unit_key = ${u.key}`;
}

/**
 * Days the rows of these answers have in core now, as the marts count them. An order or a return is
 * found by its own key, and the window it was asked for need not hold its day.
 */
export async function daysInCore(sql: Sql, job: string, pages: readonly Page[]): Promise<string[]> {
  const list = (field: string): Record<string, unknown>[] => pages.flatMap((p) => rowsOf(p.json, field)).filter(isObject);
  let rows: { day: string }[] = [];
  if (job === 'ozon.returns') {
    rows = await sql<{ day: string }[]>`
      select distinct (event_at at time zone 'Europe/Moscow')::date::text as day from core.sale_event
      where account_id in (select id from core.account where marketplace = 'ozon') and event_key = any(${list('returns').map((r) => `ret:${String(r.id)}`)}::text[])`;
  } else if (job === 'ozon.postings_fbo' || job === 'ozon.postings_fbs') {
    const keys = list('postings').flatMap((p) => rowsOf(p, 'products').filter(isObject).map((x) => `${String(p.posting_number)}:${String(x.sku)}`));
    rows = await sql<{ day: string }[]>`
      select distinct (ordered_at at time zone 'Europe/Moscow')::date::text as day from core.order_line
      where account_id in (select id from core.account where marketplace = 'ozon') and order_key = any(${keys}::text[])`;
  }
  return rows.map((r) => r.day);
}

/** Days outside the window the marts must follow too. They only add up: a start that died has moved rows as well. */
export async function addMovedDays(sql: Sql, u: Unit, days: readonly string[]): Promise<void> {
  if (days.length === 0) return;
  await sql`
    update ops.ingest_unit set moved_days = array(select distinct d from unnest(moved_days || ${[...days]}::date[]) d order by d)
    where unit_key = ${u.key}`;
}

/** Days and run stay when the outcome names none: pages written before a failure are still there. */
export async function saveUnit(sql: Sql, u: Unit, o: Outcome, now: Date): Promise<void> {
  await sql`
    insert into ops.ingest_unit (unit_key, job, scope, mode, fetched_at, keys, status, reason, run_id, day_from, day_to, first_seen_at)
    values (${u.key}, ${u.job}, ${u.scope}, ${u.mode}, ${u.fetchedAt.toISOString()}, ${u.keys}::text[], ${o.status}, ${o.reason ?? null},
            ${o.runId ?? null}, ${o.from ?? null}, ${o.to ?? null}, ${now.toISOString()})
    on conflict (unit_key) do update set
      keys = excluded.keys, status = excluded.status, reason = excluded.reason, updated_at = now(),
      run_id = coalesce(excluded.run_id, ops.ingest_unit.run_id),
      day_from = coalesce(excluded.day_from, ops.ingest_unit.day_from), day_to = coalesce(excluded.day_to, ops.ingest_unit.day_to)`;
}

/**
 * The oldest applied unit of a job that an older one has written after, while the marts of that one
 * have not followed yet. Neither days nor windows are compared: a later answer may keep a value that
 * an earlier one brought, and a return may have moved to any other day.
 */
export async function writtenOver(sql: Sql, job: string): Promise<UnitRow | null> {
  const rows = await sql<UnitRow[]>`
    select ${sql.unsafe(COLUMNS)}
    from ops.ingest_unit n
    where n.job = ${job} and n.status in ('loaded', 'applied') and n.day_from is not null
      and exists (
        select 1 from ops.ingest_unit o
        where o.job = n.job and o.status in ('loaded', 'refused', 'stale') and o.day_from is not null
          and o.fetched_at < n.fetched_at and o.wrote_no > n.wrote_no)
    order by n.fetched_at limit 1`;
  return rows[0] ?? null;
}

/**
 * Counts a start of putting a unit back, and when it was, before any work as beginUnit does. The
 * failures from before it was applied do not count. Until saveUnit the unit is not back.
 */
export async function beginPutBack(sql: Sql, u: Unit, now: Date): Promise<void> {
  await sql`
    update ops.ingest_unit
    set attempts = case when reason = 'not_back' then least(attempts + 1, 1000) else 1 end, reason = 'not_back', run_id = null, updated_at = ${now.toISOString()}
    where unit_key = ${u.key}`;
}

/** The run that says the data of the unit is not back yet. */
export async function saveNotBack(sql: Sql, key: string, runId: number): Promise<void> {
  await sql`update ops.ingest_unit set reason = 'not_back', run_id = ${runId} where unit_key = ${key}`;
}

/** The run of a job the status screen shows. */
export async function shownRun(sql: Sql, job: string): Promise<number | null> {
  const rows = await sql<{ id: string }[]>`select id from ops.sync_run where source = 'ozon' and job = ${job} order by started_at desc limit 1`;
  return rows[0] ? Number(rows[0].id) : null;
}

/**
 * The runs that put units back are about to hide what the screen says about refused ones: these are
 * marked as not shown (no run), and get a run again after the last of them.
 */
export async function keepRefusals(sql: Sql, job: string): Promise<void> {
  await sql`update ops.ingest_unit set run_id = null where job = ${job} and status = 'refused' and run_id = ${await shownRun(sql, job)}`;
}

export async function refusalsNotShown(sql: Sql, except: readonly string[]): Promise<UnitRow[]> {
  return sql<UnitRow[]>`
    select ${sql.unsafe(COLUMNS)} from ops.ingest_unit
    where status = 'refused' and run_id is null and job <> all(${[...except]}::text[])`;
}

/** True when a newer applied unit of the job could not be loaded once more: its answers are gone. */
export async function newerLost(sql: Sql, u: Unit): Promise<boolean> {
  const rows = await sql`
    select 1 from ops.ingest_unit n cross join unnest(n.keys) k
    where n.job = ${u.job} and n.status in ('loaded', 'applied') and n.fetched_at > ${u.fetchedAt.toISOString()}::timestamptz
      and not exists (select 1 from ops.ingest_batch b where b.idempotency_key = k)
    limit 1`;
  return rows.length > 0;
}

/** The newest applied unit of a job (and date); history windows do not count, except for a date. */
export async function newestApplied(sql: Sql, job: string, scope: string): Promise<{ at: Date; keys: string[] } | null> {
  const rows = await sql<{ fetched_at: Date; keys: string[] }[]>`
    select fetched_at, keys from ops.ingest_unit
    where job = ${job} and scope = ${scope} and status in ('loaded', 'applied') and (mode <> 'backfill' or scope <> '')
    order by fetched_at desc limit 1`;
  return rows[0] ? { at: rows[0].fetched_at, keys: rows[0].keys } : null;
}

/** Keeps the answers of a unit that are in the directory; returns how many are nowhere. */
export async function importBatches(sql: Sql, outbox: OutboxReader, keys: readonly string[]): Promise<number> {
  if (keys.length === 0) return 0;
  const have = await sql<{ idempotency_key: string }[]>`
    update ops.ingest_batch set used_at = now() where idempotency_key = any(${[...keys]}::text[]) returning idempotency_key`;
  const known = new Set(have.map((r) => r.idempotency_key));
  let missing = 0;
  for (const key of new Set(keys)) {
    if (known.has(key)) continue;
    const b = outbox.read(key);
    if (!b) {
      missing += 1;
      continue;
    }
    const text = kept(b);
    await sql`
      insert into ops.ingest_batch (idempotency_key, dataset, endpoint, request, fetched_at, received_at, run_id, seq, payload, bytes)
      values (${b.key}, ${b.dataset}, ${b.path}, (${JSON.stringify({ json: b.json, body: b.request })}::text)::jsonb,
              ${b.fetchedAt.toISOString()}, ${b.receivedAt.toISOString()}, ${b.runId}, ${b.seq}, ${gzipSync(text)}, ${Buffer.byteLength(text)})
      on conflict (idempotency_key) do nothing`;
  }
  return missing;
}

/** Buyers' names, phones and addresses of the postings are never stored, here as in raw. */
function kept(b: Batch): string {
  if (!b.dataset.startsWith('seller.postings')) return b.text;
  try {
    return JSON.stringify(withoutBuyerData(JSON.parse(b.text)));
  } catch {
    return ''; // not JSON: nothing of it can be used or cleaned
  }
}

/** Size of the stored answers unpacked, known without unpacking them. */
export async function bytesOf(sql: Sql, keys: readonly string[]): Promise<number> {
  const rows = await sql<{ n: string }[]>`
    select coalesce(sum(b.bytes), 0) as n from unnest(${[...keys]}::text[]) k join ops.ingest_batch b on b.idempotency_key = k`;
  return Number(rows[0]?.n ?? 0);
}

/** The stored answers in the order of the keys. */
export async function loadBatches(sql: Sql, keys: readonly string[]): Promise<Batch[]> {
  const rows = await sql<
    { idempotency_key: string; dataset: string; endpoint: string; request: { json: boolean; body: Record<string, unknown> }; fetched_at: Date; received_at: Date; run_id: string; seq: number; payload: Uint8Array }[]
  >`
    select idempotency_key, dataset, endpoint, request, fetched_at, received_at, run_id, seq, payload
    from ops.ingest_batch where idempotency_key = any(${[...keys]}::text[])`;
  const byKey = new Map(
    rows.map((r) => [
      r.idempotency_key,
      {
        file: '', key: r.idempotency_key, dataset: r.dataset, path: r.endpoint, request: r.request.body, json: r.request.json,
        fetchedAt: r.fetched_at, receivedAt: r.received_at, runId: r.run_id, seq: r.seq, payloadSha: '',
        text: gunzipSync(r.payload).toString('utf8'),
      } satisfies Batch,
    ]),
  );
  return keys.flatMap((k) => byKey.get(k) ?? []);
}

/** Answers no unit has named for 30 days (the policy of 0031 allows no others). */
export async function dropUnused(sql: Sql): Promise<void> {
  await sql`delete from ops.ingest_batch where used_at < now() - interval '30 days'`;
}
