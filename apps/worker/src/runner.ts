// Runs one job: advisory lock per job (architecture 3.1), an ops.sync_run row, a time limit
// (3.3: not finished in time -> partial, the cursor only covers committed pages) and the
// closed error-code list (0011). The thrown value itself never reaches SQL or the logs; only
// the cleaned error answer of the marketplace is kept, in error_detail (0016).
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

export const JOBS: ReadonlyMap<string, JobDef> = new Map(
  [...WB_JOBS, ...OZON_JOBS, ...OZON_PERF_JOBS, MART_JOB, ...QA_JOBS, ...OPS_JOBS].map((j) => [j.name, j]),
);

/** Namespace of our advisory locks (first key of pg_try_advisory_lock(int, int)). */
const LOCK_NS = 20_261_127;

export interface WorkerDeps {
  sql: Sql;
  wb: WbApi;
  ozon: OzonSellerApi;
  ozonPerf: OzonApi;
  /** WB cabinet. */
  accountId: number;
  /** Ozon cabinet (Seller + Performance); created on the first Ozon job when not set. */
  ozonAccountId?: number;
  ozonAccountName?: string;
  /** Stable unique key of the Ozon cabinet (Seller Client-Id): core.account.external_id. */
  ozonAccountKey?: () => string;
  now: () => Date;
  wbKeyFile: string;
  jobTimeoutMs: number;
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

/** WB jobs (and mart/qa/ops) get the WB cabinet; ozon.* and ozon_perf.* the Ozon cabinet. */
async function accountFor(deps: WorkerDeps, job: JobDef): Promise<number> {
  if (job.source !== 'ozon' && job.source !== 'ozon_perf') return deps.accountId;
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

  try {
    await deps.sql`
      update ops.sync_run set
        status = ${status}, finished_at = now(), rows_raw = ${ctx.counters.rowsRaw},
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
