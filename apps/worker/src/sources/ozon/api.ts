// Ozon Seller and Ozon Performance clients on the shared read-only HTTP client.
//
// Seller: headers Client-Id + Api-Key (ozon-seller.md, intro), POST JSON everywhere.
// Performance: OAuth 2.0 client_credentials (ozon-performance.md 1); the token lives in memory
// only, is renewed `expires_in - 60 s` after it was issued and after a 401, never logged or
// stored. The token request is a whitelisted route of its own client; the API client calls
// for a token only after its own whitelist check, so a refused path never reaches the network.
import type { z } from 'zod';

import { ForbiddenPathError, WorkerError } from '../../errors.ts';
import { log } from '../../log.ts';
import { HttpClient, type Clock, type FetchFn, type HttpRequest, type HttpResponse } from '../http.ts';
import { schemaDetail } from '../schema-detail.ts';
import { OZON_HOSTS, OZON_PERF_BUCKETS, OZON_PERF_ROUTES, OZON_PERF_TOKEN_ROUTE, OZON_SELLER_BUCKETS, OZON_SELLER_ROUTES } from './endpoints.ts';
import { perfToken } from './schemas.ts';

export interface OzonApi {
  http: HttpClient;
  /** Request + Zod validation. data is null for 204. */
  call<S extends z.ZodType>(schema: S, req: HttpRequest): Promise<{ data: z.output<S> | null; res: HttpResponse }>;
}

interface CommonOptions {
  /** Other secrets of the worker, removed from a kept error answer (http.ts, error-detail.ts). */
  secrets?: () => readonly string[];
  fetch?: FetchFn;
  clock?: Clock;
  random?: () => number;
}

export interface OzonSellerCredentials {
  clientId: string;
  apiKey: string;
}

export interface OzonSellerOptions extends CommonOptions {
  /** Read lazily from the secret file, never logged. */
  credentials: () => OzonSellerCredentials;
  /**
   * Hosts of report file links (/v1/report/info `file`) that may be downloaded.
   * Empty = no file is downloaded. The real host is [не проверено] (README, first live run).
   */
  reportFileHosts?: readonly string[];
}

/**
 * Report files (realization): a GET without any credentials, https only, to an
 * exact host of the allowlist, no redirects, size-capped. It cannot reach the Seller or
 * Performance API with a key, so it cannot change the cabinet.
 */
export interface ReportFiles {
  allows(url: string): boolean;
  download(url: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; contentType: string | null }>;
}

export interface OzonSellerApi extends OzonApi {
  files: ReportFiles;
}

/** Largest report file kept in raw. */
export const REPORT_FILE_MAX_BYTES = 50 * 1024 * 1024;

function reportFiles(hosts: readonly string[], fetchFn: FetchFn): ReportFiles {
  const allowed = new Set(hosts.map((h) => h.toLowerCase()));
  const check = (url: string): URL | null => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    const ok = u.protocol === 'https:' && u.username === '' && u.password === '' && u.port === '' && allowed.has(u.hostname.toLowerCase());
    return ok ? u : null;
  };
  return {
    allows: (url) => check(url) !== null,
    async download(url, signal) {
      const u = check(url);
      if (!u) {
        log('http.refused', { source: 'ozon_files', reason: 'not_whitelisted' });
        throw new ForbiddenPathError();
      }
      const signals = [AbortSignal.timeout(120_000)];
      if (signal) signals.push(signal);
      let res: Response;
      try {
        res = await fetchFn(u.href, { method: 'GET', headers: { Accept: '*/*' }, redirect: 'error', signal: AbortSignal.any(signals) });
      } catch {
        if (signal?.aborted) throw new WorkerError('cancelled');
        throw new WorkerError('network');
      }
      if (res.status >= 400) {
        await res.arrayBuffer().catch(() => undefined);
        throw new WorkerError(res.status === 401 || res.status === 403 ? 'auth_failed' : 'http_error', res.status);
      }
      if (Number(res.headers.get('content-length') ?? '0') > REPORT_FILE_MAX_BYTES) throw new WorkerError('bad_response', res.status);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > REPORT_FILE_MAX_BYTES) throw new WorkerError('bad_response', res.status);
      return { bytes, contentType: res.headers.get('content-type') };
    },
  };
}

export interface OzonPerfCredentials {
  clientId: string;
  clientSecret: string;
}

export interface OzonPerfOptions extends CommonOptions {
  credentials: () => OzonPerfCredentials;
}

function withValidation(http: HttpClient): OzonApi {
  return {
    http,
    async call(schema, req) {
      const res = await http.request(req);
      if (res.status === 204) return { data: null, res };
      const parsed = schema.safeParse(res.json);
      // Zod messages may quote values of the response: only paths, codes and types are kept.
      if (!parsed.success) throw new WorkerError('bad_response', res.status, schemaDetail(parsed.error, res.json));
      return { data: parsed.data, res };
    },
  };
}

/**
 * Attempts per Ozon request: 429 and 5xx only, network errors and 401 are not
 * retried – Ozon may restrict a key for many repeated or failing requests
 * (ozon-seller.md 0).
 */
export const OZON_MAX_ATTEMPTS = 3;

function common(o: CommonOptions): CommonOptions & { retryNetwork: false; maxAttempts: number } {
  return {
    retryNetwork: false,
    maxAttempts: OZON_MAX_ATTEMPTS,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.clock ? { clock: o.clock } : {}),
    ...(o.random ? { random: o.random } : {}),
  };
}

export function createOzonSellerApi(o: OzonSellerOptions): OzonSellerApi {
  const http = new HttpClient({
    source: 'ozon',
    routes: OZON_SELLER_ROUTES,
    buckets: OZON_SELLER_BUCKETS,
    headers: () => {
      const c = o.credentials();
      return { 'Client-Id': c.clientId, 'Api-Key': c.apiKey };
    },
    secrets: () => o.secrets?.() ?? [],
    ...common(o),
  });
  const fetchFn: FetchFn = o.fetch ?? ((url, init) => fetch(url, init));
  return { ...withValidation(http), files: reportFiles(o.reportFileHosts ?? [], fetchFn) };
}

/** Renew the token this long before expires_in runs out. */
const TOKEN_MARGIN_MS = 60_000;
/** expires_in is not confirmed (ozon-performance.md 1): 30 minutes when it is missing. */
const DEFAULT_TOKEN_TTL_S = 1800;

/** Performance secrets outside the headers: never kept in an error answer (error-detail.ts). */
function perfSecrets(o: OzonPerfOptions): string[] {
  const c = o.credentials();
  return [c.clientId, c.clientSecret, ...(o.secrets?.() ?? [])];
}

export function createOzonPerfApi(o: OzonPerfOptions): OzonApi {
  const tokenHttp = new HttpClient({
    source: 'ozon_perf',
    routes: [OZON_PERF_TOKEN_ROUTE],
    buckets: OZON_PERF_BUCKETS,
    headers: () => ({}),
    // The token body carries client_id and client_secret.
    secrets: () => perfSecrets(o),
    ...common(o),
  });
  let token: { value: string; validUntil: number } | null = null;
  let pending: Promise<string> | null = null;

  async function fetchToken(): Promise<string> {
    const c = o.credentials();
    const res = await tokenHttp.request({
      method: 'POST',
      host: OZON_HOSTS.performance,
      path: OZON_PERF_TOKEN_ROUTE.template,
      body: { client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'client_credentials' },
    });
    const parsed = perfToken.safeParse(res.json);
    // The token answer: types and paths only, the token itself never (schemaDetail keeps no value).
    if (!parsed.success) throw new WorkerError('bad_response', res.status, schemaDetail(parsed.error, res.json));
    const ttlMs = (parsed.data.expires_in ?? DEFAULT_TOKEN_TTL_S) * 1000;
    token = { value: parsed.data.access_token, validUntil: tokenHttp.clock.now() + Math.max(0, ttlMs - TOKEN_MARGIN_MS) };
    return token.value;
  }

  async function bearer(): Promise<string> {
    if (token && tokenHttp.clock.now() < token.validUntil) return token.value;
    pending ??= fetchToken().finally(() => {
      pending = null;
    });
    return pending;
  }

  const http = new HttpClient({
    source: 'ozon_perf',
    // The token route is not callable through the API client: only the token client sends it.
    routes: OZON_PERF_ROUTES.filter((r) => r !== OZON_PERF_TOKEN_ROUTE),
    buckets: OZON_PERF_BUCKETS,
    headers: async () => ({ Authorization: `Bearer ${await bearer()}` }),
    secrets: () => perfSecrets(o),
    onUnauthorized: () => {
      token = null;
    },
    ...common(o),
  });
  return withValidation(http);
}
