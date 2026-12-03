// CLI of the worker (architecture 3.1):
//   worker run                                   scheduler (Moscow time) + backfill queue
//   worker job <name> [--from D] [--to D] [--days N] [--mode M] [--period daily|weekly] [--full]
//   worker backfill <source> <job> --from D [--to D] [--run]
//   worker migrate [--reapply]
//   worker check-keys
//   worker ingest                                one look at the collector's data (MPDASH_OZON_SOURCE=ingest)
// Output: JSON log lines only (src/log.ts). Exit code 1 on an error status.
import { parseArgs } from 'node:util';

import { hasMarketplace } from '../../../packages/queries/src/marketplaces.ts';
import { enqueueBackfill, resetStaleBackfill, runNextBackfill } from './backfill.ts';
import { loadConfig, readSecret, readSecretVar } from './config.ts';
import { connect, ensureAccount } from './db/index.ts';
import { toWorkerError } from './errors.ts';
import { ensureNoOtherCabinet } from './ingest/cabinet.ts';
import { Ingest, ingestDeps } from './ingest/loop.ts';
import { checkWbKey } from './jobs/ops.ts';
import type { JobParams, Mode } from './jobs/types.ts';
import { log } from './log.ts';
import { migrate } from './migrate.ts';
import { JOBS, failStaleRuns, ownJob, runJob, type WorkerDeps } from './runner.ts';
import { Scheduler, loadScheduleFile } from './scheduler.ts';
import { realClock } from './sources/http.ts';
import {
  createOzonPerfApi,
  createOzonSellerApi,
  type OzonPerfCredentials,
  type OzonSellerCredentials,
} from './sources/ozon/api.ts';
import { createWbApi } from './sources/wb/api.ts';
import { isIsoDate, mskDate } from './time.ts';

const MODES: readonly Mode[] = ['hourly', 'nightly', 'backfill', 'manual'];

function isMode(s: string): s is Mode {
  return (MODES as readonly string[]).includes(s);
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      days: { type: 'string' },
      mode: { type: 'string' },
      period: { type: 'string' },
      full: { type: 'boolean' },
      run: { type: 'boolean' },
      reapply: { type: 'boolean' },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || !['run', 'job', 'backfill', 'migrate', 'check-keys', 'ingest'].includes(cmd)) return usage();
  if (cmd === 'job' && !JOBS.has(rest[0] ?? '')) return usage();
  // The job exists in this installation and the source is its own.
  if (cmd === 'backfill' && (!rest[0] || JOBS.get(rest[1] ?? '')?.source !== rest[0])) return usage();
  const cfg = loadConfig();
  const ozonIngest = hasMarketplace('ozon') && cfg.MPDASH_OZON_SOURCE === 'ingest';
  if (cmd === 'ingest' && !ozonIngest) return usage();
  // In that mode nothing here may ask Ozon: its jobs run on the collector's data only.
  if ((cmd === 'job' && !ownJob({ ozonIngest }, rest[0] ?? '')) || (cmd === 'backfill' && !ownJob({ ozonIngest }, rest[1] ?? ''))) return usage();

  if (cmd === 'migrate') {
    const sql = connect({
      host: cfg.MPDASH_DB_HOST,
      port: cfg.MPDASH_DB_PORT,
      database: cfg.MPDASH_DB_NAME,
      user: cfg.MPDASH_MIGRATE_DB_USER,
      password: readSecret(cfg.MPDASH_MIGRATE_DB_PASSWORD_FILE),
      max: 1,
    });
    try {
      await migrate(sql, cfg.MPDASH_MIGRATIONS_DIR, values.reapply === true);
      return 0;
    } finally {
      await sql.end();
    }
  }

  const sql = connect({
    host: cfg.MPDASH_DB_HOST,
    port: cfg.MPDASH_DB_PORT,
    database: cfg.MPDASH_DB_NAME,
    user: cfg.MPDASH_DB_USER,
    password: readSecret(cfg.MPDASH_DB_PASSWORD_FILE),
  });
  try {
    const now = (): Date => new Date();
    if (cmd === 'check-keys' && hasMarketplace('wb')) {
      const info = await checkWbKey({ sql, wbKeyFile: cfg.MPDASH_WB_KEY_FILE, now });
      return info.expiresAt && info.expiresAt.getTime() > Date.now() ? 0 : 1;
    }
    const accountId = hasMarketplace('wb') ? await ensureAccount(sql, 'wb', cfg.MPDASH_WB_ACCOUNT_NAME) : null;
    let key: string | null = null;
    let seller: OzonSellerCredentials | null = null;
    let perf: OzonPerfCredentials | null = null;
    // Every key already read, of every source: none may stay in a kept error answer, whichever
    // marketplace echoes it (error-detail.ts). Nothing is read here.
    const secrets = (): string[] =>
      [key, seller?.clientId, seller?.apiKey, perf?.clientId, perf?.clientSecret].filter((s): s is string => typeof s === 'string');
    const wb = createWbApi({
      key: () => {
        key ??= readSecret(cfg.MPDASH_WB_KEY_FILE);
        return key;
      },
      secrets,
    });
    // Ozon credentials are read on the first Ozon request only (WB-only runs never touch them).
    const ozon = createOzonSellerApi({
      secrets,
      credentials: () => {
        seller ??= {
          clientId: readSecretVar(cfg.MPDASH_OZON_SELLER_ENV_FILE, 'OZON_CLIENT_ID'),
          apiKey: readSecretVar(cfg.MPDASH_OZON_SELLER_ENV_FILE, 'OZON_API_KEY'),
        };
        return seller;
      },
      reportFileHosts: cfg.MPDASH_OZON_REPORT_FILE_HOSTS,
    });
    const ozonPerf = createOzonPerfApi({
      secrets,
      credentials: () => {
        perf ??= {
          clientId: readSecretVar(cfg.MPDASH_OZON_PERF_ENV_FILE, cfg.MPDASH_OZON_PERF_CLIENT_ID_VAR),
          clientSecret: readSecretVar(cfg.MPDASH_OZON_PERF_ENV_FILE, cfg.MPDASH_OZON_PERF_CLIENT_SECRET_VAR),
        };
        return perf;
      },
    });
    const base: Omit<WorkerDeps, 'ozon' | 'ozonPerf'> = {
      sql,
      wb,
      accountId,
      ozonAccountName: cfg.MPDASH_OZON_ACCOUNT_NAME,
      // Stable key of the Ozon cabinet: the Seller Client-Id, also for Performance jobs.
      ozonAccountKey: () => readSecretVar(cfg.MPDASH_OZON_SELLER_ENV_FILE, 'OZON_CLIENT_ID'),
      now,
      wbKeyFile: cfg.MPDASH_WB_KEY_FILE,
      jobTimeoutMs: cfg.MPDASH_JOB_TIMEOUT_MS,
    };
    const deps: WorkerDeps = ozonIngest ? ingestDeps(base, cfg.MPDASH_OZON_ACCOUNT_KEY) : { ...base, ozon, ozonPerf };
    const ingest = ozonIngest ? new Ingest(deps, cfg.MPDASH_OUTBOX_DIR) : null;
    if (ingest) await ensureNoOtherCabinet(sql, cfg.MPDASH_OZON_ACCOUNT_KEY);

    if (cmd === 'ingest' && ingest) {
      while (await ingest.pass()) {
        // until nothing is left to settle
      }
      return 0;
    }
    if (cmd === 'check-keys') {
      // The collector has the key; its expiry comes with the data.
      if (ozonIngest) return 0;
      // Without WB the key with an expiry is the Ozon one; its check is a job.
      return (await runJob(deps, 'ozon.key_expiry', 'manual')).status === 'error' ? 1 : 0;
    }
    if (cmd === 'run') {
      const scheduler = new Scheduler(deps, loadScheduleFile(cfg.MPDASH_SCHEDULE_FILE), ingest);
      const stop = (): void => scheduler.stop();
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      await scheduler.loop((ms) => realClock.sleep(ms));
      return 0;
    }
    if (cmd === 'job') {
      const name = rest[0] ?? '';
      if (!JOBS.has(name)) return usage();
      const mode = values.mode ?? 'manual';
      if (!isMode(mode)) return usage();
      const params: JobParams = {};
      if (values.from) params.from = values.from;
      if (values.to) params.to = values.to;
      if (values.days) params.days = Number(values.days);
      if (values.period === 'daily' || values.period === 'weekly') params.period = values.period;
      if (values.full) params.full = true;
      if ((params.from && !isIsoDate(params.from)) || (params.to && !isIsoDate(params.to))) return usage();
      const r = await runJob(deps, name, mode, params);
      return r.status === 'error' ? 1 : 0;
    }
    if (cmd === 'backfill') {
      const [source, job] = rest;
      if (!source || !job || !values.from || !isIsoDate(values.from) || (values.to && !isIsoDate(values.to))) return usage();
      await enqueueBackfill(sql, source, job, values.from, values.to ?? mskDate(new Date()), new Date());
      if (values.run) {
        await failStaleRuns(sql);
        await resetStaleBackfill(sql);
        while ((await runNextBackfill(deps)) !== null) {
          // drain the queue
        }
      }
      return 0;
    }
    return usage();
  } finally {
    await sql.end();
  }
}

function usage(): number {
  process.stderr.write(
    'usage: worker run | job <name> [--from D --to D --days N --mode M --period P --full] | ' +
      'backfill <source> <job> --from D [--to D] [--run] | migrate [--reapply] | check-keys | ingest\n',
  );
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    // Only the code of the closed list is printed, never the exception text.
    log('worker.stop', { status: 'error', code: toWorkerError(e).code });
    process.exit(1);
  },
);
