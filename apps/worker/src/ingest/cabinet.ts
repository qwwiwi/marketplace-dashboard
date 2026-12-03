// The Ozon cabinet of an ingest worker has a name instead of its Client-Id. If the database already
// holds an Ozon cabinet under another one (the installation asked Ozon itself before), a second
// cabinet would appear with the same products and orders, and every figure would double.
import type { Sql } from '../db/index.ts';
import { WorkerError } from '../errors.ts';
import { log } from '../log.ts';

export async function ensureNoOtherCabinet(sql: Sql, accountKey: string): Promise<void> {
  const other = await sql`
    select 1 from core.account where marketplace = 'ozon' and external_id is not null and external_id <> ${accountKey} limit 1`;
  if (other.length === 0) return;
  log('ingest.other_cabinet'); // what to do: docs/ozon-ingest.md
  throw new WorkerError('internal');
}
