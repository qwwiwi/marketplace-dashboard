// MPDASH_MARKETPLACES in the worker: with one marketplace no job of the other one is planned, run,
// retried or recorded, and nothing waits for it.
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';

import { resetDb, testDb } from './helpers.ts';

const run = promisify(execFile);
const db = testDb();
const SCHEDULE = join(import.meta.dirname, '..', 'config', 'schedule.json');

beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

/** The worker modules as a service with this setting loads them. */
async function worker(marketplaces: 'wb' | 'ozon' | 'wb,ozon') {
  vi.resetModules();
  vi.stubEnv('MPDASH_MARKETPLACES', marketplaces);
  const { harness } = await import('./helpers.ts');
  const { Scheduler, loadSchedule, loadScheduleFile } = await import('../src/scheduler.ts');
  const { enqueueBackfill, runNextBackfill } = await import('../src/backfill.ts');
  const { runJob } = await import('../src/runner.ts');
  const h = await harness(db);
  /** The start of `worker run` (recovery, key checks, the backfill queue) until it goes idle. */
  const start = async (): Promise<void> => {
    const s = new Scheduler(h.deps, loadSchedule({ entries: [] }));
    await s.loop(async () => s.stop());
  };
  return { ...h, schedule: loadScheduleFile(SCHEDULE), Scheduler, enqueueBackfill, runNextBackfill, runJob, start };
}

const runs = (): Promise<{ source: string; job: string; status: string }[]> =>
  db.admin`select source, job, status from ops.sync_run order by id`;

describe.each([
  { own: 'ozon', other: 'wb', otherJob: /^wb\.|^ops\.check_keys$|^qa\.wb_/, otherSources: ['wb'] },
  { own: 'wb', other: 'ozon', otherJob: /^ozon/, otherSources: ['ozon', 'ozon_perf'] },
] as const)('an installation with $own only', ({ own, other, otherJob, otherSources }) => {
  it(`a full nightly, hourly, weekly and monthly schedule leaves no run, account or call of ${other}`, async () => {
    const w = await worker(own);
    const s = new w.Scheduler(w.deps, w.schedule);
    await s.catchUpKeyChecks();
    // 03:30 every night, :05 and :35 of an even hour, Monday 05:00, the 5th at 06:00 (Moscow).
    for (const at of ['2026-11-27T00:30:00Z', '2026-11-27T08:05:00Z', '2026-11-27T08:35:00Z', '2026-11-30T02:00:00Z', '2026-12-05T03:00:00Z']) {
      s.tick(new Date(at));
      while (s.pending() > 0) await s.step();
    }
    const got = await runs();
    expect(got.length).toBeGreaterThan(20);
    expect(got.filter((r) => otherJob.test(r.job))).toEqual([]);
    const n = await db.admin<{ n: number }[]>`select count(*)::int as n from ops.sync_run where source = any(${[...otherSources]}::text[])`;
    expect(n).toEqual([{ n: 0 }]);
    expect(own === 'ozon' ? w.wb.calls : w.oz.calls).toEqual([]);
    expect(await db.admin`select marketplace::text as marketplace from core.account`).toEqual([{ marketplace: own }]);
    expect(await db.admin`select source from ops.key_status where source <> ${own}`).toEqual([]);
    // The jobs of the own marketplace and the marts did run.
    expect(got.filter((r) => r.source === own && r.status === 'ok').length).toBeGreaterThan(8);
    expect(got.filter((r) => r.job === 'mart.recompute').every((r) => r.status === 'ok')).toBe(true);
    // The nightly checks look only at the own marketplace: its stocks are fresh.
    expect((await w.runJob(w.deps, 'qa.stocks_fresh', 'manual')).status).toBe('ok');
    await db.admin`update ops.key_status set expires_at = now() + interval '100 days'`;
    if (own === 'wb') await db.admin`insert into ops.key_status (source, expires_at, checked_at) values ('wb', now() + interval '100 days', now()) on conflict (source) do update set expires_at = excluded.expires_at`;
    expect((await w.runJob(w.deps, 'qa.key_expiry', 'manual')).status).toBe('ok');
  });

  it(`what ${other} left in the database is not retried and holds no mart`, async () => {
    await db.admin`insert into core.account (marketplace, name) values ('wb', 'Old'), ('ozon', 'Old')`;
    const left = other === 'wb' ? 'wb.orders' : 'ozon.returns';
    await db.admin`
      insert into ops.backfill_task (source, job, window_from, window_to, status)
      values (${other}, ${left}, '2026-11-01', '2026-11-20', 'pending'), ('mart', 'mart.recompute', '2026-11-01', '2026-11-20', 'pending')`;
    // Orders of the other marketplace without marts: no hole of this installation.
    await db.admin`
      insert into core.order_line (account_id, marketplace, order_key, ordered_at, quantity, status)
      select id, marketplace, 'old', '2026-11-10T09:00:00Z', 1, 'ordered' from core.account where marketplace::text = ${other}`;
    const w = await worker(own);
    expect((await w.runJob(w.deps, 'qa.mart_gaps', 'manual')).status).toBe('skipped');
    expect((await w.runNextBackfill(w.deps))?.status).toBe('ok');
    expect(await w.runNextBackfill(w.deps)).toBeNull();
    expect((await runs()).map((r) => r.job)).toEqual(['qa.mart_gaps', 'mart.recompute']);
    expect(await db.admin`select job, status, attempts from ops.backfill_task order by id`).toEqual([
      { job: left, status: 'pending', attempts: 0 },
      { job: 'mart.recompute', status: 'done', attempts: 1 },
    ]);
  });

  it(`the nightly cleanup deletes nothing ${other} stored`, async () => {
    // The snapshots of the retention list, all older than 120 days.
    await db.admin`
      insert into raw.api_response (source, account_id, endpoint, request, http_status, fetched_at, payload, payload_sha)
      select source, 1, endpoint, '{}'::jsonb, 200, now() - interval '200 days', '{}'::jsonb, decode(md5(endpoint), 'hex')
      from (values ('wb', 'seller-analytics-api:/api/analytics/v1/stocks-report/wb-warehouses'),
                   ('wb', 'seller-analytics-api:/api/analytics/v1/order-feed'),
                   ('ozon', 'api-seller:/v1/analytics/stocks')) as v(source, endpoint)`;
    const w = await worker(own);
    expect((await w.runJob(w.deps, 'ops.raw_cleanup', 'nightly')).status).toBe('ok');
    const left = await db.admin<{ source: string }[]>`select source from raw.api_response order by source`;
    expect(left.map((r) => r.source)).toEqual(other === 'wb' ? ['wb', 'wb'] : ['ozon']);
  });

  it(`the start neither requeues nor rewrites what ${other} left running; switched back, it goes on`, async () => {
    const job = { wb: 'wb.orders', ozon: 'ozon.returns' } as const;
    for (const m of [own, other]) {
      await db.admin`insert into ops.sync_run (source, job, mode, started_at) values (${m}, ${job[m]}, 'backfill', '2026-11-26T10:00:00Z')`;
      await db.admin`
        insert into ops.backfill_task (source, job, window_from, window_to, status, attempts)
        values (${m}, ${job[m]}, '2026-11-01', '2026-11-20', 'running', 1)`;
    }
    const state = async (): Promise<unknown> => ({
      run: (await db.admin`select status, error, finished_at from ops.sync_run where job = ${job[other]} order by id limit 1`)[0],
      task: (await db.admin`select status, attempts from ops.backfill_task where job = ${job[other]}`)[0],
    });
    const before = await state();
    await (await worker(own)).start();
    expect(await state()).toEqual(before);
    // The own one was recovered and done.
    expect(await db.admin`select status, attempts from ops.backfill_task where job = ${job[own]}`).toEqual([{ status: 'done', attempts: 2 }]);

    await (await worker('wb,ozon')).start();
    expect(await state()).toMatchObject({ run: { status: 'error', error: 'cancelled' }, task: { status: 'done', attempts: 2 } });
  });

  it(`a backfill under a source that is not the job's own is refused and queues nothing`, async () => {
    const w = await worker(own);
    const job = own === 'wb' ? 'wb.orders' : 'ozon.returns';
    for (const source of [other, 'mart']) {
      await expect(w.enqueueBackfill(db.sql, source, job, '2026-11-01', '2026-11-02', new Date())).rejects.toThrow();
    }
    expect(await db.admin`select 1 from ops.backfill_task`).toHaveLength(0);
  });

  it(`a job of ${other} cannot be started or queued by hand`, async () => {
    const w = await worker(own);
    const job = other === 'wb' ? 'wb.orders' : 'ozon.returns';
    await expect(w.runJob(w.deps, job, 'manual')).rejects.toThrow();
    await expect(w.enqueueBackfill(db.sql, other, job, '2026-11-01', '2026-11-02', new Date())).rejects.toThrow();
    expect(await runs()).toEqual([]);
    expect(await db.admin`select 1 from ops.backfill_task`).toHaveLength(0);
  });
});

it('the command of an Ozon-only installation needs no Wildberries key and creates no cabinet of it', async () => {
  const pg = inject('pg');
  const dir = mkdtempSync(join(tmpdir(), 'mk'));
  writeFileSync(join(dir, 'db.pw'), pg.syncPassword, { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, MPDASH_DB_HOST: pg.host, MPDASH_DB_PORT: String(pg.port), MPDASH_DB_PASSWORD_FILE: join(dir, 'db.pw'),
    MPDASH_WB_KEY_FILE: join(dir, 'absent.key'), MPDASH_MARKETPLACES: 'ozon',
  };
  const main = join(import.meta.dirname, '..', 'src', 'main.ts');
  const r = await run(process.execPath, [main, 'job', 'mart.recompute', '--from', '2026-11-01', '--to', '2026-11-03'], { env });
  expect(r.stdout).toContain('"status":"ok"');
  expect(await db.admin`select 1 from core.account`).toHaveLength(0);
  const refused = await run(process.execPath, [main, 'job', 'wb.orders'], { env }).catch((e: unknown) => e as { code: number });
  expect(refused).toMatchObject({ code: 2 });
  // The source of a backfill is the job's own: «wb ozon.stocks» queues nothing.
  const mixed = await run(process.execPath, [main, 'backfill', 'wb', 'ozon.stocks', '--from', '2026-11-01'], { env }).then(
    () => ({ code: 0 }),
    (e: unknown) => e as { code: number },
  );
  expect(mixed).toMatchObject({ code: 2 });
  expect(await db.admin`select 1 from ops.backfill_task`).toHaveLength(0);
});
