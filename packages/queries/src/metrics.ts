// Metric dictionary (GET /api/v1/metrics, MCP) and the SQL of the per-day metrics over the
// mart tables. SQL here is constant text; callers pick metrics only by validated name.
import { z } from 'zod';

import { hasMarketplace, type MarketplaceId, perMarketplace } from './marketplaces.ts';
import { knownAmountSql, shownBaseSql, UNKNOWN_AMOUNT } from './unpriced.ts';

export const DAY_METRICS = [
  'orders_qty', 'orders_sum', 'orders_unpriced_qty', 'orders_unpriced_share', 'cancels_qty', 'buyouts_qty', 'buyouts_sum', 'buyouts_unpriced_qty', 'buyouts_unpriced_share',
  'returns_qty', 'returns_sum', 'returns_unpriced_qty',
  'views', 'add_to_cart', 'ad_spend', 'ad_orders', 'ad_orders_sum', 'commission', 'logistics', 'storage',
  'penalties', 'acquiring', 'other_fees', 'payout', 'cogs', 'margin', 'drr', 'drr_buyouts', 'margin_pct',
  'buyout_rate', 'avg_check',
] as const;
export type DayMetric = (typeof DAY_METRICS)[number];
export const DayMetric = z.enum(DAY_METRICS).meta({ description: 'Metric name from GET /api/v1/metrics' });

export type Unit = 'RUB' | 'pcs' | 'ratio' | 'count';

export interface MetricDef {
  name: string;
  title: string;
  unit: Unit;
  formula: string;
  /** Where the metric is returned. */
  scope: string[];
}

/**
 * Migration 0022 adds orders_unpriced_qty as null: a mart row with a null counter was not
 * recomputed since 0022 and its orders_sum is the old base (WB finishedPrice). Such a row reads
 * as «без предельной цены»: every unit unpriced, its orders_sum not used (so drr is null). A
 * row left null by a calendar join stays null. Every reader of these two mart columns goes
 * through these expressions (and mart.period_compare does the same in SQL).
 */
export const martUnpriced = (a: string): string => `coalesce(${a}.orders_unpriced_qty, ${a}.orders_qty)`;
export const martOrdersSum = (a: string): string =>
  `(case when ${a}.orders_unpriced_qty is not null then ${a}.orders_sum when ${a}.orders_qty is not null then 0 end)`;

/**
 * Units of buyouts / returns without a buyer price (migration 0024; WB finishedPrice 0 is such a
 * unit): buyouts_sum / returns_sum is then the known part. Migration 0030 marks every WB unit
 * stored before it as unpriced (it was at the seller price), so a null counter is left only on a
 * row whose base did not change (Ozon, or nothing sold) and reads as 0.
 * A row left null by a calendar join stays null.
 */
export const martBuyoutsUnpriced = (a: string): string =>
  `coalesce(${a}.buyouts_unpriced_qty, case when ${a}.buyouts_qty is not null then 0 end)`;
export const martReturnsUnpriced = (a: string): string =>
  `coalesce(${a}.returns_unpriced_qty, case when ${a}.returns_qty is not null then 0 end)`;

/** How a day metric aggregates over mart rows (alias m). */
type Agg =
  | { kind: 'sum'; col: string }
  | { kind: 'sumOf'; expr: (a: string) => string }
  // money over units: null while every unit of the group has no price (knownAmount)
  | { kind: 'amount'; expr: (a: string) => string; unpriced: DayMetric; units: DayMetric }
  // null unless every row has a value (cost price coverage, ledger columns of 0026)
  | { kind: 'complete'; expr: (a: string) => string }
  // unless: null while the unpriced units of the base are 2% of its units or more
  | { kind: 'ratio'; num: DayMetric; den: DayMetric; unless?: { qty: DayMetric; of: DayMetric }; scale?: number };

const column = (col: string) => (a: string): string => `${a}.${col}`;

const ORDERS_BASE = { qty: 'orders_unpriced_qty', of: 'orders_qty' } as const;
const BUYOUTS_BASE = { qty: 'buyouts_unpriced_qty', of: 'buyouts_qty' } as const;

const AGG: Record<DayMetric, Agg> = {
  orders_qty: { kind: 'sum', col: 'orders_qty' },
  orders_sum: { kind: 'amount', expr: martOrdersSum, unpriced: 'orders_unpriced_qty', units: 'orders_qty' },
  orders_unpriced_qty: { kind: 'sumOf', expr: martUnpriced },
  cancels_qty: { kind: 'sum', col: 'cancels_qty' },
  buyouts_qty: { kind: 'sum', col: 'buyouts_qty' },
  buyouts_sum: { kind: 'amount', expr: column('buyouts_sum'), unpriced: 'buyouts_unpriced_qty', units: 'buyouts_qty' },
  buyouts_unpriced_qty: { kind: 'sumOf', expr: martBuyoutsUnpriced },
  returns_qty: { kind: 'sum', col: 'returns_qty' },
  returns_sum: { kind: 'amount', expr: column('returns_sum'), unpriced: 'returns_unpriced_qty', units: 'returns_qty' },
  returns_unpriced_qty: { kind: 'sumOf', expr: martReturnsUnpriced },
  views: { kind: 'sum', col: 'views' },
  add_to_cart: { kind: 'sum', col: 'add_to_cart' },
  ad_spend: { kind: 'sum', col: 'ad_spend' },
  ad_orders: { kind: 'sum', col: 'ad_orders' },
  ad_orders_sum: { kind: 'sum', col: 'ad_orders_sum' },
  // Ledger columns are null on a cabinet day without a loaded financial report (0026): a plain
  // sum() would show the reported days as the whole range.
  commission: { kind: 'complete', expr: column('commission') },
  logistics: { kind: 'complete', expr: column('logistics') },
  storage: { kind: 'complete', expr: column('storage') },
  penalties: { kind: 'complete', expr: column('penalties') },
  acquiring: { kind: 'complete', expr: column('acquiring') },
  other_fees: { kind: 'complete', expr: column('other_fees') },
  payout: { kind: 'complete', expr: column('payout') },
  cogs: { kind: 'complete', expr: (a) => `${a}.cogs` },
  margin: { kind: 'complete', expr: (a) => `${a}.margin` },
  drr: { kind: 'ratio', num: 'ad_spend', den: 'orders_sum', unless: ORDERS_BASE },
  drr_buyouts: { kind: 'ratio', num: 'ad_spend', den: 'buyouts_sum', unless: BUYOUTS_BASE },
  margin_pct: { kind: 'ratio', num: 'margin', den: 'buyouts_sum', unless: BUYOUTS_BASE },
  buyout_rate: { kind: 'ratio', num: 'buyouts_qty', den: 'orders_qty' },
  // On the priced orders: the sum holds only them.
  avg_check: { kind: 'ratio', num: 'orders_sum', den: 'orders_qty', unless: ORDERS_BASE },
  orders_unpriced_share: { kind: 'ratio', num: 'orders_unpriced_qty', den: 'orders_qty', scale: 6 },
  buyouts_unpriced_share: { kind: 'ratio', num: 'buyouts_unpriced_qty', den: 'buyouts_qty', scale: 6 },
};

/**
 * SQL aggregate of a day metric over the rows of alias `a` in a GROUP BY. `present` is a
 * column that is non-null for every real row (left joins over a calendar leave it null).
 */
export function metricAggSql(m: DayMetric, a = 'm', present = 'day'): string {
  const g = AGG[m];
  const agg = (x: DayMetric): string => metricAggSql(x, a, present);
  switch (g.kind) {
    case 'sum':
      return `sum(${a}.${g.col})`;
    case 'sumOf':
      return `sum(${g.expr(a)})`;
    case 'amount':
      return knownAmountSql(`sum(${g.expr(a)})`, agg(g.unpriced), agg(g.units));
    case 'complete': {
      const value = g.expr(a);
      return `(case when count(${a}.${present}) > 0 and count(${a}.${present}) = count(${value}) then sum(${value}) end)`;
    }
    case 'ratio': {
      const avg = g.num === 'orders_sum' && g.den === 'orders_qty';
      const scale = g.scale ?? (avg ? 2 : 4);
      const den = avg ? `(${agg(g.den)}) - coalesce(${agg('orders_unpriced_qty')}, 0)` : agg(g.den);
      // ::numeric first: sum() of integer columns is bigint, and bigint / bigint truncates
      // (buyout_rate 1/2 would be 0, 7/14 = 0).
      const r = `round((${agg(g.num)})::numeric / nullif(${den}, 0), ${scale})`;
      return g.unless ? `(case when ${shownBaseSql(agg(g.unless.qty), agg(g.unless.of))} then ${r} end)` : r;
    }
  }
}

export function isRatio(m: DayMetric): boolean {
  return AGG[m].kind === 'ratio';
}

/** Buyouts of Ozon rest on the sale accruals (buyouts.ts). */
const NO_ACCRUALS = perMarketplace({ ozon: '; null if a day of the range has no loaded sale accruals of an Ozon cabinet (buyouts_incomplete): unknown, not 0' });

const DAY: Record<DayMetric, Omit<MetricDef, 'name' | 'scope'>> = {
  orders_qty: { title: 'Заказы, шт', unit: 'pcs', formula: 'Σ quantity of core.order_line by ordered_at (Moscow day), cancelled included' },
  orders_sum: {
    title: 'Заказы по предельной цене, ₽',
    unit: 'RUB',
    formula:
      'Σ of core.order_line by ordered_at (Moscow day), cancelled included, at the seller price (предельная цена: before ' +
      `${perMarketplace({ wb: 'SPP and ' })}marketplace discounts, before commission): ${perMarketplace({ wb: 'WB sellerPrice of the order feed, else priceWithDisc', ozon: 'Ozon financial_data.products[].price × quantity' }, '; ')}. ` +
      'The only base of orders and of drr: the price the buyer paid belongs to buyouts (buyouts_sum), never to orders; ' +
      UNKNOWN_AMOUNT,
  },
  orders_unpriced_qty: {
    title: 'Заказы без предельной цены, шт',
    unit: 'pcs',
    formula:
      'Σ quantity of order lines without any seller price' +
      perMarketplace({ wb: ' (WB order feed without sellerPrice and not yet in statistics; WB orders before migration 0022: those of the last ~89 days get a price from the re-backfill, older ones stay without)' }) +
      '. Above 0: orders_sum is partial (the known lines only), drr, avg_check and the change of orders_sum are null',
  },
  cancels_qty: { title: 'Отмены, шт', unit: 'pcs', formula: 'Σ quantity of order lines with status cancelled' },
  buyouts_qty: { title: 'Выкупы, шт', unit: 'pcs', formula: `Σ quantity of core.sale_event sale by event_at${NO_ACCRUALS}` },
  buyouts_sum: {
    title: 'Выкупы, ₽',
    unit: 'RUB',
    formula:
      'Σ amount_buyer of core.sale_event sale by event_at (Moscow day), at the buyer price where the source has it: ' +
      `${perMarketplace({ wb: 'WB finishedPrice of the sales report (what the buyer paid, after SPP)', ozon: 'Ozon commission.sale_amount of the sale accruals (the accruals carry no customer_price)' }, '; ')}; ` +
      UNKNOWN_AMOUNT +
      NO_ACCRUALS,
  },
  buyouts_unpriced_qty: {
    title: 'Выкупы без цены покупателя, шт',
    unit: 'pcs',
    formula:
      'Σ quantity of core.sale_event sale without a buyer price' +
      perMarketplace({ wb: ' (WB answers finishedPrice 0 for a while: unknown, never 0 ₽)' }) +
      '. Above 0: buyouts_sum is partial (the known units only), drr_buyouts, margin_pct and the change of buyouts_sum are null',
  },
  returns_unpriced_qty: {
    title: 'Возвраты без цены покупателя, шт',
    unit: 'pcs',
    formula: `Σ quantity of core.sale_event return without a buyer price (${perMarketplace({ wb: 'WB finishedPrice 0', ozon: 'Ozon return without a price' }, ', ')}). Above 0: returns_sum is partial, its change is null`,
  },
  returns_qty: { title: 'Возвраты, шт', unit: 'pcs', formula: 'Σ quantity of core.sale_event return' },
  returns_sum: {
    title: 'Возвраты, ₽',
    unit: 'RUB',
    formula: `−Σ amount_buyer of core.sale_event return (positive); ${perMarketplace({ wb: 'WB finishedPrice as buyouts_sum', ozon: 'Ozon product.price of the returns list × quantity' }, ', ')}; ` + UNKNOWN_AMOUNT,
  },
  views: { title: 'Просмотры карточки', unit: 'count', formula: 'Σ views of core.funnel_daily; null if the marketplace gave no funnel' },
  add_to_cart: { title: 'Добавления в корзину', unit: 'count', formula: 'Σ add_to_cart of core.funnel_daily' },
  ad_spend: { title: 'Расход на рекламу, ₽', unit: 'RUB', formula: 'Σ spend of core.ad_stat_daily, conversion_type direct (source of truth for ads)' },
  ad_orders: { title: 'Заказы с рекламы, шт', unit: 'pcs', formula: 'Σ orders of core.ad_stat_daily, direct' },
  ad_orders_sum: { title: 'Заказы с рекламы, ₽', unit: 'RUB', formula: 'Σ orders_amount of core.ad_stat_daily, direct' },
  commission: { title: 'Комиссия, ₽', unit: 'RUB', formula: '−Σ core.finance_line category commission (positive = cost); null if any day/cabinet of the range has no loaded financial report (0026)' },
  logistics: { title: 'Логистика, ₽', unit: 'RUB', formula: '−Σ finance_line logistics + reverse_logistics; null if any day/cabinet of the range has no loaded financial report (0026)' },
  storage: { title: 'Хранение, ₽', unit: 'RUB', formula: '−Σ finance_line storage; null if any day/cabinet of the range has no loaded financial report (0026)' },
  penalties: { title: 'Штрафы, ₽', unit: 'RUB', formula: '−Σ finance_line penalty; null if any day/cabinet of the range has no loaded financial report (0026)' },
  acquiring: { title: 'Эквайринг, ₽', unit: 'RUB', formula: '−Σ finance_line acquiring; null if any day/cabinet of the range has no loaded financial report (0026)' },
  other_fees: { title: 'Прочие удержания, ₽', unit: 'RUB', formula: '−Σ finance_line acceptance, deduction, compensation, other; null if any day/cabinet of the range has no loaded financial report (0026)' },
  payout: { title: 'К перечислению, ₽', unit: 'RUB', formula: 'Σ finance_line without category advertising (by financial reports, closes later than sales); null if any day/cabinet of the range has no loaded financial report (0026)' },
  cogs: { title: 'Себестоимость, ₽', unit: 'RUB', formula: '(buyouts_qty − returns_qty) × app.item_cost.unit_cost on the day; null if any day/cabinet of the range has no cost price' + NO_ACCRUALS },
  margin: { title: 'Маржа, ₽', unit: 'RUB', formula: 'payout − ad_spend − cogs; null while cogs is null («маржа до себестоимости» = payout − ad_spend)' },
  drr: {
    title: 'ДРР от заказов по предельной цене',
    unit: 'ratio',
    formula: 'ad_spend / orders_sum of the same days (0.12 = 12%); for a range Σ ad_spend / Σ orders_sum; null from orders_unpriced_share 0.02 (below it computed on the priced orders)',
  },
  drr_buyouts: { title: 'ДРР от выкупов', unit: 'ratio', formula: `ad_spend / buyouts_sum; null from buyouts_unpriced_share 0.02 (below it computed on the priced buyouts)${NO_ACCRUALS}` },
  margin_pct: { title: 'Маржа, доля', unit: 'ratio', formula: 'margin / buyouts_sum; null from buyouts_unpriced_share 0.02 (below it computed on the priced buyouts)' },
  buyout_rate: { title: 'Процент выкупа, доля', unit: 'ratio', formula: 'buyouts_qty / orders_qty over the same period (operational, not cohort)' + NO_ACCRUALS },
  avg_check: { title: 'Средний чек, ₽', unit: 'RUB', formula: 'orders_sum / (orders_qty − orders_unpriced_qty), on the priced orders at the seller price; null from orders_unpriced_share 0.02' },
  orders_unpriced_share: { title: 'Доля заказов без цены', unit: 'ratio', formula: 'orders_unpriced_qty / orders_qty of the window (0.01 = 1%). Under 0.02: drr, avg_check, shares and changes are computed on the priced orders and returned; from 0.02 they are null («неполные данные»)' },
  buyouts_unpriced_share: { title: 'Доля выкупов без цены', unit: 'ratio', formula: 'buyouts_unpriced_qty / buyouts_qty of the window. Under 0.02: drr_buyouts, margin_pct and changes are computed on the priced buyouts; from 0.02 they are null' },
};

const OTHER: MetricDef[] = [
  { name: 'ctr', title: 'CTR', unit: 'ratio', formula: 'ctr = clicks / views of a campaign, or of all campaigns in /ads/overview', scope: ['ads'] },
  { name: 'cpc', title: 'Цена клика, ₽', unit: 'RUB', formula: 'spend / clicks', scope: ['ads'] },
  {
    name: 'campaign_drr',
    title: 'ДРР кампании',
    unit: 'ratio',
    formula:
      'spend / orders_sum of a campaign (ad_drr of /ads/overview, its share of unpriced ad orders is ad_orders_unpriced_share); orders_sum = orders of the ad report × the limit price (предельная цена) of one unit of the advertised product, its average over the priced orders of the same day, else of the period (an estimate: the ad report is the only link of an order to a campaign, and its money orders_amount is in another price). null from orders_unpriced_share 0.02 (below it computed on the priced orders)',
    scope: ['ads'],
  },
  ...(
    [
      ['ads_spend', 'Расход на рекламу, ₽', 'RUB', `spend of /ads/overview: mart ad_spend – ad statistics (${perMarketplace({ wb: 'WB', ozon: 'Ozon Performance' }, ', ')})${perMarketplace({ ozon: ' plus Ozon promotion known from accruals only' })}; the same number as ad_spend of /summary and /daily`],
      ['ads_spend_campaigns', 'Расход по статистике кампаний, ₽', 'RUB', `spend_campaigns of /ads/overview, spend of a campaign: Σ spend of core.ad_stat_daily, conversion_type direct (${perMarketplace({ wb: 'wb.ads', ozon: 'ozon_perf.ads' }, ', ')}); base of cpc, cpm and the cost per cart and order`],
      ['ads_views', 'Показы рекламы', 'count', 'views: Σ views of the ad statistics, conversion_type direct'],
      ['ads_clicks', 'Клики по рекламе', 'count', 'clicks: Σ clicks of the ad statistics, conversion_type direct'],
      ['ads_add_to_cart', 'Корзины с рекламы', 'count', `add_to_cart: Σ of the ad statistics${perMarketplace({ wb: ', WB only', ozon: ' (Ozon Performance reports none)' })}; add_to_cart_partial marks a sum that misses rows`],
      ['ads_orders', 'Заказы с рекламы, шт.', 'pcs', 'orders: Σ orders of the ad report, conversion_type direct'],
      ['ads_cpm', 'CPM – цена 1000 показов, ₽', 'RUB', 'cpm = spend_campaigns / views × 1000'],
      ['ads_cr', 'CR – заказы от кликов', 'ratio', 'cr = ad orders / clicks (0.05 = 5%)'],
      ['ads_cart_rate', 'CR в корзину', 'ratio', `cart_rate = add_to_cart / clicks of the rows that report carts${perMarketplace({ wb: ' (WB)' })}`],
      ['ads_cost_per_cart', 'Цена корзины, ₽', 'RUB', `cost_per_cart = spend of the rows that report carts / add_to_cart${perMarketplace({ wb: ' (WB)' })}`],
      ['ads_cost_per_order', 'Цена заказа с рекламы, ₽', 'RUB', 'cost_per_order = spend_campaigns / ad orders'],
      ['ads_orders_sum', 'Заказы с рекламы, ₽', 'RUB', 'ad_orders_sum of /ads/overview (orders_sum of a campaign): orders of the ad report × the limit price of one unit; the known part while ad_orders_unpriced_qty > 0'],
      ['ads_charged', 'Списано за рекламу WB, ₽', 'RUB', `charged: actual charges of the WB cost history (wb.ad_costs, core.finance_line adv.upd); informational, not added to spend; null ${perMarketplace({ ozon: 'for Ozon and ' })}without charges`, 'wb'],
      ['ads_share', 'Доля расхода', 'ratio', 'share of a campaign or a product in the rankings of /ads/overview: its spend / the spend of the period'],
    ] as [string, string, MetricDef['unit'], string, MarketplaceId?][]
  )
    // The last field: the only marketplace that has the metric.
    .filter(([, , , , only]) => only === undefined || hasMarketplace(only))
    .map(([name, title, unit, formula]): MetricDef => ({ name, title, unit, formula, scope: ['ads'] })),
  { name: 'ad_spend_unallocated', title: 'Реклама без товара, ₽', unit: 'RUB', formula: 'Σ spend of ad rows without a product (mart.account_day)', scope: ['ads'] },
  { name: 'avg_daily_orders_14d', title: 'Заказы в день за 14 дней', unit: 'pcs', formula: 'Σ orders_qty of the last 14 full days / 14', scope: ['stocks'] },
  { name: 'days_of_stock', title: 'На сколько дней хватит', unit: 'count', formula: 'available / avg_daily_orders_14d; null without demand', scope: ['stocks'] },
];

/** Metrics of GET /products and /products/{id} (products.ts); the dictionary names that scope. */
export const PRODUCT_METRICS = [
  'orders_qty', 'orders_sum', 'orders_unpriced_qty', 'orders_unpriced_share', 'cancels_qty', 'buyouts_qty', 'buyouts_sum', 'buyouts_unpriced_qty', 'buyouts_unpriced_share',
  'returns_qty', 'returns_sum', 'returns_unpriced_qty', 'buyout_rate', 'views', 'add_to_cart', 'ad_spend', 'drr', 'commission', 'logistics', 'payout', 'cogs',
  'margin', 'margin_pct',
] as const satisfies readonly DayMetric[];
const PRODUCT_SET = new Set<DayMetric>(PRODUCT_METRICS);

const SUMMARY_SET = new Set<DayMetric>([
  'orders_qty', 'orders_sum', 'orders_unpriced_qty', 'orders_unpriced_share', 'cancels_qty', 'buyouts_qty', 'buyouts_sum', 'buyouts_unpriced_qty', 'buyouts_unpriced_share',
  'returns_qty', 'returns_sum', 'returns_unpriced_qty', 'ad_spend', 'ad_orders', 'drr', 'drr_buyouts', 'payout', 'cogs', 'margin', 'margin_pct', 'buyout_rate', 'avg_check',
]);

export const MetricOut = z
  .object({
    name: z.string(),
    title: z.string().meta({ description: 'Russian label' }),
    unit: z.enum(['RUB', 'pcs', 'ratio', 'count']),
    formula: z.string(),
    scope: z.array(z.string()).meta({ description: 'Endpoints that return it: summary, daily, products, ads, stocks' }),
  })
  .meta({ id: 'Metric' });

export const MetricsData = z.array(MetricOut);
export type MetricsData = z.infer<typeof MetricsData>;

export function listMetrics(): MetricsData {
  const day = DAY_METRICS.map((name) => ({
    name,
    ...DAY[name],
    // «products» only where /products returns the metric.
    scope: [...(SUMMARY_SET.has(name) ? ['summary'] : []), 'daily', ...(PRODUCT_SET.has(name) ? ['products'] : [])],
  }));
  return [...day, ...OTHER];
}
