import type { Sql } from '../db/index.ts';
import type { OzonApi, OzonSellerApi } from '../sources/ozon/api.ts';
import type { WbApi } from '../sources/wb/api.ts';

export type Mode = 'hourly' | 'nightly' | 'backfill' | 'manual';

export interface JobParams {
  /** Window in Moscow dates, inclusive. */
  from?: string;
  to?: string;
  /** Window length ending today (Moscow) when from/to are not given. */
  days?: number;
  /** wb.finance: 'daily' (ledger) or 'weekly' (reconciliation list). */
  period?: 'daily' | 'weekly';
  /** wb.cards: ignore the saved cursor and walk all cards. */
  full?: boolean;
  /** Ozon stocks from a collector: the skus it asked about. No other product is read or zeroed. */
  skus?: readonly string[];
}

export interface Counters {
  rowsRaw: number;
  rowsUpserted: number;
}

export interface JobContext {
  sql: Sql;
  wb: WbApi;
  ozon: OzonSellerApi;
  ozonPerf: OzonApi;
  /** Cabinet of the job's marketplace: the WB account for wb.*, the Ozon account for ozon.* / ozon_perf.*; not for a job of no marketplace. */
  accountId: number;
  runId: number;
  mode: Mode;
  params: JobParams;
  /** Resolved window (Moscow dates) or null for jobs without one. */
  from: string | null;
  to: string | null;
  now: () => Date;
  signal: AbortSignal;
  counters: Counters;
  /**
   * A job may end as 'skipped' (nothing to do), 'error' without a run error code (failed check)
   * or 'partial' (the load could not be completed, e.g. no usable continuation).
   */
  outcome: { status?: 'skipped' | 'error' | 'partial' };
  /** Path of the WB key file (check-keys). */
  wbKeyFile: string;
}

export interface JobDef {
  name: string;
  /** ops.sync_run.source */
  source: 'wb' | 'ozon' | 'ozon_perf' | 'mart' | 'qa' | 'ops';
  /** Default window length per mode (days ending today); null = the job has no window. */
  defaultDays?: Partial<Record<Mode, number>>;
  /** Earliest date the source has (clamp of the window). */
  minDate?: (today: string) => string;
  run(ctx: JobContext): Promise<void>;
}
