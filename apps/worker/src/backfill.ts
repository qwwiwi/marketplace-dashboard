// Backfill (architecture 3.5): the period is cut into windows by the limits of the method and
// stored in ops.backfill_task; the scheduler runs pending tasks with the lowest priority,
// between scheduled jobs. Tasks survive a restart (running -> pending on start).
import type { Sql } from './db/index.ts';
import { WorkerError } from './errors.ts';
import { log } from './log.ts';
import { JOBS, runJob, type RunResult, type WorkerDeps } from './runner.ts';
import { WB_FINANCE_START } from './sources/wb/endpoints.ts';
import { addDays, isIsoDate, mskDate } from './time.ts';

export interface Window {
  from: string;
  to: string;
}

function byDays(from: string, to: string, n: number): Window[] {
  const out: Window[] = [];
  for (let f = from; f <= to; f = addDays(f, n)) {
    const t = addDays(f, n - 1);
    out.push({ from: f, to: t < to ? t : to });
  }
  return out;
}

function byMonths(from: string, to: string): Window[] {
  const out: Window[] = [];
  let f = from;
  while (f <= to) {
    const [y, m] = f.split('-').map(Number) as [number, number];
    const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const end = addDays(nextMonth, -1);
    out.push({ from: f, to: end < to ? end : to });
    f = nextMonth;
  }
  return out;
}

const maxDate = (a: string, b: string): string => (a > b ? a : b);

/**
 * Windows for one backfill request. Depths: orders and sales 90 days, finance
 * since 29.01.2024 by month, funnel 7 days, ads by 31 days (depth not documented).
 * Ozon (architecture 3.5): windows of 1 month until the M0 check, analytics/data not deeper
 * than 3 months (no Premium, ozon-seller.md 2), Performance by 31 days (ozon-performance.md 4).
 */
export function backfillWindows(job: string, from: string, to: string, today: string): Window[] {
  const t = to > today ? today : to;
  switch (job) {
    case 'wb.orders':
    case 'wb.sales':
      return [{ from: maxDate(from, addDays(today, -89)), to: t }];
    case 'wb.finance':
      return byMonths(maxDate(from, WB_FINANCE_START), t);
    case 'wb.funnel':
      return [{ from: maxDate(from, addDays(today, -6)), to: t }];
    case 'wb.order_feed':
      return [{ from: maxDate(from, addDays(today, -30)), to: t }];
    case 'wb.ads':
    case 'wb.ad_costs':
    case 'wb.returns':
    case 'mart.recompute':
      return byDays(from, t, 31);
    case 'wb.storage':
      return byDays(from, t, 8);
    case 'wb.feedbacks':
    case 'ozon.postings_fbo':
    case 'ozon.postings_fbs':
    case 'ozon.finance':
    case 'ozon.returns':
    case 'ozon.reviews':
    case 'ozon.realization':
      return byMonths(from, t);
    case 'ozon.analytics':
      return byMonths(maxDate(from, addDays(today, -92)), t);
    case 'ozon_perf.ads':
      return byDays(from, t, 31);
    case 'ozon.products':
    case 'ozon.prices':
    case 'ozon.stocks':
    case 'ozon.key_expiry':
      return [{ from: today, to: today }];
    case 'wb.cards':
    case 'wb.prices':
    case 'wb.stocks':
      return [{ from: today, to: today }]; // no history in the API: one full pass
    default:
      throw new WorkerError('internal');
  }
}

/** Puts the windows into ops.backfill_task (a done/failed window asked again is reset). */
export async function enqueueBackfill(sql: Sql, source: string, job: string, from: string, to: string, now: Date): Promise<number> {
  if (!JOBS.has(job) || !isIsoDate(from) || !isIsoDate(to) || from > to) throw new WorkerError('internal');
  const today = mskDate(now);
  const windows = backfillWindows(job, from, to, today).filter((w) => w.from <= w.to);
  // Marts of the same range are recomputed after the data: runNextBackfill holds a mart task
  // until every data window over its dates is done, not by the order of ids.
  const mart = /^(wb|ozon|ozon_perf)\./.test(job) && windows.length > 0 ? backfillWindows('mart.recompute', windows[0]?.from ?? from, to, today) : [];
  let n = 0;
  for (const [j, src, ws] of [
    [job, source, windows],
    ['mart.recompute', 'mart', mart],
  ] as const) {
    for (const w of ws) {
      const res = await sql`
        insert into ops.backfill_task (source, job, window_from, window_to)
        values (${src}, ${j}, ${w.from}, ${w.to})
        on conflict (source, job, window_from, window_to) do update set status = 'pending', attempts = 0
        where ops.backfill_task.status in ('done', 'error')`;
      n += res.count;
    }
  }
  log('backfill.enqueued', { job, tasks: n, window_from: from, window_to: to });
  return n;
}

const MAX_ATTEMPTS = 5;

/** A task left 'running' by a stopped worker goes back to the queue. */
export async function resetStaleBackfill(sql: Sql): Promise<void> {
  const res = await sql`update ops.backfill_task set status = 'pending' where status = 'running'`;
  if (res.count > 0) log('backfill.reset', { tasks: res.count });
}

/** Runs the oldest pending task; null when the queue is empty. */
export async function runNextBackfill(deps: WorkerDeps): Promise<RunResult | null> {
  const got = await deps.sql<{ id: string; job: string; window_from: string; window_to: string }[]>`
    update ops.backfill_task set status = 'running', attempts = attempts + 1
    where id = (
      select t.id from ops.backfill_task t
      where (t.status = 'pending' or (t.status = 'error' and t.attempts < ${MAX_ATTEMPTS}))
        -- A mart recompute waits while any data window over its dates can still
        -- load (pending, running, or failed with attempts left), whatever the ids (a re-enqueued
        -- mart task keeps its old, lower id). A window that failed for good (no attempts left)
        -- no longer holds it: otherwise one dead task would block every later recompute.
        and not (t.job = 'mart.recompute' and exists (
          select 1 from ops.backfill_task d
          where d.job <> 'mart.recompute'
            and (d.status in ('pending', 'running') or (d.status = 'error' and d.attempts < ${MAX_ATTEMPTS}))
            and d.window_from <= t.window_to and d.window_to >= t.window_from))
      order by t.id limit 1 for update skip locked)
    returning id, job, window_from::text, window_to::text`;
  const task = got[0];
  if (!task) return null;
  let status: 'done' | 'error' | 'pending' = 'error';
  try {
    const r = await runJob(deps, task.job, 'backfill', {
      from: task.window_from,
      to: task.window_to,
      ...(task.job === 'wb.cards' ? { full: true } : {}),
    });
    // A busy lock goes back to the queue as is; a skip decided by the job itself (no access,
    // nothing to sync) is done – otherwise it would block the queue forever. partial (time
    // limit) counts as a failed attempt, so a window that never fits stops after MAX_ATTEMPTS.
    status = r.lockBusy ? 'pending' : r.status === 'ok' || r.status === 'skipped' ? 'done' : 'error';
    return r;
  } finally {
    await deps.sql`update ops.backfill_task set status = ${status} where id = ${task.id}`;
  }
}
