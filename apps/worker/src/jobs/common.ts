// Helpers shared by the marketplace jobs (WB, Ozon Seller, Ozon Performance).
// Each page is written in one transaction: raw response + core upsert + cursor (architecture 3.4).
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
