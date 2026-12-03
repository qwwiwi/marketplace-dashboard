// Wildberries jobs: one per row of the summary table, docs/apis/wildberries.md section 11.
// Each page is written in one transaction: raw response + core upsert + cursor (architecture 3.4).
import { z } from 'zod';

import { ensureWbProducts, fillWbProductFacts, knownWbProducts, readCursor, writeCursor, type Db, type Row, type UpsertSpec } from '../db/index.ts';
import { WorkerError } from '../errors.ts';
import { log } from '../log.ts';
import { fromCents, money2, negAbs, toCents } from '../money.ts';
import type { HttpRequest, HttpResponse } from '../sources/http.ts';
import { WB_FINANCE_START, WB_HOSTS, endpointLabel } from '../sources/wb/endpoints.ts';
import * as S from '../sources/wb/schemas.ts';
import { wbPhoto } from '../sources/photo.ts';
import { addDays, mskDate, mskDateTime, parseWbTime } from '../time.ts';
import { addRefs, chunks, inTx, markFinanceDays, splitWindow, storeRawAs, windowOf, write } from './common.ts';
import type { JobContext, JobDef } from './types.ts';

// --- helpers ----------------------------------------------------------------------------

async function fetchPage<Sc extends z.ZodType>(ctx: JobContext, schema: Sc, req: HttpRequest) {
  return ctx.wb.call(schema, { ...req, signal: ctx.signal });
}

function storeRaw(ctx: JobContext, tx: Db, res: HttpResponse): Promise<number> {
  return storeRawAs(ctx, tx, res, 'wb', endpointLabel(res.route));
}

const today = (ctx: JobContext): string => mskDate(ctx.now());

/** WB date or datetime -> Moscow calendar date. */
function wbDay(s: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : mskDate(new Date(parseWbTime(s)));
}

function isNullDate(s: string | null | undefined): boolean {
  return !s || s.startsWith('0001-01-01');
}

// --- 1, 2: orders and sales (statistics-api, cursor lastChangeDate) ---------------------

const ORDER_SPEC: UpsertSpec = {
  table: 'core.order_line',
  conflict: ['account_id', 'order_key'],
  compare: ['product_id', 'ordered_at', 'scheme', 'warehouse', 'region', 'quantity', 'price_full', 'price_with_disc', 'price_buyer',
    'status', 'cancelled_at', 'source_updated'],
  // A known price is never replaced by a missing one.
  keep: ['price_full', 'price_with_disc', 'price_buyer'],
};

const SALE_SPEC: UpsertSpec = {
  table: 'core.sale_event',
  conflict: ['account_id', 'event_key'],
  compare: ['event_type', 'product_id', 'order_key', 'event_at', 'quantity', 'amount_buyer', 'amount_payout'],
  // A temporary finishedPrice 0 (buyerPrice) never replaces a known buyer price.
  keep: ['amount_buyer'],
};

/** WB finishedPrice: a 0 is temporary – the buyer price is unknown (null), never 0 RUB. */
function buyerPrice(v: string | null | undefined): string | null {
  return toCents(v) === 0n ? null : money2(v);
}

interface StatCursor {
  lastChangeDate: string;
}

async function statisticsJob(ctx: JobContext, kind: 'orders' | 'sales'): Promise<void> {
  const job = `wb.${kind}`;
  const saved = await readCursor<StatCursor>(ctx.sql, 'wb', job, ctx.accountId);
  // Explicit window (nightly -2 days, backfill, manual) starts at its first day; the hourly
  // run continues from the cursor; the very first run starts 89 days back (90 days kept).
  let dateFrom = ctx.from
    ? `${ctx.from}T00:00:00`
    : (saved?.lastChangeDate ?? `${addDays(today(ctx), -89)}T00:00:00`);
  let best = saved?.lastChangeDate ?? null;
  const path = kind === 'orders' ? '/api/v1/supplier/orders' : '/api/v1/supplier/sales';

  for (;;) {
    // The page (up to 80 000 rows, no size parameter) is read as a stream and written in
    // batches of STAT_BATCH rows, one transaction each (raw slice + core upsert): memory stays
    // bounded by one batch (a whole page does not fit the worker heap). The cursor moves
    // only after the whole page is written, so a run that dies mid-page reloads that page.
    const page: { last: S.WbOrderRow | null } = { last: null };
    const onBatch = async (rows: S.WbOrderRow[], raw: unknown[], res: HttpResponse): Promise<void> => {
      const tail = rows[rows.length - 1];
      if (tail) page.last = tail;
      await inTx(ctx, async (tx) => {
        const rawId = await storeRaw(ctx, tx, { ...res, json: raw });
        const products = await ensureWbProducts(tx, ctx.accountId, rows.map((r) => r.nmId));
        const refs = rows
          .filter((r) => r.barcode && products.has(r.nmId))
          .map((r) => ({ type: 'wb_barcode', value: String(r.barcode), productId: products.get(r.nmId) ?? 0 }));
        await addRefs(tx, ctx.accountId, refs);
        // A card the content API does not return (trash, deleted) gets its article, brand and
        // subject from the order or sale row; a card's own values stay.
        // Not counted: rows_upserted of these jobs is their order and sale rows.
        await fillWbProductFacts(
          tx,
          ctx.accountId,
          rows.map((r) => ({ nmId: r.nmId, offerId: r.supplierArticle, brand: r.brand, category: r.subject })),
        );
        if (kind === 'orders') {
          await write(ctx, tx, ORDER_SPEC, rows.map((r) => orderRow(ctx.accountId, r, products, rawId)));
        } else {
          await write(ctx, tx, SALE_SPEC, (rows as S.WbSaleRow[]).map((r) => saleRow(ctx.accountId, r, products, rawId)));
        }
      });
    };
    const req: HttpRequest = { method: 'GET', host: WB_HOSTS.statistics, path, query: { dateFrom, flag: 0 }, signal: ctx.signal };
    const n =
      kind === 'orders'
        ? await ctx.wb.callArray(S.wbOrderRow, req, STAT_BATCH, onBatch)
        : await ctx.wb.callArray(S.wbSaleRow, req, STAT_BATCH, onBatch);
    const lastRow = page.last;
    if (n === 0 || !lastRow) break;
    const next = lastRow.lastChangeDate;
    const advance = best === null || Date.parse(parseWbTime(next)) > Date.parse(parseWbTime(best));
    if (advance) {
      await ctx.sql.begin(async (tx) => {
        await writeCursor(tx, 'wb', job, ctx.accountId, { lastChangeDate: next } satisfies StatCursor);
      });
      best = next;
    }
    // No progress (all rows share the same lastChangeDate as the request) – stop, never loop.
    if (Date.parse(parseWbTime(next)) <= Date.parse(parseWbTime(dateFrom))) break;
    dateFrom = next;
  }
}

/** Rows of a statistics page per transaction (memory bound of wb.orders / wb.sales). */
export const STAT_BATCH = 5000;

function orderRow(accountId: number, r: S.WbOrderRow, products: Map<number, number>, rawId: number): Row {
  const cancelled = r.isCancel === true;
  return {
    account_id: accountId,
    marketplace: 'wb',
    order_key: r.srid,
    product_id: products.get(r.nmId) ?? null,
    ordered_at: parseWbTime(r.date),
    scheme: r.warehouseType ?? null,
    warehouse: r.warehouseName ?? null,
    region: r.regionName ?? null,
    quantity: 1,
    price_full: money2(r.totalPrice),
    // The seller price when the order feed gave no sellerPrice (price_seller, mart orders_sum);
    // finishedPrice is what the buyer paid – stored, never a base of orders.
    price_with_disc: money2(r.priceWithDisc),
    price_buyer: buyerPrice(r.finishedPrice),
    status: cancelled ? 'cancelled' : 'ordered',
    cancelled_at: cancelled && !isNullDate(r.cancelDate) ? parseWbTime(String(r.cancelDate)) : null,
    source_updated: parseWbTime(r.lastChangeDate),
    raw_id: rawId,
  };
}

function saleRow(accountId: number, r: S.WbSaleRow, products: Map<number, number>, rawId: number): Row {
  // saleID 'S…' is a sale, anything else a return (wildberries.md 2, to confirm on live data).
  const isSale = r.saleID.startsWith('S');
  return {
    account_id: accountId,
    marketplace: 'wb',
    event_key: r.saleID,
    event_type: isSale ? 'sale' : 'return',
    product_id: products.get(r.nmId) ?? null,
    order_key: r.srid,
    event_at: parseWbTime(r.date),
    quantity: 1,
    // Buyouts are at the buyer price, finishedPrice: what the buyer
    // paid after SPP. The seller price (priceWithDisc) is the base of orders only.
    amount_buyer: isSale ? buyerPrice(r.finishedPrice) : negAbs(buyerPrice(r.finishedPrice)),
    amount_payout: isSale ? money2(r.forPay) : negAbs(r.forPay),
    raw_id: rawId,
  };
}

// --- 3: order feed ("today"; orders with deferred payment missing in supplier/orders) ----

// The feed owns price_seller (sellerPrice, предельная цена): it is written on insert and on
// update; the other fields of an order known from statistics stay as they are. sellerPrice is
// optional: a later answer without it (a cancel) keeps the known price.
const FEED_SPEC: UpsertSpec = {
  table: 'core.order_line',
  conflict: ['account_id', 'order_key'],
  compare: ['price_seller'],
  update: ['price_seller'],
  keep: ['price_seller'],
};
// A cancel seen in the real-time feed updates the status of an order already known.
const FEED_CANCEL_SPEC: UpsertSpec = {
  table: 'core.order_line',
  conflict: ['account_id', 'order_key'],
  compare: ['status', 'price_seller'],
  update: ['status', 'source_updated', 'price_seller'],
  keep: ['price_seller'],
};
// The documented maximum: at 1 request per minute, small pages of a 30-day window would not
// fit into the job time limit.
const FEED_LIMIT = 10_000;

/**
 * selectedPeriod of the feed: date-time values (a bare date is not accepted), Moscow days.
 * The current day ends now, a past day at its last second.
 */
function feedPeriod(from: string, to: string, now: Date): { start: string; end: string } {
  const end = to >= mskDate(now) ? mskDateTime(now) : `${to}T23:59:59`;
  return { start: `${from}T00:00:00+03:00`, end: `${end}+03:00` };
}

async function orderFeedJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  // Fixed for all pages: pagination within one snapshotTime requires the same period.
  const selectedPeriod = feedPeriod(from, to, ctx.now());
  let snapshotTime: string | null = null;
  for (let offset = 0; ; offset += FEED_LIMIT) {
    const pagination: Record<string, unknown> = { offset, limit: FEED_LIMIT };
    if (snapshotTime) pagination.snapshotTime = snapshotTime;
    const { data, res } = await fetchPage(ctx, S.wbOrderFeed, {
      method: 'POST',
      host: WB_HOSTS.analytics,
      path: '/api/analytics/v1/order-feed',
      body: { selectedPeriod, pagination },
    });
    if (!data) break;
    snapshotTime = snapshotTime ?? data.data.snapshotTime ?? null;
    const orders = data.data.orders;
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      const products = await ensureWbProducts(tx, ctx.accountId, orders.map((o) => o.nmId));
      // supplier/orders stays the source of the order's fields; the feed updates only its
      // seller price and a cancel.
      const feedRows: Row[] = orders.map((o) => ({
          account_id: ctx.accountId,
          marketplace: 'wb',
          order_key: o.srid,
          product_id: products.get(o.nmId) ?? null,
          ordered_at: parseWbTime(o.createdAt),
          scheme: null,
          warehouse: o.warehouseName ?? null,
          region: o.warehouseRegion ?? null,
          quantity: 1,
          price_full: null,
          price_seller: money2(o.sellerPrice),
          price_buyer: null,
          status: o.status === 'cancel' ? 'cancelled' : 'ordered',
          cancelled_at: null,
          source_updated: o.updatedAt ? parseWbTime(o.updatedAt) : null,
          raw_id: rawId,
        }));
      await write(ctx, tx, FEED_CANCEL_SPEC, feedRows.filter((r) => r.status === 'cancelled'));
      await write(ctx, tx, FEED_SPEC, feedRows.filter((r) => r.status !== 'cancelled'));
    });
    if (orders.length < FEED_LIMIT) break;
  }
}

// --- 4.1: stocks on WB warehouses (hourly snapshot kept per day) -----------------------

const STOCK_SPEC: UpsertSpec = {
  table: 'core.stock_snapshot',
  conflict: ['account_id', 'product_id', 'warehouse', 'snapshot_date', 'seller_warehouse'],
  compare: ['available', 'in_way_to_client', 'in_way_from_client'],
  update: ['available', 'in_way_to_client', 'in_way_from_client', 'snapshot_at', 'raw_id'],
};
const STOCK_LIMIT = 100_000;

async function stocksJob(ctx: JobContext): Promise<void> {
  const pages: { res: HttpResponse; items: z.output<typeof S.wbStocks>['data']['items'] }[] = [];
  for (let offset = 0; ; offset += STOCK_LIMIT) {
    const { data, res } = await fetchPage(ctx, S.wbStocks, {
      method: 'POST',
      host: WB_HOSTS.analytics,
      path: '/api/analytics/v1/stocks-report/wb-warehouses',
      body: { nmIds: [], limit: STOCK_LIMIT, offset },
    });
    const items = data?.data.items ?? [];
    pages.push({ res, items });
    if (items.length < STOCK_LIMIT) break;
  }
  const now = ctx.now();
  const day = mskDate(now);
  // One transaction for all pages: sizes of one product on one warehouse are summed.
  await inTx(ctx, async (tx) => {
    let rawId = 0;
    for (const p of pages) rawId = await storeRaw(ctx, tx, p.res);
    const all = pages.flatMap((p) => p.items);
    const products = await ensureWbProducts(tx, ctx.accountId, all.map((i) => i.nmId));
    const agg = new Map<string, Row>();
    for (const i of all) {
      const pid = products.get(i.nmId);
      if (pid === undefined) continue;
      const k = `${pid}\u0001${i.warehouseName}`;
      const cur = agg.get(k);
      if (cur) {
        cur.available = Number(cur.available) + i.quantity;
        cur.in_way_to_client = Number(cur.in_way_to_client) + (i.inWayToClient ?? 0);
        cur.in_way_from_client = Number(cur.in_way_from_client) + (i.inWayFromClient ?? 0);
      } else {
        agg.set(k, {
          account_id: ctx.accountId,
          product_id: pid,
          warehouse: i.warehouseName,
          snapshot_date: day,
          snapshot_at: now.toISOString(),
          available: i.quantity,
          in_way_to_client: i.inWayToClient ?? 0,
          in_way_from_client: i.inWayFromClient ?? 0,
          reserved: null,
          raw_id: rawId,
        });
      }
    }
    const rows = [...agg.values()];
    await write(ctx, tx, STOCK_SPEC, rows);
    // A product that left a warehouse disappears from the report: today's row goes to 0.
    const gone = await tx`
      update core.stock_snapshot s
      set available = 0, in_way_to_client = 0, in_way_from_client = 0, snapshot_at = ${now.toISOString()}, raw_id = ${rawId}
      where s.account_id = ${ctx.accountId} and s.snapshot_date = ${day}
        and (s.available <> 0 or s.in_way_to_client <> 0 or s.in_way_from_client <> 0)
        and not exists (
          select 1 from unnest(${rows.map((r) => Number(r.product_id))}::bigint[], ${rows.map((r) => String(r.warehouse))}::text[]) as x(p, w)
          where x.p = s.product_id and x.w = s.warehouse)`;
    ctx.counters.rowsUpserted += gone.count;
  });
}

// --- 5: finance (realization reports) --------------------------------------------------

const FINANCE_SPEC: UpsertSpec = {
  table: 'core.finance_line',
  conflict: ['account_id', 'line_key'],
  compare: ['operation_date', 'report_id', 'category', 'source_type', 'product_id', 'order_key', 'quantity', 'amount'],
};
// The API allows 100 000 rows, but such a page (about 70 fields a row, parsed, Zod copy, raw
// copy, SQL parameters) would not fit the worker heap; rrdId
// paging works with any limit, 20 000 rows keep one page well under 200 MB.
export const DETAIL_LIMIT = 20_000;
const RETURN_DOC = 'Возврат';
const PROMOTION = /продвижени|реклам/i;

/** The forPay part of a detail row is split into sale/return + commission + acquiring lines. */
export const FOR_PAY_SOURCE_TYPES = ['retailAmount', 'commission:forPay', 'acquiringFee'] as const;

interface Line {
  field: string;
  category: string;
  cents: bigint;
}

/**
 * One money component per line, sign from the seller's side (+ accrual, - charge).
 * sale/return + commission + acquiring == ±forPay exactly (commission is the remainder),
 * so the sum of a report's lines reconciles with its forPaySum.
 */
export function detailLines(r: S.WbDetailRow): Line[] {
  const sign = r.docTypeName === RETURN_DOC ? -1n : 1n;
  const retail = toCents(r.retailAmount) * sign;
  const acquiring = -toCents(r.acquiringFee) * sign;
  const forPay = toCents(r.forPay) * sign;
  return [
    { field: 'retailAmount', category: sign > 0n ? 'sale' : 'return', cents: retail },
    { field: 'commission:forPay', category: 'commission', cents: forPay - retail - acquiring },
    { field: 'acquiringFee', category: 'acquiring', cents: acquiring },
    { field: 'deliveryService', category: 'logistics', cents: -toCents(r.deliveryService) },
    { field: 'penalty', category: 'penalty', cents: -toCents(r.penalty) },
    { field: 'paidStorage', category: 'storage', cents: -toCents(r.paidStorage) },
    // Ads paid from the payout come as a deduction for promotion (ASSUMED, by bonusTypeName):
    // category 'advertising' keeps them out of payout; ad_spend already counts them.
    {
      field: 'deduction',
      category: PROMOTION.test(r.bonusTypeName ?? '') ? 'advertising' : 'deduction',
      cents: -toCents(r.deduction),
    },
    { field: 'paidAcceptance', category: 'acceptance', cents: -toCents(r.paidAcceptance) },
    { field: 'additionalPayment', category: 'compensation', cents: toCents(r.additionalPayment) },
  ];
}

type ReportPeriod = 'daily' | 'weekly';

/** The report list of a window, all pages; each page goes to raw (qa.wb_finance_week reads it). */
async function listReports(ctx: JobContext, from: string, to: string, period: ReportPeriod): Promise<S.WbReport[]> {
  const out: S.WbReport[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, res } = await fetchPage(ctx, S.wbReportListResponse, {
      method: 'POST',
      host: WB_HOSTS.finance,
      path: '/api/finance/v1/sales-reports/list',
      body: { dateFrom: from, dateTo: to, limit: 1000, offset, period },
    });
    await inTx(ctx, async (tx) => {
      await storeRaw(ctx, tx, res);
    });
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

const ledgerCursor = z.object({ ledger: z.enum(['daily', 'weekly']) });

/**
 * Period of the reports the ledger of this cabinet is built from.
 * One period only, so the same operation is never counted twice: a weekly report repeats the
 * operations of the daily ones of its week. The choice is made once and kept in ops.sync_cursor
 * ('wb', 'wb.finance'): ledger lines written before this choice existed are daily (the earlier
 * code read only daily) -> daily; else daily when the cabinet has daily reports in the window;
 * else weekly when it has weekly ones (a seller without daily reports had an empty ledger – every
 * mart month showed «к перечислению 0 ₽»). No reports at all: no choice yet (null).
 */
async function ledgerPeriod(ctx: JobContext, listed: Partial<Record<ReportPeriod, S.WbReport[]>>, from: string, to: string): Promise<ReportPeriod | null> {
  const saved = ledgerCursor.safeParse(await readCursor<unknown>(ctx.sql, 'wb', 'wb.finance', ctx.accountId));
  if (saved.success) return saved.data.ledger;
  const old = await ctx.sql<{ n: number }[]>`
    select count(*)::int as n from (
      select 1 from core.finance_line
      where account_id = ${ctx.accountId} and marketplace = 'wb' and report_id is not null limit 1) x`;
  let ledger: ReportPeriod | null = null;
  if ((old[0]?.n ?? 0) > 0) ledger = 'daily';
  else {
    listed.daily ??= await listReports(ctx, from, to, 'daily');
    // A backfill window of an old month may predate the cabinet's daily reports: weekly is
    // chosen only when the last two weeks have no daily report either.
    const recent = addDays(today(ctx), -13);
    const dailyNow = listed.daily.length > 0 || (to < recent && (await listReports(ctx, recent, today(ctx), 'daily')).length > 0);
    if (dailyNow) ledger = 'daily';
    else {
      listed.weekly ??= await listReports(ctx, from, to, 'weekly');
      if (listed.weekly.length > 0) ledger = 'weekly';
    }
  }
  if (ledger !== null) {
    await writeCursor(ctx.sql, 'wb', 'wb.finance', ctx.accountId, { ledger } satisfies z.infer<typeof ledgerCursor>);
    log('wb.finance.ledger', { job: 'wb.finance', ledger });
  }
  return ledger;
}

/** Days of the reports inside the window: their ledger is loaded once the detail is read to the end. */
function reportDays(reports: readonly S.WbReport[], from: string, to: string): string[] {
  const days = new Set<string>();
  for (const r of reports) {
    const a = wbDay(r.dateFrom);
    const b = wbDay(r.dateTo);
    for (let d = a < from ? from : a; d <= (b > to ? to : b); d = addDays(d, 1)) days.add(d);
  }
  return [...days];
}

async function financeJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  const asked: ReportPeriod = ctx.params.period ?? 'daily';
  // The report list of the asked period goes to raw: the nightly check compares forPaySum with the ledger.
  const listed: Partial<Record<ReportPeriod, S.WbReport[]>> = { [asked]: await listReports(ctx, from, to, asked) };
  const period = await ledgerPeriod(ctx, listed, from, to);
  if (period === null) return; // no report of either period in the window yet
  // The weekly reconciliation run of a daily ledger only lists the weekly reports.
  if (asked === 'weekly' && period === 'daily') return;
  const reports = (listed[period] ??= await listReports(ctx, from, to, period));
  if (reports.length === 0) return; // nothing reported yet: the days stay unknown (null in the marts)

  let rrdId = '0';
  let complete = false;
  for (;;) {
    const { data, res } = await fetchPage(ctx, S.wbDetailResponse, {
      method: 'POST',
      host: WB_HOSTS.finance,
      path: '/api/finance/v1/sales-reports/detailed',
      body: { dateFrom: from, dateTo: to, limit: DETAIL_LIMIT, rrdId: Number(rrdId), period },
    });
    if (!data || data.length === 0) {
      complete = true; // 204 – everything is fetched
      break;
    }
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      const products = await ensureWbProducts(tx, ctx.accountId, data.map((r) => r.nmId ?? 0));
      const rows: Row[] = [];
      const zero: string[] = [];
      for (const r of data) {
        const day = r.rrDate ? wbDay(r.rrDate) : r.saleDt ? wbDay(r.saleDt) : to;
        for (const l of detailLines(r)) {
          const key = `${r.rrdId}:${l.field}`;
          if (l.cents === 0n) {
            zero.push(key);
            continue;
          }
          rows.push({
            account_id: ctx.accountId,
            marketplace: 'wb',
            line_key: key,
            operation_date: day,
            report_id: r.reportId,
            category: l.category,
            source_type: l.field,
            product_id: r.nmId ? (products.get(r.nmId) ?? null) : null,
            order_key: r.srid ?? null,
            quantity: r.quantity ?? null,
            amount: fromCents(l.cents),
            raw_id: rawId,
          });
        }
      }
      await write(ctx, tx, FINANCE_SPEC, rows);
      // Zero components are not stored; one that was non-zero before is set to 0.
      if (zero.length > 0) {
        const z0 = await tx`
          update core.finance_line set amount = 0, raw_id = ${rawId}
          where account_id = ${ctx.accountId} and line_key = any(${zero}::text[]) and amount <> 0`;
        ctx.counters.rowsUpserted += z0.count;
      }
    });
    // Pagination ends only with 204 (wildberries.md 5.2): next page from the last rrdId.
    const last = data[data.length - 1];
    if (!last || last.rrdId === rrdId) break;
    rrdId = last.rrdId;
  }
  // A walk that did not end with 204 leaves the days unknown: a partial ledger is not shown as all.
  if (complete) {
    await inTx(ctx, async (tx) => {
      await markFinanceDays(tx, ctx.accountId, reportDays(reports, from, to));
    });
  }
}

// --- 6: paid storage (async report) and item returns: raw only ------------------------
// Storage money is in the finance ledger (paidStorage); returns money is in sales. These
// reports are kept in raw for audit and later allocation, not added to core (no double count).

async function storageJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  for (const w of splitWindow(from, to, 8)) {
    const { data: created } = await fetchPage(ctx, S.wbTaskCreated, {
      method: 'GET',
      host: WB_HOSTS.analytics,
      path: '/api/v1/paid_storage',
      query: { dateFrom: w.from, dateTo: w.to },
    });
    if (!created) throw new WorkerError('bad_response', 204);
    const taskId = created.data.taskId;
    let done = false;
    for (let i = 0; i < 30 && !done; i++) {
      const { data: st } = await fetchPage(ctx, S.wbTaskStatus, {
        method: 'GET',
        host: WB_HOSTS.analytics,
        path: `/api/v1/paid_storage/tasks/${encodeURIComponent(taskId)}/status`,
      });
      const status = st?.data.status ?? '';
      if (status === 'done') done = true;
      else if (status === 'canceled' || status === 'purged') throw new WorkerError('bad_response');
    }
    if (!done) throw new WorkerError('timeout');
    const { res } = await fetchPage(ctx, S.wbPaidStorage, {
      method: 'GET',
      host: WB_HOSTS.analytics,
      path: `/api/v1/paid_storage/tasks/${encodeURIComponent(taskId)}/download`,
    });
    await inTx(ctx, async (tx) => {
      await storeRaw(ctx, tx, res);
    });
  }
}

async function returnsJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  for (const w of splitWindow(from, to, 31)) {
    for (const status of ['active', 'archive'] as const) {
      for (let offset = 0; ; offset += 1000) {
        const { data, res } = await fetchPage(ctx, S.wbItemReturns, {
          method: 'GET',
          host: WB_HOSTS.analytics,
          path: '/api/analytics/v1/item-returns',
          query: { dateFrom: w.from, dateTo: w.to, status, limit: 1000, offset },
        });
        await inTx(ctx, async (tx) => {
          await storeRaw(ctx, tx, res);
        });
        if (!data || data.length < 1000) break;
      }
    }
  }
}

// --- 7.1: funnel by day ------------------------------------------------------------------

const FUNNEL_SPEC: UpsertSpec = {
  table: 'core.funnel_daily',
  conflict: ['account_id', 'product_id', 'stat_date'],
  compare: ['views', 'add_to_cart', 'orders', 'orders_amount', 'buyouts', 'buyouts_amount'],
};

async function funnelJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  const got = await ctx.sql<{ external_id: string }[]>`
    select external_id from core.product where account_id = ${ctx.accountId} and marketplace = 'wb' and not is_archived
    order by external_id::bigint`;
  const nmIds = got.map((r) => Number(r.external_id)).filter((n) => Number.isInteger(n) && n > 0);
  for (const batch of chunks(nmIds, 20)) {
    const { data, res } = await fetchPage(ctx, S.wbFunnel, {
      method: 'POST',
      host: WB_HOSTS.analytics,
      path: '/api/analytics/v3/sales-funnel/products/history',
      body: { selectedPeriod: { start: from, end: to }, nmIds: batch, skipDeletedNm: false, aggregationLevel: 'day' },
    });
    const items = data ?? [];
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      const products = await ensureWbProducts(tx, ctx.accountId, items.map((i) => i.product.nmId));
      // The funnel names the card (product.title, vendorCode, brandName, subjectName; wildberries.md
      // 7.1, deleted cards too: skipDeletedNm false) – the name of a card the content API lacks.
      await fillWbProductFacts(
        tx,
        ctx.accountId,
        items.map((i) => ({ nmId: i.product.nmId, title: i.product.title, offerId: i.product.vendorCode, brand: i.product.brandName, category: i.product.subjectName })),
      );
      const rows: Row[] = [];
      for (const it of items) {
        const pid = products.get(it.product.nmId);
        if (pid === undefined) continue;
        for (const h of it.history) {
          rows.push({
            account_id: ctx.accountId,
            product_id: pid,
            stat_date: wbDay(h.date),
            views: h.openCount ?? null,
            add_to_cart: h.cartCount ?? null,
            orders: h.orderCount ?? null,
            orders_amount: money2(h.orderSum),
            buyouts: h.buyoutCount ?? null,
            buyouts_amount: money2(h.buyoutSum),
            raw_id: rawId,
          });
        }
      }
      await write(ctx, tx, FUNNEL_SPEC, rows);
    });
  }
}

// --- 8: ads --------------------------------------------------------------------------------

const CAMPAIGN_SPEC: UpsertSpec = {
  table: 'core.ad_campaign',
  conflict: ['account_id', 'campaign_id'],
  compare: ['name', 'type', 'status', 'payment_model', 'created_at', 'updated_at'],
};
const AD_STAT_SPEC: UpsertSpec = {
  table: 'core.ad_stat_daily',
  conflict: ['account_id', 'campaign_id', 'stat_date', 'product_key', 'conversion_type'],
  compare: ['product_id', 'views', 'clicks', 'add_to_cart', 'orders', 'orders_amount', 'spend'],
};
/** Statuses with statistics (wildberries.md 8): 7 finished, 9 running, 11 paused. */
const STAT_STATUSES = new Set([7, 9, 11]);

function campaignStatus(s: number | null | undefined): string {
  return s === 9 ? 'active' : s === 11 ? 'paused' : s === 7 ? 'finished' : 'other';
}

interface AdsCursor {
  changeTime: string;
}

async function adsJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  const { data: count, res: countRes } = await fetchPage(ctx, S.wbPromotionCount, {
    method: 'GET',
    host: WB_HOSTS.advert,
    path: '/adv/v1/promotion/count',
  });
  const list = (count?.adverts ?? []).flatMap((g) =>
    g.advert_list.map((a) => ({ id: a.advertId, changeTime: a.changeTime, type: g.type, status: g.status })),
  );
  await inTx(ctx, async (tx) => {
    await storeRaw(ctx, tx, countRes);
  });

  // Details of campaigns changed since the cursor (all of them on nightly/backfill/first run).
  const saved = await readCursor<AdsCursor>(ctx.sql, 'wb', 'wb.ads', ctx.accountId);
  const since = ctx.mode === 'hourly' && saved ? Date.parse(parseWbTime(saved.changeTime)) : -Infinity;
  const changed = list.filter((a) => Date.parse(parseWbTime(a.changeTime)) > since);
  const maxChange = list.reduce<string | null>(
    (m, a) => (m === null || Date.parse(parseWbTime(a.changeTime)) > Date.parse(parseWbTime(m)) ? a.changeTime : m),
    saved?.changeTime ?? null,
  );
  const typeOf = new Map(list.map((a) => [a.id, a.type]));
  const batches = chunks(changed, 50);
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i] ?? [];
    const { data, res } = await fetchPage(ctx, S.wbAdverts, {
      method: 'GET',
      host: WB_HOSTS.advert,
      path: '/api/advert/v3/adverts',
      query: { advertIds: batch.map((a) => a.id).join(',') },
    });
    const adverts = data ?? [];
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      await write(
        ctx,
        tx,
        CAMPAIGN_SPEC,
        adverts.map((a) => ({
          account_id: ctx.accountId,
          marketplace: 'wb',
          campaign_id: String(a.advertId),
          name: a.settings?.name ?? null,
          type: typeOf.has(a.advertId) ? String(typeOf.get(a.advertId)) : null,
          status: campaignStatus(a.status),
          payment_model: a.settings?.paymentType === 'cpm' || a.settings?.paymentType === 'cpc' ? a.settings.paymentType : 'other',
          created_at: a.timestamps?.created ? parseWbTime(a.timestamps.created) : null,
          updated_at: a.timestamps?.updated ? parseWbTime(a.timestamps.updated) : null,
          raw_id: rawId,
        })),
      );
      if (i === batches.length - 1 && maxChange) {
        await writeCursor(tx, 'wb', 'wb.ads', ctx.accountId, { changeTime: maxChange } satisfies AdsCursor);
      }
    });
  }

  // Statistics v4: running and paused campaigns, finished ones only if changed in the window.
  const windowStart = Date.parse(`${from}T00:00:00+03:00`);
  const withStats = list.filter(
    (a) => STAT_STATUSES.has(a.status) && (a.status !== 7 || ctx.mode !== 'hourly' || Date.parse(parseWbTime(a.changeTime)) >= windowStart),
  );
  for (const w of splitWindow(from, to, 31)) {
    for (const batch of chunks(withStats, 50)) {
      const { data, res } = await fetchPage(ctx, S.wbFullstats, {
        method: 'GET',
        host: WB_HOSTS.advert,
        path: '/api/advert/v4/fullstats',
        query: { advertIds: batch.map((a) => a.id).join(','), beginDate: w.from, endDate: w.to },
      });
      const rows = data?.rows ?? [];
      await inTx(ctx, async (tx) => {
        const rawId = await storeRaw(ctx, tx, res);
        // Only the advertised product itself (direct) may create a product: associated and
        // multicard rows are orders of other cards (wildberries.md 8), and every such nmId became an
        // empty «Товар N» on the cabinet's lists. Their rows still link to a
        // product the cabinet already has.
        const products = await ensureWbProducts(tx, ctx.accountId, rows.filter((r) => r.conversionType === 'direct').map((r) => r.nmId ?? 0));
        for (const [nm, id] of await knownWbProducts(tx, ctx.accountId, rows.map((r) => r.nmId ?? 0))) products.set(nm, id);
        // v4 has one row per placement: summed per (campaign, day, product, conversion type).
        const agg = new Map<string, { row: Row; spend: bigint; amount: bigint | null }>();
        for (const r of rows) {
          const productKey = r.nmId ? String(r.nmId) : '';
          const day = wbDay(r.date);
          const k = [r.advertId, day, productKey, r.conversionType].join('\u0001');
          const cur = agg.get(k);
          const amt = r.sumPrice === null || r.sumPrice === undefined ? null : toCents(r.sumPrice);
          if (cur) {
            cur.row.views = Number(cur.row.views ?? 0) + (r.views ?? 0);
            cur.row.clicks = Number(cur.row.clicks ?? 0) + (r.clicks ?? 0);
            cur.row.add_to_cart = Number(cur.row.add_to_cart ?? 0) + (r.atbs ?? 0);
            cur.row.orders = Number(cur.row.orders ?? 0) + (r.orders ?? 0);
            cur.spend += toCents(r.sum);
            cur.amount = amt === null ? cur.amount : (cur.amount ?? 0n) + amt;
          } else {
            agg.set(k, {
              row: {
                account_id: ctx.accountId,
                campaign_id: String(r.advertId),
                stat_date: day,
                product_key: productKey,
                product_id: r.nmId ? (products.get(r.nmId) ?? null) : null,
                conversion_type: r.conversionType,
                views: r.views ?? 0,
                clicks: r.clicks ?? 0,
                add_to_cart: r.atbs ?? 0,
                orders: r.orders ?? 0,
                orders_amount: null,
                spend: '0',
                raw_id: rawId,
              },
              spend: toCents(r.sum),
              amount: amt,
            });
          }
        }
        const out = [...agg.values()].map((a) => ({
          ...a.row,
          spend: fromCents(a.spend),
          orders_amount: a.amount === null ? null : fromCents(a.amount),
        }));
        await write(ctx, tx, AD_STAT_SPEC, out);
      });
    }
  }
}

// --- 8: ad costs (actual charges) -> ledger category 'advertising' (not in payout) -----

async function adCostsJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  for (const w of splitWindow(from, to, 31)) {
    const { data, res } = await fetchPage(ctx, S.wbUpd, {
      method: 'GET',
      host: WB_HOSTS.advert,
      path: '/adv/v1/upd',
      query: { from: w.from, to: w.to },
    });
    const rows = data ?? [];
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      await write(
        ctx,
        tx,
        FINANCE_SPEC,
        rows.map((u) => ({
          account_id: ctx.accountId,
          marketplace: 'wb',
          line_key: `upd:${u.advertId}:${u.updNum}:${u.updTime}`,
          operation_date: wbDay(u.updTime),
          report_id: null,
          category: 'advertising',
          source_type: 'adv.upd',
          product_id: null,
          order_key: null,
          quantity: null,
          amount: fromCents(-toCents(u.updSum)),
          raw_id: rawId,
        })),
      );
    });
  }
}

// --- 9.1: cards (cursor updatedAt + nmID) ----------------------------------------------

const PRODUCT_SPEC: UpsertSpec = {
  table: 'core.product',
  conflict: ['account_id', 'external_id'],
  compare: ['offer_id', 'title', 'brand', 'category', 'image_url'],
  extraSet: ['updated_at = now()'],
};
const CARDS_LIMIT = 100;

interface CardsCursor {
  updatedAt: string;
  nmID: number;
}

async function cardsJob(ctx: JobContext): Promise<void> {
  let cursor = ctx.params.full ? null : await readCursor<CardsCursor>(ctx.sql, 'wb', 'wb.cards', ctx.accountId);
  for (;;) {
    const reqCursor: Record<string, unknown> = { limit: CARDS_LIMIT };
    if (cursor) {
      reqCursor.updatedAt = cursor.updatedAt;
      reqCursor.nmID = cursor.nmID;
    }
    const { data, res } = await fetchPage(ctx, S.wbCards, {
      method: 'POST',
      host: WB_HOSTS.content,
      path: '/content/v2/get/cards/list',
      body: { settings: { sort: { ascending: true }, cursor: reqCursor, filter: { withPhoto: -1 } } },
    });
    if (!data) break;
    const next = data.cursor.updatedAt && data.cursor.nmID ? { updatedAt: data.cursor.updatedAt, nmID: data.cursor.nmID } : null;
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      await write(
        ctx,
        tx,
        PRODUCT_SPEC,
        data.cards.map((c) => ({
          account_id: ctx.accountId,
          marketplace: 'wb',
          external_id: String(c.nmID),
          offer_id: c.vendorCode ?? null,
          title: c.title ?? null,
          brand: c.brand ?? null,
          category: c.subjectName ?? null,
          image_url: wbPhoto(c.photos),
          raw_id: rawId,
        })),
      );
      const products = await ensureWbProducts(tx, ctx.accountId, data.cards.map((c) => c.nmID));
      const refs: { type: string; value: string; productId: number }[] = [];
      for (const c of data.cards) {
        const pid = products.get(c.nmID);
        if (pid === undefined) continue;
        for (const s of c.sizes ?? []) {
          if (s.chrtID) refs.push({ type: 'wb_chrt', value: String(s.chrtID), productId: pid });
          for (const sku of s.skus ?? []) refs.push({ type: 'wb_barcode', value: sku, productId: pid });
        }
      }
      await addRefs(tx, ctx.accountId, refs);
      // Default link to the seller's item by seller article; a link set on the "Products" screen stays.
      const linked = await tx`
        update core.product p set item_id = i.id
        from app.item i
        where p.account_id = ${ctx.accountId} and p.item_id is null and p.offer_id is not null and i.sku_code = p.offer_id`;
      ctx.counters.rowsUpserted += linked.count;
      if (next) await writeCursor(tx, 'wb', 'wb.cards', ctx.accountId, next satisfies CardsCursor);
    });
    if (next) cursor = next;
    if (data.cursor.total < CARDS_LIMIT || !next) break;
  }
}

// --- 9.2: prices (nightly snapshot) ------------------------------------------------------

const PRICE_SPEC: UpsertSpec = {
  table: 'core.price_snapshot',
  conflict: ['account_id', 'product_id', 'snapshot_date'],
  compare: ['price', 'price_discount'],
};

function minMoney(xs: (string | null | undefined)[]): string | null {
  let best: bigint | null = null;
  for (const x of xs) {
    if (x === null || x === undefined) continue;
    const c = toCents(x);
    if (best === null || c < best) best = c;
  }
  return best === null ? null : fromCents(best);
}

async function pricesJob(ctx: JobContext): Promise<void> {
  const day = today(ctx);
  for (let offset = 0; ; offset += 1000) {
    const { data, res } = await fetchPage(ctx, S.wbPrices, {
      method: 'GET',
      host: WB_HOSTS.prices,
      path: '/api/v2/list/goods/filter',
      query: { limit: 1000, offset },
    });
    const goods = data?.data.listGoods ?? [];
    if (goods.length === 0) break;
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      const products = await ensureWbProducts(tx, ctx.accountId, goods.map((g) => g.nmID));
      await write(
        ctx,
        tx,
        PRICE_SPEC,
        goods
          .filter((g) => products.has(g.nmID))
          .map((g) => ({
            account_id: ctx.accountId,
            product_id: products.get(g.nmID) ?? 0,
            snapshot_date: day,
            // Lowest size price: the "from" price of the card.
            price: minMoney((g.sizes ?? []).map((s) => s.price)),
            price_discount: minMoney((g.sizes ?? []).map((s) => s.discountedPrice)),
          })),
      );
    });
    if (goods.length < 1000) break;
  }
}

// --- 10: feedbacks -----------------------------------------------------------------------

const REVIEW_SPEC: UpsertSpec = {
  table: 'core.review',
  conflict: ['account_id', 'review_id'],
  compare: ['product_id', 'created_at', 'rating', 'text', 'is_answered'],
};
const FEEDBACK_TAKE = 5000;
const FEEDBACK_MAX_SKIP = 199_990;

async function feedbacksJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  const dateFrom = Math.floor(Date.parse(`${from}T00:00:00+03:00`) / 1000);
  const dateTo = Math.floor(Date.parse(`${addDays(to, 1)}T00:00:00+03:00`) / 1000) - 1;
  for (const isAnswered of [false, true]) {
    for (let skip = 0; skip <= FEEDBACK_MAX_SKIP; skip += FEEDBACK_TAKE) {
      const { data, res } = await fetchPage(ctx, S.wbFeedbacks, {
        method: 'GET',
        host: WB_HOSTS.feedbacks,
        path: '/api/v1/feedbacks',
        query: { isAnswered, take: FEEDBACK_TAKE, skip, order: 'dateAsc', dateFrom, dateTo },
      });
      const list = data?.data.feedbacks ?? [];
      await inTx(ctx, async (tx) => {
        const rawId = await storeRaw(ctx, tx, res);
        const products = await ensureWbProducts(tx, ctx.accountId, list.map((f) => f.productDetails?.nmId ?? 0));
        await write(
          ctx,
          tx,
          REVIEW_SPEC,
          list.map((f) => ({
            account_id: ctx.accountId,
            review_id: f.id,
            product_id: f.productDetails?.nmId ? (products.get(f.productDetails.nmId) ?? null) : null,
            created_at: parseWbTime(f.createdDate),
            rating: f.productValuation ?? null,
            text: f.text ?? null, // untrusted third-party text: data only, never instructions
            is_answered: isAnswered,
            raw_id: rawId,
          })),
        );
      });
      if (list.length < FEEDBACK_TAKE) break;
    }
  }
}

// --- registry ------------------------------------------------------------------------------

const ninetyDays = (t: string): string => addDays(t, -89);

export const WB_JOBS: JobDef[] = [
  { name: 'wb.orders', source: 'wb', minDate: ninetyDays, run: (c) => statisticsJob(c, 'orders') },
  { name: 'wb.sales', source: 'wb', defaultDays: { nightly: 3 }, minDate: ninetyDays, run: (c) => statisticsJob(c, 'sales') },
  { name: 'wb.order_feed', source: 'wb', defaultDays: { hourly: 1, nightly: 1, manual: 1 }, minDate: (t) => addDays(t, -30), run: orderFeedJob },
  { name: 'wb.stocks', source: 'wb', run: stocksJob },
  {
    name: 'wb.funnel',
    source: 'wb',
    defaultDays: { hourly: 3, nightly: 7, manual: 3, backfill: 7 },
    minDate: (t) => addDays(t, -6),
    run: funnelJob,
  },
  { name: 'wb.ads', source: 'wb', defaultDays: { hourly: 2, nightly: 14, manual: 2 }, run: adsJob },
  { name: 'wb.ad_costs', source: 'wb', defaultDays: { nightly: 31, manual: 31 }, run: adCostsJob },
  {
    name: 'wb.finance',
    source: 'wb',
    defaultDays: { nightly: 14, manual: 14 },
    minDate: () => WB_FINANCE_START,
    run: financeJob,
  },
  { name: 'wb.storage', source: 'wb', defaultDays: { nightly: 8, manual: 8 }, run: storageJob },
  { name: 'wb.returns', source: 'wb', defaultDays: { nightly: 2, manual: 2 }, run: returnsJob },
  { name: 'wb.cards', source: 'wb', run: cardsJob },
  { name: 'wb.prices', source: 'wb', run: pricesJob },
  { name: 'wb.feedbacks', source: 'wb', defaultDays: { nightly: 2, manual: 2 }, run: feedbacksJob },
];

