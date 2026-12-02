// Metric dictionary (GET /api/v1/metrics, MCP) and the SQL of the per-day metrics over the
// mart tables. SQL here is constant text; callers pick metrics only by validated name.
import { z } from 'zod';

export const DAY_METRICS = [
  'orders_qty', 'orders_sum', 'cancels_qty', 'buyouts_qty', 'buyouts_sum', 'returns_qty', 'returns_sum',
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

/** How a day metric aggregates over mart rows (alias m). */
type Agg =
  | { kind: 'sum'; col: string }
  | { kind: 'complete'; col: string } // null unless every row has a value (cost price coverage)
  | { kind: 'ratio'; num: DayMetric; den: DayMetric };

const AGG: Record<DayMetric, Agg> = {
  orders_qty: { kind: 'sum', col: 'orders_qty' },
  orders_sum: { kind: 'sum', col: 'orders_sum' },
  cancels_qty: { kind: 'sum', col: 'cancels_qty' },
  buyouts_qty: { kind: 'sum', col: 'buyouts_qty' },
  buyouts_sum: { kind: 'sum', col: 'buyouts_sum' },
  returns_qty: { kind: 'sum', col: 'returns_qty' },
  returns_sum: { kind: 'sum', col: 'returns_sum' },
  views: { kind: 'sum', col: 'views' },
  add_to_cart: { kind: 'sum', col: 'add_to_cart' },
  ad_spend: { kind: 'sum', col: 'ad_spend' },
  ad_orders: { kind: 'sum', col: 'ad_orders' },
  ad_orders_sum: { kind: 'sum', col: 'ad_orders_sum' },
  commission: { kind: 'sum', col: 'commission' },
  logistics: { kind: 'sum', col: 'logistics' },
  storage: { kind: 'sum', col: 'storage' },
  penalties: { kind: 'sum', col: 'penalties' },
  acquiring: { kind: 'sum', col: 'acquiring' },
  other_fees: { kind: 'sum', col: 'other_fees' },
  payout: { kind: 'sum', col: 'payout' },
  cogs: { kind: 'complete', col: 'cogs' },
  margin: { kind: 'complete', col: 'margin' },
  drr: { kind: 'ratio', num: 'ad_spend', den: 'orders_sum' },
  drr_buyouts: { kind: 'ratio', num: 'ad_spend', den: 'buyouts_sum' },
  margin_pct: { kind: 'ratio', num: 'margin', den: 'buyouts_sum' },
  buyout_rate: { kind: 'ratio', num: 'buyouts_qty', den: 'orders_qty' },
  avg_check: { kind: 'ratio', num: 'orders_sum', den: 'orders_qty' },
};

/**
 * SQL aggregate of a day metric over the rows of alias `a` in a GROUP BY. `present` is a
 * column that is non-null for every real row (left joins over a calendar leave it null).
 */
export function metricAggSql(m: DayMetric, a = 'm', present = 'day'): string {
  const g = AGG[m];
  switch (g.kind) {
    case 'sum':
      return `sum(${a}.${g.col})`;
    case 'complete':
      return `(case when count(${a}.${present}) > 0 and count(${a}.${present}) = count(${a}.${g.col}) then sum(${a}.${g.col}) end)`;
    case 'ratio': {
      const scale = g.num === 'orders_sum' && g.den === 'orders_qty' ? 2 : 4;
      // ::numeric first: sum() of integer columns is bigint, and bigint / bigint truncates
      // (buyout_rate 1/2 would be 0, 7/14 = 0).
      return `round((${metricAggSql(g.num, a, present)})::numeric / nullif(${metricAggSql(g.den, a, present)}, 0), ${scale})`;
    }
  }
}

export function isRatio(m: DayMetric): boolean {
  return AGG[m].kind === 'ratio';
}

const DAY: Record<DayMetric, Omit<MetricDef, 'name' | 'scope'>> = {
  orders_qty: { title: 'Заказы, шт', unit: 'pcs', formula: 'Σ quantity of core.order_line by ordered_at (Moscow day), cancelled included' },
  orders_sum: { title: 'Заказы, ₽', unit: 'RUB', formula: 'Σ price_buyer of core.order_line by ordered_at' },
  cancels_qty: { title: 'Отмены, шт', unit: 'pcs', formula: 'Σ quantity of order lines with status cancelled' },
  buyouts_qty: { title: 'Выкупы, шт', unit: 'pcs', formula: 'Σ quantity of core.sale_event sale by event_at' },
  buyouts_sum: { title: 'Выкупы, ₽', unit: 'RUB', formula: 'Σ amount_buyer of core.sale_event sale' },
  returns_qty: { title: 'Возвраты, шт', unit: 'pcs', formula: 'Σ quantity of core.sale_event return' },
  returns_sum: { title: 'Возвраты, ₽', unit: 'RUB', formula: '−Σ amount_buyer of core.sale_event return (positive)' },
  views: { title: 'Просмотры карточки', unit: 'count', formula: 'Σ views of core.funnel_daily; null if the marketplace gave no funnel' },
  add_to_cart: { title: 'Добавления в корзину', unit: 'count', formula: 'Σ add_to_cart of core.funnel_daily' },
  ad_spend: { title: 'Расход на рекламу, ₽', unit: 'RUB', formula: 'Σ spend of core.ad_stat_daily, conversion_type direct (source of truth for ads)' },
  ad_orders: { title: 'Заказы с рекламы, шт', unit: 'pcs', formula: 'Σ orders of core.ad_stat_daily, direct' },
  ad_orders_sum: { title: 'Заказы с рекламы, ₽', unit: 'RUB', formula: 'Σ orders_amount of core.ad_stat_daily, direct' },
  commission: { title: 'Комиссия, ₽', unit: 'RUB', formula: '−Σ core.finance_line category commission (positive = cost)' },
  logistics: { title: 'Логистика, ₽', unit: 'RUB', formula: '−Σ finance_line logistics + reverse_logistics' },
  storage: { title: 'Хранение, ₽', unit: 'RUB', formula: '−Σ finance_line storage' },
  penalties: { title: 'Штрафы, ₽', unit: 'RUB', formula: '−Σ finance_line penalty' },
  acquiring: { title: 'Эквайринг, ₽', unit: 'RUB', formula: '−Σ finance_line acquiring' },
  other_fees: { title: 'Прочие удержания, ₽', unit: 'RUB', formula: '−Σ finance_line acceptance, deduction, compensation, other' },
  payout: { title: 'К перечислению, ₽', unit: 'RUB', formula: 'Σ finance_line without category advertising (by financial reports, closes later than sales)' },
  cogs: { title: 'Себестоимость, ₽', unit: 'RUB', formula: '(buyouts_qty − returns_qty) × app.item_cost.unit_cost on the day; null if any day/cabinet of the range has no cost price' },
  margin: { title: 'Маржа, ₽', unit: 'RUB', formula: 'payout − ad_spend − cogs; null while cogs is null («маржа до себестоимости» = payout − ad_spend)' },
  drr: { title: 'ДРР от заказов', unit: 'ratio', formula: 'ad_spend / orders_sum (0.12 = 12%)' },
  drr_buyouts: { title: 'ДРР от выкупов', unit: 'ratio', formula: 'ad_spend / buyouts_sum' },
  margin_pct: { title: 'Маржа, доля', unit: 'ratio', formula: 'margin / buyouts_sum' },
  buyout_rate: { title: 'Процент выкупа, доля', unit: 'ratio', formula: 'buyouts_qty / orders_qty over the same period (operational, not cohort)' },
  avg_check: { title: 'Средний чек, ₽', unit: 'RUB', formula: 'orders_sum / orders_qty' },
};

const OTHER: MetricDef[] = [
  { name: 'ctr', title: 'CTR', unit: 'ratio', formula: 'clicks / views of the campaign', scope: ['ads'] },
  { name: 'cpc', title: 'Цена клика, ₽', unit: 'RUB', formula: 'spend / clicks', scope: ['ads'] },
  { name: 'campaign_drr', title: 'ДРР кампании', unit: 'ratio', formula: 'spend / orders_amount of the campaign', scope: ['ads'] },
  { name: 'ad_spend_unallocated', title: 'Реклама без товара, ₽', unit: 'RUB', formula: 'Σ spend of ad rows without a product (mart.account_day)', scope: ['ads'] },
  { name: 'avg_daily_orders_14d', title: 'Заказы в день за 14 дней', unit: 'pcs', formula: 'Σ orders_qty of the last 14 full days / 14', scope: ['stocks'] },
  { name: 'days_of_stock', title: 'На сколько дней хватит', unit: 'count', formula: 'available / avg_daily_orders_14d; null without demand', scope: ['stocks'] },
];

const SUMMARY_SET = new Set<DayMetric>([
  'orders_qty', 'orders_sum', 'cancels_qty', 'buyouts_qty', 'buyouts_sum', 'returns_qty', 'returns_sum',
  'ad_spend', 'ad_orders', 'drr', 'drr_buyouts', 'payout', 'cogs', 'margin', 'margin_pct', 'buyout_rate', 'avg_check',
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
    scope: SUMMARY_SET.has(name) ? ['summary', 'daily', 'products'] : ['daily', 'products'],
  }));
  return [...day, ...OTHER];
}
