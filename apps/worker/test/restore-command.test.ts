// The restore of a pre-migrate dump, as deploy/shared/up.sh prints it and docs/deploy-shared.md
// (step 12) lists it: the commands themselves run here on a throwaway Postgres 17, with a `docker`
// that runs the tool of `compose exec -T db` on a database of its own. Whatever goes wrong after
// the schemas are dropped, the database stays exactly as it was.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { migrate } from '../src/migrate.ts';
import { testDb } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const MIGRATIONS = join(ROOT, 'db', 'migrations');
const NAME = 'restore_command';
// The half-upgraded database every case starts from.
const TEMPLATE = 'restore_command_tpl';
const db = testDb();
const pg = inject('pg');
const PG_DIR =
  [process.env.PG_BIN, '/opt/homebrew/opt/postgresql@17/bin', '/usr/local/opt/postgresql@17/bin', '/usr/lib/postgresql/17/bin'].find(
    (d) => d && existsSync(join(d, 'psql')),
  ) ?? '';

let dir = '';
let dump = '';
let marker = '';
let before = '';

const tool = (name: string, database: string, ...args: string[]): string =>
  execFileSync(join(PG_DIR, name), ['-h', '127.0.0.1', '-p', String(pg.port), '-U', 'supabase_admin', '-d', database, ...args], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
// Schema and data of the whole database; \restrict carries a random token per dump.
const state = (): string => tool('pg_dump', NAME).replace(/^\\(un)?restrict .*$/gm, '');
const oldFiles = (): string[] => readdirSync(MIGRATIONS).filter((x) => x < '0022').sort();

// The restore command of the text up.sh prints for the operator.
function printed(): string {
  const script = readFileSync(join(ROOT, 'deploy', 'shared', 'up.sh'), 'utf8');
  const here = /cat >&2 <<NEXT\n([\s\S]*?)\nNEXT\n/.exec(script)?.[1] ?? '';
  const text = execFileSync('bash', ['-c', `cat <<NEXT\n${here}\nNEXT`], {
    encoding: 'utf8',
    env: {
      ...process.env,
      dc: 'docker compose -p mpdash -f compose.yml --env-file stack.env',
      dump,
      services: 'worker api web',
      MPDASH_INCOMPLETE: marker,
      MPDASH_SHARED_DIR: '/x',
      migrate_out: '/x/migrate.log',
    },
  });
  return text.slice(text.indexOf('      { echo'));
}

// The commands of the guide: the indented comment lines around pg_restore, DUMP filled in.
function documented(): string {
  const lines = readFileSync(join(ROOT, 'docs', 'deploy-shared.md'), 'utf8').split('\n');
  const at = lines.findIndex((l) => l.startsWith('#   ') && l.includes('pg_restore'));
  let from = at;
  let to = at;
  while (lines[from - 1]?.startsWith('#   ')) from -= 1;
  while (lines[to + 1]?.startsWith('#   ')) to += 1;
  return lines
    .slice(from, to + 1)
    .map((l) => l.slice(4))
    .join('\n')
    .replaceAll('DUMP', dump);
}

function run(command: string, fault = ''): { status: number | null; out: string; calls: string } {
  writeFileSync(join(dir, 'calls'), '');
  const r = spawnSync('bash', ['-c', command], {
    encoding: 'utf8',
    cwd: dir,
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, FAULT: fault },
  });
  return { status: r.status, out: r.stdout + r.stderr, calls: readFileSync(join(dir, 'calls'), 'utf8') };
}

beforeAll(async () => {
  if (db.skip) return;
  dir = mkdtempSync(join(tmpdir(), 'rst'));
  dump = join(dir, 'pre-migrate-x.dump');
  marker = join(dir, 'migrate-incomplete');
  mkdirSync(join(dir, 'bin'));
  // FAULT: sql – an error late in the SQL; died – pg_restore stops halfway with an error;
  // cut – the same without an error; stream – the SQL stops reaching psql halfway.
  writeFileSync(
    join(dir, 'bin', 'docker'),
    `#!/usr/bin/env bash
set -euo pipefail
while [ "$1" != exec ] && [ "$1" != stop ] && [ "$1" != start ]; do shift; done
if [ "$1" != exec ]; then echo "$*" >>"${dir}/calls"; exit 0; fi
shift 3
echo "$1" >>"${dir}/calls"
tool="$1"; shift
args=()
for a; do if [ "$a" = postgres ]; then a=${NAME}; fi; args+=("$a"); done
export PGPORT=${pg.port}
case "$tool:$FAULT" in
  pg_restore:sql) "${PG_DIR}/pg_restore" "\${args[@]}"; echo 'select 1/0;' ;;
  pg_restore:died|pg_restore:cut)
    "${PG_DIR}/pg_restore" "\${args[@]}" >"${dir}/whole"
    head -n $(( $(wc -l <"${dir}/whole") / 2 )) "${dir}/whole"
    if [ "$FAULT" = died ]; then exit 1; fi ;;
  psql:stream)
    cat >"${dir}/whole"
    head -n $(( $(wc -l <"${dir}/whole") / 2 )) "${dir}/whole" | "${PG_DIR}/psql" "\${args[@]}" ;;
  *) "${PG_DIR}/$tool" "\${args[@]}" ;;
esac
`,
  );
  chmodSync(join(dir, 'bin', 'docker'), 0o755);

  for (const n of [NAME, TEMPLATE]) await db.admin.unsafe(`drop database if exists ${n} with (force)`);
  await db.admin.unsafe(`create database ${TEMPLATE}`);
  const sql = postgres({ host: pg.host, port: pg.port, database: TEMPLATE, username: 'supabase_admin', max: 1, onnotice: () => {} });
  const files = join(dir, 'migrations');
  mkdirSync(files);
  for (const f of oldFiles()) copyFileSync(join(MIGRATIONS, f), join(files, f));
  await migrate(sql, files);
  await sql`insert into core.account (marketplace, name) values ('wb', 'before the upgrade')`;
  tool('pg_dump', TEMPLATE, '-Fc', '-f', dump);
  // The upgrade stopped halfway: newer files applied, newer rows written.
  for (const f of readdirSync(MIGRATIONS).filter((x) => x >= '0022' && x < '0026')) copyFileSync(join(MIGRATIONS, f), join(files, f));
  await migrate(sql, files);
  await sql`insert into core.account (marketplace, name) values ('ozon', 'after the dump')`;
  await sql.end();
});

beforeEach(async (t) => {
  if (db.skip) return t.skip();
  await db.admin.unsafe(`drop database if exists ${NAME} with (force)`);
  await db.admin.unsafe(`create database ${NAME} template ${TEMPLATE}`);
  before = state();
  writeFileSync(marker, 'dump x\n');
});

afterAll(async () => {
  if (!db.skip) {
    for (const n of [NAME, TEMPLATE]) await db.admin.unsafe(`drop database if exists ${n} with (force)`);
    rmSync(dir, { recursive: true, force: true });
  }
  await db.sql.end();
  await db.admin.end();
});

describe.each([
  ['printed by up.sh', printed],
  ['of the guide', documented],
])('restore command %s', (_, command) => {
  it.each([
    ['sql', 'an SQL error after the schemas were dropped'],
    ['died', 'pg_restore that fails halfway'],
    ['cut', 'SQL that is incomplete although pg_restore reports no error'],
    ['stream', 'SQL that stops reaching psql halfway'],
  ])('%s: %s leaves the database as it was', (fault) => {
    const r = run(command(), fault);
    expect(state() === before, `the database changed: ${r.out.slice(-1000)}`).toBe(true);
    // Services of the previous version never start on a database that was not restored.
    expect(r.calls).not.toMatch(/^start/m);
    if (fault === 'died' || fault === 'cut') expect(r.calls).not.toMatch(/^(psql|stop)/m);
  });

  it('after a failed try the same command brings the database of the dump back', () => {
    run(command(), 'sql');
    const r = run(command());
    expect(r.status, r.out.slice(-1000)).toBe(0);
    expect(tool('psql', NAME, '-XAtc', 'select version from ops.schema_migration order by 1').trim().split('\n')).toEqual(oldFiles());
    expect(tool('psql', NAME, '-XAtc', 'select name from core.account')).toBe('before the upgrade\n');
    expect(existsSync(`${dump}.sql`)).toBe(false);
  });
});
