// `worker migrate`: applies db/migrations/NNNN_*.sql in order, each in one transaction, with
// the same ledger as deploy/scripts/migrate.sh (ops.schema_migration, sha256 of the file).
// An applied file whose content changed stops the run. Needs the DB superuser (0001 creates
// roles); the migrations switch to mpdash_owner themselves.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Sql } from './db/index.ts';
import { WorkerError } from './errors.ts';
import { log } from './log.ts';

const NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

export interface MigrateResult {
  applied: number;
  skipped: number;
}

export async function migrate(sql: Sql, dir: string, reapply = false): Promise<MigrateResult> {
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  if (files.length === 0) throw new WorkerError('internal');
  let applied = 0;
  let skipped = 0;
  for (const version of files) {
    if (!NAME.test(version)) throw new WorkerError('internal');
    const buf = readFileSync(join(dir, version));
    const sum = createHash('sha256').update(buf).digest('hex');
    const ledger = await sql<{ ok: boolean }[]>`select to_regclass('ops.schema_migration') is not null as ok`;
    let recorded: string | null = null;
    if (ledger[0]?.ok) {
      const got = await sql<{ checksum: string }[]>`select checksum from ops.schema_migration where version = ${version}`;
      recorded = got[0]?.checksum ?? null;
    }
    if (recorded !== null && recorded !== sum) {
      log('migrate.apply', { version, status: 'checksum_mismatch' });
      throw new WorkerError('internal');
    }
    if (recorded !== null && !reapply) {
      skipped += 1;
      continue;
    }
    log('migrate.apply', { version });
    await sql.begin(async (tx) => {
      await tx.unsafe(buf.toString('utf8'));
      await tx`
        insert into ops.schema_migration (version, checksum) values (${version}, ${sum})
        on conflict (version) do update set checksum = excluded.checksum, applied_at = now()`;
    });
    applied += 1;
  }
  log('migrate.done', { applied, skipped });
  return { applied, skipped };
}
