// Data of the screens: the same @mpdash/queries functions as REST and MCP (docs/architecture.md
// 0, 5.1), called on the server as mpdash_app. Every loader checks the viewer first, so a page
// that forgets the check still cannot read data.
import 'server-only';

import { cache } from 'react';

import {
  CampaignInput,
  CampaignPath,
  CampaignsInput,
  dataFreshAt,
  DailyInput,
  getCampaign,
  getDaily,
  getProduct,
  getStocks,
  getSummary,
  getSyncStatus,
  listApiKeys,
  listCampaigns,
  listItems,
  listProducts,
  ProductCardInput,
  ProductsInput,
  StocksInput,
  SummaryInput,
} from '@mpdash/queries';

import { db } from './db.ts';
import type { PeriodState } from './params.ts';
import { screenKey } from './screen-key.ts';
import { requireAllowed } from './session.ts';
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
  return value as T;
}

// data_fresh_at is the same for every response of the moment: one query per TTL, not per response.
const freshAt = () => cached('fresh', null, () => dataFreshAt(db()));

const ctx = () => ({ now: new Date(), freshAt });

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

export async function loadProducts(p: PeriodState, extra: { q?: string; sort?: string; order?: string; limit?: number; offset?: number }) {
  await requireAllowed();
  return cached('products', { p, extra }, () => listProducts(db(), ProductsInput.parse({ ...p, ...extra }), ctx()));
}

// Not cached: the card shows the link to the unified product, which the owner edits right here.
export async function loadProduct(p: PeriodState, id: number) {
  await requireAllowed();
  return getProduct(db(), id, ProductCardInput.parse(p), ctx());
}

export async function loadCampaigns(p: PeriodState, extra: { status?: string; limit?: number; offset?: number }) {
  await requireAllowed();
  return cached('campaigns', { p, extra }, () => listCampaigns(db(), CampaignsInput.parse({ ...p, ...extra }), ctx()));
}

export async function loadCampaign(p: PeriodState, path: { marketplace: string; campaign_id: string }) {
  await requireAllowed();
  return cached('campaign', { p, path }, () => getCampaign(db(), CampaignPath.parse(path), CampaignInput.parse(p), ctx()));
}

export async function loadStocks(extra: { marketplace: string; low_only?: boolean; days_threshold?: number; limit?: number; offset?: number }) {
  await requireAllowed();
  return cached('stocks', extra, () => getStocks(db(), StocksInput.parse(extra), ctx()));
}

export const loadSyncStatus = cache(async () => {
  await requireAllowed();
  return cached('sync-status', null, () => getSyncStatus(db(), {}, ctx()));
});

export async function loadKeys() {
  await requireAllowed();
  return listApiKeys(db());
}

export async function loadItems() {
  await requireAllowed();
  return listItems(db());
}
