// Structured JSON logs with a fixed set of fields. There is no free-text field on purpose:
// a key, a header, a response body or a DSN cannot be passed in by accident.
import type { ErrorCode } from './errors.ts';

export interface LogFields {
  job?: string;
  mode?: string;
  run_id?: number;
  status?: string;
  code?: ErrorCode;
  http_status?: number | null;
  rows_raw?: number;
  rows_upserted?: number;
  duration_ms?: number;
  attempt?: number;
  wait_ms?: number;
  host?: string;
  path?: string; // path template of a whitelisted route: public, never holds secrets
  source?: string; // client source id: 'wb', 'ozon', 'ozon_perf'
  reason?: 'not_whitelisted';
  tasks?: number;
  window_from?: string;
  window_to?: string;
  days_left?: number | null;
  read_only?: boolean | null;
  missing_categories?: number[];
  applied?: number;
  skipped?: number;
  version?: string;
}

export type LogEvent =
  | 'worker.start'
  | 'worker.stop'
  | 'job.start'
  | 'job.finish'
  | 'job.skipped'
  | 'http.retry'
  | 'http.refused'
  | 'backfill.enqueued'
  | 'backfill.reset'
  | 'keys.checked'
  | 'migrate.apply'
  | 'migrate.done'
  | 'qa.result';

export type LogSink = (line: string) => void;

let sink: LogSink = (line) => process.stdout.write(`${line}\n`);

/** Replaces the output (tests capture lines to check that no secret is written). */
export function setLogSink(next: LogSink): void {
  sink = next;
}

export function log(event: LogEvent, fields: LogFields = {}): void {
  sink(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}
