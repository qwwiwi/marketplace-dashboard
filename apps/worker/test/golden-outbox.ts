// A synthetic outbox for the ingest tests: a stand-in of the collector on the seller's computer.
// It sends the collector's requests (its page sizes, its windows) to the fake Ozon of the tests
// and writes the answers in the format of the exporter: `<id>.gz` with the answer, `<id>.json`
// with the fields of the batch, the file `cursor`. No real answer is ever in it.
//
//   node apps/worker/test/golden-outbox.ts <dir> [--no-manifest]
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

import type { FetchFn } from '../src/sources/http.ts';
import { addDays, mskDate, mskDayStart } from '../src/time.ts';

type Json = Record<string, unknown>;

export interface ManifestUnit {
  dataset: string;
  mode: 'normal' | 'full' | 'backfill';
  since?: string;
  to?: string;
  date?: string;
  fetched_at: string;
  complete: boolean;
  keys: string[];
  forbidden?: boolean;
}

export interface BatchFile {
  id: number;
  idempotency_key: string;
  dataset: string;
  endpoint: string;
  request: string;
  fetched_at: string;
  received_at: string;
  run_id: string;
  seq: number;
  content_type: string;
  payload_sha: string;
}

const sha = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex');
const inner = (v: unknown): Json => {
  const o = (v ?? {}) as Json;
  return typeof o.result === 'object' && o.result !== null && !Array.isArray(o.result) ? (o.result as Json) : o;
};
const list = (v: unknown, k: string): Json[] => (inner(v)[k] as Json[] | undefined) ?? [];

/** Writes batches like the exporter; an answer it already holds is not written twice. */
export class Outbox {
  readonly dir: string;
  readonly batches: BatchFile[] = [];
  /** Off: a full set of rows is written for every run (what a run looks like without repeats). */
  dedupe = true;
  private readonly known = new Set<string>();
  private id = 0;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  add(b: { dataset: string; path: string; request: unknown; payload: unknown; at: Date; runId: string; seq: number; received?: Date; contentType?: string }): string {
    const request = JSON.stringify(b.request);
    const text = typeof b.payload === 'string' ? b.payload : JSON.stringify(b.payload);
    const key = sha(`${b.dataset}\n${b.path}\n${request}\n${text}`);
    if (this.dedupe && this.known.has(key)) return key;
    this.known.add(key);
    this.id += 1;
    const gz = gzipSync(text);
    const meta: BatchFile = {
      id: this.id,
      idempotency_key: key,
      dataset: b.dataset,
      endpoint: b.path,
      request,
      fetched_at: b.at.toISOString(),
      received_at: (b.received ?? new Date(b.at.getTime() + 30_000)).toISOString(),
      run_id: b.runId,
      seq: b.seq,
      content_type: b.contentType ?? 'application/json',
      payload_sha: sha(text),
    };
    writeFileSync(join(this.dir, `${this.id}.gz`), gz);
    writeFileSync(join(this.dir, `${this.id}.json`), JSON.stringify(meta));
    writeFileSync(join(this.dir, 'cursor'), JSON.stringify({ client: 'demo', stub: false, after: this.id, last: this.id, mark: `${key} ${meta.received_at}` }));
    this.batches.push(meta);
    return key;
  }

  /** Takes the batches of a key (or a whole dataset) out of the directory; returns how to put them back. */
  hold(match: (b: BatchFile) => boolean): () => void {
    const held = this.batches.filter(match).map((b) => ({ b, gz: readGz(this.dir, b.id) }));
    for (const { b } of held) for (const ext of ['json', 'gz']) rmSync(join(this.dir, `${b.id}.${ext}`));
    return () => {
      for (const { b, gz } of held) {
        writeFileSync(join(this.dir, `${b.id}.gz`), gz);
        writeFileSync(join(this.dir, `${b.id}.json`), JSON.stringify(b));
      }
    };
  }
}

const readGz = (dir: string, id: number): Buffer => readFileSync(join(dir, `${id}.gz`));

export interface RunOptions {
  /** Datasets to collect, in the collector's order. Default: all of them. */
  only?: readonly string[];
  /** 'normal' = 3 days of postings (hourly), 'full' = 30. */
  mode?: 'normal' | 'full';
  /** The heartbeat carries `units` (design of the new collector); false = the collector before it. */
  manifest?: boolean;
  /** The analytics request of the collector before the manifest: single days, two metrics. */
  oldAnalytics?: boolean;
  /** Reported by the heartbeat instead of collecting anything. */
  reason?: string;
  /** Changes the units before the heartbeat is written. */
  units?: (u: ManifestUnit[]) => ManifestUnit[];
  /** The first days back of the finance dates (14 = the collector's own). */
  financeDays?: number;
  // The windows end here, not at the time of fetching (history is asked for month by month).
  until?: Date;
}

const DATASETS = [
  'seller.roles', 'seller.product_list', 'seller.product_info', 'seller.product_attributes', 'seller.prices', 'seller.stocks_analytics', 'seller.stocks_fbs',
  'seller.postings_fbo', 'seller.postings_fbs', 'seller.accrual_by_day', 'seller.accrual_types', 'seller.analytics', 'seller.returns', 'seller.reviews',
] as const;

export class Collector {
  readonly outbox: Outbox;
  private readonly fetchFn: FetchFn;
  private runs = 0;
  /** Product ids and skus of the last product run, as the collector remembers them. */
  productIds: string[] = [];
  skus: string[] = [];

  constructor(outbox: Outbox, fetchFn: FetchFn) {
    this.outbox = outbox;
    this.fetchFn = fetchFn;
  }

  async run(at: Date, o: RunOptions = {}): Promise<{ runId: string; units: ManifestUnit[] }> {
    const runId = `run-${String(++this.runs).padStart(4, '0')}`;
    const mode = o.mode ?? 'normal';
    const units: ManifestUnit[] = [];
    let seq = 0;
    const until = o.until ?? at;
    const today = mskDate(until);

    const ask = async (dataset: string, path: string, body: Json): Promise<{ key: string | null; json: unknown; status: number }> => {
      const res = await this.fetchFn(`https://api-seller.ozon.ru${path}`, { method: 'POST', body: JSON.stringify(body) });
      const json: unknown = await res.json();
      if (res.status !== 200) return { key: null, json, status: res.status };
      return { key: this.outbox.add({ dataset, path, request: body, payload: json, at, runId, seq: ++seq }), json, status: 200 };
    };
    const unit = (dataset: string, keys: (string | null)[], x: Partial<ManifestUnit> = {}): void => {
      units.push({
        dataset, mode, fetched_at: at.toISOString(), complete: keys.every((k) => k !== null), keys: keys.filter((k): k is string => k !== null), ...x,
      });
    };
    /** Pages until `next` gives null. */
    const paged = async (dataset: string, path: string, first: Json, next: (body: Json, json: unknown, rows: number) => Json | null, rowsOf: string): Promise<{ keys: (string | null)[]; pages: unknown[]; status: number }> => {
      const keys: (string | null)[] = [];
      const pages: unknown[] = [];
      let rows = 0;
      let body: Json | null = first;
      let status = 200;
      while (body) {
        const r = await ask(dataset, path, body);
        keys.push(r.key);
        status = r.status;
        if (r.key === null) break;
        pages.push(r.json);
        rows += list(r.json, rowsOf).length;
        body = next(body, r.json, rows);
      }
      return { keys, pages, status };
    };
    /** Ends when `total` rows came, with a short page, or with an empty one. */
    const byTotal = (token: string, rowsOf: string) => (body: Json, json: unknown, rows: number): Json | null => {
      const a = inner(json);
      const total = (a.total_items ?? a.total) as number | undefined;
      const n = list(json, rowsOf).length;
      const t = a[token] as string | undefined;
      if (n === 0 || !t || (total !== undefined ? rows >= total : n < Number(body.limit))) return null;
      return { ...body, [token]: t };
    };

    const since = (days: number): string => mskDayStart(addDays(today, -(days - 1))).toISOString();
    const chunk = <T>(xs: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

    for (const d of o.reason ? [] : DATASETS.filter((x) => !o.only || o.only.includes(x))) {
      switch (d) {
        case 'seller.roles':
          unit(d, [(await ask(d, '/v1/roles', {})).key]);
          break;
        case 'seller.product_list': {
          const r = await paged(d, '/v3/product/list', { filter: { visibility: 'ALL' }, last_id: '', limit: 1000 }, byTotal('last_id', 'items'), 'items');
          this.productIds = r.pages.flatMap((p) => list(p, 'items').map((i) => String(i.product_id)));
          unit(d, r.keys);
          break;
        }
        case 'seller.product_info': {
          const keys: (string | null)[] = [];
          const skus = new Set<string>();
          for (const ids of chunk(this.productIds, 200)) {
            const r = await ask(d, '/v3/product/info/list', { product_id: ids });
            keys.push(r.key);
            for (const p of list(r.json, 'items')) {
              for (const s of [p.sku, ...((p.sources as Json[] | undefined) ?? []).map((x) => x.sku)]) if (s) skus.add(String(s));
            }
          }
          this.skus = [...skus];
          unit(d, keys);
          break;
        }
        case 'seller.product_attributes': {
          // No job of the cabinet reads it: it must stay in the outbox untouched.
          for (const ids of chunk(this.productIds, 100)) {
            this.outbox.add({ dataset: d, path: '/v4/product/info/attributes', request: { filter: { visibility: 'ALL' }, last_id: '', limit: 100 }, payload: { result: ids.map((id) => ({ id })), total: String(this.productIds.length), last_id: '' }, at, runId, seq: ++seq });
          }
          break;
        }
        case 'seller.prices':
          unit(d, (await paged(d, '/v5/product/info/prices', { cursor: '', filter: { visibility: 'ALL' }, limit: 500 }, byTotal('cursor', 'items'), 'items')).keys);
          break;
        case 'seller.stocks_analytics': {
          const keys: (string | null)[] = [];
          for (const skus of chunk(this.skus, 100)) keys.push((await ask(d, '/v1/analytics/stocks', { skus })).key);
          unit(d, keys);
          break;
        }
        case 'seller.stocks_fbs': {
          const keys: (string | null)[] = [];
          for (const sku of chunk(this.skus, 500)) {
            const r = await paged(d, '/v2/product/info/stocks-by-warehouse/fbs', { sku, cursor: '', limit: 1000 }, (b, j) => (inner(j).has_next === true ? { ...b, cursor: inner(j).cursor } : null), 'products');
            keys.push(...r.keys);
          }
          unit(d, keys);
          break;
        }
        case 'seller.postings_fbo':
        case 'seller.postings_fbs': {
          const filter = { since: since(mode === 'full' ? 30 : 3), to: until.toISOString() };
          const path = d === 'seller.postings_fbo' ? '/v3/posting/fbo/list' : '/v4/posting/fbs/list';
          const first = { filter, limit: 100, cursor: '', with: { analytics_data: true, financial_data: true } };
          const r = await paged(d, path, first, (b, j) => (inner(j).has_next === true ? { ...b, cursor: inner(j).cursor } : null), 'postings');
          unit(d, r.keys, { since: filter.since, to: filter.to });
          break;
        }
        case 'seller.accrual_by_day':
          for (let i = 1; i <= (o.financeDays ?? 14); i++) {
            const date = addDays(today, -i);
            const r = await paged(d, '/v1/finance/accrual/by-day', { date, last_id: '' }, (b, j) => (inner(j).last_id ? { ...b, last_id: inner(j).last_id } : null), 'accruals');
            unit(d, r.keys, { date });
          }
          break;
        case 'seller.accrual_types':
          unit(d, [(await ask(d, '/v1/finance/accrual/types', {})).key]);
          break;
        case 'seller.analytics':
          if (o.oldAnalytics) {
            for (const i of [1, 7]) {
              const date = addDays(today, -i);
              unit(d, [(await ask(d, '/v1/analytics/data', { date_from: date, date_to: date, metrics: ['revenue', 'ordered_units'], dimension: ['sku', 'day'], limit: 1000, offset: 0 })).key], { date });
            }
          } else {
            const first = { date_from: addDays(today, -7), date_to: today, metrics: ['hits_view', 'hits_tocart', 'ordered_units', 'revenue'], dimension: ['sku', 'day'], limit: 1000, offset: 0 };
            const r = await paged(d, '/v1/analytics/data', first, (b, j) => (list(j, 'data').length < 1000 ? null : { ...b, offset: Number(b.offset) + 1000 }), 'data');
            unit(d, r.keys, { since: first.date_from, to: first.date_to });
          }
          break;
        case 'seller.returns': {
          const f = { time_from: since(14), time_to: until.toISOString() };
          const r = await paged(d, '/v1/returns/list', { limit: 500, last_id: 0, filter: { visual_status_change_moment: f } }, (b, j) => (inner(j).has_next === true ? { ...b, last_id: list(j, 'returns').at(-1)?.id } : null), 'returns');
          unit(d, r.keys, { since: f.time_from, to: f.time_to });
          break;
        }
        case 'seller.reviews': {
          const f = { published_from: since(30), published_to: until.toISOString() };
          const r = await paged(d, '/v2/review/list', { filters: f, last_id: '', limit: 100, sort_dir: 'ASC' }, (b, j) => (inner(j).has_next === true ? { ...b, last_id: inner(j).last_id } : null), 'reviews');
          unit(d, r.keys, { since: f.published_from, to: f.published_to, ...(r.status === 403 ? { forbidden: true } : {}) });
          break;
        }
      }
    }
    const out = o.units ? o.units(units) : units;
    const beat: Json = { version: o.manifest === false ? '0.3' : '0.4', finished_at: at.toISOString(), ...(o.reason ? { reason: o.reason } : {}) };
    if (o.manifest !== false) beat.units = out;
    this.outbox.add({ dataset: 'relay.heartbeat', path: 'relay', request: {}, payload: beat, at: new Date(at.getTime() + 1000), runId, seq: ++seq });
    return { runId, units: out };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) {
    process.stderr.write('usage: node apps/worker/test/golden-outbox.ts <dir> [--no-manifest]\n');
    process.exit(2);
  }
  const { ozonOnFixtures } = await import('./fake-ozon.ts');
  const c = new Collector(new Outbox(dir), ozonOnFixtures().fetch);
  const manifest = !process.argv.includes('--no-manifest');
  const r = await c.run(new Date('2026-11-27T09:00:00Z'), { mode: 'full', manifest });
  process.stdout.write(`${dir}: ${c.outbox.batches.length} batches, ${manifest ? r.units.length : 0} units in the manifest\n`);
}
