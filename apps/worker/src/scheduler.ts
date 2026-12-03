// Scheduler of `worker run`: cron entries from config/schedule.json in Moscow time; jobs run
// one after another (one process, one queue); backfill tasks only when the queue is empty.
import { readFileSync } from 'node:fs';

import { z } from 'zod';

import { hasMarketplace, type MarketplaceId } from '../../../packages/queries/src/marketplaces.ts';
import { resetStaleBackfill, runNextBackfill } from './backfill.ts';
import { parseCron, type Cron } from './cron.ts';
import type { JobParams, Mode } from './jobs/types.ts';
import { log } from './log.ts';
import { JOBS, JOB_NAMES, failStaleRuns, ownJob, runJob, type WorkerDeps } from './runner.ts';

const scheduleSchema = z.object({
  comment: z.string().optional(),
  entries: z.array(
    z.object({
      cron: z.string(),
      mode: z.enum(['hourly', 'nightly']),
      jobs: z.array(
        z.object({
          job: z.string().refine((j) => JOB_NAMES.has(j), 'unknown job'),
          days: z.number().int().min(1).max(366).optional(),
          period: z.enum(['daily', 'weekly']).optional(),
        }),
      ),
    }),
  ),
});

export interface ScheduledRun {
  job: string;
  mode: Mode;
  params: JobParams;
}

export interface Schedule {
  due(at: Date): ScheduledRun[];
}

export function loadSchedule(json: unknown): Schedule {
  const cfg = scheduleSchema.parse(json);
  const entries: { cron: Cron; runs: ScheduledRun[] }[] = cfg.entries.map((e) => ({
    cron: parseCron(e.cron),
    // The file names the jobs of both marketplaces: this installation plans its own.
    runs: e.jobs.filter((j) => JOBS.has(j.job)).map((j) => ({
      job: j.job,
      mode: e.mode,
      params: { ...(j.days ? { days: j.days } : {}), ...(j.period ? { period: j.period } : {}) },
    })),
  }));
  return {
    due(at) {
      return entries.filter((e) => e.cron.matches(at)).flatMap((e) => e.runs);
    },
  };
}

export function loadScheduleFile(path: string): Schedule {
  return loadSchedule(JSON.parse(readFileSync(path, 'utf8')));
}

/** ops.key_status source -> the job that writes it (both in the 03:30 entry of schedule.json). */
const ALL_KEY_CHECKS: readonly (readonly [MarketplaceId, string])[] = [
  ['wb', 'ops.check_keys'],
  ['ozon', 'ozon.key_expiry'],
];
const KEY_CHECKS = ALL_KEY_CHECKS.filter(([m]) => hasMarketplace(m));

/** Time between two looks at the collector's data (src/ingest). */
const INGEST_EVERY_MS = 60_000;

/** The ingest loop as the scheduler sees it. */
export interface IngestPass {
  pass(): Promise<boolean>;
  stop(): void;
}

const key = (r: ScheduledRun): string => `${r.job}|${r.mode}|${JSON.stringify(r.params)}`;

export class Scheduler {
  private readonly queue: ScheduledRun[] = [];
  private lastMinute = -1;
  private stopped = false;
  private readonly deps: WorkerDeps;
  private readonly schedule: Schedule;
  private readonly ingest: IngestPass | null;
  private lastIngest = -Infinity;

  constructor(deps: WorkerDeps, schedule: Schedule, ingest: IngestPass | null = null) {
    this.deps = deps;
    this.schedule = schedule;
    this.ingest = ingest;
  }

  /**
   * Adds runs due in every minute since the last tick (each minute fires once), so a minute
   * passed while a long job was running is not lost; at most the last 3 hours are caught up.
   */
  tick(at: Date): void {
    const minute = Math.floor(at.getTime() / 60_000);
    if (minute <= this.lastMinute) return;
    const first = this.lastMinute < 0 ? minute : Math.max(this.lastMinute + 1, minute - 180);
    this.lastMinute = minute;
    const queued = new Set(this.queue.map(key));
    for (let m = first; m <= minute; m++) {
      for (const r of this.schedule.due(new Date(m * 60_000))) {
        if (!queued.has(key(r)) && ownJob(this.deps, r.job)) {
          this.queue.push(r);
          queued.add(key(r));
        }
      }
    }
  }

  /** One step: the next scheduled run, or one backfill task if nothing is queued. */
  async step(): Promise<boolean> {
    const next = this.queue.shift();
    if (next) {
      await runJob(this.deps, next.job, next.mode, next.params);
      return true;
    }
    // A skipped task (its lock is busy) is not progress: the loop sleeps instead of spinning.
    const r = await runNextBackfill(this.deps);
    return r !== null && !r.lockBusy;
  }

  pending(): number {
    return this.queue.length;
  }

  /** Names of the queued jobs, in order. */
  queued(): string[] {
    return this.queue.map((r) => r.job);
  }

  /**
   * Key expiry checks of the nightly entry (ops.check_keys, ozon.key_expiry) that have no check
   * in the last 24 hours are queued at start: a worker deployed after 03:30 MSK, or down at
   * 03:30, would show «Сроки ключей ещё не проверялись» for a whole day.
   * Returns the jobs queued.
   */
  async catchUpKeyChecks(): Promise<string[]> {
    // The worker's clock, as the checks write checked_at with it.
    const since = new Date(this.deps.now().getTime() - 24 * 60 * 60_000).toISOString();
    const fresh = await this.deps.sql<{ source: string }[]>`
      select source from ops.key_status where checked_at > ${since}::timestamptz`;
    const have = new Set(fresh.map((r) => r.source));
    const queued = new Set(this.queue.map(key));
    const out: string[] = [];
    for (const [source, job] of KEY_CHECKS) {
      const run: ScheduledRun = { job, mode: 'nightly', params: {} };
      if (have.has(source) || queued.has(key(run)) || !ownJob(this.deps, job)) continue;
      this.queue.push(run);
      out.push(job);
    }
    return out;
  }

  stop(): void {
    this.stopped = true;
    this.ingest?.stop();
  }

  /** One look at the collector's data, at most once a minute, between two jobs. */
  private async ingestStep(): Promise<void> {
    const now = Date.now();
    if (!this.ingest || now - this.lastIngest < INGEST_EVERY_MS) return;
    this.lastIngest = now;
    await this.ingest.pass();
  }

  async loop(sleep: (ms: number) => Promise<void>): Promise<void> {
    // A worker that died mid-run (OOM, kill) left its run 'running' and its task 'running'.
    await failStaleRuns(this.deps.sql);
    await resetStaleBackfill(this.deps.sql);
    log('worker.start');
    try {
      const jobs = await this.catchUpKeyChecks();
      if (jobs.length > 0) log('keys.catch_up', { tasks: jobs.length });
    } catch {
      // A DB outage here: the 03:30 run still checks the keys.
    }
    while (!this.stopped) {
      this.tick(this.deps.now());
      let worked = false;
      try {
        await this.ingestStep();
        worked = await this.step();
      } catch {
        // runJob already recorded the run; a DB outage here is retried on the next tick.
        worked = false;
      }
      if (!worked) await sleep(15_000);
    }
    log('worker.stop');
  }
}
