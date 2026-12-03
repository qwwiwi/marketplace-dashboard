// Wildberries: whitelist of READ methods and their rate limits (docs/apis/wildberries.md).
// Nothing that changes the cabinet (ads start/pause/bids, prices, cards, feedback answers)
// is listed, so the client refuses it before any network call.
import { frozenRoutes, type BucketSpec, type Route } from '../http.ts';

export const WB_HOSTS = {
  statistics: 'statistics-api.wildberries.ru',
  analytics: 'seller-analytics-api.wildberries.ru',
  finance: 'finance-api.wildberries.ru',
  advert: 'advert-api.wildberries.ru',
  content: 'content-api.wildberries.ru',
  prices: 'discounts-prices-api.wildberries.ru',
  feedbacks: 'feedbacks-api.wildberries.ru',
} as const;

const MIN = 60_000;
const SEC = 1_000;

// Limits of the personal token (wildberries.md, sections 1-10); the 20% margin is applied
// by the token bucket. Where the docs give no burst, burst = 1.
export const WB_BUCKETS: Record<string, BucketSpec> = {
  'stat.orders': { perPeriod: 1, periodMs: MIN, burst: 10 }, // 1
  'stat.sales': { perPeriod: 1, periodMs: MIN, burst: 1 }, // 2
  'an.order_feed': { perPeriod: 1, periodMs: MIN, burst: 1 }, // 3
  'an.stocks': { perPeriod: 3, periodMs: MIN, burst: 1 }, // 4.1
  'fin.list': { perPeriod: 1, periodMs: MIN, burst: 1 }, // 5.1
  'fin.detailed': { perPeriod: 1, periodMs: MIN, burst: 1 }, // 5.2
  'an.paid_storage': { perPeriod: 1, periodMs: MIN, burst: 5 }, // 6 (create; status shares it)
  'an.paid_storage_dl': { perPeriod: 1, periodMs: MIN, burst: 1 }, // 6 (download)
  'an.item_returns': { perPeriod: 1, periodMs: MIN, burst: 10 }, // 6
  'an.funnel': { perPeriod: 3, periodMs: MIN, burst: 3 }, // 7.1
  'adv.count': { perPeriod: 5, periodMs: SEC, burst: 1 }, // 8
  'adv.adverts': { perPeriod: 5, periodMs: SEC, burst: 1 }, // 8
  'adv.fullstats': { perPeriod: 3, periodMs: MIN, burst: 1 }, // 8
  'adv.upd': { perPeriod: 1, periodMs: SEC, burst: 5 }, // 8
  'content.cards': { perPeriod: 80, periodMs: MIN, burst: 5 }, // 9.1
  'prices.category': { perPeriod: 10, periodMs: 6 * SEC, burst: 5 }, // 9.2, all methods of the category
  'feedbacks.category': { perPeriod: 3, periodMs: SEC, burst: 6 }, // 10, all methods of the category
};

export const WB_ROUTES: readonly Readonly<Route>[] = frozenRoutes([
  { method: 'GET', host: WB_HOSTS.statistics, template: '/api/v1/supplier/orders', bucket: 'stat.orders', timeoutMs: 300_000 },
  { method: 'GET', host: WB_HOSTS.statistics, template: '/api/v1/supplier/sales', bucket: 'stat.sales', timeoutMs: 300_000 },
  { method: 'POST', host: WB_HOSTS.analytics, template: '/api/analytics/v1/order-feed', bucket: 'an.order_feed' },
  { method: 'POST', host: WB_HOSTS.analytics, template: '/api/analytics/v1/stocks-report/wb-warehouses', bucket: 'an.stocks' },
  { method: 'POST', host: WB_HOSTS.analytics, template: '/api/analytics/v3/sales-funnel/products/history', bucket: 'an.funnel' },
  { method: 'GET', host: WB_HOSTS.analytics, template: '/api/v1/paid_storage', bucket: 'an.paid_storage' },
  { method: 'GET', host: WB_HOSTS.analytics, template: '/api/v1/paid_storage/tasks/{id}/status', bucket: 'an.paid_storage' },
  { method: 'GET', host: WB_HOSTS.analytics, template: '/api/v1/paid_storage/tasks/{id}/download', bucket: 'an.paid_storage_dl' },
  { method: 'GET', host: WB_HOSTS.analytics, template: '/api/analytics/v1/item-returns', bucket: 'an.item_returns' },
  { method: 'POST', host: WB_HOSTS.finance, template: '/api/finance/v1/sales-reports/list', bucket: 'fin.list' },
  // Pages of up to 100 000 rows: 120 s can be too short for the body.
  // 5 min is a margin, not a measured time; it fits the 15 min job limit (MPDASH_JOB_TIMEOUT_MS).
  { method: 'POST', host: WB_HOSTS.finance, template: '/api/finance/v1/sales-reports/detailed', bucket: 'fin.detailed', timeoutMs: 300_000 },
  { method: 'GET', host: WB_HOSTS.advert, template: '/adv/v1/promotion/count', bucket: 'adv.count' },
  { method: 'GET', host: WB_HOSTS.advert, template: '/api/advert/v3/adverts', bucket: 'adv.adverts' },
  { method: 'GET', host: WB_HOSTS.advert, template: '/api/advert/v4/fullstats', bucket: 'adv.fullstats' },
  { method: 'GET', host: WB_HOSTS.advert, template: '/adv/v1/upd', bucket: 'adv.upd' },
  { method: 'POST', host: WB_HOSTS.content, template: '/content/v2/get/cards/list', bucket: 'content.cards' },
  { method: 'GET', host: WB_HOSTS.prices, template: '/api/v2/list/goods/filter', bucket: 'prices.category' },
  { method: 'GET', host: WB_HOSTS.feedbacks, template: '/api/v1/feedbacks', bucket: 'feedbacks.category' },
]);

/** raw.api_response.endpoint label: '<host prefix>:<path template>'. */
export function endpointLabel(route: Route): string {
  return `${route.host.replace(/\.wildberries\.ru$/, '')}:${route.template}`;
}

/** Finance data starts on this date (wildberries.md 5.1, 5.2). */
export const WB_FINANCE_START = '2024-01-29';
