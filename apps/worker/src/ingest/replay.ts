// Answers a job's Ozon requests from the stored batches of one unit. The job, its Zod schemas and
// the HTTP client stay the ones of the API path; only `fetch` and the clock are replaced here, and
// this fetch has no way to the network. The clock starts at the time of fetching and moves only
// when something waits for it, so a replay never sleeps.
import { WorkerError } from '../errors.ts';
import type { WorkerDeps } from '../runner.ts';
import type { Clock, FetchFn } from '../sources/http.ts';
import { createOzonPerfApi, createOzonSellerApi } from '../sources/ozon/api.ts';
import { isObject } from './outbox.ts';
import { DATASETS, rowsOf, type Page } from './units.ts';

const json = (v: unknown): Response => new Response(typeof v === 'string' ? v : JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
const nothing = (): Response => new Response(null, { status: 204 });

function bodyOf(init: RequestInit): Record<string, unknown> {
  const v: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
  return isObject(v) ? v : {};
}

export interface Tape {
  pages: readonly Page[];
  /** The dictionary of accrual types, for ozon.finance. */
  types?: string;
  /** Ozon refused this data (no subscription). */
  forbidden?: boolean;
}

/**
 * A fetch that plays the pages in their order and has nothing after the last one (204).
 * `unread`: the job ended before the last page, so what it wrote is not the whole set.
 */
export function tapeFetch(tape: Tape): FetchFn & { unread: () => boolean } {
  const left = new Map<string, Page[]>();
  for (const p of tape.pages) left.set(p.batch.path, [...(left.get(p.batch.path) ?? []), p]);
  const info = DATASETS['seller.product_info']?.path;
  // Rows of the answers that a job adds up over all its chunks.
  const fanout = new Map(['seller.stocks_analytics', 'seller.stocks_fbs'].map((d) => [DATASETS[d]?.path ?? '', DATASETS[d]?.paging?.rows ?? 'items']));
  const types = DATASETS['seller.accrual_types']?.path;
  const unread = (): boolean => [...left].some(([path, pages]) => path !== info && pages.length > 0);
  const fetch: FetchFn = async (url, init) => {
    const path = new URL(url).pathname;
    if (tape.forbidden) return new Response('{"code":7,"message":"no subscription"}', { status: 403 });
    if (path === types && tape.types !== undefined) return json(tape.types);
    const pages = left.get(path);
    if (!pages) throw new Error('not on the tape');
    if (path === info) {
      // The collector asks for the cards in chunks of its own size.
      const asked = new Set((Array.isArray(bodyOf(init).product_id) ? (bodyOf(init).product_id as unknown[]) : []).map(String));
      return json({ items: pages.flatMap((p) => rowsOf(p.json, 'items')).filter((i) => isObject(i) && asked.has(String(i.id))) });
    }
    const rows = fanout.get(path);
    if (rows !== undefined) {
      // The collector's chunks are not the job's: the whole answer once, then nothing more.
      return json({ [rows]: pages.splice(0).flatMap((p) => rowsOf(p.json, rows)), has_next: false });
    }
    const next = pages.shift();
    return next ? json(next.batch.text) : nothing();
  };
  return Object.assign(fetch, { unread });
}

/** Ozon clients of an ingest worker outside a unit: every request fails before any network. */
export const refusingFetch: FetchFn = () => Promise.reject(new Error('ingest mode: the worker does not call Ozon'));

/** Sent nowhere: the clients want some credentials. */
const placeholder = { clientId: 'ingest', apiKey: 'ingest', clientSecret: 'ingest' };

export function ozonClients(fetch: FetchFn, clock?: Clock): Pick<WorkerDeps, 'ozon' | 'ozonPerf'> {
  const o = { credentials: () => placeholder, fetch, ...(clock ? { clock } : {}) };
  return { ozon: createOzonSellerApi(o), ozonPerf: createOzonPerfApi(o) };
}

/** A clock that stands at `at` and jumps over every wait. */
export function virtualClock(at: Date): Clock {
  let t = at.getTime();
  return {
    now: () => t,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw new WorkerError('cancelled');
      t += ms;
    },
  };
}
