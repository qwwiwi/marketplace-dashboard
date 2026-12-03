// Runs one job: advisory lock per job (architecture 3.1), an ops.sync_run row, a time limit
// (3.3: not finished in time -> partial, the cursor only covers committed pages) and the
// closed error-code list (0011). The thrown value itself never reaches SQL or the logs; only
// the cleaned error answer of the marketplace is kept, in error_detail (0016).
import { jobEnabled, marketplaceOfJob } from '../../../packages/queries/src/marketplaces.ts';
import { ensureAccountByKey, type Sql } from './db/index.ts';
import { WorkerError, probeError, toWorkerError, type ErrorCode } from './errors.ts';
import { MART_JOB } from './jobs/mart.ts';
import { OPS_JOBS } from './jobs/ops.ts';
import { QA_JOBS } from './jobs/qa.ts';
import type { JobContext, JobDef, JobParams, Mode } from './jobs/types.ts';
import { OZON_JOBS } from './jobs/ozon.ts';
import { OZON_PERF_JOBS } from './jobs/ozon-perf.ts';
import { WB_JOBS } from './jobs/wb.ts';
import { log } from './log.ts';
import type { OzonApi, OzonSellerApi } from './sources/ozon/api.ts';
import type { WbApi } from './sources/wb/api.ts';
import { addDays, mskDate, mskDayStart } from './time.ts';

const ALL_JOBS: readonly JobDef[] = [...WB_JOBS, ...OZON_JOBS, ...OZON_PERF_JOBS, MART_JOB, ...QA_JOBS, ...OPS_JOBS];

/** Every job name the code knows: the schedule file is one for all installations. */
export const JOB_NAMES: ReadonlySet<string> = new Set(ALL_JOBS.map((j) => j.name));

/**
 * The jobs of this installation. A job of a marketplace it does not have is not here, so it
 * cannot be planned, queued, retried, started by hand or recorded.
 */
export const JOBS: ReadonlyMap<string, JobDef> = new Map(ALL_JOBS.filter((j) => jobEnabled(j.source, j.name)).map((j) => [j.name, j]));

/** The jobs it does not have: what they left in the database is not touched, not even at start. */
export const DISABLED_JOB_NAMES: readonly string[] = [...JOB_NAMES].filter((name) => !JOBS.has(name));

/** Namespace of our advisory locks (first key of pg_try_advisory_lock(int, int)). */
const LOCK_NS = 20_261_127;

export interface WorkerDeps {
  sql: Sql;
  wb: WbApi;
  ozon: OzonSellerApi;
  ozonPerf: OzonApi;
  /** WB cabinet; null in an installation without WB. */
  accountId: number | null;
  /** Ozon cabinet (Seller + Performance); created on the first Ozon job when not set. */
  ozonAccountId?: number;
  ozonAccountName?: string;
  /** Stable unique key of the Ozon cabinet (Seller Client-Id): core.account.external_id. */
  ozonAccountKey?: () => string;
  now: () => Date;
  wbKeyFile: string;
  jobTimeoutMs: number;
  /** Ozon data comes from a collector (src/ingest): no Ozon job is planned or queued here. */
  ozonIngest?: boolean;
  /** Time a successful run is recorded with, when it is not the moment it ended (src/ingest). */
  finishedAt?: () => Date;
}

/** The jobs this worker starts by itself: in ingest mode the Ozon ones run only on a unit. */
export function ownJob(deps: Pick<WorkerDeps, 'ozonIngest'>, name: string): boolean {
  const job = JOBS.get(name);
  return job !== undefined && !(deps.ozonIngest === true && (job.source === 'ozon' || job.source === 'ozon_perf'));
}

export type RunStatus = 'ok' | 'partial' | 'skipped' | 'error';

export interface RunResult {
  runId: number | null;
  status: RunStatus;
  rowsRaw: number;
  rowsUpserted: number;
  error: ErrorCode | null;
  httpStatus: number | null;
  /** Skipped because another copy of the job holds its lock (not a skip decided by the job). */
  lockBusy: boolean;
}

/** Window of a run in Moscow dates, clamped to the depth of the source. */
export function resolveWindow(job: JobDef, mode: Mode, params: JobParams, now: Date): { from: string; to: string } | null {
  const today = mskDate(now);
  let from: string;
  let to: string;
  if (params.from) {
    from = params.from;
    to = params.to ?? today;
  } else {
    const days = params.days ?? job.defaultDays?.[mode];
    if (!days) return null;
    from = addDays(today, -(days - 1));
    to = today;
  }
  const min = job.minDate?.(today);
  if (min && from < min) from = min;
  if (to > today) to = today;
  return { from, to };
}

/** error_detail of a run closed by failStaleRuns (error = 'cancelled', a code of the closed list). */
export const STALE_RUN_DETAIL = 'worker restarted: the run was interrupted before it finished';

/**
 * Runs left 'running' by a worker that died (out of memory, kill) are closed as
 * error / cancelled, so status pages and the next schedule do not see them as in progress.
 * A run whose job lock is still held (a `worker job` process alive next to the scheduler)
 * is left alone: the advisory lock tells a live run from a dead one. So are the runs of a
 * marketplace this installation does not have. Returns the count.
 */
export async function failStaleRuns(sql: Sql): Promise<number> {
  const n = await sql.begin(async (tx) => {
    const res = await tx`
      update ops.sync_run set status = 'error', error = 'cancelled', error_detail = ${STALE_RUN_DETAIL}, finished_at = now()
      where status = 'running' and job <> all(${[...DISABLED_JOB_NAMES]}::text[])
        and pg_try_advisory_xact_lock(${LOCK_NS}, hashtext(job))`;
    return res.count;
  });
  if (n > 0) log('job.stale_closed', { tasks: n });
  return n;
}

export async function runJob(deps: WorkerDeps, name: string, mode: Mode, params: JobParams = {}): Promise<RunResult> {
  const job = JOBS.get(name);
  if (!job) throw new WorkerError('internal');
  const started = Date.now();
  const window = resolveWindow(job, mode, params, deps.now());

  const lockConn = await deps.sql.reserve();
  try {
    const got = await lockConn<{ ok: boolean }[]>`select pg_try_advisory_lock(${LOCK_NS}, hashtext(${name})) as ok`;
    if (!got[0]?.ok) {
      // Another copy of this job is running: record the skip and leave.
      const ins = await deps.sql<{ id: string }[]>`
        insert into ops.sync_run (source, job, mode, status, finished_at)
        values (${job.source}, ${name}, ${mode}, 'skipped', now()) returning id`;
      log('job.skipped', { job: name, mode });
      return { runId: Number(ins[0]?.id ?? 0), status: 'skipped', rowsRaw: 0, rowsUpserted: 0, error: null, httpStatus: null, lockBusy: true };
    }
    try {
      return await runLocked(deps, job, mode, params, window, started);
    } finally {
      await lockConn`select pg_advisory_unlock(${LOCK_NS}, hashtext(${name}))`;
    }
  } finally {
    lockConn.release();
  }
}

/** WB jobs get the WB cabinet, ozon.* and ozon_perf.* the Ozon cabinet; mart, qa and ops jobs of no marketplace read none. */
async function accountFor(deps: WorkerDeps, job: JobDef): Promise<number> {
  const marketplace = marketplaceOfJob(job.source, job.name);
  if (marketplace !== 'ozon') {
    if (deps.accountId !== null) return deps.accountId;
    if (marketplace === null) return 0;
    throw new WorkerError('internal');
  }
  if (deps.ozonAccountId !== undefined) return deps.ozonAccountId;
  // Created atomically by its Client-Id: parallel first runs of Seller and
  // Performance jobs end in the same row.
  if (!deps.ozonAccountKey) throw new WorkerError('internal');
  deps.ozonAccountId = await ensureAccountByKey(deps.sql, 'ozon', deps.ozonAccountKey(), deps.ozonAccountName ?? 'Ozon');
  return deps.ozonAccountId;
}

async function runLocked(
  deps: WorkerDeps,
  job: JobDef,
  mode: Mode,
  params: JobParams,
  window: { from: string; to: string } | null,
  started: number,
): Promise<RunResult> {
  const accountId = await accountFor(deps, job);
  const ins = await deps.sql<{ id: string }[]>`
    insert into ops.sync_run (source, job, mode, window_from, window_to)
    values (${job.source}, ${job.name}, ${mode},
            ${window ? mskDayStart(window.from).toISOString() : null},
            ${window ? mskDayStart(addDays(window.to, 1)).toISOString() : null})
    returning id`;
  const runId = Number(ins[0]?.id ?? 0);
  log('job.start', { job: job.name, mode, run_id: runId, ...(window ? { window_from: window.from, window_to: window.to } : {}) });

  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort(new DOMException('job time limit', 'TimeoutError'));
  }, deps.jobTimeoutMs);

  const ctx: JobContext = {
    sql: deps.sql,
    wb: deps.wb,
    ozon: deps.ozon,
    ozonPerf: deps.ozonPerf,
    accountId,
    runId,
    mode,
    params,
    from: window?.from ?? null,
    to: window?.to ?? null,
    now: deps.now,
    signal: ac.signal,
    counters: { rowsRaw: 0, rowsUpserted: 0 },
    outcome: {},
    wbKeyFile: deps.wbKeyFile,
  };

  let status: RunStatus = 'ok';
  let error: ErrorCode | null = null;
  let httpStatus: number | null = null;
  let detail: string | null = null;
  try {
    await job.run(ctx);
    if (ctx.outcome.status) status = ctx.outcome.status;
  } catch (e) {
    const we = timedOut ? new WorkerError('timeout') : toWorkerError(e);
    if (we.code === 'internal' || we.code === 'db_error') probeError(e);
    error = we.code;
    httpStatus = we.httpStatus;
    detail = we.detail;
    const committed = ctx.counters.rowsRaw + ctx.counters.rowsUpserted > 0;
    status = (we.code === 'timeout' || we.code === 'cancelled') && committed ? 'partial' : 'error';
  } finally {
    clearTimeout(timer);
  }

  const finishedAt = status === 'ok' && deps.finishedAt ? deps.finishedAt().toISOString() : null;
  try {
    await deps.sql`
      update ops.sync_run set
        status = ${status}, finished_at = coalesce(${finishedAt}::timestamptz, now()), rows_raw = ${ctx.counters.rowsRaw},
        rows_upserted = ${ctx.counters.rowsUpserted}, error = ${error}, http_status = ${httpStatus},
        error_detail = ${detail},
        window_from = coalesce(${ctx.from ? mskDayStart(ctx.from).toISOString() : null}::timestamptz, window_from),
        window_to = coalesce(${ctx.to ? mskDayStart(addDays(ctx.to, 1)).toISOString() : null}::timestamptz, window_to)
      where id = ${runId}`;
  } catch {
    log('job.finish', { job: job.name, run_id: runId, status: 'error', code: 'db_error' });
    return { runId, status: 'error', rowsRaw: ctx.counters.rowsRaw, rowsUpserted: ctx.counters.rowsUpserted, error: 'db_error', httpStatus, lockBusy: false };
  }
  log('job.finish', {
    job: job.name,
    mode,
    run_id: runId,
    status,
    ...(error ? { code: error } : {}),
    http_status: httpStatus,
    rows_raw: ctx.counters.rowsRaw,
    rows_upserted: ctx.counters.rowsUpserted,
    duration_ms: Date.now() - started,
  });
  return { runId, status, rowsRaw: ctx.counters.rowsRaw, rowsUpserted: ctx.counters.rowsUpserted, error, httpStatus, lockBusy: false };
}
