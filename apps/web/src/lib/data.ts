// Data of the screens: the same @mpdash/queries functions as REST and MCP (docs/architecture.md
// 0, 5.1), called on the server as mpdash_app. Every loader checks the viewer first, so a page
// that forgets the check still cannot read data.
import 'server-only';

import { cache } from 'react';

import {
  type AccrualsLoaded,
  addDays,
  AdsOverviewInput,
  getAccrualsLoaded,
  getAdsOverview,
  CampaignInput,
  CampaignPath,
  CampaignsInput,
  dataFreshAt,
  buyoutsUnknownOn,
  DailyInput,
  getCampaign,
  getDaily,
  getHistoryFrom,
  getProduct,
  getStocks,
  getSummary,
  getSyncStatus,
  listApiKeys,
  listCampaigns,
  listItems,
  listProducts,
  MAX_PERIOD_DAYS,
  mskDate,
  ozonAdsUnknown,
  ProductCardInput,
  ProductsInput,
  StocksInput,
  SummaryInput,
} from '@mpdash/queries';
import { byMarketplace, MARKETPLACES } from '@mpdash/queries/marketplaces';

import { loadFirst } from './chunks.ts';
import { db } from './db.ts';
import type { PeriodState } from './params.ts';
import { screenKey } from './screen-key.ts';
import { requireAllowed } from './session.ts';
import { settingsData } from './settings.ts';
import { LOADED_DAYS, missingAdReport } from './summary-v3.ts';
import { TtlCache } from './ttl-cache.ts';

// The sync worker refreshes the data about hourly (stale after 3 hours), so a screen may reuse an
// answer for half a minute: the second tab, the next user, the layout and the page of one
// request ask the database once. The viewer is checked BEFORE the cache is read, every time.
// Writes of the web app itself (card links, cost) call invalidateScreenData().
const SCREEN_TTL_MS = 30_000;
const screens = new TtlCache<unknown>({ ttlMs: SCREEN_TTL_MS, max: 200 });

/** Drops cached screen data; call after a write that the screens show (links of cards). */
export function invalidateScreenData(): void {
  screens.clear();
}

async function cached<T>(name: string, args: unknown, load: () => Promise<T>): Promise<T> {
  // The key is the loader, the Moscow date and its arguments (period state, filters, page):
  // after midnight «Сегодня» is a new question, not yesterday's cached answer.
  const value = await screens.get(screenKey(name, args), load);
  await stampFreshness(value);
  return value as T;
}

// An envelope cached a moment before the shared freshness entry expires would keep the pre-sync
// data_fresh_at for its own whole TTL. So the cached stamp is not trusted: it is set again every
// time the screen is served, from the shared entry (one query per TTL for all screens). The
// cached object is updated in place, so every caller of the same screen sees the same stamp.
async function stampFreshness(value: unknown): Promise<void> {
  if (typeof value !== 'object' || value === null || !('data_fresh_at' in value)) return;
  (value as { data_fresh_at: string | null }).data_fresh_at = await freshAt();
}

// data_fresh_at is the same for every response of the moment: one query per TTL, not per response.
const freshAt = () => cached('fresh', null, () => dataFreshAt(db()));

const ctx = () => ({ now: new Date(), freshAt });

/**
 * For the loaders that read in one transaction (loadFirst, getAdsOverview): the freshness comes
 * from the same snapshot. The shared freshAt would take a second connection while the first is
 * held – with the pool full of such loaders they would wait for each other for ever.
 */
const snapshotCtx = () => ({ now: new Date() });

/** Card photos of products (core.product.image_url) by product id. */
export async function loadPhotos(ids: number[]): Promise<Map<number, string>> {
  await requireAllowed();
  if (ids.length === 0) return new Map();
  const rows = await db()<{ id: string; image_url: string }[]>`
    select id, image_url from core.product where id = any(${ids}::bigint[]) and image_url is not null`;
  return new Map(rows.map((r) => [Number(r.id), r.image_url]));
}

export async function loadSummary(p: PeriodState) {
  await requireAllowed();
  return cached('summary', p, () => getSummary(db(), SummaryInput.parse(p), ctx()));
}

export async function loadDaily(p: PeriodState, metrics: string[], productId?: number) {
  await requireAllowed();
  return cached('daily', { p, metrics, productId }, () =>
    getDaily(db(), DailyInput.parse({ ...p, metrics: metrics.join(','), product_id: productId }), ctx()),
  );
}

/** Coverage outside the selected period, including campaigns that have no daily statistics. */
export async function loadAdCoverage() {
  await requireAllowed();
  return cached('ad-coverage', null, async () => {
    if (!MARKETPLACES.includes('ozon')) return { ozon: false, combined: false };
    const [row] = await db()<{ missing: boolean; wb_campaign: boolean }[]>`
      select exists (select 1 from ops.ozon_ads_unknown(current_date - 1, current_date - 1)) and not exists (
        select 1 from ops.sync_run where source = 'ozon_perf' and status = 'ok'
      ) and not exists (
        select 1 from core.ad_campaign c join core.account a on a.id = c.account_id where a.marketplace = 'ozon'
      ) as missing, exists (
        select 1 from core.ad_campaign c join core.account a on a.id = c.account_id where a.marketplace = 'wb'
      ) as wb_campaign`;
    const ozon = row?.missing === true;
    return { ozon, combined: ozon && !(MARKETPLACES.includes('wb') && row?.wb_campaign) };
  });
}

/** One day of one marketplace on the v3 summary (null: the mart has no row for that day). */
export interface MarketDay {
  orders: number | null;
  /** At the seller price (предельная цена), the only base of orders. */
  orders_rub: number | null;
  /** Ordered units without a seller price: orders_rub is partial when above 0. */
  orders_unpriced: number | null;
  /** Buyout units: the base of the share of unpriced ones. */
  buyouts: number | null;
  /** Buyouts («Выкупы») at the buyer price where the source has it (WB finishedPrice). */
  buyouts_rub: number | null;
  /** Sold units without a buyer price: buyouts_rub is partial when above 0. */
  buyouts_unpriced: number | null;
  /** The sale accruals of Ozon are not loaded for the day: its buyouts are unknown, not 0. */
  buyouts_unknown: boolean;
  ads_rub: number | null;
  /** No ad report of Ozon covers the day: its spend is unknown, not 0 (docs/ozon-ingest.md). */
  ads_unknown: boolean;
}

/** wb, ozon – only the marketplaces of this installation. */
export interface SummaryDays {
  /** SUMMARY_DAYS full Moscow dates ending yesterday, or the days of a saved link. */
  days: string[];
  wb: MarketDay[];
  ozon: MarketDay[];
  /** First day with orders per marketplace in the whole mart. */
  history: { wb: string | null; ozon: string | null };
  /** Days with loaded accruals of Ozon. */
  accruals: AccrualsLoaded | null;
  missingOzonReport: boolean;
  missingCombinedReport: boolean;
}

/** 90 days plus the day before (the «Прирост к вчера» of the first day). */
export const SUMMARY_DAYS = LOADED_DAYS;

/** Daily orders, revenue, buyouts and ad spend per marketplace for the v3 summary (getDaily). */
export async function loadSummaryDays(now = new Date()): Promise<SummaryDays> {
  await requireAllowed();
  // The same window as every other screen: full days up to yesterday, no partial today.
  const to = addDays(mskDate(now), -1);
  return cached('summary-days', mskDate(now), () => readSummaryDays(addDays(to, -(SUMMARY_DAYS - 1)), to, now));
}

/**
 * The days of a saved link (lib/summary-link.ts) with the ones before them that the screen
 * compares with: as many again for a short window, one day for «Прирост к вчера» of a long one.
 */
export async function loadSummaryWindow(w: { to: string; days: number }, now = new Date()): Promise<SummaryDays> {
  await requireAllowed();
  const count = Math.min(w.days < 30 ? 2 * w.days : w.days + 1, MAX_PERIOD_DAYS);
  return cached('summary-window', { to: w.to, count }, () => readSummaryDays(addDays(w.to, -(count - 1)), w.to, now));
}

async function readSummaryDays(from: string, to: string, now: Date): Promise<SummaryDays> {
  const metrics = ['orders_qty', 'orders_sum', 'orders_unpriced_qty', 'buyouts_qty', 'buyouts_sum', 'buyouts_unpriced_qty', 'ad_spend'];
  const one = async (marketplace: 'wb' | 'ozon'): Promise<MarketDay[]> => {
    const [r, noAds] = await Promise.all([
      getDaily(db(), DailyInput.parse({ period: 'custom', from, to, compare: false, marketplace, metrics: metrics.join(',') }), { now, freshAt }),
      marketplace === 'ozon' ? ozonAdsUnknown(db(), { from, to }) : new Set<string>(),
    ]);
    return r.data.series.map((p) => ({
      orders: p.values.orders_qty ?? null,
      orders_rub: p.values.orders_sum ?? null,
      orders_unpriced: p.values.orders_unpriced_qty ?? null,
      buyouts: p.values.buyouts_qty ?? null,
      buyouts_rub: p.values.buyouts_sum ?? null,
      buyouts_unpriced: p.values.buyouts_unpriced_qty ?? null,
      buyouts_unknown: buyoutsUnknownOn(p),
      ads_rub: p.values.ad_spend ?? null,
      ads_unknown: noAds.has(p.day),
    }));
  };
  const [series, history, coverage, accruals] = await Promise.all([
    Promise.all(MARKETPLACES.map(one)),
    getHistoryFrom(db()),
    loadAdCoverage(),
    getAccrualsLoaded(db(), 'all'),
  ]);
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  return {
    days,
    ...byMarketplace((m) => series[MARKETPLACES.indexOf(m)] ?? []),
    history: history.orders,
    accruals,
    missingOzonReport: missingAdReport(coverage.ozon, history.ads.ozon),
    missingCombinedReport: missingAdReport(coverage.combined, MARKETPLACES.map((m) => history.ads[m]).find((d) => d !== null) ?? null),
  };
}

/**
 * The lists of the cabinet: the first `shown` rows from one snapshot (lib/chunks.ts). The
 * viewer is checked before it: that query needs a connection of its own.
 */
export async function loadProducts(p: PeriodState, extra: { q?: string; sort?: string; order?: string }, shown: number) {
  await requireAllowed();
  return cached('products', { p, extra, shown }, () => {
    const at = snapshotCtx();
    return loadFirst(db(), shown, (tx, limit, offset) => listProducts(tx, ProductsInput.parse({ ...p, ...extra, limit, offset }), at));
  });
}

/** «Дней до нуля» of one product: the figure of the list (its card query does not carry it). */
export async function loadDaysOfStock(p: PeriodState, id: number, externalId: string): Promise<number | null> {
  await requireAllowed();
  const r = await cached('days-of-stock', { p, externalId }, () =>
    listProducts(db(), ProductsInput.parse({ ...p, marketplace: 'all', q: externalId, limit: 200 }), ctx()),
  );
  return r.data.items.find((x) => x.id === id)?.days_of_stock ?? null;
}

// Not cached: the card shows the link to the unified product, which the owner edits right here.
export async function loadProduct(p: PeriodState, id: number) {
  await requireAllowed();
  return getProduct(db(), id, ProductCardInput.parse(p), ctx());
}

export async function loadCampaigns(p: PeriodState, extra: { status?: string }, shown: number) {
  await requireAllowed();
  return cached('campaigns', { p, extra, shown }, () => {
    const at = snapshotCtx();
    return loadFirst(db(), shown, (tx, limit, offset) => listCampaigns(tx, CampaignsInput.parse({ ...p, ...extra, limit, offset }), at));
  });
}

/** The top of «Реклама»: the numbers of GET /ads/overview. */
export async function loadAdsOverview(p: PeriodState) {
  await requireAllowed();
  return cached('ads-overview', p, () => getAdsOverview(db(), AdsOverviewInput.parse(p), snapshotCtx()));
}

export async function loadCampaign(p: PeriodState, path: { marketplace: string; campaign_id: string }, accountId?: number) {
  await requireAllowed();
  return cached('campaign', { p, path, accountId }, () =>
    getCampaign(db(), CampaignPath.parse(path), CampaignInput.parse({ ...p, account_id: accountId }), ctx()),
  );
}

export async function loadStocks(extra: { marketplace: string; low_only?: boolean; days_threshold?: number }, shown: number) {
  await requireAllowed();
  return cached('stocks', { extra, shown }, () => {
    const at = snapshotCtx();
    return loadFirst(db(), shown, (tx, limit, offset) => getStocks(tx, StocksInput.parse({ ...extra, limit, offset }), at));
  });
}

export const loadSyncStatus = cache(async () => {
  await requireAllowed();
  return cached('sync-status', null, () => getSyncStatus(db(), {}, ctx()));
});

/** Whether the data is the demo shop (scripts/demo-seed.ts marks its account): the «Демо» label. */
export async function loadDemo(): Promise<boolean> {
  await requireAllowed();
  return cached('demo', null, async () => {
    const [row] = await db()<{ demo: boolean }[]>`select exists (
      select 1 from core.account where marketplace = 'ozon' and external_id = 'demo-seed'
    ) as demo`;
    return row?.demo === true;
  });
}

/** «Настройки»: the viewer's profile and the connected cabinets (lib/settings.ts). */
export async function loadSettings() {
  const viewer = await requireAllowed();
  return settingsData(db(), viewer.email, ctx());
}

export async function loadKeys() {
  await requireAllowed();
  return listApiKeys(db(), { manualOnly: true });
}

export async function loadItems() {
  await requireAllowed();
  return listItems(db());
}
