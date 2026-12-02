// Scheduler of `worker run`: cron entries from config/schedule.json in Moscow time; jobs run
// one after another (one process, one queue); backfill tasks only when the queue is empty.
import { readFileSync } from 'node:fs';

import { z } from 'zod';

import { resetStaleBackfill, runNextBackfill } from './backfill.ts';
import { parseCron, type Cron } from './cron.ts';
import type { JobParams, Mode } from './jobs/types.ts';
import { log } from './log.ts';
import { JOBS, runJob, type WorkerDeps } from './runner.ts';

const scheduleSchema = z.object({
  comment: z.string().optional(),
  entries: z.array(
    z.object({
      cron: z.string(),
      mode: z.enum(['hourly', 'nightly']),
      jobs: z.array(
        z.object({
          job: z.string().refine((j) => JOBS.has(j), 'unknown job'),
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
    runs: e.jobs.map((j) => ({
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

const key = (r: ScheduledRun): string => `${r.job}|${r.mode}|${JSON.stringify(r.params)}`;

export class Scheduler {
  private readonly queue: ScheduledRun[] = [];
  private lastMinute = -1;
  private stopped = false;
  private readonly deps: WorkerDeps;
  private readonly schedule: Schedule;

  constructor(deps: WorkerDeps, schedule: Schedule) {
    this.deps = deps;
    this.schedule = schedule;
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
        if (!queued.has(key(r))) {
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

  stop(): void {
    this.stopped = true;
  }

  async loop(sleep: (ms: number) => Promise<void>): Promise<void> {
    await resetStaleBackfill(this.deps.sql);
    log('worker.start');
    while (!this.stopped) {
      this.tick(this.deps.now());
      let worked = false;
      try {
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
