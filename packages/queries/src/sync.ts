// GET /sync/status, MCP get_sync_status: freshness per source, the last run of every job with
// its error code, and marketplace key expiry (docs/architecture.md 4.3 «Состояние», 9).
// mpdash_read sees only the granted columns of ops.sync_run (0008, 0011) and ops.key_status (0014).
import { z } from 'zod';

import { type Ctx, type Envelope, envelope, wrap } from './common.ts';
import type { Db } from './db.ts';
import { jobEnabled, perMarketplace } from './marketplaces.ts';
import { iso } from './util.ts';

export const SyncStatusInput = z.object({});
export type SyncStatusInput = z.infer<typeof SyncStatusInput>;

export const STALE_AFTER_HOURS = 3;
export const KEY_WARN_DAYS = 14;

export const SyncStatusData = z
  .object({
    sources: z.array(
      z.object({
        source: z.string().meta({ description: `${perMarketplace({ wb: 'wb', ozon: 'ozon, ozon_perf' }, ', ')}, mart, qa, ops` }),
        last_success_at: z.string().nullable(),
        stale: z.boolean().meta({ description: `No successful run in ${STALE_AFTER_HOURS} hours` }),
        failing_jobs: z.number().int().meta({ description: 'Jobs whose last run ended with error' }),
      }),
    ),
    jobs: z.array(
      z
        .object({
          source: z.string(),
          job: z.string(),
          status: z.enum(['running', 'ok', 'partial', 'skipped', 'error']),
          started_at: z.string(),
          finished_at: z.string().nullable(),
          last_success_at: z.string().nullable(),
          error_code: z.string().nullable().meta({ description: 'Code from the closed list of migration 0011' }),
          error_message: z.string().nullable(),
        })
        .meta({ id: 'SyncJob' }),
    ),
    keys: z.array(
      z
        .object({
          source: z.string(),
          expires_at: z.string().nullable(),
          checked_at: z.string(),
          days_left: z.number().int().nullable(),
          warning: z.boolean().meta({ description: `Expires within ${KEY_WARN_DAYS} days or already expired` }),
        })
        .meta({ id: 'KeyExpiry' }),
    ),
  })
  .meta({ id: 'SyncStatusData' });
export type SyncStatusData = z.infer<typeof SyncStatusData>;
export const SyncStatusResponse = envelope(SyncStatusData).meta({ id: 'SyncStatusResponse' });

type Status = 'running' | 'ok' | 'partial' | 'skipped' | 'error';

export async function getSyncStatus(db: Db, _input: SyncStatusInput, ctx: Ctx): Promise<Envelope<SyncStatusData>> {
  const jobsQuery = db<
    { source: string; job: string; status: Status; started_at: Date; finished_at: Date | null; last_ok: Date | null; error: string | null; message: string | null }[]
  >`
    with last as (
      select distinct on (source, job) source, job, status, started_at, finished_at, error, http_status
      from ops.sync_run order by source, job, started_at desc),
    ok as (
      select source, job, max(finished_at) as last_ok from ops.sync_run where status = 'ok' group by source, job)
    select l.source, l.job, l.status, l.started_at, l.finished_at, ok.last_ok, l.error,
           coalesce(ops.ingest_run_message(l.job, l.started_at), ops.sync_error_message(l.error, l.http_status)) as message
    from last l left join ok on ok.source = l.source and ok.job = l.job
    order by l.source, l.job`;
  const keysQuery = db<{ source: string; expires_at: Date | null; checked_at: Date }[]>`
    select source, expires_at, checked_at from ops.key_status order by source`;
  // Independent reads: awaited together.
  const [allJobs, allKeys] = await Promise.all([jobsQuery, keysQuery]);
  // Runs left from a marketplace this installation does not have are not its state.
  const jobs = allJobs.filter((j) => jobEnabled(j.source, j.job));
  const keys = allKeys.filter((k) => jobEnabled(k.source));

  const now = ctx.now.getTime();
  const bySource = new Map<string, { last: number | null; failing: number }>();
  for (const j of jobs) {
    const s = bySource.get(j.source) ?? { last: null, failing: 0 };
    if (j.last_ok) s.last = Math.max(s.last ?? 0, j.last_ok.getTime());
    if (j.status === 'error') s.failing += 1;
    bySource.set(j.source, s);
  }
  return wrap(
    db,
    null,
    {
      sources: [...bySource.entries()].map(([source, s]) => ({
        source,
        last_success_at: s.last === null ? null : new Date(s.last).toISOString(),
        stale: s.last === null || now - s.last > STALE_AFTER_HOURS * 3_600_000,
        failing_jobs: s.failing,
      })),
      jobs: jobs.map((j) => ({
        source: j.source,
        job: j.job,
        status: j.status,
        started_at: j.started_at.toISOString(),
        finished_at: iso(j.finished_at),
        last_success_at: iso(j.last_ok),
        error_code: j.error,
        error_message: j.message,
      })),
      keys: keys.map((k) => {
        const daysLeft = k.expires_at ? Math.floor((k.expires_at.getTime() - now) / 86_400_000) : null;
        return {
          source: k.source,
          expires_at: iso(k.expires_at),
          checked_at: k.checked_at.toISOString(),
          days_left: daysLeft,
          warning: daysLeft !== null && daysLeft < KEY_WARN_DAYS,
        };
      }),
    },
    ctx,
  );
}
