// Backfill (architecture 3.5): the period is cut into windows by the limits of the method and
// stored in ops.backfill_task; the scheduler runs pending tasks with the lowest priority,
// between scheduled jobs. Tasks survive a restart (running -> pending on start).
import { marketplaceOfJob } from '../../../packages/queries/src/marketplaces.ts';
import type { Sql } from './db/index.ts';
import { WorkerError } from './errors.ts';
import { askedAgain, martSource } from './jobs/common.ts';
import { log } from './log.ts';
import { DISABLED_JOB_NAMES, JOBS, ownJob, runJob, type RunResult, type WorkerDeps } from './runner.ts';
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
    case 'ozon.stocks_fbs':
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

/**
 * Jobs whose windows run newest first: the WB finance history since 29.01.2024 is ~3 years of
 * months, and oldest first the months the seller looks at would come last.
 */
const NEWEST_FIRST = new Set(['wb.finance']);

/**
 * Puts the windows into ops.backfill_task, all rows of one call in one transaction. A done/failed window
 * asked again is reset; a recompute asked again is reset whatever its status, as queueMarts does. The
 * number returned counts the new rows and the reset done/failed ones.
 */
export async function enqueueBackfill(sql: Sql, source: string, job: string, from: string, to: string, now: Date): Promise<number> {
  // The source is stored with the task and must be the job's own: «wb ozon.stocks» is a mistake.
  if (JOBS.get(job)?.source !== source || !isIsoDate(from) || !isIsoDate(to) || from > to) throw new WorkerError('internal');
  const today = mskDate(now);
  const windows = backfillWindows(job, from, to, today).filter((w) => w.from <= w.to);
  // Marts of the same range are recomputed after the data: runNextBackfill holds a mart task
  // until every data window of its marketplace over its dates is done, not by the order of ids.
  const marketplace = marketplaceOfJob(source, job);
  const first = windows.reduce<string | null>((min, w) => (min === null || w.from < min ? w.from : min), null);
  const mart = /^(wb|ozon|ozon_perf)\./.test(job) && first !== null ? backfillWindows('mart.recompute', first, to, today) : [];
  if (NEWEST_FIRST.has(job)) {
    windows.reverse();
    mart.reverse();
  }
  const n = await sql.begin(async (tx) => {
    let queued = 0;
    for (const [j, src, ws] of [
      [job, source, windows],
      ['mart.recompute', marketplace === null ? 'mart' : martSource(marketplace), mart],
    ] as const) {
      for (const w of ws) {
        const insert = tx`insert into ops.backfill_task (source, job, window_from, window_to) values (${src}, ${j}, ${w.from}, ${w.to})`;
        const res = await tx`${insert} ${askedAgain(tx)} where ops.backfill_task.status in ('done', 'error')`;
        queued += res.count;
        // A pending or running recompute was left as it is (and locked until commit): ask for it too,
        // or one computing now would end as done before these windows load. Not counted.
        if (j === 'mart.recompute' && res.count === 0) await tx`${insert} ${askedAgain(tx)}`;
      }
    }
    return queued;
  });
  log('backfill.enqueued', { job, tasks: n, window_from: from, window_to: to });
  return n;
}

const MAX_ATTEMPTS = 5;

/**
 * A task left 'running' by a stopped worker goes back to the queue. One of a marketplace this
 * installation does not have waits as it is until the setting has it again.
 */
export async function resetStaleBackfill(sql: Sql): Promise<void> {
  const res = await sql`
    update ops.backfill_task set status = 'pending'
    where status = 'running' and job <> all(${[...DISABLED_JOB_NAMES]}::text[])`;
  if (res.count > 0) log('backfill.reset', { tasks: res.count });
}

/**
 * Runs the next pending task; null when the queue is empty. Order: a mart recompute whose data is
 * final (it waits for nothing), so a loaded month shows without waiting for the rest of the
 * history; then by id, except that the windows of a NEWEST_FIRST job take the place of its
 * first queued window and run newest first – also those queued oldest first before this rule.
 *
 * A mart recompute is never given up: the figures of its days are wrong until it went through. A
 * failed one waits (retry_at) and keeps nothing else from running. One left 'running' by a worker that
 * died is taken over; if that worker is alive, the lock of the job is busy and it waits as well.
 */
export async function runNextBackfill(deps: WorkerDeps, only: 'mart.recompute' | null = null): Promise<RunResult | null> {
  const jobs = [...JOBS.keys()].filter((j) => ownJob(deps, j));
  const got = await deps.sql<{ id: string; job: string; window_from: string; window_to: string; rev: number }[]>`
    update ops.backfill_task set status = 'running', attempts = least(attempts + 1, 1000)
    where id = (
      select t.id from ops.backfill_task t
      where (t.status = 'pending' or (t.status = 'error' and t.attempts < ${MAX_ATTEMPTS}) or (t.status <> 'done' and t.job = 'mart.recompute'))
        and (t.retry_at is null or t.retry_at <= now())
        and (${only}::text is null or t.job = ${only})
        -- A task of a marketplace this installation does not have, or of Ozon in ingest mode,
        -- stays as it is and holds nothing.
        and t.job = any(${jobs}::text[])
        -- A mart recompute waits while any data window of its marketplace over its dates can still
        -- load (pending, running, or failed with attempts left), whatever the ids (a re-enqueued
        -- mart task keeps its old, lower id). A window that failed for good (no attempts left)
        -- no longer holds it: otherwise one dead task would block every later recompute.
        -- A window of the other marketplace never holds it: nobody may be there to run it (WB
        -- beside a worker that only reads the collector), and its own recompute stays queued.
        and not (t.job = 'mart.recompute' and exists (
          select 1 from ops.backfill_task d
          where d.job <> 'mart.recompute' and d.job = any(${jobs}::text[])
            and (d.status in ('pending', 'running') or (d.status = 'error' and d.attempts < ${MAX_ATTEMPTS}))
            -- t.source as martSource writes it; 'mart' alone waits for every marketplace.
            and t.source in ('mart', 'mart:' || case d.source when 'ozon_perf' then 'ozon' else d.source end)
            and d.window_from <= t.window_to and d.window_to >= t.window_from))
      order by (t.job = 'mart.recompute') desc,
               case when t.job = any(${[...NEWEST_FIRST]}::text[]) then (
                 select min(q.id) from ops.backfill_task q
                 where q.job = t.job and (q.status = 'pending' or (q.status = 'error' and q.attempts < ${MAX_ATTEMPTS})))
               else t.id end,
               case when t.job = any(${[...NEWEST_FIRST]}::text[]) then t.window_from end desc nulls last,
               t.id
      limit 1 for update skip locked)
    returning id, job, window_from::text, window_to::text, rev`;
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
    // Asked for again while it ran (rev): it stays queued, the rows may have changed after it read them.
    const wait = task.job === 'mart.recompute' && status !== 'done';
    await deps.sql`
      update ops.backfill_task set status = ${status},
        retry_at = case when ${wait}::boolean then now() + least(power(2, attempts - 1), 30) * interval '1 minute' end
      where id = ${task.id} and rev = ${task.rev}`;
  }
}
