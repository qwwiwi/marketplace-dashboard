// The CLI as it runs in the container: env + secret files, JSON logs, exit codes.
// Uses only jobs that make no WB call (no network in tests).
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, describe, expect, inject, it } from 'vitest';

import { fakeWbKey, resetDb, testDb } from './helpers.ts';

const run = promisify(execFile);
const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

function env(): NodeJS.ProcessEnv {
  const pg = inject('pg');
  const dir = mkdtempSync(join(tmpdir(), 'rc'));
  writeFileSync(join(dir, 'db.pw'), pg.syncPassword, { mode: 0o600 });
  writeFileSync(join(dir, 'admin.pw'), 'unused-trust-auth', { mode: 0o600 });
  writeFileSync(join(dir, 'wb.key'), fakeWbKey(), { mode: 0o600 });
  return {
    PATH: process.env.PATH,
    MPDASH_DB_HOST: pg.host,
    MPDASH_DB_PORT: String(pg.port),
    MPDASH_DB_PASSWORD_FILE: join(dir, 'db.pw'),
    MPDASH_MIGRATE_DB_PASSWORD_FILE: join(dir, 'admin.pw'),
    MPDASH_WB_KEY_FILE: join(dir, 'wb.key'),
  };
}

const main = join(import.meta.dirname, '..', 'src', 'main.ts');

describe('worker CLI', () => {
  it('migrate, check-keys, job, backfill enqueue: exit 0 and JSON logs without the key', async (t) => {
    if (db.skip) t.skip();
    await resetDb(db.admin);
    const e = env();
    const out: string[] = [];
    for (const args of [
      ['migrate'],
      ['check-keys'],
      ['job', 'mart.recompute', '--from', '2026-11-01', '--to', '2026-11-03'],
      ['backfill', 'wb', 'wb.finance', '--from', '2024-01-01', '--to', '2024-02-15'],
    ]) {
      const r = await run(process.execPath, [main, ...args], { env: e });
      out.push(r.stdout);
      for (const line of r.stdout.trim().split('\n')) expect(() => JSON.parse(line)).not.toThrow();
    }
    const all = out.join('');
    expect(all).toContain('"event":"migrate.done"');
    expect(all).toContain('"event":"keys.checked"');
    expect(all).toContain('"job":"mart.recompute"');
    expect(all).toContain('"event":"backfill.enqueued"');
    expect(all).not.toContain('TESTKEYMARKER');
    const tasks = await db.admin<{ n: number }[]>`select count(*)::int as n from ops.backfill_task where job = 'wb.finance'`;
    expect(tasks[0]?.n).toBe(2);
    // No cabinet data yet: the gap check has nothing to check (skipped, exit 0).
    const gaps = await run(process.execPath, [main, 'job', 'qa.mart_gaps'], { env: e });
    expect(gaps.stdout).toContain('"status":"skipped"');
  });

  it('unknown command or job: usage, exit 2, no DB connection needed', async () => {
    const err = await run(process.execPath, [main, 'job', 'wb.delete_everything'], { env: { PATH: process.env.PATH } }).catch(
      (x: { code: number; stderr: string }) => x,
    );
    expect((err as { code: number }).code).toBe(2);
  });
});
