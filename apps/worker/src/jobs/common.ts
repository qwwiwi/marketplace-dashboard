// Helpers shared by the marketplace jobs (WB, Ozon Seller, Ozon Performance).
// Each page is written in one transaction: raw response + core upsert + cursor (architecture 3.4).
import type { MarketplaceId } from '../../../../packages/queries/src/marketplaces.ts';
import { insertRaw, upsert, type Db, type RawInput, type Row, type UpsertSpec } from '../db/index.ts';
import { WorkerError } from '../errors.ts';
import type { HttpResponse } from '../sources/http.ts';
import { addDays } from '../time.ts';
import type { JobContext } from './types.ts';

/** Appends the response to raw.api_response; counts it only when it is new. */
export async function storeRawAs(
  ctx: JobContext,
  tx: Db,
  res: HttpResponse,
  source: RawInput['source'],
  endpoint: string,
): Promise<number> {
  const raw = await insertRaw(tx, {
    source,
    accountId: ctx.accountId,
    endpoint,
    request: res.request,
    httpStatus: res.status,
    runId: ctx.runId,
    payload: res.json,
  });
  if (raw.inserted) ctx.counters.rowsRaw += 1;
  return raw.id;
}

/**
 * Cabinet days whose financial report is now loaded (core.finance_day, 0026): the marts show
 * their ledger, other days stay null. Idempotent; not counted as a change (a repeat is 0).
 */
export async function markFinanceDays(tx: Db, accountId: number, days: readonly string[]): Promise<void> {
  const uniq = [...new Set(days)];
  if (uniq.length === 0) return;
  await tx`
    insert into core.finance_day (account_id, day)
    select ${accountId}, d from unnest(${uniq}::date[]) as d
    on conflict (account_id, day) do nothing`;
}

/**
 * ops.backfill_task.source of a recompute owed to one marketplace: only the data windows of that one
 * hold it (runNextBackfill), and each marketplace has its own row for the same dates. A recompute
 * asked for by hand (or queued by an earlier version) has 'mart' and waits for the windows of both.
 */
export const martSource = (marketplace: MarketplaceId): string => `mart:${marketplace}`;

/**
 * The conflict rule of a queue row asked for again: pending anew with all its attempts, and rev tells a
 * run that is computing it at this moment to leave it queued (runNextBackfill). A recompute takes it
 * whatever its status; a data window only when it is done or failed (enqueueBackfill).
 */
export const askedAgain = (db: Db) => db`
  on conflict (source, job, window_from, window_to) do update
  set status = 'pending', attempts = 0, retry_at = null, rev = ops.backfill_task.rev + 1`;

/**
 * Queues the marts of these days; the worker computes them by itself (runNextBackfill). Call it in the
 * transaction that changes the rows. Whole months, so that the queue has one row a month whatever days
 * come. A month that is being computed at this moment is computed once more (rev).
 */
export async function queueMarts(tx: Db, marketplace: MarketplaceId, days: readonly string[]): Promise<void> {
  if (days.length === 0) return;
  await tx`
    insert into ops.backfill_task (source, job, window_from, window_to)
    select ${martSource(marketplace)}, 'mart.recompute', m, (m + interval '1 month')::date - 1
    from (select distinct date_trunc('month', d::timestamp)::date as m from unnest(${[...days]}::date[]) d) x
    order by m
    ${askedAgain(tx)}`;
}

/** Last row wins for rows with the same conflict key (one INSERT may not touch a row twice). */
export function dedupe(rows: Row[], key: readonly string[]): Row[] {
  const m = new Map<string, Row>();
  for (const r of rows) m.set(key.map((k) => String(r[k])).join('\u0001'), r);
  return [...m.values()];
}

export async function write(ctx: JobContext, tx: Db, spec: UpsertSpec, rows: Row[]): Promise<void> {
  ctx.counters.rowsUpserted += await upsert(tx, spec, dedupe(rows, spec.conflict));
}

export async function addRefs(tx: Db, accountId: number, refs: { type: string; value: string; productId: number }[]): Promise<void> {
  if (refs.length === 0) return;
  const uniq = dedupe(
    refs.map((r) => ({ t: r.type, v: r.value, p: r.productId })),
    ['t', 'v'],
  );
  await tx`
    insert into core.product_ref (account_id, ref_type, ref_value, product_id)
    select ${accountId}, t, v, p from unnest(${uniq.map((r) => String(r.t))}::text[], ${uniq.map((r) => String(r.v))}::text[],
                                             ${uniq.map((r) => Number(r.p))}::bigint[]) as x(t, v, p)
    on conflict (account_id, ref_type, ref_value) do nothing`;
}

/**
 * One page = one transaction. Counters raised inside it are rolled back with it, so
 * ops.sync_run never reports rows that were not committed.
 */
export async function inTx(ctx: JobContext, fn: (tx: Db) => Promise<void>): Promise<void> {
  const before = { ...ctx.counters };
  try {
    await ctx.sql.begin(async (tx) => {
      await fn(tx);
    });
  } catch (e) {
    ctx.counters.rowsRaw = before.rowsRaw;
    ctx.counters.rowsUpserted = before.rowsUpserted;
    throw e;
  }
}

/** Pages per paged Ozon call in one run; reaching it ends the run as partial. */
export const OZON_MAX_PAGES = 1000;

/**
 * A load that could not follow the documented continuation (the answer says there
 * is more but gives no new cursor, or the page limit is reached) ends as partial, never ok.
 */
export function markIncomplete(ctx: JobContext): void {
  ctx.outcome.status = 'partial';
}

/**
 * Continuation of a paged answer: null when there is no more; when there is more but the token
 * is empty or did not move, the run is marked partial and paging stops (null).
 */
export function nextToken(ctx: JobContext, more: boolean, next: string, current: string): string | null {
  if (!more) return null;
  if (next === '' || next === current) {
    markIncomplete(ctx);
    return null;
  }
  return next;
}

export function windowOf(ctx: JobContext): { from: string; to: string } {
  if (!ctx.from || !ctx.to) throw new WorkerError('internal');
  return { from: ctx.from, to: ctx.to };
}

export function chunks<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

export function splitWindow(from: string, to: string, maxDays: number): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (let f = from; f <= to; f = addDays(f, maxDays)) {
    const t = addDays(f, maxDays - 1);
    out.push({ from: f, to: t < to ? t : to });
  }
  return out;
}
