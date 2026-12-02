// Closed list of run error codes – must match the check constraint sync_run_error_code
// (db/migrations/0011). Nothing else ever reaches ops.sync_run.error or the logs: the
// original exception, headers and DSNs are dropped where they are caught. The one exception
// for response bodies: the marketplace's error answer, cleaned and cut (error-detail.ts),
// goes to ops.sync_run.error_detail, which the readers of the database cannot select.
export const ERROR_CODES = [
  'auth_failed',
  'key_expired',
  'rate_limited',
  'http_error',
  'timeout',
  'network',
  'bad_response',
  'db_error',
  'cancelled',
  'internal',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** Error that carries a code from the closed list, an optional HTTP status and answer text. */
export class WorkerError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number | null;
  /** Cleaned error answer of the marketplace, only for ops.sync_run.error_detail. */
  readonly detail: string | null;

  constructor(code: ErrorCode, httpStatus: number | null = null, detail: string | null = null) {
    // The message is the code itself: a stack trace or a log line never holds free text.
    super(code);
    this.name = 'WorkerError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.detail = detail;
  }
}

/**
 * Raised by an HTTP client before any network call for a method/host/path not on its whitelist.
 * It carries no part of the refused request: that value may come from a response.
 */
export class ForbiddenPathError extends WorkerError {
  constructor() {
    super('internal');
    this.name = 'ForbiddenPathError';
  }
}

function hasCode(e: unknown): e is { code: unknown } {
  return typeof e === 'object' && e !== null && 'code' in e;
}

/**
 * Maps any thrown value to a code from the closed list. Postgres errors (postgres.js
 * PostgresError has a SQLSTATE `code` of 5 chars) become db_error; everything unknown –
 * internal. The thrown value itself is never inspected for text.
 */
export function toWorkerError(e: unknown): WorkerError {
  if (e instanceof WorkerError) return e;
  if (e instanceof Error && e.name === 'AbortError') return new WorkerError('cancelled');
  if (e instanceof Error && e.name === 'TimeoutError') return new WorkerError('timeout');
  if (e instanceof Error && e.name === 'PostgresError') return new WorkerError('db_error');
  if (hasCode(e) && typeof e.code === 'string' && /^(ECONN|ENOTFOUND|EAI_|ETIMEDOUT|EPIPE|CONNECT_TIMEOUT)/.test(e.code)) {
    // Connection failures of postgres.js and node sockets.
    return new WorkerError('db_error');
  }
  return new WorkerError('internal');
}

type Probe = (e: unknown) => void;
let probe: Probe | null = null;

/**
 * Test hook: receives the original value behind an 'internal'/'db_error' run. Never set in
 * production code paths, never logged – the worker itself only records the code.
 */
export function setErrorProbe(p: Probe | null): void {
  probe = p;
}

export function probeError(e: unknown): void {
  probe?.(e);
}
