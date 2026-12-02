// Throwaway Postgres 17 cluster for the integration tests (like deploy/tests/test-db-local.sh):
// initdb in a temp dir, the Supabase API roles emulated, all of db/migrations applied by
// `worker migrate` code as the superuser, mpdash_sync gets a random password and the tests
// connect as mpdash_sync over TCP with SCRAM – the real grants and RLS of 0007 apply.
// Docker is not used: the job sandbox forbids it; the cluster runs the same major version.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postgres from 'postgres';
import type { TestProject } from 'vitest/node';

import { migrate } from '../src/migrate.ts';
import { setLogSink } from '../src/log.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    pg: { host: string; port: number; syncPassword: string; skip: boolean };
  }
}

function pgBin(): string | null {
  const dirs = [process.env.PG_BIN, '/opt/homebrew/opt/postgresql@17/bin', '/usr/local/opt/postgresql@17/bin', '/usr/lib/postgresql/17/bin'];
  for (const d of dirs) if (d && existsSync(join(d, 'initdb'))) return d;
  return null;
}

let dataDir = '';
let bin = '';

export async function setup(project: TestProject): Promise<void> {
  const b = pgBin();
  if (!b) {
    project.provide('pg', { host: '', port: 0, syncPassword: '', skip: true });
    return;
  }
  bin = b;
  // Short prefix: unix socket paths are limited to 103 bytes.
  const tmp = mkdtempSync(join(tmpdir(), 'rw'));
  const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  dataDir = join(tmp, 'data');
  const port = 40000 + Math.floor(Math.random() * 10000);
  execFileSync(join(bin, 'initdb'), ['-D', dataDir, '-U', 'supabase_admin', '-A', 'trust', '--locale=C', '-E', 'UTF8'], {
    stdio: 'ignore',
    env,
  });
  writeFileSync(
    join(dataDir, 'pg_hba.conf'),
    'local all all trust\nhost all supabase_admin 127.0.0.1/32 trust\nhost all all 127.0.0.1/32 scram-sha-256\n',
  );
  const started = spawnSync(
    join(bin, 'pg_ctl'),
    ['-D', dataDir, '-l', join(tmp, 'pg.log'), '-w', '-o', `-p ${port} -k ${tmp} -c listen_addresses=127.0.0.1 -c password_encryption=scram-sha-256 -c max_connections=60`, 'start'],
    { stdio: 'ignore', env },
  );
  if (started.status !== 0) {
    const tail = existsSync(join(tmp, 'pg.log')) ? readFileSync(join(tmp, 'pg.log'), 'utf8').slice(-2000) : '';
    throw new Error(`pg_ctl start failed: ${tail}`);
  }

  const admin = postgres({ host: '127.0.0.1', port, database: 'postgres', username: 'supabase_admin', max: 1, onnotice: () => {} });
  await admin.unsafe(`
    create role anon nologin noinherit;
    create role authenticated nologin noinherit;
    create role service_role nologin noinherit bypassrls;
    create role authenticator login noinherit;
    grant anon, authenticated, service_role to authenticator;`);
  setLogSink(() => {});
  const res = await migrate(admin, join(import.meta.dirname, '..', '..', '..', 'db', 'migrations'));
  if (res.applied === 0) throw new Error('no migrations applied');
  const syncPassword = randomBytes(18).toString('base64url');
  await admin.unsafe(`alter role mpdash_sync password '${syncPassword}'`);
  await admin.end();
  project.provide('pg', { host: '127.0.0.1', port, syncPassword, skip: false });
}

export async function teardown(): Promise<void> {
  if (!dataDir) return;
  spawnSync(join(bin, 'pg_ctl'), ['-D', dataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' });
  rmSync(join(dataDir, '..'), { recursive: true, force: true });
}
