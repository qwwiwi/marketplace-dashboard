// Ozon Seller jobs: one per row of the summary table, docs/apis/ozon-seller.md section 9.
// Each page is written in one transaction: raw response + core upsert (architecture 3.4).
// Request bodies and response fields are [не проверено] (docs.ozon.ru closed by an antibot):
// they follow ozon-seller.md; every assumption is listed in apps/worker/README.md.
import { createHash } from 'node:crypto';

import type { z } from 'zod';

import { readCursor, writeCursor, type Db, type Row, type UpsertSpec } from '../db/index.ts';
import { WorkerError } from '../errors.ts';
import { log } from '../log.ts';
import { fromCents } from '../money.ts';
import type { HttpResponse, Route } from '../sources/http.ts';
import { OZON_HOSTS, ozonEndpointLabel } from '../sources/ozon/endpoints.ts';
import { ozBuyerRub, ozCents, ozInt, ozRub } from '../sources/ozon/parse.ts';
import * as S from '../sources/ozon/schemas.ts';
import { ozonPhoto } from '../sources/photo.ts';
import { addDays, mskDate, mskDayStart, parseWbTime } from '../time.ts';
import { OZON_MAX_PAGES, addRefs, chunks, inTx, markFinanceDays, markIncomplete, nextToken, storeRawAs, windowOf, write } from './common.ts';
import { linkSkus, productsBySku, setCardSkus, setListed } from './ozon-sku.ts';
import type { JobContext, JobDef } from './types.ts';

// --- helpers ----------------------------------------------------------------------------

async function post<Sc extends z.ZodType>(ctx: JobContext, schema: Sc, path: string, body: unknown) {
  return ctx.ozon.call(schema, { method: 'POST', host: OZON_HOSTS.seller, path, body, signal: ctx.signal });
}

function storeRaw(ctx: JobContext, tx: Db, res: HttpResponse): Promise<number> {
  return storeRawAs(ctx, tx, res, 'ozon', ozonEndpointLabel(res.route));
}

/**
 * Ozon timestamp -> ISO UTC. Ozon sends ISO 8601 with 'Z'; a value without a zone is taken
 * as Moscow wall time like the cabinet shows it (ASSUMED).
 */
export function ozTime(s: string): string {
  try {
    return parseWbTime(s);
  } catch {
    throw new WorkerError('bad_response');
  }
}

const today = (ctx: JobContext): string => mskDate(ctx.now());

function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

// --- 1: postings FBO / FBS -> core.order_line -----------------------------------------------

const ORDER_SPEC: UpsertSpec = {
  table: 'core.order_line',
  conflict: ['account_id', 'order_key'],
  compare: ['product_id', 'offer_id', 'ordered_at', 'scheme', 'warehouse', 'region', 'quantity', 'price_full', 'price_seller', 'price_buyer',
    'status', 'cancelled_at', 'source_updated'],
  // A later list without customer_price (or financial_data) keeps the known price,
  // but only for the same quantity: a line total of 2 pcs is never kept for 1 pc.
  keep: ['price_seller', 'price_buyer'],
  keepWhileSame: ['quantity'],
  // The article is optional in the answer, and it is all that tells whose an old sku is.
  keepAlways: ['offer_id'],
};
// A line whose seller price is (in part) the products[].price fallback: it fills an unknown price
// or another quantity, never replaces a known one.
const ORDER_FALLBACK_SPEC: UpsertSpec = { ...ORDER_SPEC, keepStored: ['price_seller'] };

type FinancialLine = NonNullable<NonNullable<S.OzonPosting['financial_data']>['products']>[number];

/**
 * financial_data line of each posting product. By position when both lists have the
 * same length and no position contradicts its sku or quantity (FBS lines carry one); otherwise
 * by product_id = sku and the same quantity first (two lines of one sku in another order), then
 * by product_id alone in list order; each line is taken once (the same sku twice gets two
 * different lines, never one line twice). A product left without a line then takes the line
 * without product_id at its own position when both lists have the same length (products
 * [A, B, C], lines [B, A, no id] – C keeps its line). A product without any line gets
 * null.
 */
export function financialLines(
  fin: readonly FinancialLine[],
  products: readonly { sku: string; quantity: number }[],
): (FinancialLine | null)[] {
  const noId = (f: FinancialLine | undefined): boolean => f !== undefined && (f.product_id === null || f.product_id === undefined);
  const qtyOf = (f: FinancialLine): number | null => (f.quantity === null || f.quantity === undefined ? null : Number(f.quantity));
  const fits = (f: FinancialLine | undefined, p: { sku: string; quantity: number }): boolean =>
    f !== undefined && (noId(f) || f.product_id === p.sku) && (qtyOf(f) === null || qtyOf(f) === p.quantity);
  const aligned = fin.length === products.length;
  if (aligned && products.every((p, i) => fits(fin[i], p))) return products.map((_, i) => fin[i] ?? null);
  const used = new Set<number>();
  const take = (match: (f: FinancialLine) => boolean): FinancialLine | null => {
    const j = fin.findIndex((f, k) => !used.has(k) && match(f));
    if (j < 0) return null;
    used.add(j);
    return fin[j] ?? null;
  };
  // Every exact match before any product takes a line of another quantity.
  const exact = products.map((p) => take((f) => f.product_id === p.sku && qtyOf(f) === p.quantity));
  const bySku = products.map((p, i) => exact[i] ?? take((f) => f.product_id === p.sku));
  if (!aligned) return bySku;
  // Lists of the same length: the no-id line at the product's own position first, then the
  // products still without a line take the unused no-id lines in order when the counts match
  // (products [A, B], lines [B, no id]: A takes the no-id line).
  const out = bySku.map((f, i) => {
    if (f !== null || used.has(i) || !noId(fin[i])) return f;
    used.add(i);
    return fin[i] ?? null;
  });
  const left = out.flatMap((f, i) => (f === null ? [i] : []));
  const spare = fin.flatMap((f, k) => (!used.has(k) && noId(f) ? [k] : []));
  if (left.length === spare.length) {
    for (const [n, i] of left.entries()) out[i] = fin[spare[n] ?? -1] ?? null;
  }
  return out;
}

function lineTotal(price: bigint | null, qty: number): bigint | null {
  return price === null ? null : price * BigInt(qty);
}

/** Ozon posting status -> order_line.status (ASSUMED status names). */
export function postingStatus(s: string): string {
  if (s === 'cancelled') return 'cancelled';
  if (s === 'delivered') return 'delivered';
  return 'ordered';
}

/** Buyer data of the FBS answer (customer name, phone, address; addressee): never stored. */
const BUYER_KEYS = new Set(['customer', 'addressee']);

/** Copy of an answer without buyer personal data (ozon-seller.md 1, /v4/posting/fbs/list). */
export function withoutBuyerData(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutBuyerData);
  if (typeof v === 'object' && v !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (!BUYER_KEYS.has(k)) out[k] = withoutBuyerData(x);
    return out;
  }
  return v;
}

/** Page size of both posting lists: limit 1–100 (ozon-seller.md 1). */
const POSTINGS_LIMIT = 100;

async function postingsJob(ctx: JobContext, scheme: 'FBO' | 'FBS'): Promise<void> {
  const { from, to } = windowOf(ctx);
  const path = scheme === 'FBO' ? '/v3/posting/fbo/list' : '/v4/posting/fbs/list';
  // Cursor pagination of both lists: postings[], cursor, has_next (ozon-seller.md 1).
  let cursor = '';
  for (let page = 0; ; page++) {
    if (page >= OZON_MAX_PAGES) {
      markIncomplete(ctx);
      break;
    }
    const { data, res } = await post(ctx, S.ozonPostingList, path, {
      filter: { since: mskDayStart(from).toISOString(), to: mskDayStart(addDays(to, 1)).toISOString() },
      limit: POSTINGS_LIMIT,
      cursor,
      sort_dir: 'ASC',
      with: { analytics_data: true, financial_data: true },
    });
    const postings = data?.postings ?? [];
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, { ...res, json: withoutBuyerData(res.json) });
      const products = await productsBySku(tx, ctx.accountId, postings.flatMap((p) => p.products.map((x) => x.sku)));
      const rows = new Map<string, { row: Row; qty: number; seller: bigint | null; buyer: bigint | null; fallback: boolean }>();
      for (const p of postings) {
        const at = p.created_at ?? p.in_process_at;
        if (!at) throw new WorkerError('bad_response');
        const fin = financialLines(p.financial_data?.products ?? [], p.products);
        for (const [i, x] of p.products.entries()) {
          const key = `${p.posting_number}:${x.sku}`;
          const f = fin[i] ?? null;
          // Seller price (предельная цена): financial_data price; products[].price only when the
          // answer gives no financial price.
          const finPrice = ozRub(f?.price);
          const fallback = finPrice === null;
          const seller = lineTotal(finPrice ?? ozRub(x.price), x.quantity);
          const buyer = lineTotal(ozBuyerRub(f?.customer_price), x.quantity);
          const cur = rows.get(key);
          if (cur) {
            // The same sku twice in one posting: one line, quantities and sums added.
            cur.qty += x.quantity;
            cur.seller = cur.seller === null || seller === null ? null : cur.seller + seller;
            cur.buyer = cur.buyer === null || buyer === null ? null : cur.buyer + buyer;
            cur.fallback ||= fallback;
            continue;
          }
          rows.set(key, {
            qty: x.quantity,
            seller,
            buyer,
            fallback,
            row: {
              account_id: ctx.accountId,
              marketplace: 'ozon',
              order_key: key,
              product_id: products.get(x.sku) ?? null,
              offer_id: x.offer_id || null,
              ordered_at: ozTime(at),
              scheme,
              warehouse: p.analytics_data?.warehouse_name ?? null,
              region: p.analytics_data?.region ?? null,
              quantity: 0,
              price_full: null,
              price_buyer: null,
              status: postingStatus(p.status),
              cancelled_at: null,
              source_updated: null,
              raw_id: rawId,
            },
          });
        }
      }
      // Line totals (price x quantity): mart orders_sum sums price_seller, orders_sum_buyer price_buyer.
      const money = (c: bigint | null): string | null => (c === null ? null : fromCents(c));
      for (const [spec, fallback] of [[ORDER_SPEC, false], [ORDER_FALLBACK_SPEC, true]] as const) {
        const out = [...rows.values()]
          .filter((r) => r.fallback === fallback)
          .map((r) => ({ ...r.row, quantity: r.qty, price_seller: money(r.seller), price_buyer: money(r.buyer) }));
        await write(ctx, tx, spec, out);
      }
    });
    const next = nextToken(ctx, data?.has_next ?? false, data?.cursor ?? '', cursor);
    if (next === null) break;
    cursor = next;
  }
  await inTx(ctx, (tx) => linkSkus(ctx, tx, 'ozon.postings'));
}

// --- 3: stocks -> core.stock_snapshot (hourly, one row per day) ------------------------------
// Two jobs and two kinds of warehouses: Ozon's (FBO, /v1/analytics/stocks) and the seller's own (FBS,
// /v2/product/info/stocks-by-warehouse/fbs). The kind is a part of the key, so neither touches the
// rows of the other, and the readers add up the last snapshot of each.

const STOCK_SPEC: UpsertSpec = {
  table: 'core.stock_snapshot',
  conflict: ['account_id', 'product_id', 'warehouse', 'snapshot_date', 'seller_warehouse'],
  compare: ['available', 'in_way_from_client', 'reserved'],
  update: ['available', 'in_way_from_client', 'reserved', 'snapshot_at', 'raw_id'],
};

/** Skus the stock jobs ask about: all of the cabinet (goods may still lie under an old one), or the ones the collector asked about. */
async function stockSkus(ctx: JobContext): Promise<string[]> {
  const refs = await ctx.sql<{ ref_value: string }[]>`
    select distinct ref_value from core.product_ref
    where account_id = ${ctx.accountId} and ref_type in ('ozon_sku', 'ozon_sku_old') order by ref_value`;
  const asked = ctx.params.skus ? new Set(ctx.params.skus) : null;
  return refs.map((r) => r.ref_value).filter((s) => !asked || asked.has(s));
}

interface StockRow {
  productId: number;
  warehouse: string;
  available: number;
  fromClient: number | null;
  reserved: number | null;
}

/** Writes one complete answer about `skus` for one kind of warehouses; what is not in it is gone. */
async function writeStocks(ctx: JobContext, tx: Db, sellerWarehouse: boolean, skus: readonly string[], stocks: readonly StockRow[], rawId: number): Promise<void> {
  const day = today(ctx);
  const at = ctx.now().toISOString();
  await write(
    ctx,
    tx,
    STOCK_SPEC,
    stocks.map((s) => ({
      account_id: ctx.accountId,
      product_id: s.productId,
      warehouse: s.warehouse,
      snapshot_date: day,
      snapshot_at: at,
      available: s.available,
      in_way_to_client: null,
      in_way_from_client: s.fromClient,
      reserved: s.reserved,
      raw_id: rawId,
      seller_warehouse: sellerWarehouse,
    })),
  );
  // A product that left a warehouse disappears from the answer: today's row goes to 0.
  const gone = await tx`
    update core.stock_snapshot s
    set available = 0, in_way_from_client = s.in_way_from_client * 0, reserved = s.reserved * 0, snapshot_at = ${at}, raw_id = ${rawId}
    where s.account_id = ${ctx.accountId} and s.snapshot_date = ${day} and s.seller_warehouse = ${sellerWarehouse}
      and (s.available <> 0 or coalesce(s.in_way_from_client, 0) <> 0 or coalesce(s.reserved, 0) <> 0)
      and not exists (
        select 1 from unnest(${stocks.map((s) => s.productId)}::bigint[], ${stocks.map((s) => s.warehouse)}::text[]) as x(p, w)
        where x.p = s.product_id and x.w = s.warehouse)`;
  // One that left all of them since an earlier day has no row today, and its last snapshot would stay
  // the stock for ever: the zero of today is written once.
  const left = await tx`
    insert into core.stock_snapshot
      (account_id, product_id, warehouse, snapshot_date, snapshot_at, available, in_way_from_client, reserved, raw_id, seller_warehouse)
    select s.account_id, s.product_id, s.warehouse, ${day}::date, ${at}::timestamptz, 0, s.in_way_from_client * 0, s.reserved * 0, ${rawId}::bigint, s.seller_warehouse
    from (select distinct product_id from core.product_ref
          where account_id = ${ctx.accountId} and ref_type = 'ozon_sku' and ref_value = any(${[...skus]}::text[])) p
    join lateral (select max(m.snapshot_date) as d from core.stock_snapshot m
                  where m.product_id = p.product_id and m.seller_warehouse = ${sellerWarehouse}) l on l.d < ${day}::date
    join core.stock_snapshot s on s.product_id = p.product_id and s.seller_warehouse = ${sellerWarehouse} and s.snapshot_date = l.d
    where s.available <> 0 or coalesce(s.in_way_from_client, 0) <> 0 or coalesce(s.reserved, 0) <> 0`;
  ctx.counters.rowsUpserted += gone.count + left.count;
}

async function stocksJob(ctx: JobContext): Promise<void> {
  const skus = await stockSkus(ctx);
  if (skus.length === 0) {
    ctx.outcome.status = 'skipped'; // no products yet: ozon.products runs first
    return;
  }
  const pages: { res: HttpResponse; items: z.output<typeof S.ozonStocks>['items'] }[] = [];
  for (const batch of chunks(skus, 100)) {
    const { data, res } = await post(ctx, S.ozonStocks, '/v1/analytics/stocks', { skus: batch });
    pages.push({ res, items: data?.items ?? [] });
  }
  await inTx(ctx, async (tx) => {
    let rawId = 0;
    for (const p of pages) rawId = await storeRaw(ctx, tx, p.res);
    const all = pages.flatMap((p) => p.items);
    const products = await productsBySku(tx, ctx.accountId, all.map((i) => i.sku));
    const agg = new Map<string, StockRow>();
    for (const i of all) {
      const productId = products.get(i.sku);
      if (productId === undefined) continue;
      const warehouse = i.warehouse_name ?? i.cluster_name ?? 'Ozon';
      const k = `${productId}\u0001${warehouse}`;
      const cur = agg.get(k) ?? { productId, warehouse, available: 0, fromClient: 0, reserved: null };
      cur.available += i.available_stock_count ?? 0;
      cur.fromClient = (cur.fromClient ?? 0) + (i.return_from_customer_stock_count ?? 0);
      agg.set(k, cur);
    }
    await writeStocks(ctx, tx, false, skus, [...agg.values()], rawId);
  });
}

/** Skus and rows of one request; Ozon allows 1000 of each (ozon-seller.md 3). */
const FBS_SKUS = 500;
const FBS_LIMIT = 1000;

/**
 * The seller's own warehouses. Every page of every chunk first: a missing one would read as «not in
 * stock», so a set that did not come to its end writes nothing (partial).
 */
async function stocksFbsJob(ctx: JobContext): Promise<void> {
  const skus = await stockSkus(ctx);
  if (skus.length === 0) {
    ctx.outcome.status = 'skipped';
    return;
  }
  const pages: { res: HttpResponse; products: z.output<typeof S.ozonStocksFbs>['products'] }[] = [];
  for (const sku of chunks(skus, FBS_SKUS)) {
    let cursor: string | null = '';
    for (let page = 0; cursor !== null; page++) {
      const { data, res } = await post(ctx, S.ozonStocksFbs, '/v2/product/info/stocks-by-warehouse/fbs', { sku, cursor, limit: FBS_LIMIT });
      if (!data || page >= OZON_MAX_PAGES) markIncomplete(ctx);
      else {
        pages.push({ res, products: data.products });
        cursor = nextToken(ctx, data.has_next ?? data.products.length >= FBS_LIMIT, data.cursor ?? '', cursor);
      }
      if (ctx.outcome.status === 'partial') return;
    }
  }
  await inTx(ctx, async (tx) => {
    let rawId = 0;
    for (const p of pages) rawId = await storeRaw(ctx, tx, p.res);
    const all = pages.flatMap((p) => p.products);
    const products = await productsBySku(tx, ctx.accountId, all.map((i) => i.sku));
    // The seller sets one stock per product and warehouse. A product with two skus may be answered
    // twice with it: the greater number, not the sum (ASSUMED).
    const byId = new Map<string, StockRow & { present: number }>();
    for (const i of all) {
      const productId = products.get(i.sku);
      if (productId === undefined) continue;
      const present = ozInt(i.present) ?? 0;
      const reserved = ozInt(i.reserved) ?? 0;
      const warehouse = i.warehouse_name || (i.warehouse_id ? `Склад ${i.warehouse_id}` : 'Склад продавца');
      const k = `${productId}\u0001${i.warehouse_id ?? warehouse}`;
      const cur = byId.get(k);
      if (!cur || cur.present < present) byId.set(k, { productId, warehouse, available: Math.max(present - reserved, 0), fromClient: null, reserved, present });
    }
    // Two warehouses of one name are one line.
    const agg = new Map<string, StockRow>();
    for (const { present: _present, ...r } of byId.values()) {
      const k = `${r.productId}\u0001${r.warehouse}`;
      const cur = agg.get(k);
      agg.set(k, cur ? { ...cur, available: cur.available + r.available, reserved: (cur.reserved ?? 0) + (r.reserved ?? 0) } : r);
    }
    await writeStocks(ctx, tx, true, skus, [...agg.values()], rawId);
  });
}

// --- 2: /v1/analytics/data -> core.funnel_daily ------------------------------------------

const FUNNEL_SPEC: UpsertSpec = {
  table: 'core.funnel_daily',
  conflict: ['account_id', 'product_id', 'stat_date'],
  compare: ['views', 'add_to_cart', 'orders', 'orders_amount', 'buyouts', 'buyouts_amount'],
};
/** Metrics asked from /v1/analytics/data, in the order of the request. */
export const ANALYTICS_METRICS = ['hits_view', 'hits_tocart', 'ordered_units', 'revenue'] as const;
export type AnalyticsMetric = (typeof ANALYTICS_METRICS)[number];
/** The only metrics Ozon gives without Premium Plus (ozon-seller.md 2). */
const BASIC_METRICS: ReadonlySet<AnalyticsMetric> = new Set(['ordered_units', 'revenue']);
export const ANALYTICS_LIMIT = 1000;

/**
 * Names of the values of an answer row with `count` values. The answer carries no metric names
 * (metrics[] are numbers in the order of the request). Without Premium Plus Ozon drops the paid
 * metrics and returns the basic ones, still in the request order: two values per row, which a
 * positional parse would store as views and add_to_cart. A row of any other length cannot be
 * labelled: null, never a guess.
 */
export function analyticsMetricNames(count: number): readonly AnalyticsMetric[] | null {
  if (count === ANALYTICS_METRICS.length) return ANALYTICS_METRICS;
  const basic = ANALYTICS_METRICS.filter((m) => BASIC_METRICS.has(m));
  return count === basic.length ? basic : null;
}

async function analyticsJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  // All pages first, then one transaction: the skus of one product may sit on different pages.
  const pages: { res: HttpResponse; rows: z.output<typeof S.ozonAnalytics>['data'] }[] = [];
  for (let offset = 0; ; offset += ANALYTICS_LIMIT) {
    if (offset >= OZON_MAX_PAGES * ANALYTICS_LIMIT) {
      markIncomplete(ctx);
      break;
    }
    const { data, res } = await post(ctx, S.ozonAnalytics, '/v1/analytics/data', {
      date_from: from,
      date_to: to,
      metrics: [...ANALYTICS_METRICS],
      dimension: ['sku', 'day'],
      limit: ANALYTICS_LIMIT,
      offset,
    });
    pages.push({ res, rows: data?.data ?? [] });
    if ((data?.data ?? []).length < ANALYTICS_LIMIT) break;
  }
  {
    const rowsIn = pages.flatMap((pg) => pg.rows);
    // Every row labelled before anything is written. A row of an unknown shape is never guessed:
    // it is skipped and the run ends partial (one odd row does not stop the other rows).
    const named = rowsIn.flatMap((r) => {
      const names = analyticsMetricNames(r.metrics.length);
      if (names === null) return [];
      const value = (m: AnalyticsMetric): number | null | undefined => {
        const i = names.indexOf(m);
        return i < 0 ? undefined : r.metrics[i];
      };
      return [{ r, value, count: names.length }];
    });
    const odd = rowsIn.length - named.length;
    if (odd > 0) {
      log('ozon.analytics.unlabelled', { job: 'ozon.analytics', rows: odd });
      markIncomplete(ctx);
    }
    const short = named.filter((x) => x.count < ANALYTICS_METRICS.length).length;
    if (short > 0) log('ozon.analytics.basic_metrics', { job: 'ozon.analytics', rows: short, metrics: [...BASIC_METRICS] });
    await inTx(ctx, async (tx) => {
      let rawId = 0;
      for (const pg of pages) rawId = await storeRaw(ctx, tx, pg.res);
      const products = await productsBySku(tx, ctx.accountId, rowsIn.map((r) => r.dimensions[0]?.id));
      // One product may have several skus (FBO/FBS, sources[]): rows are summed per product
      // and day, so no sku overwrites another and the order of the answer does not matter.
      const agg = new Map<string, { pid: number; day: string; v: (number | null)[]; cents: bigint | null }>();
      const add = (a: number | null, b: number | null | undefined): number | null =>
        b === null || b === undefined ? a : (a ?? 0) + Math.round(b);
      for (const { r, value } of named) {
        const sku = r.dimensions[0]?.id;
        const day = r.dimensions[1]?.id?.slice(0, 10);
        const pid = sku ? products.get(sku) : undefined;
        if (pid === undefined || !day) continue; // unknown sku: picked up after ozon.products
        // A metric that did not come back stays null (no subscription), never another one's value.
        const views = value('hits_view');
        const cart = value('hits_tocart');
        const units = value('ordered_units');
        const revenue = value('revenue');
        const k = `${pid}\u0001${day}`;
        const cur = agg.get(k) ?? { pid, day, v: [null, null, null], cents: null };
        cur.v = [add(cur.v[0] ?? null, views), add(cur.v[1] ?? null, cart), add(cur.v[2] ?? null, units)];
        const c = revenue === null || revenue === undefined ? null : ozCents(revenue);
        cur.cents = c === null ? cur.cents : (cur.cents ?? 0n) + c;
        agg.set(k, cur);
      }
      const rows: Row[] = [...agg.values()].map((a) => ({
        account_id: ctx.accountId,
        product_id: a.pid,
        stat_date: a.day,
        views: a.v[0] ?? null,
        add_to_cart: a.v[1] ?? null,
        orders: a.v[2] ?? null,
        orders_amount: a.cents === null ? null : fromCents(a.cents),
        buyouts: null,
        buyouts_amount: null,
        raw_id: rawId,
      }));
      await write(ctx, tx, FUNNEL_SPEC, rows);
    });
  }
}

// --- 4.1: accruals by day -> core.finance_line (+ sales -> core.sale_event) ---------------

const FINANCE_SPEC: UpsertSpec = {
  table: 'core.finance_line',
  conflict: ['account_id', 'line_key'],
  compare: ['operation_date', 'report_id', 'category', 'source_type', 'product_id', 'order_key', 'quantity', 'amount'],
};
const SALE_SPEC: UpsertSpec = {
  table: 'core.sale_event',
  conflict: ['account_id', 'event_key'],
  compare: ['event_type', 'product_id', 'order_key', 'event_at', 'quantity', 'amount_buyer', 'amount_payout'],
};

/**
 * Advertising rule (architecture 2.6) for accruals. Promotion paid only from accruals (pay per
 * order, search promotion) is ad spend that Performance statistics may not have: source_type
 * 'ozon_promo:…'. A Performance campaign charge that also shows up in accruals is
 * 'ozon_perf_dup:…' – out of payout AND out of ad_spend, because Performance statistics already
 * count it. Both are 'advertising', never in payout.
 *
 * Pay per order (CPO) exists in Performance too. Such accruals are 'ozon_cpo:…':
 * the marts add them to ad_spend only on a day without Performance CPO statistics of the same
 * cabinet (src/jobs/mart.ts) – the same 30 ₽ from both sources is counted once. Other
 * promotion ('ozon_promo:…', e.g. search promotion) has no Performance counterpart and is
 * always added. A confirmed type id (OZON_AD_TYPE_IDS) wins over the name.
 */
export const OZON_PROMO_PREFIX = 'ozon_promo:';
export const OZON_CPO_PREFIX = 'ozon_cpo:';
export const OZON_PERF_DUP_PREFIX = 'ozon_perf_dup:';
const PERF_DUP = /performance|трафарет|оплата за клик|рекламн\S* кампани/i;
const CPO = /оплат\S* за заказ|pay.?per.?order|\bcpo\b/i;
const PROMO = /продвижени|реклам|promotion|advert/i;

/**
 * Accrual type ids (/v1/finance/accrual/types) of advertising confirmed by the reconciliation of
 * a closed week against the Performance cabinet. Empty: fill in the
 * ids of «Оплата за заказ», «Продвижение в поиске» and «Трафареты» from /types of your own key.
 */
export const OZON_AD_TYPE_IDS: ReadonlyMap<string, 'promo' | 'cpo' | 'perf_dup'> = new Map();

// Names are matched in Russian and in the Ozon service codes
// (MarketplaceServiceItemDirectFlowLogistic, …DelivToCustomer, …ReturnFlowLogistic, …Dropoff…,
// …Fulfillment: names of the Ozon finance services, ASSUMED to be what /types may return). The
// reverse rule goes first: «…ReturnAfterDelivToCustomer» is a return, not a delivery. Packing an
// order is its handling like «сборка»; Placements is «размещение» on a warehouse.
const RULES: [RegExp, string][] = [
  [
    /обратн\S* (логистик|магистрал|доставк)|возврат\S* (логистик|доставк)|обработк\S* (возврат|невыкуп)|reverse|return.?flow|return.?(after|not).?deliv|return.?part.?goods|redistribution.?returns/i,
    'reverse_logistics',
  ],
  [/логистик|доставк|магистрал|последн\S* мил|last.?mile|обработк|сборк|упаковк|packing.?fee|package.?cost|drop.?off|выдач|pick.?up|logistic|deliv(?!ered)|flow.?trans|fulfil/i, 'logistics'],
  [/хранени|размещени|placements?\b|storage/i, 'storage'],
  [/приёмк|приемк|acceptance/i, 'acceptance'],
  [/штраф|неустойк|penalt/i, 'penalty'],
  [/эквайринг|acquiring/i, 'acquiring'],
  [/комисси|вознагражден|commission/i, 'commission'],
  [/компенсац|возмещени|compensation/i, 'compensation'],
  [/возврат|return/i, 'return'],
  [/выручк|продаж|реализаци|sale|доставлен/i, 'sale'],
];

export interface OzonLineClass {
  category: string;
  sourceType: string;
}

/** Category of core.finance_line for an accrual component by its type (confirmed id first, then name). */
export function classifyAccrual(accruedCategory: string | null, typeName: string, typeId?: string): OzonLineClass {
  const confirmed = typeId === undefined ? undefined : OZON_AD_TYPE_IDS.get(typeId);
  if (confirmed === 'perf_dup') return { category: 'advertising', sourceType: `${OZON_PERF_DUP_PREFIX}${typeName}` };
  if (confirmed === 'cpo') return { category: 'advertising', sourceType: `${OZON_CPO_PREFIX}${typeName}` };
  if (confirmed === 'promo') return { category: 'advertising', sourceType: `${OZON_PROMO_PREFIX}${typeName}` };
  const text = `${accruedCategory ?? ''} ${typeName}`;
  if (PERF_DUP.test(text)) return { category: 'advertising', sourceType: `${OZON_PERF_DUP_PREFIX}${typeName}` };
  if (CPO.test(text)) return { category: 'advertising', sourceType: `${OZON_CPO_PREFIX}${typeName}` };
  if (PROMO.test(text)) return { category: 'advertising', sourceType: `${OZON_PROMO_PREFIX}${typeName}` };
  for (const [re, category] of RULES) if (re.test(text)) return { category, sourceType: typeName };
  return { category: 'other', sourceType: typeName };
}

/** One ledger line of an accrual; components with the same key are summed. */
export interface AccrualLine {
  key: string;
  /** Accrual type id of a typed component (null: sale, commission, the unexplained rest). */
  typeId: string | null;
  category: string;
  sourceType: string;
  sku: string | null;
  orderKey: string | null;
  quantity: number | null;
  cents: bigint;
}

const abs = (c: bigint): bigint => (c < 0n ? -c : c);

/** Source type of the mark-up Ozon takes back: part of the sale's money, never a sale of its own. */
const OZON_MARKUP = 'commission.markup';

/**
 * Goods sold above the seller price (abroad): Ozon takes its own mark-up back inside
 * commission.commission = sale_commission - (sale_amount - seller_price). Returns that take-back
 * (against the sale), or 0 when the amounts are not exactly this shape.
 */
function markupTakeBack(sale: bigint | null, seller: bigint | null, com: bigint, full: bigint | null): bigint {
  if (sale === null || seller === null || full === null || abs(sale) <= abs(seller)) return 0n;
  const takeBack = (sale < 0n ? -abs(seller) : abs(seller)) - sale;
  return full - com === takeBack ? takeBack : 0n;
}

/**
 * Money components of one accrual (ozon-seller.md 4.1) -> ledger lines.
 * - Every amount must be RUB where a currency is given (ozRub), otherwise bad_response. Not
 *   commission.commission and seller_price: they only explain the rest, in another currency nothing.
 * - POSTING: per product commission.sale_amount (sale, sign as sent) and sale_commission (sign
 *   normalised against the sale: a charge on a sale, a refund on a reversed sale; when null, the
 *   full commission.commission, sign as sent), the mark-up taken back (markupTakeBack) and its
 *   delivery.services[] by type. The documentation has the services in posting.delivery: read only
 *   when no product has its own, so the same money is never taken twice. ITEM: item_fees per sku and type. NON_ITEM: one typed fee.
 *   CONTAINER_FEES: typed fees, with a sku where given.
 * - total_amount is the money of the accrual: what the components do not explain becomes an
 *   'other' line 'unmapped:<category>', so the ledger (payout) always equals Ozon's total even
 *   where a component mapping is wrong. To confirm on an anonymised answer at the first live run.
 * - Keys are stable: day, accrual_id, component kind, type and sku – never the
 *   position in the answer; a key met twice is one line with the amounts added.
 */
export function accrualLines(a: S.OzonAccrual, day: string, typeName: (id: string) => string): AccrualLine[] {
  const total = ozRub(a.total_amount);
  if (total === null) throw new WorkerError('bad_response');
  const cat = (a.accrued_category ?? '').toUpperCase();
  const unit = a.unit_number ?? a.posting?.posting_number ?? null;
  const products = a.posting?.products ?? [];
  const onlySku = products.length === 1 ? (products[0]?.sku ?? null) : null;
  const orderKey = (sku: string | null): string | null =>
    (cat === 'POSTING' || cat === 'ITEM') && unit ? (sku ? `${unit}:${sku}` : unit) : null;
  const out = new Map<string, AccrualLine>();
  const add = (kind: string, label: string, cls: OzonLineClass, sku: string | null, qty: number | null, cents: bigint, typeId: string | null = null): void => {
    if (cents === 0n) return;
    const key = `oza:${day}:${a.accrual_id}:${kind}:${label}:${sku ?? ''}`;
    const cur = out.get(key);
    if (cur) {
      cur.cents += cents;
      cur.quantity = cur.quantity === null || qty === null ? (cur.quantity ?? qty) : cur.quantity + qty;
      return;
    }
    out.set(key, { key, typeId, category: cls.category, sourceType: cls.sourceType, sku, orderKey: orderKey(sku), quantity: qty, cents });
  };
  const typed = (kind: string, typeId: string, accrued: S.OzMoneyValue | null | undefined, sku: string | null, qty: number | null): void => {
    add(kind, typeId, classifyAccrual(a.accrued_category ?? null, typeName(typeId), typeId), sku, qty, ozRub(accrued) ?? 0n, typeId);
  };

  for (const p of products) {
    const sku = p.sku ?? null;
    const qty = p.quantity ?? null;
    const sale = ozRub(p.commission?.sale_amount);
    if (sale !== null) add('sale', 'sale_amount', { category: 'sale', sourceType: 'commission.sale_amount' }, sku, qty, sale);
    const com = ozRub(p.commission?.sale_commission);
    const full = ozBuyerRub(p.commission?.commission);
    if (com !== null) {
      // Against the sale: a charge on a sale, a refund on a reversed sale. Without a sale amount
      // (a commission refund on its own) the sign of the accrual's total decides.
      const sign = sale !== null ? (sale < 0n ? 1n : -1n) : total >= 0n ? 1n : -1n;
      const charge = sign * abs(com);
      add('commission', 'sale_commission', { category: 'commission', sourceType: 'commission.sale_commission' }, sku, qty, charge);
      // No quantity: the units are on the sale line.
      const markup = markupTakeBack(sale, ozBuyerRub(p.commission?.seller_price), charge, full);
      add('sale', 'markup', { category: 'sale', sourceType: OZON_MARKUP }, sku, null, markup);
    } else if (full !== null) {
      add('commission', 'commission', { category: 'commission', sourceType: 'commission.commission' }, sku, qty, full);
    }
  }
  const ofProducts = products.flatMap((p) => (p.delivery?.services ?? []).map((s) => ({ ...s, sku: p.sku ?? null })));
  const services = ofProducts.length > 0 ? ofProducts : (a.posting?.delivery?.services ?? []).map((s) => ({ ...s, sku: s.sku ?? onlySku }));
  for (const s of services) typed('delivery', s.type_id, s.accrued, s.sku, null);
  for (const f of a.item_fees?.fees ?? []) for (const fee of f.fees ?? []) typed('item', fee.type_id, fee.accrued, f.sku ?? null, f.quantity ?? null);
  if (a.non_item_fee) typed('non_item', a.non_item_fee.type_id, a.non_item_fee.accrued, null, null);
  for (const c of a.container_fees?.fees ?? []) {
    if (c.type_id) typed('container', c.type_id, c.accrued, c.sku ?? null, c.quantity ?? null);
    for (const fee of c.fees ?? []) typed('container', fee.type_id, fee.accrued, c.sku ?? null, c.quantity ?? null);
  }

  let sum = 0n;
  for (const l of out.values()) sum += l.cents;
  add('rest', 'rest', { category: 'other', sourceType: `unmapped:${cat || 'UNKNOWN'}` }, onlySku, null, total - sum);
  return [...out.values()].filter((l) => l.cents !== 0n);
}

interface AccrualPage {
  res: HttpResponse;
  accruals: S.OzonAccrual[];
}

async function financeJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  // Accrual type dictionary (accrual_types[]: id, name, description; ozon-seller.md 4.1).
  const { data: typesData, res: typesRes } = await post(ctx, S.ozonAccrualTypes, '/v1/finance/accrual/types', {});
  await inTx(ctx, async (tx) => {
    await storeRaw(ctx, tx, typesRes);
  });
  const types = new Map((typesData?.accrual_types ?? []).map((t) => [t.id, t.name]));
  const typeName = (id: string): string => types.get(id) ?? `type ${id}`;

  const unmapped: Unmapped = new Map();
  for (const day of eachDay(from, to)) {
    // All pages of a day first (last_id lives 15 minutes), then the whole day is
    // reconciled in one transaction. A day that could not be read to the end writes nothing.
    const pages: AccrualPage[] = [];
    let lastId = '';
    let complete = false;
    for (let page = 0; page < OZON_MAX_PAGES; page++) {
      const { data, res } = await post(ctx, S.ozonAccrualByDay, '/v1/finance/accrual/by-day', { date: day, last_id: lastId });
      if (!data) break; // 204 / empty body: not a complete empty day, the day stays as it was
      pages.push({ res, accruals: data.accruals });
      const next = data.last_id === null || data.last_id === undefined ? '' : String(data.last_id);
      // An empty last_id = no more data (ozon-seller.md 4.1); more without a new last_id = stuck.
      if (!(data.has_next ?? next !== '')) {
        complete = true;
        break;
      }
      if (next === '' || next === lastId) break;
      lastId = next;
    }
    if (!complete) {
      markIncomplete(ctx);
      continue;
    }
    await writeAccrualDay(ctx, day, pages, typeName, unmapped);
  }
  logUnmapped(unmapped);
}

/** 'other' lines of a run by type (or by the unexplained rest of a category): sum and count. */
type Unmapped = Map<string, { typeId: string | null; name: string; lines: number; cents: bigint }>;

function noteUnmapped(unmapped: Unmapped, line: AccrualLine): void {
  if (line.category !== 'other') return;
  const k = `${line.typeId ?? ''}\u0001${line.sourceType}`;
  const cur = unmapped.get(k) ?? { typeId: line.typeId, name: line.sourceType, lines: 0, cents: 0n };
  cur.lines += 1;
  cur.cents += line.cents;
  unmapped.set(k, cur);
}

/**
 * One log line per accrual type that went to 'other' (an unknown name, a type id missing from
 * /types, or 'unmapped:<category>' – money the components did not explain): what to add to RULES
 * or to the parser, seen in the worker log, never silently «Прочее».
 */
function logUnmapped(unmapped: Unmapped): void {
  for (const u of unmapped.values()) {
    log('ozon.finance.unmapped', {
      job: 'ozon.finance',
      ...(u.typeId === null ? {} : { type_id: u.typeId }),
      type_name: u.name.slice(0, 120),
      category: 'other',
      rows: u.lines,
      amount: fromCents(u.cents),
    });
  }
}

/**
 * One Moscow day of accruals in one transaction: lines upserted by their stable
 * keys, lines and accrual sales of the day that are no longer in the answer (or became 0) are
 * set to 0 – the worker role may not delete in core (0007). A repeat changes nothing.
 */
async function writeAccrualDay(ctx: JobContext, day: string, pages: AccrualPage[], typeName: (id: string) => string, unmapped: Unmapped): Promise<void> {
  await inTx(ctx, async (tx) => {
    // An accrual met twice (e.g. on two pages) is one accrual: the last copy wins, nothing is
    // summed across copies. Lines of one accrual are already summed by accrualLines.
    const byAccrual = new Map<string, { a: S.OzonAccrual; rawId: number }>();
    for (const p of pages) {
      const rawId = await storeRaw(ctx, tx, p.res);
      for (const a of p.accruals) byAccrual.set(a.accrual_id, { a, rawId });
    }
    const all: { line: AccrualLine; rawId: number }[] = [];
    for (const { a, rawId } of byAccrual.values()) {
      for (const line of accrualLines(a, day, typeName)) all.push({ line, rawId });
    }
    const products = await productsBySku(tx, ctx.accountId, all.map((x) => x.line.sku));
    const lines: Row[] = [];
    const sales: Row[] = [];
    for (const { line, rawId } of all) {
      noteUnmapped(unmapped, line);
      const productId = line.sku ? (products.get(line.sku) ?? null) : null;
      lines.push({
        account_id: ctx.accountId,
        marketplace: 'ozon',
        line_key: line.key,
        operation_date: day,
        report_id: null,
        category: line.category,
        source_type: line.sourceType,
        product_id: productId,
        order_key: line.orderKey,
        quantity: line.quantity,
        amount: fromCents(line.cents),
        raw_id: rawId,
      });
      // Buyouts of Ozon come from sale accruals (architecture 1.1): a positive sale line of an
      // order. A negative one is a reversal – returns come from /v1/returns/list.
      // The mark-up given back on a reversal is positive and not a sale either.
      if (line.category === 'sale' && line.sourceType !== OZON_MARKUP && line.orderKey && line.cents > 0n) {
        sales.push({
          account_id: ctx.accountId,
          marketplace: 'ozon',
          event_key: `acc:${line.key}`,
          event_type: 'sale',
          product_id: productId,
          order_key: line.orderKey,
          event_at: mskDayStart(day).toISOString(),
          quantity: line.quantity ?? 1,
          amount_buyer: fromCents(line.cents),
          amount_payout: null,
          raw_id: rawId,
        });
      }
    }
    await write(ctx, tx, FINANCE_SPEC, lines);
    await write(ctx, tx, SALE_SPEC, sales);
    // The day was read to the end: its ledger is known, a day without accruals is 0 (0026).
    // Not today: the accruals of the current date are still being added (ozon-seller.md 4.1).
    if (day < today(ctx)) await markFinanceDays(tx, ctx.accountId, [day]);
    const keys = lines.map((l) => String(l.line_key));
    const saleKeys = sales.map((s) => String(s.event_key));
    const goneLines = await tx`
      update core.finance_line set amount = 0
      where account_id = ${ctx.accountId} and marketplace = 'ozon' and operation_date = ${day}
        and not (line_key = any(${keys}::text[])) and amount <> 0`;
    const goneSales = await tx`
      update core.sale_event set quantity = 0, amount_buyer = 0
      where account_id = ${ctx.accountId} and marketplace = 'ozon' and event_key like ${`acc:oza:${day}:%`}
        and not (event_key = any(${saleKeys}::text[])) and (quantity <> 0 or coalesce(amount_buyer, 0) <> 0)`;
    ctx.counters.rowsUpserted += goneLines.count + goneSales.count;
  });
}

// --- 4.2: realization reports of a closed month (raw: content kept for the reconciliation) ----

const POLL_MS = 10_000;
const REPORT_TIMEOUT_MS = 10 * 60_000;
/** Reports handled per run; more are left for the next run (partial). */
const REALIZATION_MAX_REPORTS = 20;
const REALIZATION_JOB = 'ozon.realization';

/** ops.sync_cursor of ozon.realization: report numbers whose file is stored in raw. */
interface RealizationState {
  stored: Record<string, { sha256: string; from: string | null; to: string | null }>;
}

/** The file link without its query (a signed link is a bearer capability until it expires). */
function linkWithoutQuery(link: string): string {
  try {
    const u = new URL(link);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '';
  }
}

/** Polls /v1/report/info every 10 s (10 minutes at most) until success. */
async function waitSellerReport(ctx: JobContext, code: string): Promise<{ data: z.output<typeof S.ozonReportInfo>; res: HttpResponse }> {
  const clock = ctx.ozon.http.clock;
  const started = clock.now();
  for (;;) {
    const { data, res } = await post(ctx, S.ozonReportInfo, '/v1/report/info', { code });
    const status = data?.status ?? '';
    if (data && status === 'success') return { data, res };
    if (status === 'failed') throw new WorkerError('bad_response');
    if (clock.now() - started >= REPORT_TIMEOUT_MS) throw new WorkerError('timeout');
    try {
      await clock.sleep(POLL_MS, ctx.signal);
    } catch {
      throw new WorkerError('cancelled');
    }
  }
}

/**
 * Realization reports, the order Ozon requires from November 2026 (ozon-seller.md 4.2; review
 * F9): /list for the month -> every report number -> /number/create {number} -> /v1/report/info
 * -> the file. A month may have several reports: each is handled and its content (bytes as
 * base64, sha256, size, type) is kept in raw for the monthly reconciliation with the accruals.
 * A report whose file is stored is not asked again (ops.sync_cursor). A file link on a host
 * outside the allowlist is not fetched: the run ends partial and says so.
 */
async function realizationJob(ctx: JobContext): Promise<void> {
  // Month of --from, otherwise the previous month (run on the 5th, architecture 3.2).
  const ref = ctx.params.from ?? addDays(`${today(ctx).slice(0, 7)}-01`, -1);
  const [y, m] = ref.split('-').map(Number) as [number, number];
  const first = `${ref.slice(0, 7)}-01`;
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  ctx.from = first;
  ctx.to = addDays(next, -1);
  // ASSUMED date format of from/to: YYYY-MM-DD (README).
  const { data: list, res: listRes } = await post(ctx, S.ozonRealizationList, '/v1/report/finance/realization/list', { from: ctx.from, to: ctx.to });
  await inTx(ctx, async (tx) => {
    await storeRaw(ctx, tx, listRes);
  });
  // A cursor of another shape is not trusted: the reports are fetched again (idempotent in raw).
  const savedState = S.realizationState.safeParse(await readCursor<unknown>(ctx.sql, 'ozon', REALIZATION_JOB, ctx.accountId));
  const state: RealizationState = savedState.success ? { stored: savedState.data.stored } : { stored: {} };
  const todo = (list?.reports ?? []).filter((r) => !state.stored[r.number]);
  if (todo.length > REALIZATION_MAX_REPORTS) markIncomplete(ctx);
  for (const r of todo.slice(0, REALIZATION_MAX_REPORTS)) {
    const { data: created, res: createdRes } = await post(ctx, S.ozonReportCode, '/v1/report/finance/realization/number/create', { number: r.number });
    if (!created) throw new WorkerError('bad_response', 204);
    await inTx(ctx, async (tx) => {
      await storeRaw(ctx, tx, createdRes);
    });
    const info = await waitSellerReport(ctx, created.code);
    const link = info.data.file ?? '';
    const infoStored: HttpResponse = { ...info.res, json: { ...info.data, file: linkWithoutQuery(link) } };
    if (!ctx.ozon.files.allows(link)) {
      await inTx(ctx, async (tx) => {
        await storeRaw(ctx, tx, infoStored);
      });
      markIncomplete(ctx); // content not kept: the host is not in MPDASH_OZON_REPORT_FILE_HOSTS
      continue;
    }
    const file = await ctx.ozon.files.download(link, ctx.signal);
    const sha256 = createHash('sha256').update(file.bytes).digest('hex');
    await inTx(ctx, async (tx) => {
      await storeRaw(ctx, tx, infoStored);
      await storeRawAs(
        ctx,
        tx,
        {
          status: 200,
          route: REPORT_FILE_ROUTE,
          request: { path: '/realization/file', body: { number: r.number } },
          json: {
            number: r.number,
            from: r.from ?? null,
            to: r.to ?? null,
            content_type: file.contentType,
            size: file.bytes.byteLength,
            sha256,
            base64: Buffer.from(file.bytes).toString('base64'),
          },
        },
        'ozon',
        'ozon-report-file:realization',
      );
      state.stored[r.number] = { sha256, from: r.from ?? null, to: r.to ?? null };
      await writeCursor(tx, 'ozon', REALIZATION_JOB, ctx.accountId, state);
    });
  }
}

/** Label route of a downloaded report file in raw (not a whitelist entry: never requested by HttpClient). */
const REPORT_FILE_ROUTE: Readonly<Route> = Object.freeze({ method: 'GET', host: 'report-file', template: '/realization/file', bucket: 'none' } as const);

// --- 5: products and prices --------------------------------------------------------------

const PRODUCT_SPEC: UpsertSpec = {
  table: 'core.product',
  conflict: ['account_id', 'external_id'],
  compare: ['offer_id', 'title', 'is_archived', 'image_url'],
  extraSet: ['updated_at = now()'],
};
const PRODUCT_LIMIT = 1000;

function skusOf(p: S.OzonProductInfo): string[] {
  const out = new Set<string>();
  if (p.sku) out.add(p.sku);
  for (const s of p.sources ?? []) if (s.sku) out.add(s.sku);
  return [...out];
}

async function productsJob(ctx: JobContext): Promise<void> {
  const listed: string[] = [];
  let lastId = '';
  for (let page = 0; ; page++) {
    if (page >= OZON_MAX_PAGES) {
      markIncomplete(ctx);
      break;
    }
    const { data: list, res: listRes } = await post(ctx, S.ozonProductList, '/v3/product/list', {
      filter: { visibility: 'ALL' },
      last_id: lastId,
      limit: PRODUCT_LIMIT,
    });
    const ids = (list?.items ?? []).map((i) => i.product_id);
    if (ids.length === 0) {
      await inTx(ctx, async (tx) => {
        await storeRaw(ctx, tx, listRes);
      });
      break;
    }
    listed.push(...ids);
    const { data: info, res: infoRes } = await post(ctx, S.ozonProductInfo, '/v3/product/info/list', { product_id: ids });
    const items = info?.items ?? [];
    await inTx(ctx, async (tx) => {
      await storeRaw(ctx, tx, listRes);
      const rawId = await storeRaw(ctx, tx, infoRes);
      await write(
        ctx,
        tx,
        PRODUCT_SPEC,
        items.map((p) => ({
          account_id: ctx.accountId,
          marketplace: 'ozon',
          external_id: p.id,
          offer_id: p.offer_id ?? null,
          title: p.name ?? null,
          image_url: ozonPhoto(p.primary_image, p.images),
          is_archived: p.is_archived === true || p.is_autoarchived === true,
          raw_id: rawId,
        })),
      );
      const got = await tx<{ id: string; external_id: string }[]>`
        select id, external_id from core.product
        where account_id = ${ctx.accountId} and external_id = any(${items.map((p) => p.id)}::text[])`;
      const byId = new Map(got.map((r) => [r.external_id, Number(r.id)]));
      const refs: { type: string; value: string; productId: number }[] = [];
      const skus: { sku: string; productId: number }[] = [];
      for (const p of items) {
        const pid = byId.get(p.id);
        if (pid === undefined) continue;
        refs.push({ type: 'ozon_product_id', value: p.id, productId: pid });
        if (p.offer_id) refs.push({ type: 'ozon_offer_id', value: p.offer_id, productId: pid });
        for (const sku of skusOf(p)) skus.push({ sku, productId: pid });
      }
      await addRefs(tx, ctx.accountId, refs);
      await setCardSkus(ctx, tx, skus);
      // Default link to the seller's item by seller article (= WB vendorCode); a manual link stays.
      const linked = await tx`
        update core.product p set item_id = i.id
        from app.item i
        where p.account_id = ${ctx.accountId} and p.item_id is null and p.offer_id is not null and i.sku_code = p.offer_id`;
      ctx.counters.rowsUpserted += linked.count;
    });
    // A short page is not the end: only an empty page or an empty last_id is.
    const next = list?.last_id ?? '';
    if (next === '') break;
    const go = nextToken(ctx, true, next, lastId);
    if (go === null) break;
    lastId = go;
  }
  await inTx(ctx, async (tx) => {
    // A list that was not read to the end, or an empty one, does not say who left it.
    if (ctx.outcome.status === undefined && listed.length > 0) await setListed(ctx, tx, listed);
    await linkSkus(ctx, tx, 'ozon.products');
  });
}

const PRICE_SPEC: UpsertSpec = {
  table: 'core.price_snapshot',
  conflict: ['account_id', 'product_id', 'snapshot_date'],
  compare: ['price', 'price_discount'],
};

async function pricesJob(ctx: JobContext): Promise<void> {
  const day = today(ctx);
  let cursor = '';
  for (let page = 0; ; page++) {
    if (page >= OZON_MAX_PAGES) {
      markIncomplete(ctx);
      break;
    }
    const { data, res } = await post(ctx, S.ozonPrices, '/v5/product/info/prices', {
      filter: { visibility: 'ALL' },
      cursor,
      limit: PRODUCT_LIMIT,
    });
    const items = data?.items ?? [];
    await inTx(ctx, async (tx) => {
      await storeRaw(ctx, tx, res);
      if (items.length === 0) return;
      const got = await tx<{ id: string; external_id: string }[]>`
        select id, external_id from core.product
        where account_id = ${ctx.accountId} and external_id = any(${items.map((i) => i.product_id)}::text[])`;
      const byId = new Map(got.map((r) => [r.external_id, Number(r.id)]));
      const rows: Row[] = [];
      for (const i of items) {
        const pid = byId.get(i.product_id);
        if (pid === undefined) continue;
        const price = ozCents(i.price?.price);
        const old = ozCents(i.price?.old_price);
        rows.push({
          account_id: ctx.accountId,
          product_id: pid,
          snapshot_date: day,
          // Before the seller discount (old_price, 0 = none) and the seller's price.
          price: old !== null && old > 0n ? fromCents(old) : price === null ? null : fromCents(price),
          price_discount: price === null ? null : fromCents(price),
        });
      }
      await write(ctx, tx, PRICE_SPEC, rows);
    });
    // Cursor of /v5 (ozon-seller.md 5): an empty page or an empty cursor ends it.
    const next = data?.cursor ?? '';
    if (items.length === 0 || next === '') break;
    const go = nextToken(ctx, true, next, cursor);
    if (go === null) break;
    cursor = go;
  }
}

// --- 6: returns -> core.sale_event 'return' --------------------------------------------------

export const RETURNS_LIMIT = 500;

async function returnsJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  let lastId = 0;
  for (let page = 0; ; page++) {
    if (page >= OZON_MAX_PAGES) {
      markIncomplete(ctx);
      break;
    }
    const { data, res } = await post(ctx, S.ozonReturns, '/v1/returns/list', {
      filter: {
        visual_status_change_moment: {
          time_from: mskDayStart(from).toISOString(),
          time_to: mskDayStart(addDays(to, 1)).toISOString(),
        },
      },
      limit: RETURNS_LIMIT,
      last_id: lastId,
    });
    const list = data?.returns ?? [];
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      const products = await productsBySku(tx, ctx.accountId, list.map((r) => r.product?.sku));
      const rows: Row[] = [];
      for (const r of list) {
        // A cancellation before the buyout is not a return of a sold unit (ASSUMED type names).
        if (/cancel/i.test(r.type ?? '')) continue;
        const at = r.logistic?.return_date ?? r.visual?.change_moment;
        if (!at) continue;
        const qty = r.product?.quantity ?? 1;
        const p = r.product?.price;
        const price = ozBuyerRub(p ? { amount: p.price, currency_code: p.currency_code } : null);
        const sku = r.product?.sku ?? null;
        rows.push({
          account_id: ctx.accountId,
          marketplace: 'ozon',
          event_key: `ret:${r.id}`,
          event_type: 'return',
          product_id: sku ? (products.get(sku) ?? null) : null,
          order_key: r.posting_number && sku ? `${r.posting_number}:${sku}` : (r.posting_number ?? null),
          event_at: ozTime(at),
          quantity: qty,
          // A return is always negative, whatever sign Ozon gives the price.
          amount_buyer: price === null ? null : fromCents(-(abs(price) * BigInt(qty))),
          amount_payout: null,
          raw_id: rawId,
        });
      }
      await write(ctx, tx, SALE_SPEC, rows);
    });
    // last_id = id of the last return loaded (ozon-seller.md 6); has_next without a new id is
    // an incomplete load.
    const last = list[list.length - 1];
    const lastNum = last && /^\d+$/.test(last.id) ? last.id : '';
    const next = nextToken(ctx, data?.has_next ?? list.length === RETURNS_LIMIT, lastNum, String(lastId));
    if (next === null) break;
    lastId = Number(next);
  }
}

// --- 7: reviews -------------------------------------------------------------------------------

const REVIEW_SPEC: UpsertSpec = {
  table: 'core.review',
  conflict: ['account_id', 'review_id'],
  compare: ['product_id', 'created_at', 'rating', 'text', 'text_untrusted', 'is_answered'],
};

/**
 * /v2/review/list (v1 is deprecated, ozon-seller.md 7). The window goes to Ozon as
 * published_from/published_to and every record is checked against both Moscow bounds again,
 * so a backfill window never takes a page that runs past its `to`.
 */
async function reviewsJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  const since = mskDayStart(from);
  const until = mskDayStart(addDays(to, 1));
  const inWindow = (at: string): boolean => {
    const t = Date.parse(at);
    return t >= since.getTime() && t < until.getTime();
  };
  let lastId = '';
  for (let page = 0; ; page++) {
    if (page >= OZON_MAX_PAGES) {
      markIncomplete(ctx);
      break;
    }
    let got;
    try {
      got = await post(ctx, S.ozonReviews, '/v2/review/list', {
        limit: 100,
        last_id: lastId,
        sort_dir: 'DESC',
        filters: { published_from: since.toISOString(), published_to: until.toISOString(), status: 'ALL' },
      });
    } catch (e) {
      // No access (subscription, ozon-seller.md 7): skipped, not error. Only on the first page.
      if (page === 0 && e instanceof WorkerError && e.code === 'auth_failed' && e.httpStatus === 403) {
        ctx.outcome.status = 'skipped';
        return;
      }
      throw e;
    }
    const { data, res } = got;
    const list = data?.reviews ?? [];
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      const products = await productsBySku(tx, ctx.accountId, list.map((r) => r.sku));
      await write(
        ctx,
        tx,
        REVIEW_SPEC,
        list
          .filter((r) => inWindow(ozTime(r.published_at)))
          .map((r) => ({
            account_id: ctx.accountId,
            review_id: r.id,
            product_id: r.sku ? (products.get(r.sku) ?? null) : null,
            created_at: ozTime(r.published_at),
            rating: r.rating ?? null,
            // Untrusted third-party text: data only, never instructions. The marker goes with
            // the row to every consumer (core.review.text_untrusted, migration 0015).
            text: r.text ?? null,
            text_untrusted: true,
            // ASSUMED: a seller answer is a comment on the review.
            is_answered: (r.comments_amount ?? 0) > 0,
            raw_id: rawId,
          })),
      );
    });
    const oldest = list[list.length - 1];
    if (!oldest) break;
    if (Date.parse(ozTime(oldest.published_at)) < since.getTime()) break; // newest first: the window is covered
    const next = nextToken(ctx, data?.has_next ?? false, data?.last_id ?? '', lastId);
    if (next === null) break;
    lastId = next;
  }
}

// --- 8: key expiry (/v1/roles -> ops.key_status 'ozon') --------------------------------------

/** Days before expiry when the key is reported (ozon-seller.md 0). */
export const OZON_KEY_WARN_DAYS = 14;

async function keyExpiryJob(ctx: JobContext): Promise<void> {
  const { data } = await post(ctx, S.ozonRoles, '/v1/roles', {});
  const raw = data?.expires_at ?? null;
  const expires = raw ? new Date(ozTime(raw)) : null;
  const now = ctx.now();
  // checked_at moves on every run; only a new row or a changed expiry counts.
  const got = await ctx.sql<{ changed: boolean }[]>`
    with old as (select expires_at from ops.key_status where source = 'ozon')
    insert into ops.key_status (source, expires_at, checked_at)
    values ('ozon', ${expires ? expires.toISOString() : null}, ${now.toISOString()})
    on conflict (source) do update set expires_at = excluded.expires_at, checked_at = excluded.checked_at
    returning (not exists (select 1 from old) or (select expires_at from old) is distinct from ops.key_status.expires_at) as changed`;
  if (got[0]?.changed) ctx.counters.rowsUpserted += 1;
  if (expires && expires.getTime() <= now.getTime()) throw new WorkerError('key_expired');
}

// --- registry --------------------------------------------------------------------------------

export const OZON_JOBS: JobDef[] = [
  { name: 'ozon.postings_fbo', source: 'ozon', defaultDays: { hourly: 3, nightly: 30, manual: 3 }, run: (c) => postingsJob(c, 'FBO') },
  { name: 'ozon.postings_fbs', source: 'ozon', defaultDays: { hourly: 3, nightly: 30, manual: 3 }, run: (c) => postingsJob(c, 'FBS') },
  { name: 'ozon.stocks', source: 'ozon', run: stocksJob },
  { name: 'ozon.stocks_fbs', source: 'ozon', run: stocksFbsJob },
  // Yesterday back to 7 days ago (ozon-seller.md 2); depth without Premium may be 3 months.
  { name: 'ozon.analytics', source: 'ozon', defaultDays: { nightly: 8, manual: 8 }, minDate: (t) => addDays(t, -92), run: analyticsJob },
  { name: 'ozon.finance', source: 'ozon', defaultDays: { nightly: 14, manual: 14 }, run: financeJob },
  { name: 'ozon.realization', source: 'ozon', run: realizationJob },
  { name: 'ozon.products', source: 'ozon', run: productsJob },
  { name: 'ozon.prices', source: 'ozon', run: pricesJob },
  { name: 'ozon.returns', source: 'ozon', defaultDays: { nightly: 14, manual: 14 }, run: returnsJob },
  { name: 'ozon.reviews', source: 'ozon', defaultDays: { nightly: 14, manual: 14 }, run: reviewsJob },
  { name: 'ozon.key_expiry', source: 'ozon', run: keyExpiryJob },
];
