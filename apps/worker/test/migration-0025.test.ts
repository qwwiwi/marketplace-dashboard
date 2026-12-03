// Device login: migration 0025 must not hang a deploy behind a long reader of
// app.api_key (ACCESS EXCLUSIVE of its ALTERs queued behind it would block every other query
// too). It gives up after its lock_timeout, rolls back whole, and applies on the retry; a
// statement_timeout caps every statement. Plus the retention job ops.journal_cleanup.
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postgres from 'postgres';
import { afterAll, describe, expect, inject, it } from 'vitest';

import { migrate } from '../src/migrate.ts';
import { runJob } from '../src/runner.ts';
import { harness, resetDb, testDb } from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

const MIGRATIONS = join(import.meta.dirname, '..', '..', '..', 'db', 'migrations');
const NAME = '0025_device_login_api_journal.sql';
const pg = inject('pg');

describe('migration 0025 does not wait for locks', () => {
  it('sets lock_timeout and statement_timeout before its first ALTER', () => {
    const text = readFileSync(join(MIGRATIONS, NAME), 'utf8');
    const first = text.search(/^alter table/m);
    expect(text.search(/^set local lock_timeout = '5s';$/m)).toBeGreaterThan(-1);
    expect(text.search(/^set local lock_timeout = '5s';$/m)).toBeLessThan(first);
    expect(text.search(/^set local statement_timeout = '\d+s';$/m)).toBeGreaterThan(-1);
    expect(text.search(/^set local statement_timeout = '\d+s';$/m)).toBeLessThan(first);
  });

  it('a reader holding app.api_key: 0025 gives up after lock_timeout, rolls back, applies on the retry', async (t) => {
    if (db.skip) t.skip();
    const name = 'mig0023_m8';
    await db.admin.unsafe(`drop database if exists ${name}`);
    await db.admin.unsafe(`create database ${name}`);
    const sql = postgres({ host: pg.host, port: pg.port, database: name, username: 'supabase_admin', max: 3, onnotice: () => {} });
    const dir = mkdtempSync(join(tmpdir(), 'mig'));
    try {
      for (const f of readdirSync(MIGRATIONS)) if (f < '0025') copyFileSync(join(MIGRATIONS, f), join(dir, f));
      await migrate(sql, dir);
      copyFileSync(join(MIGRATIONS, NAME), join(dir, NAME));
      const blocker = await sql.reserve();
      await blocker`begin`;
      await blocker`select count(*) from app.api_key`;
      const started = Date.now();
      const err = await migrate(sql, dir).then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as { code?: string } | null)?.code).toBe('55P03'); // lock_not_available
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(await blocker`select count(*)::int as n from information_schema.columns
                           where table_schema = 'app' and table_name = 'api_key' and column_name = 'owner_user_id'`).toEqual([{ n: 0 }]);
      expect(await blocker`select count(*)::int as n from ops.schema_migration where version = ${NAME}`).toEqual([{ n: 0 }]);
      await blocker`rollback`;
      blocker.release();
      expect((await migrate(sql, dir)).applied).toBe(1);
    } finally {
      await sql.end();
      rmSync(dir, { recursive: true, force: true });
      await db.admin.unsafe(`drop database if exists ${name} with (force)`);
    }
  }, 60_000);
});

describe('journal retention by time (ops.journal_cleanup)', () => {
  it('removes events and device logins past 90 days and code attempts past a day, nothing newer', async (t) => {
    if (db.skip) t.skip();
    await resetDb(db.admin);
    await db.admin`truncate app.api_event, app.device_auth, app.device_attempt restart identity`;
    await db.admin`insert into app.api_event (kind, surface, at) values ('request', 'rest', now() - interval '91 days'), ('request', 'rest', now() - interval '89 days')`;
    await db.admin`insert into app.device_attempt (actor, ip, at) values ('a@test.invalid', '203.0.113.1', now() - interval '25 hours'), ('a@test.invalid', '203.0.113.1', now())`;
    await db.admin`insert into app.device_auth (device_code_hash, user_code, client_id, client_name, created_at, expires_at)
      values (sha256('old'), '111111', 'mpdash-cli', 'old', now() - interval '91 days', now() - interval '91 days' + interval '10 minutes'),
             (sha256('new'), '222222', 'mpdash-cli', 'new', now() - interval '1 day', now() - interval '1 day' + interval '10 minutes')`;
    const h = await harness(db);
    const r = await runJob(h.deps, 'ops.journal_cleanup', 'nightly');
    expect(r.error ?? null).toBeNull();
    expect(r.rowsUpserted).toBe(3);
    expect(await db.admin`select count(*)::int as n from app.api_event`).toEqual([{ n: 1 }]);
    expect(await db.admin`select client_name from app.device_auth`).toEqual([{ client_name: 'new' }]);
    expect(await db.admin`select count(*)::int as n from app.device_attempt`).toEqual([{ n: 1 }]);
  });
});
