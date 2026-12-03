// Ozon Performance (ads) jobs, docs/apis/ozon-performance.md 2-4: campaigns, then statistics
// by product through asynchronous reports – strictly one report task in the Ozon queue at a
// time (create -> poll every 10 s -> download, then the next), 10 minutes per task, batches of
// 10 campaigns, windows of 31 days. All of it is [не проверено]; see apps/worker/README.md.
import type { z } from 'zod';

import { readCursor, writeCursor, type Db, type Row, type UpsertSpec } from '../db/index.ts';
import { WorkerError } from '../errors.ts';
import { fromCents } from '../money.ts';
import { LIMIT_MARGIN, type HttpRequest, type HttpResponse } from '../sources/http.ts';
import { OZON_HOSTS, ozonEndpointLabel } from '../sources/ozon/endpoints.ts';
import { ozCents, ozDate, ozInt } from '../sources/ozon/parse.ts';
import * as S from '../sources/ozon/schemas.ts';
import { schemaDetail } from '../sources/schema-detail.ts';
import { OZON_MAX_PAGES, chunks, inTx, markIncomplete, splitWindow, storeRawAs, windowOf, write } from './common.ts';
import { productsBySku } from './ozon-sku.ts';
import { ozTime } from './ozon.ts';
import type { JobContext, JobDef } from './types.ts';

async function call<Sc extends z.ZodType>(ctx: JobContext, schema: Sc, req: Omit<HttpRequest, 'host'>) {
  return ctx.ozonPerf.call(schema, { ...req, host: OZON_HOSTS.performance, signal: ctx.signal });
}

function storeRaw(ctx: JobContext, tx: Db, res: HttpResponse): Promise<number> {
  return storeRawAs(ctx, tx, res, 'ozon_perf', ozonEndpointLabel(res.route));
}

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

/**
 * CAMPAIGN_STATE_* -> ad_campaign.status by exact value ('INACTIVE' ends
 * with 'ACTIVE'). ASSUMED state names; an unknown state is 'other', never 'active'.
 */
const PERF_STATES: ReadonlyMap<string, string> = new Map([
  ['CAMPAIGN_STATE_RUNNING', 'active'],
  ['CAMPAIGN_STATE_PLANNED', 'paused'],
  ['CAMPAIGN_STATE_STOPPED', 'paused'],
  ['CAMPAIGN_STATE_INACTIVE', 'paused'],
  ['CAMPAIGN_STATE_FINISHED', 'finished'],
  ['CAMPAIGN_STATE_ARCHIVED', 'finished'],
]);

export function perfStatus(state: string | null | undefined): string {
  return PERF_STATES.get((state ?? '').trim().toUpperCase()) ?? 'other';
}

/** pageSize of GET /api/client/campaign; the maximum is [не проверено] (ozon-performance.md 3). */
export const PERF_CAMPAIGN_PAGE_SIZE = 100;

type PerfCampaign = z.output<typeof S.perfCampaigns>['list'][number];

/** All campaigns, page by page (page from 1, pageSize). Each page in its own transaction. */
async function loadCampaigns(ctx: JobContext): Promise<PerfCampaign[]> {
  const out: PerfCampaign[] = [];
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    if (page > OZON_MAX_PAGES) {
      markIncomplete(ctx);
      break;
    }
    const { data, res } = await call(ctx, S.perfCampaigns, {
      method: 'GET',
      path: '/api/client/campaign',
      query: { page, pageSize: PERF_CAMPAIGN_PAGE_SIZE },
    });
    const list = data?.list ?? [];
    const fresh = list.filter((c) => !seen.has(c.id));
    for (const c of fresh) seen.add(c.id);
    out.push(...fresh);
    await inTx(ctx, async (tx) => {
      const rawId = await storeRaw(ctx, tx, res);
      await write(ctx, tx, CAMPAIGN_SPEC, fresh.map((c) => campaignRow(ctx, c, rawId)));
    });
    if (list.length < PERF_CAMPAIGN_PAGE_SIZE) break;
    const total = data?.total ?? null;
    if (total !== null && out.length >= total) break;
    if (fresh.length === 0) {
      markIncomplete(ctx); // a full page of campaigns already seen: the paging does not move
      break;
    }
  }
  return out;
}

function campaignRow(ctx: JobContext, c: PerfCampaign, rawId: number): Row {
  return {
    account_id: ctx.accountId,
    marketplace: 'ozon',
    campaign_id: c.id,
    name: c.title ?? null,
    type: c.advObjectType ?? null,
    status: perfStatus(c.state),
    payment_model: paymentModel(c.PaymentType ?? c.paymentType),
    created_at: c.createdAt ? ozTime(c.createdAt) : null,
    updated_at: c.updatedAt ? ozTime(c.updatedAt) : null,
    raw_id: rawId,
  };
}

function paymentModel(v: string | null | undefined): string {
  const s = (v ?? '').toLowerCase();
  return s === 'cpm' || s === 'cpc' || s === 'cpo' ? s : 'other';
}

/** Campaigns per statistics request (ozon-performance.md 2: 10 campaigns per report). */
const CAMPAIGNS_PER_REPORT = 10;
const POLL_MS = 10_000;
const REPORT_TIMEOUT_MS = 10 * 60_000;
const JOB = 'ozon_perf.ads';
/** An older pending task is dropped: Ozon has finished or discarded it long ago (ASSUMED). */
const PENDING_MAX_AGE_MS = 6 * 60 * 60_000;
/** A plan left unfinished is resumed within this time, then dropped (the next plan covers it). */
const PLAN_MAX_AGE_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/**
 * Export quota of the statistics reports (ozon-performance.md 2): 2000 exports in
 * 24 hours per account and not more than active campaigns × 240; every campaign of a request
 * is one export. The 20% margin of the client limits applies.
 */
export const PERF_DAILY_EXPORTS = 2000;
export const PERF_EXPORTS_PER_CAMPAIGN = 240;

/** One report request of a plan: a window and up to 10 campaigns. */
interface PerfUnit {
  from: string;
  to: string;
  campaigns: string[];
}

/** A plan: the report requests of a run and the first one not yet written (`next`). */
interface PerfPlan {
  units: PerfUnit[];
  next: number;
  createdAt: string;
}

/**
 * ops.sync_cursor of ozon_perf.ads. `plans` – one per kind of run ('backfill' and
 * 'regular' = hourly, nightly, manual), so a backfill left on the quota never takes over the
 * hourly runs; `pending` – the one task in the Ozon queue (saved right after it was created)
 * and the plan it belongs to; `quota` – exports of the last 24 hours (shared by all plans).
 */
export interface PerfState {
  plans: Record<string, PerfPlan>;
  pending: { uuid: string; createdAt: string; plan: string } | null;
  quota: { at: string; n: number }[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function readState(ctx: JobContext): Promise<PerfState> {
  const raw = await readCursor<unknown>(ctx.sql, 'ozon_perf', JOB, ctx.accountId);
  const state: PerfState = { plans: {}, pending: null, quota: [] };
  if (!isRecord(raw)) return state;
  const parsed = S.perfState.safeParse(raw);
  if (parsed.success) return { plans: parsed.data.plans ?? {}, pending: parsed.data.pending ?? null, quota: parsed.data.quota ?? [] };
  return state;
}

async function saveState(db: Db, ctx: JobContext, state: PerfState): Promise<void> {
  await writeCursor(db, 'ozon_perf', JOB, ctx.accountId, state);
}

const sameUnits = (a: PerfUnit[], b: PerfUnit[]): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Polls a report task every 10 s (10 minutes at most) and downloads it. */
async function waitReport(ctx: JobContext, uuid: string): Promise<HttpResponse> {
  const clock = ctx.ozonPerf.http.clock;
  const started = clock.now();
  for (;;) {
    const { data } = await call(ctx, S.perfReportState, { method: 'GET', path: `/api/client/statistics/${uuid}` });
    const state = data?.state ?? '';
    if (state === 'OK') break;
    if (state === 'ERROR') throw new WorkerError('bad_response');
    if (clock.now() - started >= REPORT_TIMEOUT_MS) throw new WorkerError('timeout');
    try {
      await clock.sleep(POLL_MS, ctx.signal);
    } catch {
      throw new WorkerError('cancelled');
    }
  }
  const { res } = await call(ctx, S.perfReport, { method: 'GET', path: '/api/client/statistics/report', query: { UUID: uuid } });
  return res;
}

/**
 * Runs the units of state.plans[key] from `next` on (at most maxUnits), strictly one task in
 * the Ozon queue at a time. Returns false when the quota stopped it (the plan stays).
 *
 * The UUID is written to the cursor right after the task is created (before the
 * first poll), so whatever ends the run – timeout, network, a stop – the next run finishes
 * that task; rows of a unit and `next + 1` are written in one transaction, so the next run
 * goes on from the first unit not yet written instead of starting the batches from the top.
 */
async function runPlan(ctx: JobContext, state: PerfState, key: string, budget: number, maxUnits = Number.POSITIVE_INFINITY): Promise<boolean> {
  const plan = state.plans[key];
  if (!plan) return true;
  const clock = ctx.ozonPerf.http.clock;
  let done = 0;
  while (plan.next < plan.units.length && done < maxUnits) {
    const unit = plan.units[plan.next];
    if (!unit) break;
    let uuid: string;
    let resumed = false;
    const p = state.pending;
    if (p && p.plan === key && S.PERF_UUID_RE.test(p.uuid) && clock.now() - Date.parse(p.createdAt) < PENDING_MAX_AGE_MS) {
      uuid = p.uuid;
      resumed = true;
    } else {
      // Quota of exports in the last 24 h: stop before Ozon refuses.
      const since = clock.now() - DAY_MS;
      state.quota = state.quota.filter((q) => Date.parse(q.at) > since);
      const used = state.quota.reduce((s, q) => s + q.n, 0);
      if (used + unit.campaigns.length > budget) {
        await saveState(ctx.sql, ctx, state);
        return false;
      }
      // Not retried on 5xx: a retry could put a second task into the queue (one at a time).
      const { data } = await call(ctx, S.perfReportCreated, {
        method: 'POST',
        path: '/api/client/statistics/json',
        body: { campaigns: unit.campaigns, dateFrom: unit.from, dateTo: unit.to, groupBy: 'DATE' },
        retry: false,
      });
      if (!data) throw new WorkerError('bad_response');
      uuid = data;
      const at = new Date(clock.now()).toISOString();
      state.quota.push({ at, n: unit.campaigns.length });
      state.pending = { uuid, createdAt: at, plan: key };
      await saveState(ctx.sql, ctx, state);
    }
    let res: HttpResponse;
    try {
      res = await waitReport(ctx, uuid);
    } catch (e) {
      // ERROR state: the task is gone from the queue. A task left by an earlier run is created
      // anew; a fresh one fails the run. Anything else (timeout, network) keeps it pending.
      if (e instanceof WorkerError && e.code === 'bad_response') {
        state.pending = null;
        await saveState(ctx.sql, ctx, state);
        if (resumed) continue;
      }
      throw e;
    }
    await writeReport(ctx, res, async (tx) => {
      state.pending = null;
      plan.next += 1;
      if (plan.next >= plan.units.length) delete state.plans[key];
      await saveState(tx, ctx, state);
    });
    done += 1;
  }
  return true;
}

async function adsJob(ctx: JobContext): Promise<void> {
  const { from, to } = windowOf(ctx);
  // 2: campaign list (hourly, architecture 3.2), all pages.
  const campaigns = await loadCampaigns(ctx);

  // 3: statistics. Hourly – running campaigns only; nightly/backfill/manual – all of them
  // (a campaign stopped inside the window still has spend in it).
  const withStats = campaigns.filter((c) => ctx.mode !== 'hourly' || perfStatus(c.state) === 'active').map((c) => c.id);
  const units: PerfUnit[] = [];
  for (const w of splitWindow(from, to, 31)) {
    for (const batch of chunks(withStats, CAMPAIGNS_PER_REPORT)) units.push({ from: w.from, to: w.to, campaigns: batch });
  }
  const active = campaigns.filter((c) => perfStatus(c.state) === 'active').length;
  // ASSUMED: with no running campaign the per-campaign cap is taken for one campaign.
  const budget = Math.floor(Math.min(PERF_DAILY_EXPORTS, Math.max(1, active) * PERF_EXPORTS_PER_CAMPAIGN) * LIMIT_MARGIN);

  const clock = ctx.ozonPerf.http.clock;
  const key = ctx.mode === 'backfill' ? 'backfill' : 'regular';
  const state = await readState(ctx);
  const p = state.pending;
  const pendingFresh = p !== null && clock.now() - Date.parse(p.createdAt) < PENDING_MAX_AGE_MS;
  // A plan stays while it is young or its task may still sit in the Ozon queue.
  for (const [k, plan] of Object.entries(state.plans)) {
    const young = clock.now() - Date.parse(plan.createdAt) < PLAN_MAX_AGE_MS;
    if (plan.next >= plan.units.length || !(young || (pendingFresh && p?.plan === k))) delete state.plans[k];
  }
  if (p && (!pendingFresh || !state.plans[p.plan])) state.pending = null; // belongs to no plan any more
  // One task in the Ozon queue: a task of the other kind of run is finished first (that unit only).
  const other = state.pending && state.pending.plan !== key ? state.pending.plan : null;
  if (other && !(await runPlan(ctx, state, other, budget, 1))) return markIncomplete(ctx);
  // An unfinished plan of the same kind goes first, from its first unit not yet written.
  const own = state.plans[key];
  if (own && !sameUnits(own.units, units) && !(await runPlan(ctx, state, key, budget))) return markIncomplete(ctx);
  state.plans[key] ??= { units, next: 0, createdAt: new Date(clock.now()).toISOString() };
  if (!(await runPlan(ctx, state, key, budget))) markIncomplete(ctx);
}

/** Report rows -> core.ad_stat_daily, summed per campaign, day and sku. */
async function writeReport(ctx: JobContext, res: HttpResponse, after?: (tx: Db) => Promise<void>): Promise<void> {
  const parsed = S.perfReport.safeParse(res.json);
  if (!parsed.success) throw new WorkerError('bad_response', res.status, schemaDetail(parsed.error, res.json));
  await inTx(ctx, async (tx) => {
    await after?.(tx);
    const rawId = await storeRaw(ctx, tx, res);
    const entries = Object.entries(parsed.data);
    const allRows = entries.flatMap(([, v]) => v.report?.rows ?? []);
    const products = await productsBySku(tx, ctx.accountId, allRows.map((r) => (r.sku === null || r.sku === undefined ? null : String(r.sku))));
    const agg = new Map<string, { row: Row; spend: bigint; amount: bigint | null }>();
    for (const [campaignId, v] of entries) {
      for (const r of v.report?.rows ?? []) {
        const day = ozDate(r.date);
        const productKey = r.sku === null || r.sku === undefined || r.sku === '' ? '' : String(r.sku);
        const k = [campaignId, day, productKey].join('\u0001');
        const spend = ozCents(r.moneySpent) ?? 0n;
        const amount = ozCents(r.ordersMoney);
        const cur = agg.get(k);
        if (cur) {
          cur.row.views = Number(cur.row.views ?? 0) + (ozInt(r.views) ?? 0);
          cur.row.clicks = Number(cur.row.clicks ?? 0) + (ozInt(r.clicks) ?? 0);
          cur.row.orders = Number(cur.row.orders ?? 0) + (ozInt(r.orders) ?? 0);
          cur.spend += spend;
          cur.amount = amount === null ? cur.amount : (cur.amount ?? 0n) + amount;
          continue;
        }
        agg.set(k, {
          row: {
            account_id: ctx.accountId,
            campaign_id: campaignId,
            stat_date: day,
            product_key: productKey,
            product_id: productKey ? (products.get(productKey) ?? null) : null,
            conversion_type: 'direct',
            views: ozInt(r.views) ?? 0,
            clicks: ozInt(r.clicks) ?? 0,
            add_to_cart: null,
            orders: ozInt(r.orders) ?? 0,
            orders_amount: null,
            spend: '0',
            raw_id: rawId,
          },
          spend,
          amount,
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

export const OZON_PERF_JOBS: JobDef[] = [
  { name: 'ozon_perf.ads', source: 'ozon_perf', defaultDays: { hourly: 2, nightly: 14, manual: 2 }, run: adsJob },
];
