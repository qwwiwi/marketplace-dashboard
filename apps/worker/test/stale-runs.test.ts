// A worker killed mid-run (out of memory, a host restart) left ops.sync_run 'running' forever.
// On start the scheduler closes such runs; a run whose job lock is still held stays.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { STALE_RUN_DETAIL, runJob } from '../src/runner.ts';
import { Scheduler, loadSchedule } from '../src/scheduler.ts';
import { harness, resetDb, testDb } from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});
beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

const LOCK_NS = 20_261_127;

describe('stale running runs', () => {
  it('worker start closes dead runs as error/cancelled; a run with a live lock stays running', async () => {
    const h = await harness(db);
    await db.admin`
      insert into ops.sync_run (source, job, mode, started_at)
      values ('wb', 'wb.orders', 'hourly', '2026-11-28T16:05:00Z'), ('wb', 'wb.sales', 'hourly', '2026-11-28T16:06:00Z')`;
    // wb.sales is still running in another process: it holds the job lock.
    const live = await db.admin.reserve();
    await live`select pg_advisory_lock(${LOCK_NS}, hashtext('wb.sales'))`;
    try {
      const s = new Scheduler(h.deps, loadSchedule({ entries: [] }));
      await s.loop(async () => s.stop());
    } finally {
      await live`select pg_advisory_unlock(${LOCK_NS}, hashtext('wb.sales'))`;
      live.release();
    }
    const rows = await db.admin<{ job: string; status: string; error: string | null; error_detail: string | null; done: boolean }[]>`
      select job, status, error, error_detail, finished_at is not null as done from ops.sync_run
      where job in ('wb.orders', 'wb.sales') order by id`; // the start also queues the key checks
    expect(rows).toEqual([
      { job: 'wb.orders', status: 'error', error: 'cancelled', error_detail: STALE_RUN_DETAIL, done: true },
      { job: 'wb.sales', status: 'running', error: null, error_detail: null, done: false },
    ]);
    // The next scheduled run of the job goes through normally.
    const r = await runJob(h.deps, 'wb.orders', 'hourly');
    expect(r.status).toBe('ok');
    const running = await db.admin`select 1 from ops.sync_run where job = 'wb.orders' and status = 'running'`;
    expect(running).toHaveLength(0);
  });
});
