// REST API https://<cabinet domain>/api/v1 (docs/architecture.md 5): GET only, read-only,
// API keys (5.2), per-key and per-IP limits, OpenAPI 3.1 from the Zod schemas of @mpdash/queries,
// errors as {"error": {"code", "message"}} without stack traces, no CORS.
import { createRoute, OpenAPIHono, type RouteConfig } from '@hono/zod-openapi';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { z } from 'zod';

import {
  CampaignInput,
  CampaignPath,
  CampaignResponse,
  CampaignsInput,
  CampaignsResponse,
  DailyInput,
  DailyResponse,
  envelope,
  FinanceInput,
  FinanceResponse,
  AdsOverviewInput,
  AdsOverviewResponse,
  getAdsOverview,
  getCampaign,
  getDaily,
  getFinanceBreakdown,
  getProduct,
  getProductDaily,
  getReviews,
  getStocks,
  getSummary,
  getSyncStatus,
  listCampaigns,
  listMetrics,
  listProducts,
  MetricsData,
  ProductCardInput,
  ProductCardResponse,
  ProductDailyInput,
  ProductId,
  ProductsInput,
  ProductsResponse,
  QueryError,
  ReviewsInput,
  ReviewsResponse,
  type Sql,
  StocksInput,
  StocksResponse,
  SummaryInput,
  SummaryResponse,
  SyncStatusResponse,
  touchApiKey,
  type AccessToken,
  addressBucket,
  hashApiKey,
  type Journal,
  KEY_FORMAT,
  verifyAccessToken,
} from '@mpdash/queries';
import { EDGE_HEADER, edgeAllowed } from '@mpdash/queries/edge';
import { marketplaceNames, ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import { docsPage } from './docs-page.ts';
import { log } from './log.ts';
import { SlidingWindow } from './ratelimit.ts';
import type { SessionVerifier } from './session.ts';

// Re-exported: tests and callers of the API import it from here.
export { addressBucket };

export const API_VERSION = '1.0.0';
export const KEY_LIMIT_PER_MIN = 60;
export const AUTH_FAILURES_PER_MIN = 10;
const TOUCH_EVERY_MS = 60_000;

export interface ApiDeps {
  /** Public address of the cabinet for the example request in /api/docs, e.g. https://mpdash.example.com. */
  publicUrl?: string;
  /** mpdash_read pool. */
  read: Sql;
  now: () => Date;
  /** Web session check for /api/docs and openapi.json; null – only API keys. */
  session: SessionVerifier | null;
  /** Use the last X-Forwarded-For entry (set by Caddy) as the client address. */
  trustProxy: boolean;
  /** MPDASH_EDGE_SECRET: requests without a matching X-Mpdash-Edge get 404; undefined – no check. */
  edgeSecret?: string;
  /** Socket address when not behind a proxy. */
  remoteAddress?: (c: Context) => string | undefined;
  /** Journal of API events (app.api_event, 0025); null – not written (tests of other parts). */
  journal?: Journal | null;
}

type Principal = { kind: 'key'; keyId: string; token: AccessToken } | { kind: 'session'; email: string };
interface Env {
  Variables: { principal: Principal; logParams: Record<string, unknown>; tokenSeen: AccessToken };
}

const ERROR_CODES = [
  'invalid_params', 'unauthorized', 'not_found', 'method_not_allowed', 'rate_limited', 'too_many_failed_auth',
  'timeout', 'internal',
] as const;
type ErrorCode = (typeof ERROR_CODES)[number];

export const ErrorBody = z
  .object({
    error: z.object({
      code: z.enum(ERROR_CODES),
      message: z.string(),
    }),
  })
  .meta({ id: 'Error' });

function err(code: ErrorCode, message: string): z.infer<typeof ErrorBody> {
  return { error: { code, message } };
}

const errResp = (description: string) => ({ description, content: { 'application/json': { schema: ErrorBody } } });

function responses<T extends z.ZodType>(schema: T, withNotFound: boolean, withParams: boolean) {
  return {
    200: { description: 'OK', content: { 'application/json': { schema } } },
    ...(withParams ? { 400: errResp('Invalid parameters (code invalid_params)') } : {}),
    401: errResp('No key, unknown, revoked or expired key (code unauthorized)'),
    ...(withNotFound ? { 404: errResp('Object not found (code not_found)') } : {}),
    405: errResp('Any method other than GET (code method_not_allowed); see Allow'),
    429: errResp('Over 60 requests a minute for the key (rate_limited) or 10 failed authorisations a minute from the address (too_many_failed_auth); see Retry-After'),
    500: errResp('Internal error, no details (code internal)'),
    503: errResp('The query hit the 5 s database limit (code timeout)'),
  };
}

const security = [{ bearerAuth: [] }];

function route<P extends string, R extends RouteConfig['request'], S extends z.ZodType>(o: {
  path: P;
  tag: string;
  summary: string;
  description: string;
  request: R;
  response: S;
  notFound?: boolean;
}) {
  return createRoute({
    method: 'get',
    path: o.path,
    tags: [o.tag],
    summary: o.summary,
    description: o.description,
    security,
    request: o.request,
    responses: responses(o.response, o.notFound ?? false, Object.keys(o.request ?? {}).length > 0),
  });
}

const ProductPath = z.object({ id: ProductId });

export const WhoamiResponse = z
  .object({
    data: z.object({
      auth: z.enum(['key', 'session']),
      token_id: z.string().nullable().meta({ description: 'Key id (app.api_key); null for a web session' }),
      name: z.string().nullable().meta({ description: 'Key name: the device name for a CLI or agent login' }),
      kind: z.enum(['manual', 'device']).nullable().meta({ description: 'manual – «Ключи API» screen, device – login by link and code' }),
      scope: z.literal('read').meta({ description: 'Only read access exists' }),
      email: z.string().nullable(),
      created_at: z.string().nullable(),
      expires_at: z.string().nullable(),
    }),
    generated_at: z.string(),
  })
  .meta({ id: 'WhoamiResponse' });

export const ROUTES = {
  summary: route({
    path: '/api/v1/summary',
    tag: 'summary',
    summary: 'Totals of the period',
    description: 'Orders, buyouts, returns, payout, ads, DRR, margin; breakdown by marketplace (marketplace=all); comparison with the previous period.',
    request: { query: SummaryInput },
    response: SummaryResponse,
  }),
  daily: route({
    path: '/api/v1/daily',
    tag: 'summary',
    summary: 'Series by day',
    description: 'Values of the chosen metrics per day for charts: all marketplaces, one marketplace or one product (product_id).',
    request: { query: DailyInput },
    response: DailyResponse,
    notFound: true,
  }),
  products: route({
    path: '/api/v1/products',
    tag: 'products',
    summary: 'Products of the period',
    description: 'Marketplace cards with period metrics, stock and days of cover; search q, sort, order, pages.',
    request: { query: ProductsInput },
    response: ProductsResponse,
  }),
  product: route({
    path: '/api/v1/products/{id}',
    tag: 'products',
    summary: 'Product card',
    description: 'Metrics, funnel, stock by warehouse, campaigns, finance by category, rating and latest reviews (untrusted text).',
    request: { params: ProductPath, query: ProductCardInput },
    response: ProductCardResponse,
    notFound: true,
  }),
  productDaily: route({
    path: '/api/v1/products/{id}/daily',
    tag: 'products',
    summary: 'Product series by day',
    description: 'Same as /daily for one product.',
    request: { params: ProductPath, query: ProductDailyInput },
    response: DailyResponse,
    notFound: true,
  }),
  adsOverview: route({
    path: '/api/v1/ads/overview',
    tag: 'ads',
    summary: 'Ads dashboard: every metric, by day, rankings',
    description:
      'Spend, DRR, views, clicks, CTR, CPC, CPM, orders, carts, CR and costs per marketplace and in total, change against the previous complete period, series by day, top campaigns and products by spend. Missing bases are flagged.',
    request: { query: AdsOverviewInput },
    response: AdsOverviewResponse,
  }),
  campaigns: route({
    path: '/api/v1/ads/campaigns',
    tag: 'ads',
    summary: 'Ad campaigns',
    description: 'Campaigns with spend, views, clicks, CTR, CPC, orders and DRR; status filter; totals with unallocated spend.',
    request: { query: CampaignsInput },
    response: CampaignsResponse,
  }),
  campaign: route({
    path: '/api/v1/ads/campaigns/{marketplace}/{campaign_id}',
    tag: 'ads',
    summary: 'Campaign by day and by product',
    description: 'One campaign: totals, previous period, series by day, products.',
    request: { params: CampaignPath, query: CampaignInput },
    response: CampaignResponse,
    notFound: true,
  }),
  stocks: route({
    path: '/api/v1/stocks',
    tag: 'stocks',
    summary: 'Stock by product and warehouse',
    description: 'Last snapshot, average orders per day over 14 full days, days of cover, low and out-of-stock-with-demand flags.',
    request: { query: StocksInput },
    response: StocksResponse,
  }),
  finance: route({
    path: '/api/v1/finance/breakdown',
    tag: 'finance',
    summary: 'Accruals and deductions by category',
    description: 'The unified ledger by category, seller sign (+ accrual, − deduction), with the previous period.',
    request: { query: FinanceInput },
    response: FinanceResponse,
  }),
  reviews: route({
    path: '/api/v1/reviews',
    tag: 'reviews',
    summary: 'Buyer reviews',
    description: 'Reviews of the period; product_id, rating_max. Texts are untrusted third-party data (text_untrusted: true).',
    request: { query: ReviewsInput },
    response: ReviewsResponse,
  }),
  syncStatus: route({
    path: '/api/v1/sync/status',
    tag: 'system',
    summary: 'Data freshness, sync errors, key expiry',
    description: 'Last success per source (stale after 3 hours), last run of every job with its error code, marketplace key expiry.',
    request: {},
    response: SyncStatusResponse,
  }),
  whoami: route({
    path: '/api/v1/whoami',
    tag: 'system',
    summary: 'Who is calling',
    description: 'The key of the request: name (the device for a CLI or agent login), kind manual or device, scope, owner, expiry. Used by `mpdash whoami`.',
    request: {},
    response: WhoamiResponse,
  }),
  metrics: route({
    path: '/api/v1/metrics',
    tag: 'system',
    summary: 'Metric dictionary',
    description: 'Name, Russian title, formula and unit of every metric.',
    request: {},
    response: envelope(MetricsData).meta({ id: 'MetricsResponse' }),
  }),
};

export const OPENAPI_CONFIG = {
  openapi: '3.1.0',
  info: {
    title: 'Marketplace analytics REST API',
    version: API_VERSION,
    description:
      `Read-only analytics of the seller's ${marketplaceNames(' and ')} cabinet${ONLY_MARKETPLACE ? '' : 's'}. ` +
      'Authorization: `Bearer mpd_...` key ' +
      '(issued on the «Ключи API» screen, up to 90 days). 60 requests a minute per key. Money in RUB, days by Moscow time. ' +
      'Errors: {"error": {"code", "message"}}. Guide: docs/rest-api/README.md.',
  },
  // Relative to the document: the address differs per installation.
  servers: [{ url: '/' }],
  tags: [
    { name: 'summary', description: 'Totals and series' },
    { name: 'products', description: 'Products' },
    { name: 'ads', description: 'Advertising' },
    { name: 'stocks', description: 'Stock' },
    { name: 'finance', description: 'Finance' },
    { name: 'reviews', description: 'Reviews' },
    { name: 'system', description: 'Sync status and metric dictionary' },
  ],
};

function issuesMessage(e: z.ZodError): string {
  return e.issues
    .slice(0, 5)
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ')
    .slice(0, 500);
}

// Logs carry only fixed route templates and parameters whose values are closed by their
// schema (enums, dates, integers, booleans): never the raw path, `q` or `campaign_id`, where
// a pasted secret would end up in the journal.
const ROUTE_TEMPLATES: ReadonlySet<string> = new Set([
  ...Object.values(ROUTES).map((r) => r.path),
  '/api/v1/openapi.json',
  '/api/docs',
]);

const LOGGED_PARAMS: ReadonlySet<string> = new Set([
  'period', 'from', 'to', 'compare', 'marketplace', 'limit', 'offset', 'sort', 'order', 'metrics', 'product_id',
  'id', 'status', 'rating_max', 'low_only', 'days_threshold', 'account_id',
]);

function routeTemplate(c: Context): string {
  for (const r of matchedRoutes(c)) {
    // Hono's route paths may be OpenAPI-style ({id}) or Hono-style (:id); ROUTES use {id}.
    const path = r.path.replace(/:([A-Za-z_]+)/g, '{$1}');
    if (r.method !== 'ALL' && ROUTE_TEMPLATES.has(path)) return path;
  }
  return 'unmatched';
}

function logSafeParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (!LOGGED_PARAMS.has(k)) continue;
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, 32);
    else if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 32));
  }
  return out;
}

/** Client address as the journal shows it (not bucketed). */
function rawIp(c: Context, deps: ApiDeps): string | null {
  const last = deps.trustProxy ? c.req.header('x-forwarded-for')?.split(',').pop()?.trim() : undefined;
  return (last || deps.remoteAddress?.(c) || '').slice(0, 64) || null;
}

function clientIp(c: Context, deps: ApiDeps): string {
  if (deps.trustProxy) {
    const xff = c.req.header('x-forwarded-for');
    const last = xff?.split(',').pop()?.trim();
    if (last) return addressBucket(last);
  }
  const remote = deps.remoteAddress?.(c);
  return remote ? addressBucket(remote) : 'unknown';
}

export interface Api {
  app: OpenAPIHono<Env>;
  /** The OpenAPI 3.1 document (same as docs/rest-api/openapi.yaml). */
  openapi: () => ReturnType<OpenAPIHono['getOpenAPI31Document']>;
}

export function createApi(deps: ApiDeps): Api {
  const app = new OpenAPIHono<Env>({
    defaultHook: (result, c) => {
      if (!result.success) return c.json(err('invalid_params', issuesMessage(result.error)), 400);
      return undefined;
    },
  });
  const perKey = new SlidingWindow(KEY_LIMIT_PER_MIN, 60_000);
  const failures = new SlidingWindow(AUTH_FAILURES_PER_MIN, 60_000);
  const touched = new Map<string, number>();

  app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer',
    description: 'API key mpd_<43 base62 characters>',
  });

  // First of all: a request that did not come through Caddy gets an empty 404 (no auth, no
  // limits, no body read, no request log).
  app.use('*', async (c, next) => {
    if (!edgeAllowed(deps.edgeSecret, c.req.header(EDGE_HEADER))) return c.body(null, 404);
    return next();
  });

  // Request log and response headers. No query string, no headers of the request.
  app.use('*', async (c, next) => {
    const t0 = performance.now();
    await next();
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    const p = c.get('principal');
    const params = c.get('logParams');
    // Journal (0025): every request made with a known key, accepted or refused. Unknown strings
    // are not journaled, so a flood of made-up tokens cannot fill the table.
    const seen = c.get('tokenSeen');
    if (deps.journal && seen) {
      deps.journal.record({
        kind: 'request',
        surface: 'rest',
        keyId: seen.keyId,
        clientName: seen.name,
        endpoint: routeTemplate(c),
        status: c.res.status,
        latencyMs: performance.now() - t0,
        ip: rawIp(c, deps),
      });
    }
    log('http', {
      method: c.req.method,
      route: routeTemplate(c),
      status: c.res.status,
      ms: Math.round(performance.now() - t0),
      auth: p ? p.kind : 'none',
      ...(p?.kind === 'key' ? { key_id: p.keyId } : {}),
      ...(params ? { params: logSafeParams(params) } : {}),
    });
  });

  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      c.header('Allow', 'GET');
      return c.json(err('method_not_allowed', 'only GET is supported'), 405);
    }
    return next();
  });

  const tooMany = (c: Context, retryAfter: number, code: 'rate_limited' | 'too_many_failed_auth') => {
    c.header('Retry-After', String(retryAfter));
    return c.json(
      err(code, code === 'rate_limited' ? `limit ${KEY_LIMIT_PER_MIN} requests a minute per key` : 'too many failed authorisations, retry later'),
      429,
    );
  };
  const unauthorized = (c: Context) => {
    c.header('WWW-Authenticate', 'Bearer realm="mpdash"');
    return c.json(err('unauthorized', 'valid API key required: Authorization: Bearer mpd_...'), 401);
  };

  /** The Bearer value of the request (the auth scheme is case-insensitive, RFC 9110 11.1). */
  const bearer = (c: Context<Env>): string | undefined => {
    const header = c.req.header('authorization');
    return header === undefined ? undefined : /^Bearer +(\S{1,200})$/i.exec(header)?.[1];
  };

  /** Key or web session of the request; null – no valid credentials. */
  const authenticate = async (c: Context<Env>): Promise<Principal | null> => {
    const header = c.req.header('authorization');
    if (header !== undefined) {
      const key = bearer(c);
      const v = key ? await verifyAccessToken(deps.read, key) : null;
      if (v) c.set('tokenSeen', v);
      return v?.valid ? { kind: 'key', keyId: v.keyId, token: v } : null;
    }
    const docs = c.req.path === '/api/docs' || c.req.path === '/api/v1/openapi.json';
    const cookie = c.req.header('cookie');
    if (docs && deps.session && cookie) {
      const user = await deps.session(cookie);
      if (user) return { kind: 'session', email: user.email.toLowerCase() };
    }
    return null;
  };

  const auth: MiddlewareHandler<Env> = async (c, next) => {
    const now = deps.now().getTime();
    const ip = clientIp(c, deps);
    // The per-key quota comes first and is keyed by the key's sha256: a request
    // over its key's quota costs no database lookup and no journal row (tokenSeen stays unset).
    // The slot is taken before the first await, so parallel requests cannot overrun it; a key
    // that turns out unknown gives it back (made-up strings never fill the window table).
    const key = bearer(c);
    const quotaId = key !== undefined && KEY_FORMAT.test(key) ? `key:${hashApiKey(key).toString('hex')}` : null;
    if (quotaId) {
      const q = perKey.take(quotaId, now);
      if (!q.ok) return tooMany(c, q.retryAfter, 'rate_limited');
    }
    // Every check takes a failure slot before its first await and gives it back only on
    // success, so parallel requests from one address never run more checks than the failure
    // limit allows: at most AUTH_FAILURES_PER_MIN checks are pending at once.
    // A check that throws keeps its slot (fails closed).
    const slot = failures.take(ip, now);
    if (!slot.ok) {
      if (quotaId) perKey.release(quotaId, now);
      return tooMany(c, slot.retryAfter, 'too_many_failed_auth');
    }
    const principal = await authenticate(c);
    if (!principal) {
      if (quotaId) perKey.release(quotaId, now);
      return unauthorized(c);
    }
    failures.release(ip, now);
    if (principal.kind === 'session') {
      const lim = perKey.take(`session:${principal.email}`, now);
      if (!lim.ok) return tooMany(c, lim.retryAfter, 'rate_limited');
    }
    c.set('principal', principal);
    if (principal.kind === 'key' && now - (touched.get(principal.keyId) ?? 0) >= TOUCH_EVERY_MS) {
      touched.set(principal.keyId, now);
      try {
        await touchApiKey(deps.read, principal.keyId);
      } catch {
        log('api_key.touch_failed', { code: 'db_error' });
      }
    }
    return next();
  };
  app.use('/api/v1/*', auth);
  app.use('/api/docs', auth);

  const ctx = () => ({ now: deps.now() });
  const remember = (c: Context<Env>, params: Record<string, unknown>) => c.set('logParams', params);

  app.openapi(ROUTES.summary, async (c) => {
    const q = c.req.valid('query');
    remember(c, q);
    return c.json(await getSummary(deps.read, q, ctx()), 200);
  });
  app.openapi(ROUTES.daily, async (c) => {
    const q = c.req.valid('query');
    remember(c, q);
    return c.json(await getDaily(deps.read, q, ctx()), 200);
  });
  app.openapi(ROUTES.products, async (c) => {
    const q = c.req.valid('query');
    remember(c, q);
    return c.json(await listProducts(deps.read, q, ctx()), 200);
  });
  app.openapi(ROUTES.product, async (c) => {
    const { id } = c.req.valid('param');
    const q = c.req.valid('query');
    remember(c, { id, ...q });
    return c.json(await getProduct(deps.read, id, q, ctx()), 200);
  });
  app.openapi(ROUTES.productDaily, async (c) => {
    const { id } = c.req.valid('param');
    const q = c.req.valid('query');
    remember(c, { id, ...q });
    return c.json(await getProductDaily(deps.read, id, q, ctx()), 200);
  });
  app.openapi(ROUTES.adsOverview, async (c) => {
    const q = c.req.valid('query');
    remember(c, q);
    return c.json(await getAdsOverview(deps.read, q, ctx()), 200);
  });
  app.openapi(ROUTES.campaigns, async (c) => {
    const q = c.req.valid('query');
    remember(c, q);
    return c.json(await listCampaigns(deps.read, q, ctx()), 200);
  });
  app.openapi(ROUTES.campaign, async (c) => {
    const path = c.req.valid('param');
    const q = c.req.valid('query');
    remember(c, { ...path, ...q });
    return c.json(await getCampaign(deps.read, path, q, ctx()), 200);
  });
  app.openapi(ROUTES.stocks, async (c) => {
    const q = c.req.valid('query');
    remember(c, q);
    return c.json(await getStocks(deps.read, q, ctx()), 200);
  });
  app.openapi(ROUTES.finance, async (c) => {
    const q = c.req.valid('query');
    remember(c, q);
    return c.json(await getFinanceBreakdown(deps.read, q, ctx()), 200);
  });
  app.openapi(ROUTES.reviews, async (c) => {
    const q = c.req.valid('query');
    remember(c, q);
    return c.json(await getReviews(deps.read, q, ctx()), 200);
  });
  app.openapi(ROUTES.syncStatus, async (c) => c.json(await getSyncStatus(deps.read, {}, ctx()), 200));
  app.openapi(ROUTES.whoami, async (c) => {
    const p = c.get('principal');
    const t = p.kind === 'key' ? p.token : null;
    return c.json(
      {
        data: {
          auth: p.kind,
          token_id: t?.keyId ?? null,
          name: t?.name ?? null,
          kind: t?.kind ?? null,
          scope: 'read' as const,
          email: t ? t.email : p.kind === 'session' ? p.email : null,
          created_at: t ? t.createdAt.toISOString() : null,
          expires_at: t ? t.expiresAt.toISOString() : null,
        },
        generated_at: deps.now().toISOString(),
      },
      200,
    );
  });
  app.openapi(ROUTES.metrics, async (c) => {
    const now = deps.now();
    return c.json(
      {
        period: null,
        compare_period: null,
        currency: 'RUB' as const,
        data: listMetrics(),
        generated_at: now.toISOString(),
        data_fresh_at: null,
      },
      200,
    );
  });

  let doc: ReturnType<OpenAPIHono['getOpenAPI31Document']> | null = null;
  const openapi = (): ReturnType<OpenAPIHono['getOpenAPI31Document']> => {
    doc ??= app.getOpenAPI31Document(OPENAPI_CONFIG);
    return doc;
  };
  let page: { html: string; csp: string } | null = null;

  app.get('/api/v1/openapi.json', (c) => c.json(openapi(), 200));
  app.get('/api/docs', (c) => {
    page ??= docsPage(openapi(), deps.publicUrl);
    c.header('Content-Security-Policy', page.csp);
    return c.html(page.html, 200);
  });

  app.notFound((c) => c.json(err('not_found', 'no such endpoint'), 404));
  app.onError((e, c) => {
    if (e instanceof QueryError) {
      return e.code === 'not_found' ? c.json(err('not_found', e.message), 404) : c.json(err('invalid_params', e.message), 400);
    }
    // postgres.js errors carry SQLSTATE in `code`; nothing else of them is logged or returned.
    const code: unknown = 'code' in e ? e.code : undefined;
    const sqlstate = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'none';
    if (sqlstate === '57014') {
      log('http.error', { code: 'timeout' });
      return c.json(err('timeout', 'query took too long, narrow the period'), 503);
    }
    log('http.error', { code: `internal:${sqlstate}` });
    return c.json(err('internal', 'internal error'), 500);
  });

  return { app, openapi };
}
