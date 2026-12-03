// Read-only HTTP client shared by marketplace sources (architecture 3.1, 3.3).
//
// - Whitelist of (method, host, path template): anything else throws ForbiddenPathError
//   BEFORE the rate limiter or the network are touched. The list holds read methods only.
//   Every field of a request is read exactly once, before the first await, into immutable
//   locals; the checked values are the ones sent. The route list is copied and
//   frozen when the client is built. A refusal is logged with the source only.
// - Token bucket per method group, limits from docs/apis/*.md with a 20% margin.
// - Retries: 429, 5xx and (unless retryNetwork is false, as for Ozon) network errors only, up
//   to maxAttempts (5 by default); on 429 the wait is X-Ratelimit-Retry / Retry-After seconds,
//   otherwise exponential 2..60 s with jitter. 401/403 -> auth_failed, never retried; a 401
//   calls onUnauthorized so a renewable token (Ozon Performance) is fetched anew next time.
// - Credentials come from the headers callback, called per attempt after the whitelist check.
// - Errors carry a code, a status and the cleaned, cut error answer (error-detail.ts) for
//   ops.sync_run.error_detail: every credential value sent (headers) and the other secrets of
//   the `secrets` option (Performance client_secret, keys of the other sources) are removed
//   from it. The answer never reaches the logs.
// - A 200 answer whose body times out or breaks off is timeout / network (with HTTP status and a
//   fixed detail), not bad_response; a body that is not JSON is bad_response with its size only.
import { ForbiddenPathError, WorkerError } from '../errors.ts';
import { log } from '../log.ts';
import { errorDetail } from './error-detail.ts';
import { JsonArraySplitError, JsonArraySplitter } from './json-array-stream.ts';

export type HttpMethod = 'GET' | 'POST';

export interface BucketSpec {
  /** Requests allowed per period by the documentation. */
  perPeriod: number;
  periodMs: number;
  /** Burst size by the documentation. */
  burst: number;
}

export interface Route {
  method: HttpMethod;
  host: string;
  /** Path template, e.g. '/api/v1/paid_storage/tasks/{id}/status'; {x} matches one safe segment. */
  template: string;
  bucket: string;
  /** Request timeout for this route (headers and body), when the default 120 s is too short. */
  timeoutMs?: number;
}

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface HttpRequest {
  method: HttpMethod;
  host: string;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  /** false: one attempt only (a call that must not be repeated, e.g. creating a report task). */
  retry?: false;
}

export interface HttpResponse {
  status: number;
  /** Parsed JSON body; null for 204. */
  json: unknown;
  route: Readonly<Route>;
  /** Request as stored in raw.api_response.request: query and body, never headers. */
  request: { path: string; query?: Record<string, string>; body?: unknown };
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new DOMException('aborted', 'AbortError'));
        return;
      }
      const t = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(t);
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException('aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

/** Safety margin on documented limits (architecture 3.3). */
export const LIMIT_MARGIN = 0.8;

export class TokenBucket {
  private tokens: number;
  private last: number;
  readonly capacity: number;
  /** Milliseconds to earn one token. */
  readonly intervalMs: number;

  constructor(spec: BucketSpec, now: number) {
    this.capacity = Math.max(1, Math.floor(spec.burst * LIMIT_MARGIN));
    this.intervalMs = Math.ceil(spec.periodMs / spec.perPeriod / LIMIT_MARGIN);
    this.tokens = this.capacity;
    this.last = now;
  }

  private refill(now: number): void {
    const earned = (now - this.last) / this.intervalMs;
    if (earned > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + earned);
      this.last = now;
    }
  }

  /** Takes a token; returns how long to wait before the request may go (0 = now). */
  take(now: number): number {
    this.refill(now);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    const wait = Math.ceil((1 - this.tokens) * this.intervalMs);
    this.tokens -= 1; // the request goes after the wait; the debt is paid by the refill
    return wait;
  }

  /** The server says nothing is left (X-Ratelimit-Remaining: 0). */
  drain(now: number): void {
    this.refill(now);
    this.tokens = Math.min(this.tokens, 0);
  }
}

export interface HttpClientOptions {
  source: string;
  routes: readonly Route[];
  buckets: Record<string, BucketSpec>;
  /**
   * Credential headers (WB Authorization, Ozon Client-Id/Api-Key, Performance Bearer); called
   * per attempt only after the whitelist check, never logged. May fetch a token.
   */
  headers: () => Record<string, string> | Promise<Record<string, string>>;
  /**
   * Secrets besides the credential headers, removed from a kept error answer like the header
   * values: the client_id and client_secret of the Performance token body, and every key of
   * the other sources the worker has already read (main.ts).
   */
  secrets?: () => readonly string[];
  /** Called on 401 (drop a cached token for the next request); the request is not retried. */
  onUnauthorized?: () => void;
  /** Retry network errors (WB). Ozon retries 429/5xx only. Default true. */
  retryNetwork?: boolean;
  fetch?: FetchFn;
  clock?: Clock;
  maxAttempts?: number;
  requestTimeoutMs?: number;
  random?: () => number;
}

const SEGMENT = '[A-Za-z0-9_-]{1,64}';
// {uuid} matches only a UUID, so '/statistics/{uuid}' never matches '/statistics/json'.
const UUID_SEGMENT = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

function templateToRegExp(template: string): RegExp {
  const escaped = template
    .split(/(\{[a-zA-Z_]+\})/)
    .map((part) =>
      part === '{uuid}' ? UUID_SEGMENT : /^\{[a-zA-Z_]+\}$/.test(part) ? SEGMENT : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('');
  return new RegExp(`^${escaped}$`);
}

export function backoffMs(attempt: number, random: () => number): number {
  const base = Math.min(60_000, 2_000 * 2 ** (attempt - 1));
  return Math.max(2_000, Math.round(base / 2 + (random() * base) / 2));
}

/** Freezes a whitelist in place (the routes keep their identity) so no entry can be changed. */
export function frozenRoutes<R extends Route>(routes: R[]): readonly Readonly<R>[] {
  for (const r of routes) Object.freeze(r);
  return Object.freeze(routes);
}

interface Compiled {
  readonly route: Readonly<Route>;
  readonly re: RegExp;
}

export class HttpClient {
  private readonly opts: HttpClientOptions;
  private readonly compiled: readonly Compiled[];
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly fetchFn: FetchFn;
  readonly clock: Clock;

  constructor(opts: HttpClientOptions) {
    this.opts = opts;
    // A private frozen copy: changing the caller's array or its entries later widens nothing.
    this.compiled = Object.freeze(
      opts.routes.map((r) => {
        const route: Readonly<Route> = Object.freeze({
          method: r.method,
          host: r.host,
          template: r.template,
          bucket: r.bucket,
          ...(r.timeoutMs !== undefined ? { timeoutMs: r.timeoutMs } : {}),
        });
        return Object.freeze({ route, re: templateToRegExp(route.template) });
      }),
    );
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.clock = opts.clock ?? realClock;
    for (const c of this.compiled) {
      if (!opts.buckets[c.route.bucket]) throw new Error(`route without bucket spec: ${c.route.bucket}`);
    }
  }

  /** The whitelisted route for (method, host, path) or a ForbiddenPathError. No side effects. */
  resolve(method: string, host: string, path: string): Readonly<Route> {
    const hit = this.compiled.find((c) => c.route.method === method && c.route.host === host && c.re.test(path));
    if (!hit) throw new ForbiddenPathError();
    return hit.route;
  }

  private bucket(name: string): TokenBucket {
    let b = this.buckets.get(name);
    if (!b) {
      const spec = this.opts.buckets[name];
      if (!spec) throw new WorkerError('internal');
      b = new TokenBucket(spec, this.clock.now());
      this.buckets.set(name, b);
    }
    return b;
  }

  /**
   * One request. With a sink, a 200 answer must be a JSON array: it is parsed while it is read
   * and handed to sink.onBatch in batches (awaited before more is read); json is then null.
   * A body that breaks off after the first batch is not retried (those rows are written).
   */
  async request(req: HttpRequest, sink?: ArraySink): Promise<HttpResponse> {
    // F1: each field of req is read once, here, synchronously. A getter answering differently
    // on a second read or a mutation of req (or of its query/body objects) after this point –
    // e.g. while the token is awaited – cannot change what is sent: only these locals are used.
    const method: unknown = req.method;
    const host: unknown = req.host;
    const path: unknown = req.path;
    const signal = req.signal;
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) query[k] = String(v);
    const reqBody: unknown = req.body;
    const once = req.retry === false;
    const bodyText = reqBody === undefined ? undefined : JSON.stringify(reqBody);

    let route: Readonly<Route>;
    try {
      if (typeof method !== 'string' || typeof host !== 'string' || typeof path !== 'string') throw new ForbiddenPathError();
      route = this.resolve(method, host, path);
    } catch (e) {
      // F2: never the refused host or path – they may come from a response (a report UUID).
      log('http.refused', { source: this.opts.source, reason: 'not_whitelisted' });
      throw e;
    }
    // Only the values of the matched (frozen) route and the checked path go out.
    const sendMethod = route.method;
    const qs = new URLSearchParams(query).toString();
    const url = `https://${route.host}${path}${qs ? `?${qs}` : ''}`;
    const stored: HttpResponse['request'] = { path };
    if (qs) stored.query = { ...query };
    if (bodyText !== undefined) stored.body = JSON.parse(bodyText) as unknown;

    const maxAttempts = once ? 1 : (this.opts.maxAttempts ?? 5);
    const random = this.opts.random ?? Math.random;
    const bucket = this.bucket(route.bucket);
    let last: WorkerError = new WorkerError('network');
    // Headers and the whole body; a route may need longer (Route.timeoutMs), a client option wins.
    const timeoutMs = this.opts.requestTimeoutMs ?? route.timeoutMs ?? 120_000;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const wait = bucket.take(this.clock.now());
      if (wait > 0) await this.clock.sleep(wait, signal);
      if (signal?.aborted) throw new WorkerError('cancelled');
      // Outside the network try: a failed token request is its own error, not a retry here.
      const credentials = await this.opts.headers();

      // Everything secret this attempt sends: removed from a kept error answer.
      const secrets = [...Object.values(credentials), ...(this.opts.secrets?.() ?? [])];

      let res: Response;
      try {
        const signals = [AbortSignal.timeout(timeoutMs)];
        if (signal) signals.push(signal);
        const init: RequestInit = {
          method: sendMethod,
          headers: {
            ...credentials,
            Accept: 'application/json',
            ...(bodyText !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          signal: AbortSignal.any(signals),
          redirect: 'error',
        };
        if (bodyText !== undefined) init.body = bodyText;
        res = await this.fetchFn(url, init);
      } catch {
        // The original error may carry the URL or socket details: dropped on purpose.
        if (signal?.aborted) throw new WorkerError('cancelled');
        last = new WorkerError('network');
        if (this.opts.retryNetwork === false) throw last;
        if (attempt < maxAttempts) await this.pause(route, attempt, null, backoffMs(attempt, random), signal);
        continue;
      }

      // WB: X-Ratelimit-*; Ozon Seller: Ratelimit-Remaining, Retry-After (ozon-seller.md 0).
      const remaining = res.headers.get('x-ratelimit-remaining') ?? res.headers.get('ratelimit-remaining');
      if (remaining !== null && Number(remaining) <= 0) bucket.drain(this.clock.now());

      if (res.status === 429 || res.status >= 500) {
        const code = res.status === 429 ? 'rate_limited' : 'http_error';
        last = new WorkerError(code, res.status, await errorDetail(res, secrets));
        if (attempt < maxAttempts) {
          let ms = backoffMs(attempt, random);
          if (res.status === 429) {
            const retry = Number(res.headers.get('x-ratelimit-retry') ?? res.headers.get('retry-after'));
            if (Number.isFinite(retry) && retry > 0) ms = Math.min(retry, 600) * 1000;
            bucket.drain(this.clock.now());
          }
          await this.pause(route, attempt, res.status, ms, signal);
        }
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        const detail = await errorDetail(res, secrets);
        // 401: a cached token is dropped for the next request; this one is not retried.
        if (res.status === 401) this.opts.onUnauthorized?.();
        throw new WorkerError('auth_failed', res.status, detail);
      }
      if (res.status >= 400) {
        throw new WorkerError('http_error', res.status, await errorDetail(res, secrets));
      }
      if (res.status === 204) {
        await discard(res);
        return { status: 204, json: null, route, request: stored };
      }
      if (sink) {
        const meta: HttpResponse = { status: res.status, json: null, route, request: stored };
        await readArray(res, sink, meta, signal, timeoutMs);
        return meta;
      }
      // The request timeout also covers the body download: a big page (wb.finance detailed,
      // up to 100 000 rows) may get its headers in time and its body not. Body read failures are not bad answers.
      let text: string;
      try {
        text = await res.text();
      } catch (e) {
        if (signal?.aborted) throw new WorkerError('cancelled');
        if (e instanceof Error && e.name === 'TimeoutError') {
          // Not retried: the same page would most likely time out again.
          throw new WorkerError('timeout', res.status, `body: request timeout (${timeoutMs} ms) while reading the answer`);
        }
        last = new WorkerError('network', res.status, 'body: connection closed while reading the answer');
        if (this.opts.retryNetwork === false) throw last;
        if (attempt < maxAttempts) await this.pause(route, attempt, res.status, backoffMs(attempt, random), signal);
        continue;
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        // Only the size: the text is an unchecked answer and may hold anything.
        const bytes = Buffer.byteLength(text);
        throw new WorkerError('bad_response', res.status, text.trim() === '' ? 'json: empty body' : `json: not valid JSON, ${bytes} bytes`);
      }
      return { status: res.status, json, route, request: stored };
    }
    throw last;
  }

  private async pause(route: Readonly<Route>, attempt: number, status: number | null, ms: number, signal?: AbortSignal): Promise<void> {
    log('http.retry', { host: route.host, path: route.template, attempt, http_status: status, wait_ms: ms });
    try {
      await this.clock.sleep(ms, signal);
    } catch {
      throw new WorkerError('cancelled');
    }
  }
}

/** Streaming consumer of a JSON array answer (WB statistics pages, up to 80 000 rows). */
export interface ArraySink {
  /** Elements per onBatch call. */
  batchSize: number;
  /** Called with the parsed elements of one batch; the body is not read further until it resolves. */
  onBatch(items: unknown[], res: HttpResponse): Promise<void>;
}

/**
 * Reads a JSON array body chunk by chunk; at most one batch of parsed elements plus one
 * unfinished element is held at a time. Read errors map like in request(): TimeoutError ->
 * timeout, anything else -> network; errors of onBatch pass through unchanged.
 */
async function readArray(res: Response, sink: ArraySink, meta: HttpResponse, signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
  const size = Math.max(1, Math.floor(sink.batchSize));
  const splitter = new JsonArraySplitter();
  const decoder = new TextDecoder('utf-8');
  let batch: unknown[] = [];
  let bytes = 0;
  const take = async (texts: string[]): Promise<void> => {
    for (const t of texts) {
      try {
        batch.push(JSON.parse(t) as unknown);
      } catch {
        throw new WorkerError('bad_response', res.status, `json: not valid JSON in an array element (after ${bytes} bytes)`);
      }
      if (batch.length >= size) {
        const out = batch;
        batch = [];
        await sink.onBatch(out, meta);
      }
    }
  };
  const split = (text: string): string[] => {
    try {
      return splitter.push(text);
    } catch (e) {
      const why = e instanceof JsonArraySplitError ? e.message : 'not valid JSON';
      throw new WorkerError('bad_response', res.status, `json: ${why}, ${bytes} bytes`);
    }
  };
  const body = res.body;
  if (body) {
    const reader = body.getReader();
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (signal?.aborted) throw new WorkerError('cancelled');
        if (e instanceof Error && e.name === 'TimeoutError') {
          throw new WorkerError('timeout', res.status, `body: request timeout (${timeoutMs} ms) while reading the answer`);
        }
        throw new WorkerError('network', res.status, 'body: connection closed while reading the answer');
      }
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      await take(split(decoder.decode(chunk.value, { stream: true })));
    }
  }
  await take(split(decoder.decode()));
  try {
    splitter.end();
  } catch (e) {
    const why = e instanceof JsonArraySplitError ? e.message : 'not valid JSON';
    throw new WorkerError('bad_response', res.status, bytes === 0 ? 'json: empty body' : `json: ${why}, ${bytes} bytes`);
  }
  if (batch.length > 0) await sink.onBatch(batch, meta);
}

async function discard(res: Response): Promise<void> {
  try {
    await res.arrayBuffer();
  } catch {
    // the body of a 204 is never used
  }
}
