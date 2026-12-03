// Ozon Seller and Ozon Performance: whitelists of READ methods and their rate limits
// (docs/apis/ozon-seller.md, docs/apis/ozon-performance.md). Nothing that changes the cabinet
// (prices, stocks, products, review answers, returns actions, campaign state, bids, budgets)
// is listed, so the clients refuse it before any network call. The Performance key has no
// read-only mode: this list is the only guard (ozon-performance.md 0).
//
// Only the methods the jobs use are listed. POST /api/client/statistics/json and
// /v1/report/finance/realization/number/create start report generation – they create a
// report, not a change in the cabinet.
import { frozenRoutes, type BucketSpec, type Route } from '../http.ts';

export const OZON_HOSTS = {
  seller: 'api-seller.ozon.ru',
  performance: 'api-performance.ozon.ru',
} as const;

const SEC = 1_000;
const MIN = 60_000;

// Seller limits are not verified (ozon-seller.md 0): at most 1 request per second per method
// until M0; analytics/data – 1 per minute (ozon-seller.md 2). The 20% margin is applied by the
// token bucket.
const perSecond: BucketSpec = { perPeriod: 1, periodMs: SEC, burst: 1 };

export const OZON_SELLER_BUCKETS: Record<string, BucketSpec> = {
  'seller.postings_fbo': perSecond,
  'seller.postings_fbs': perSecond,
  'seller.stocks': perSecond,
  'seller.stocks_fbs': perSecond,
  'seller.analytics': { perPeriod: 1, periodMs: MIN, burst: 1 },
  'seller.accrual_by_day': perSecond,
  'seller.accrual_types': perSecond,
  'seller.realization': perSecond,
  'seller.report_info': perSecond,
  'seller.product_list': perSecond,
  'seller.product_info': perSecond,
  'seller.prices': perSecond,
  'seller.returns': perSecond,
  'seller.reviews': perSecond,
  'seller.roles': perSecond,
};

const S = OZON_HOSTS.seller;

export const OZON_SELLER_ROUTES: readonly Readonly<Route>[] = frozenRoutes([
  { method: 'POST', host: S, template: '/v3/posting/fbo/list', bucket: 'seller.postings_fbo' }, // 1
  { method: 'POST', host: S, template: '/v4/posting/fbs/list', bucket: 'seller.postings_fbs' }, // 1
  { method: 'POST', host: S, template: '/v1/analytics/data', bucket: 'seller.analytics' }, // 2
  { method: 'POST', host: S, template: '/v1/analytics/stocks', bucket: 'seller.stocks' }, // 3
  { method: 'POST', host: S, template: '/v2/product/info/stocks-by-warehouse/fbs', bucket: 'seller.stocks_fbs' }, // 3
  { method: 'POST', host: S, template: '/v1/finance/accrual/by-day', bucket: 'seller.accrual_by_day' }, // 4.1
  { method: 'POST', host: S, template: '/v1/finance/accrual/types', bucket: 'seller.accrual_types' }, // 4.1
  { method: 'POST', host: S, template: '/v1/report/finance/realization/list', bucket: 'seller.realization' }, // 4.2
  { method: 'POST', host: S, template: '/v1/report/finance/realization/number/create', bucket: 'seller.realization' }, // 4.2
  { method: 'POST', host: S, template: '/v1/report/info', bucket: 'seller.report_info' }, // 4.2, 8
  { method: 'POST', host: S, template: '/v3/product/list', bucket: 'seller.product_list' }, // 5
  { method: 'POST', host: S, template: '/v3/product/info/list', bucket: 'seller.product_info' }, // 5
  { method: 'POST', host: S, template: '/v5/product/info/prices', bucket: 'seller.prices' }, // 5
  { method: 'POST', host: S, template: '/v1/returns/list', bucket: 'seller.returns' }, // 6
  { method: 'POST', host: S, template: '/v2/review/list', bucket: 'seller.reviews' }, // 7 (v1 is deprecated)
  { method: 'POST', host: S, template: '/v1/roles', bucket: 'seller.roles' }, // 8
]);

// Performance limits (ozon-performance.md 2): 100 000 requests a day, one export at a time,
// 2000 exports in 24 h – the job holds the queue to one task and counts the exports itself;
// 1 request per second here. Some campaign-changing methods are GET (all_sku_promo/activate,
// deactivate, set_bid): only exact (method, path) pairs are listed, never "all GET".
export const OZON_PERF_BUCKETS: Record<string, BucketSpec> = {
  'perf.token': perSecond,
  'perf.campaigns': perSecond,
  'perf.statistics': perSecond,
};

const P = OZON_HOSTS.performance;

/** Token route: its own client without credentials (the body carries them). */
export const OZON_PERF_TOKEN_ROUTE: Readonly<Route> = Object.freeze({ method: 'POST', host: P, template: '/api/client/token', bucket: 'perf.token' } as const);

export const OZON_PERF_ROUTES: readonly Readonly<Route>[] = frozenRoutes([
  OZON_PERF_TOKEN_ROUTE, // 1
  { method: 'GET', host: P, template: '/api/client/campaign', bucket: 'perf.campaigns' }, // 2
  { method: 'POST', host: P, template: '/api/client/statistics/json', bucket: 'perf.statistics' }, // 3.1
  { method: 'GET', host: P, template: '/api/client/statistics/{uuid}', bucket: 'perf.statistics' }, // 3.2
  { method: 'GET', host: P, template: '/api/client/statistics/report', bucket: 'perf.statistics' }, // 3.3
]);

/** raw.api_response.endpoint label: 'api-seller:/v1/...' / 'api-performance:/api/client/...'. */
export function ozonEndpointLabel(route: Route): string {
  return `${route.host.replace(/\.ozon\.ru$/, '')}:${route.template}`;
}
