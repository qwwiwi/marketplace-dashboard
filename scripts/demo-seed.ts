// Demo data for an installation without marketplace keys (docs/demo-data.md). Prints SQL to
// stdout and connects to nothing; pipe it into psql inside the database container.
//   node scripts/demo-seed.ts [--end YYYY-MM-DD] [--seed N]   fill, or replace the earlier demo
//   node scripts/demo-seed.ts --remove                         remove exactly the demo data
// --end defaults to today in Moscow, --seed to 1; the same pair prints the same SQL.
import { parseArgs } from 'node:util';

import { addDays, isIsoDate, mskDate } from '../apps/worker/src/time.ts';
import { demoRemoveSql, demoSeedSql } from './demo/sql.ts';

const USAGE = 'usage: node scripts/demo-seed.ts [--end YYYY-MM-DD] [--seed N] | --remove\n';

/** The SQL asked for by the arguments; throws on arguments it does not know. */
async function main(args: string[]): Promise<string> {
  const { values } = parseArgs({
    args,
    options: { end: { type: 'string' }, seed: { type: 'string' }, remove: { type: 'boolean' } },
  });
  if (values.remove) {
    if (values.end !== undefined || values.seed !== undefined) throw new Error('--remove takes no other argument');
    return demoRemoveSql();
  }
  const end = values.end ?? mskDate(new Date());
  // addDays(end, 0) rejects a date like 2026-02-30 that Date.parse rolls over.
  if (!isIsoDate(end) || addDays(end, 0) !== end) throw new Error(`--end is not a date: ${end}`);
  const seed = values.seed ?? '1';
  if (!/^\d{1,9}$/.test(seed)) throw new Error(`--seed is not a whole number: ${seed}`);
  return demoSeedSql({ end, seed: Number(seed) });
}

// The reader is gone, for example the server refused the load: it says why, a stack trace would hide that.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
  process.exit(1);
});

try {
  process.stdout.write(await main(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`demo-seed: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  process.exitCode = 2;
}
