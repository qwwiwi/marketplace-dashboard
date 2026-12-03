// Service jobs: key expiry check, raw retention cleanup, API journal retention.
import { jobEnabled } from '../../../../packages/queries/src/marketplaces.ts';
import { WorkerError } from '../errors.ts';
import { readKeyFile, wbKeyInfo, type WbKeyInfo } from '../keys.ts';
import { log } from '../log.ts';
import type { JobContext, JobDef } from './types.ts';

/** Reads the WB key file, stores its expiry in ops.key_status (no value), returns the facts. */
export async function checkWbKey(ctx: Pick<JobContext, 'sql' | 'wbKeyFile' | 'now'>): Promise<WbKeyInfo> {
  const info = wbKeyInfo(readKeyFile(ctx.wbKeyFile));
  const now = ctx.now();
  await ctx.sql`
    insert into ops.key_status (source, expires_at, checked_at)
    values ('wb', ${info.expiresAt ? info.expiresAt.toISOString() : null}, ${now.toISOString()})
    on conflict (source) do update set expires_at = excluded.expires_at, checked_at = excluded.checked_at`;
  const daysLeft = info.expiresAt ? Math.floor((info.expiresAt.getTime() - now.getTime()) / 86_400_000) : null;
  log('keys.checked', { job: 'ops.check_keys', days_left: daysLeft, read_only: info.readOnly, missing_categories: info.missingCategories });
  return info;
}

const checkKeysJob: JobDef = {
  name: 'ops.check_keys',
  source: 'ops',
  async run(ctx) {
    const info = await checkWbKey(ctx);
    ctx.counters.rowsUpserted = 1;
    if (info.expiresAt && info.expiresAt.getTime() <= ctx.now().getTime()) throw new WorkerError('key_expired');
  },
};

// Same allowlist as the delete policy mpdash_sync_delete_expired (0007): hourly snapshots only.
const SNAPSHOTS: [source: string, endpoint: string][] = [
  ['wb', 'seller-analytics-api:/api/analytics/v1/stocks-report/wb-warehouses'],
  ['wb', 'seller-analytics-api:/api/analytics/v1/order-feed'],
  ['ozon', 'api-seller:/v1/analytics/stocks'],
  ['ozon', 'api-seller:/v2/product/info/stocks-by-warehouse/fbs'],
];
// What a marketplace this installation does not have stored stays: nothing loads it again.
const RETENTION = SNAPSHOTS.filter(([source]) => jobEnabled(source));

const rawCleanupJob: JobDef = {
  name: 'ops.raw_cleanup',
  source: 'ops',
  async run(ctx) {
    const res = await ctx.sql`
      delete from raw.api_response r
      using unnest(${RETENTION.map((x) => x[0])}::text[], ${RETENTION.map((x) => x[1])}::text[]) as k(source, endpoint)
      where r.source = k.source and r.endpoint = k.endpoint and r.fetched_at < now() - interval '120 days'`;
    ctx.counters.rowsUpserted = res.count;
  },
};

// Retention of the API journal by time (migration 0025): events and device logins
// past 90 days, failed code attempts past a day. Batches of 10 000 until nothing is left, at
// most 100 batches a night (a backlog is finished by the next nights).
const journalCleanupJob: JobDef = {
  name: 'ops.journal_cleanup',
  source: 'ops',
  async run(ctx) {
    let total = 0;
    for (let i = 0; i < 100; i += 1) {
      const rows = await ctx.sql<{ n: number }[]>`select app.purge_api_journal(10000) as n`;
      const n = rows[0]?.n ?? 0;
      total += n;
      if (n === 0) break;
    }
    ctx.counters.rowsUpserted = total;
  },
};

export const OPS_JOBS: JobDef[] = [checkKeysJob, rawCleanupJob, journalCleanupJob];
