// Units: the sets of answers one job run needs, as the collector names them in its heartbeat
// («units», the manifest), and what must hold for a set before a job may read it: the request is
// the one the job itself would send, for the window the collector names, and the pages are a chain
// from the first to the last one. Pages of another size than the job's are cut anew, and a stock
// asked more than once counts once.
import { createHash } from 'node:crypto';

import { z } from 'zod';

import { ANALYTICS_LIMIT, ANALYTICS_METRICS, RETURNS_LIMIT } from '../jobs/ozon.ts';
import type { JobParams, Mode } from '../jobs/types.ts';
import * as S from '../sources/ozon/schemas.ts';
import { addDays, isIsoDate, mskDate } from '../time.ts';
import { isObject, isStorable, isTime, type Batch, type BatchMeta } from './outbox.ts';

/** Why a unit was not applied: the closed list of ops.ingest_unit.reason (migrations 0031, 0033). */
export type Reason =
  | 'incomplete'
  | 'unproven'
  | 'missing_batches'
  | 'request_mismatch'
  | 'bad_answer'
  | 'no_types'
  | 'no_products'
  | 'forbidden'
  | 'keys_missing'
  | 'keys_invalid'
  | 'failed';

export type UnitMode = 'normal' | 'full' | 'backfill';
export const JOB_MODE: Readonly<Record<UnitMode, Mode>> = { normal: 'hourly', full: 'nightly', backfill: 'backfill' };

/** The dictionary of accrual types: no job of its own, ozon.finance reads the latest one. */
export const TYPES_JOB = 'accrual_types';

export interface Unit {
  /** Primary key of ops.ingest_unit: the same set seen again is the same unit. */
  key: string;
  job: string;
  /** Units of one job and another scope do not compete: the date of ozon.finance, '' otherwise. */
  scope: string;
  mode: UnitMode;
  /** When Ozon gave the answers (never later than they arrived here). */
  fetchedAt: Date;
  /** Idempotency keys in page order. */
  keys: string[];
  /** The collector says every page was fetched. */
  complete: boolean;
  /** Ozon answered 403: no subscription for this data. */
  forbidden: boolean;
  /** The collector could not ask at all. */
  refusal: Reason | null;
  /** Built without a manifest (legacy.ts). */
  legacy: boolean;
  /** The window the manifest names, as it writes it. */
  window?: Bounds;
}

/** Both ends of a window: dates (the last one belongs to it) or instants (the last one does not). */
type Bounds = readonly [from: string, to: string];

type Json = Record<string, unknown>;

interface Paging {
  /** Field of the request that names the page. */
  token: string;
  /** The list of rows in the answer. */
  rows: string;
  /** Token of the next page, and whether the answer says there is one (null: it does not say). */
  next(answer: Json, rows: readonly unknown[], request: Json): { token: string; more: boolean | null };
  /** Page size of a job that takes a shorter page for the last one: the collector halves a page that is too large. */
  jobLimit?: number;
}

interface Dataset {
  job: string;
  path: string;
  paging?: Paging;
  /** The request, apart from the page. */
  request: z.ZodType;
  /** The same for a collector without a manifest, where it may say less. */
  legacyRequest?: z.ZodType;
  /** The answer, where the job gets the rows of several in one and does not see each of them. */
  answer?: z.ZodType;
  /** The window of the request. */
  window?: (request: Json) => Bounds;
}

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/** An Ozon answer comes bare or as {result: …}. */
export function answerOf(json: unknown): Json {
  if (!isObject(json)) return {};
  return isObject(json.result) ? json.result : json;
}

export function rowsOf(json: unknown, field: string): unknown[] {
  const v = answerOf(json)[field];
  return Array.isArray(v) ? v : [];
}

const instant = z.string().refine((s) => /T.*(Z|[+-]\d{2}:?\d{2})$/.test(s) && isTime(s));
const date = z.string().refine((s) => isIsoDate(s) && isTime(s));
const all = z.strictObject({ visibility: z.literal('ALL') });

const MAX_WINDOW_DAYS = 400;

/** Moscow dates (inclusive) of a window; null when no collector would ask for it. */
function daysOf([since, to]: Bounds): { from: string; to: string } | null {
  if (Date.parse(to) < Date.parse(since)) return null;
  const w = { from: since, to };
  if (!isIsoDate(since)) {
    w.from = mskDate(new Date(since));
    const last = mskDate(new Date(Date.parse(to) - 1));
    w.to = last < w.from ? w.from : last;
  }
  return w.to < addDays(w.from, MAX_WINDOW_DAYS) ? w : null;
}

const sameBounds = (a: Bounds, b: Bounds | undefined): boolean => b !== undefined && a.every((x, i) => Date.parse(x) === Date.parse(b[i] ?? ''));

/** Lists whose last page is an empty one or one without a token: they do not say «no more». */
const byToken = (token: string, rows: string): Paging => ({
  token,
  rows,
  next: (a, list) => {
    const t = str(a[token]);
    return { token: t, more: list.length === 0 || t === '' ? false : null };
  },
});
const byFlag = (token: string, rows: string): Paging => ({
  token,
  rows,
  next: (a) => ({ token: str(a[token]), more: a.has_next === true }),
});

const postings = (job: string, path: string): Dataset => {
  const filter = z.strictObject({ since: instant, to: instant });
  return {
    job,
    path,
    paging: byFlag('cursor', 'postings'),
    // Without financial_data the job would store the list price in place of the seller's price.
    request: z.looseObject({ filter, with: z.looseObject({ analytics_data: z.literal(true), financial_data: z.literal(true) }) }),
    // There it is the documented fallback of the job: it never replaces a known price.
    legacyRequest: z.looseObject({ filter }),
    window: (r) => [str((r.filter as Json).since), str((r.filter as Json).to)],
  };
};

export const DATASETS: Readonly<Record<string, Dataset>> = {
  'seller.roles': { job: 'ozon.key_expiry', path: '/v1/roles', request: z.unknown() },
  'seller.product_list': {
    job: 'ozon.products',
    path: '/v3/product/list',
    paging: byToken('last_id', 'items'),
    request: z.looseObject({ filter: all }),
  },
  'seller.product_info': {
    job: 'ozon.products',
    path: '/v3/product/info/list',
    request: z.looseObject({ product_id: z.array(z.union([z.string(), z.number()])) }),
    answer: S.ozonProductInfo,
  },
  'seller.prices': {
    job: 'ozon.prices',
    path: '/v5/product/info/prices',
    paging: byToken('cursor', 'items'),
    request: z.looseObject({ filter: all }),
  },
  'seller.stocks_analytics': {
    job: 'ozon.stocks',
    path: '/v1/analytics/stocks',
    request: z.strictObject({ skus: z.array(z.union([z.string(), z.number()])).min(1) }),
    answer: S.ozonStocks,
  },
  'seller.stocks_fbs': {
    job: 'ozon.stocks_fbs',
    path: '/v2/product/info/stocks-by-warehouse/fbs',
    paging: {
      token: 'cursor',
      rows: 'products',
      next: (a, list, r) => ({ token: str(a.cursor), more: typeof a.has_next === 'boolean' ? a.has_next : list.length >= Number(r.limit) }),
    },
    request: z.strictObject({ sku: z.array(z.union([z.string(), z.number()])).min(1), cursor: z.string().nullish(), limit: z.number().int().positive() }),
    answer: S.ozonStocksFbs,
  },
  'seller.postings_fbo': postings('ozon.postings_fbo', '/v3/posting/fbo/list'),
  'seller.postings_fbs': postings('ozon.postings_fbs', '/v4/posting/fbs/list'),
  'seller.accrual_types': { job: TYPES_JOB, path: '/v1/finance/accrual/types', request: z.unknown() },
  'seller.accrual_by_day': {
    job: 'ozon.finance',
    path: '/v1/finance/accrual/by-day',
    paging: {
      token: 'last_id',
      rows: 'accruals',
      next: (a) => {
        const t = str(a.last_id);
        return { token: t, more: typeof a.has_next === 'boolean' ? a.has_next : t !== '' };
      },
    },
    request: z.looseObject({ date }),
    window: (r) => [str(r.date), str(r.date)],
  },
  'seller.analytics': {
    job: 'ozon.analytics',
    path: '/v1/analytics/data',
    paging: {
      token: 'offset',
      rows: 'data',
      next: (_a, list, r) => ({ token: String(Number(r.offset ?? 0) + Number(r.limit)), more: list.length >= Number(r.limit) }),
      jobLimit: ANALYTICS_LIMIT,
    },
    answer: S.ozonAnalytics,
    // The answer carries no names of the metrics: the job reads them by position.
    request: z.strictObject({
      date_from: date,
      date_to: date,
      metrics: z.tuple(ANALYTICS_METRICS.map((m) => z.literal(m)) as [z.ZodLiteral, ...z.ZodLiteral[]]),
      dimension: z.tuple([z.literal('sku'), z.literal('day')]),
      limit: z.number().int().positive(),
      offset: z.number().int().optional(),
      sort: z.unknown().optional(),
    }),
    window: (r) => [str(r.date_from), str(r.date_to)],
  },
  'seller.returns': {
    job: 'ozon.returns',
    path: '/v1/returns/list',
    paging: {
      token: 'last_id',
      rows: 'returns',
      next: (a, list, r) => {
        const last = list.at(-1);
        return { token: isObject(last) ? str(last.id) : '', more: typeof a.has_next === 'boolean' ? a.has_next : list.length >= Number(r.limit) };
      },
      jobLimit: RETURNS_LIMIT,
    },
    answer: S.ozonReturns,
    request: z.looseObject({ filter: z.strictObject({ visual_status_change_moment: z.strictObject({ time_from: instant, time_to: instant }) }) }),
    window: (r) => {
      const w = (r.filter as Json).visual_status_change_moment as Json;
      return [str(w.time_from), str(w.time_to)];
    },
  },
  'seller.reviews': {
    job: 'ozon.reviews',
    path: '/v2/review/list',
    paging: byFlag('last_id', 'reviews'),
    request: z.looseObject({ filters: z.strictObject({ published_from: instant, published_to: instant, status: z.literal('ALL').optional() }) }),
    window: (r) => [str((r.filters as Json).published_from), str((r.filters as Json).published_to)],
  },
};

/** Jobs that read several lists as one answer: the list and the cards of the products, the stocks of all skus. */
export const FANOUT_JOBS: ReadonlySet<string> = new Set(['ozon.products', 'ozon.stocks', 'ozon.stocks_fbs']);
/** Field of the request that names the skus, per stock job. */
export const STOCK_SKUS: Readonly<Record<string, string>> = { 'ozon.stocks': 'skus', 'ozon.stocks_fbs': 'sku' };

/** Units of one time of fetching go in this order: the others find the products by sku. */
export const JOB_ORDER: readonly string[] = [
  TYPES_JOB, 'ozon.key_expiry', 'ozon.products', 'ozon.prices', 'ozon.stocks', 'ozon.stocks_fbs', 'ozon.postings_fbo', 'ozon.postings_fbs',
  'ozon.finance', 'ozon.analytics', 'ozon.returns', 'ozon.reviews',
];

// --- the manifest ----------------------------------------------------------------------------

const time = z.string().refine(isTime);
const manifestUnit = z.looseObject({
  dataset: z.string(),
  mode: z.enum(['normal', 'full', 'backfill']),
  since: z.string().nullish(),
  to: z.string().nullish(),
  date: date.nullish(),
  fetched_at: time,
  complete: z.boolean(),
  keys: z.array(z.string().refine(isStorable)),
  forbidden: z.boolean().nullish(),
  state: z.unknown().optional(),
  status: z.unknown().optional(),
  error: z.unknown().optional(),
  reason: z.unknown().optional(),
});
type ManifestUnit = z.output<typeof manifestUnit>;

const sha = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const earliest = (...d: Date[]): Date => new Date(Math.min(...d.map((x) => x.getTime())));

function fromMembers(job: string, members: ManifestUnit[], received: Date): Unit {
  const first = members[0] as ManifestUnit;
  const bounds = [first.since ?? first.date, first.to ?? first.date] as const;
  const scope = job === 'ozon.finance' ? (first.date ?? '') : '';
  return {
    // With the time of fetching: the same answers a day later are another day's snapshot.
    key: sha([job, members.map((m) => [m.dataset, m.mode, m.since ?? null, m.to ?? null, m.date ?? null, m.fetched_at, m.complete, m.keys])]),
    job,
    scope,
    mode: first.mode,
    fetchedAt: earliest(received, ...members.map((m) => new Date(m.fetched_at))),
    // In the order of fetching: of two answers about one stock the last one counts.
    keys: [...members].sort((a, b) => Date.parse(a.fetched_at) - Date.parse(b.fetched_at)).flatMap((m) => m.keys),
    complete: members.every((m) => m.complete),
    forbidden: members.some((m) => m.forbidden === true || [m.state, m.status, m.error, m.reason].includes('forbidden')),
    refusal: null,
    legacy: false,
    ...(bounds[0] && bounds[1] ? { window: [bounds[0], bounds[1]] as const } : {}),
  };
}

/** A unit of which only the refusal is known. */
function refusedUnit(beat: BatchMeta, id: readonly unknown[], job: string, refusal: Reason): Unit {
  return {
    key: sha([...id, beat.key, beat.fetchedAt.toISOString()]),
    job,
    scope: '',
    mode: 'normal',
    fetchedAt: earliest(beat.fetchedAt, beat.receivedAt),
    keys: [],
    complete: false,
    forbidden: false,
    refusal,
    legacy: false,
  };
}

/** What a heartbeat says it fetched; null when it has no manifest (an older collector). */
export function unitsOf(beat: BatchMeta, payload: unknown): Unit[] | null {
  if (!isObject(payload)) return null;
  if (payload.reason === 'ozon_keys_missing' || payload.reason === 'ozon_keys_invalid') {
    return [refusedUnit(beat, ['heartbeat'], 'ozon.key_expiry', payload.reason === 'ozon_keys_missing' ? 'keys_missing' : 'keys_invalid')];
  }
  if (!Array.isArray(payload.units)) return null;
  const out: Unit[] = [];
  const groups = new Map<string, ManifestUnit[]>();
  const unreadable = new Set<string>();
  for (const [i, raw] of payload.units.entries()) {
    // A dataset no job reads stays in the directory.
    const ds = isObject(raw) && typeof raw.dataset === 'string' && Object.hasOwn(DATASETS, raw.dataset) ? DATASETS[raw.dataset] : undefined;
    if (!ds) continue;
    const u = manifestUnit.safeParse(raw);
    if (!u.success) {
      unreadable.add(ds.job);
      out.push(refusedUnit(beat, ['unit', i], ds.job, 'request_mismatch'));
    }
    // One answer to the job, whatever the collector makes of it.
    else if (FANOUT_JOBS.has(ds.job)) groups.set(ds.job, [...(groups.get(ds.job) ?? []), u.data]);
    else out.push(fromMembers(ds.job, [u.data], beat.receivedAt));
  }
  // Without one of its parts the answer is not whole.
  for (const [job, members] of groups) if (!unreadable.has(job)) out.push(fromMembers(job, members, beat.receivedAt));
  return out;
}

// --- the check before a job reads the answers --------------------------------------------------

export interface Page {
  batch: Batch;
  json: unknown;
}

export type Checked = { refuse: Reason } | { pages: Page[]; params: JobParams; from: string | null; to: string | null };

/** The request of a list without the page it asks for. */
export function withoutPage(request: Json, p: Paging): string {
  return JSON.stringify(Object.entries(request).filter(([k]) => k !== p.token && k !== 'limit').sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** A list begins without a token or with 0. */
const tokenOf = (v: unknown): string => (str(v) === '0' ? '' : str(v));
const isFirstPage = (page: Page, p: Paging): boolean => tokenOf(page.batch.request[p.token]) === '';

/**
 * True when the pages are one list from its first page to its last one. No page names one that was
 * asked for already as the next: a job stops there, with the pages before it written.
 */
export function isChain(pages: readonly Page[], p: Paging): boolean {
  const first = pages[0];
  if (!first || !isFirstPage(first, p)) return false;
  const base = withoutPage(first.batch.request, p);
  const asked = new Set<string>();
  return pages.every((page, i) => {
    if (withoutPage(page.batch.request, p) !== base) return false;
    const next = p.next(answerOf(page.json), rowsOf(page.json, p.rows), page.batch.request);
    asked.add(tokenOf(page.batch.request[p.token]));
    if (next.more !== false && asked.has(tokenOf(next.token))) return false;
    const after = pages[i + 1];
    // «No more» on the last page and nowhere else; a list that does not say it is taken at the collector's word.
    if (!after) return next.more !== true;
    return next.more !== false && str(after.batch.request[p.token]) === next.token;
  });
}

/** Pages of a fanout by the list they belong to: one request apart from the page. A list asked again is another one. */
export function listsOf(pages: readonly Page[], p: Paging): Page[][] {
  const out: Page[][] = [];
  const open = new Map<string, Page[]>();
  for (const page of pages) {
    const k = withoutPage(page.batch.request, p);
    const list = open.get(k);
    if (list && !isFirstPage(page, p)) list.push(page);
    else {
      const started = [page];
      open.set(k, started);
      out.push(started);
    }
  }
  return out;
}

const ids = (xs: unknown): Set<string> => new Set(Array.isArray(xs) ? xs.map(String) : []);

/** The lists (the newest one last) with the rows of each sku only in the newest list that asked about it. */
function newestStocks(lists: readonly Page[][], skus: string, rows: string): Page[] {
  const skuOf = (row: unknown): string => (isObject(row) ? str(row.sku) : '');
  const newest = new Map<string, Page[]>();
  // A sku nobody asked about: the newest list that has it.
  for (const list of lists) for (const p of list) for (const row of rowsOf(p.json, rows)) newest.set(skuOf(row), list);
  for (const list of lists) for (const p of list) for (const sku of ids(p.batch.request[skus])) newest.set(sku, list);
  return lists.flatMap((list) => list.map((p) => ({ ...p, json: { [rows]: rowsOf(p.json, rows).filter((row) => newest.get(skuOf(row)) === list) } })));
}

/** The rows of a whole chain in pages of the job's size, with a last page that is not a full one. */
function inJobPages(pages: readonly Page[], p: Paging): Page[] {
  const limit = p.jobLimit;
  const first = pages[0];
  if (limit === undefined || !first || pages.every((page) => page.batch.request.limit === limit)) return [...pages];
  const rows = pages.flatMap((page) => rowsOf(page.json, p.rows));
  const last = Math.floor(rows.length / limit);
  let token = first.batch.request[p.token];
  return Array.from({ length: last + 1 }, (_, i) => {
    const cut = rows.slice(i * limit, (i + 1) * limit);
    const json = { [p.rows]: cut, has_next: i < last };
    const request = { ...first.batch.request, limit, [p.token]: token };
    token = p.next(json, cut, request).token;
    return { batch: { ...first.batch, request, text: JSON.stringify(json) }, json };
  });
}

/** Every batch of the unit is here: are they what the job would have received? */
export function check(u: Unit, batches: readonly Batch[]): Checked {
  let pages: Page[] = [];
  const skus = STOCK_SKUS[u.job];
  // An answer named twice counts once. Of the stocks the order tells which one is the newest.
  for (const batch of skus === undefined ? new Map(batches.map((b) => [b.key, b])).values() : batches) {
    const ds = DATASETS[batch.dataset];
    const schema = u.legacy ? (ds?.legacyRequest ?? ds?.request) : ds?.request;
    if (!ds || !schema || ds.job !== u.job || batch.path !== ds.path || !batch.json) return { refuse: 'request_mismatch' };
    if (!schema.safeParse(batch.request).success) return { refuse: 'request_mismatch' };
    try {
      pages.push({ batch, json: JSON.parse(batch.text) as unknown });
    } catch {
      return { refuse: 'bad_answer' };
    }
    if (ds.answer && !ds.answer.safeParse(pages.at(-1)?.json).success) return { refuse: 'bad_answer' };
  }
  const of = (dataset: string): Page[] => pages.filter((p) => p.batch.dataset === dataset);

  if (skus !== undefined) {
    if (pages.length === 0) return { refuse: 'no_products' };
    const paging = DATASETS[pages[0]?.batch.dataset ?? '']?.paging;
    const lists = paging ? listsOf(pages, paging) : pages.map((p) => [p]);
    if (paging && !lists.every((list) => isChain(list, paging))) return { refuse: 'incomplete' };
    const day = mskDate(u.fetchedAt);
    return { pages: newestStocks(lists, skus, paging?.rows ?? 'items'), params: { skus: pages.flatMap((p) => [...ids(p.batch.request[skus])]) }, from: day, to: day };
  } else if (u.job === 'ozon.products') {
    const list = of('seller.product_list');
    const paging = DATASETS['seller.product_list']?.paging;
    if (!paging || !isChain(list, paging)) return { refuse: 'incomplete' };
    const asked = new Set(of('seller.product_info').flatMap((p) => [...ids(p.batch.request.product_id)]));
    const listed = list.flatMap((p) => rowsOf(p.json, 'items').map((i) => (isObject(i) ? str(i.product_id) : '')));
    if (!listed.every((id) => asked.has(id))) return { refuse: 'incomplete' };
  } else {
    const paging = DATASETS[pages[0]?.batch.dataset ?? '']?.paging;
    if (paging ? !isChain(pages, paging) : pages.length !== 1) return { refuse: 'incomplete' };
    if (paging) pages = inJobPages(pages, paging);
    // The pages cut for the job are a list as well: their cursors are other ones.
    if (paging && !isChain(pages, paging)) return { refuse: 'incomplete' };
  }

  const first = pages[0];
  // One window for all pages: isChain compared their requests.
  const bounds = first && DATASETS[first.batch.dataset]?.window?.(first.batch.request);
  if (bounds) {
    const window = daysOf(bounds);
    if (!window || (!u.legacy && !sameBounds(bounds, u.window))) return { refuse: 'request_mismatch' };
    return { pages, params: { from: window.from, to: window.to }, from: window.from, to: window.to };
  }
  // A snapshot belongs to the day it was taken; the key and the dictionary touch no mart.
  const day = u.job === 'ozon.key_expiry' || u.job === TYPES_JOB ? null : mskDate(u.fetchedAt);
  return { pages, params: {}, from: day, to: day };
}

/** Ranges of days as few ranges of at most `max` days, for the marts. */
export function mergeDays(ranges: readonly { from: string; to: string }[], max: number): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (const r of [...ranges].sort((a, b) => (a.from < b.from ? -1 : 1))) {
    const last = out.at(-1);
    if (last && r.from <= addDays(last.to, 1)) last.to = r.to > last.to ? r.to : last.to;
    else out.push({ ...r });
  }
  return out.flatMap((r) => {
    const cut: { from: string; to: string }[] = [];
    for (let from = r.from; from <= r.to; from = addDays(from, max)) {
      const to = addDays(from, max - 1);
      cut.push({ from, to: to < r.to ? to : r.to });
    }
    return cut;
  });
}
