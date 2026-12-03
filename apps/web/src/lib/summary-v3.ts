// Numbers of the summary: totals per period and
// marketplace, change to the previous period, the day tooltip of the charts. Pure functions on
// the daily rows of getDaily (lib/data.ts loadSummaryDays), so the page and the tests agree.
import type { AccrualsLoaded } from '@mpdash/queries';
import { MARKETPLACES, ONLY_MARKETPLACE, perMarketplace } from '@mpdash/queries/marketplaces';
import { hidesBase, knownAmount } from '@mpdash/queries/unpriced';

import { accrualsNote } from './data-start.ts';
import { DASH, MINUS, ruNumber } from './format.ts';
import { PARTIAL, unpricedNote } from './unpriced-note.ts';

export { PARTIAL };

export type Market = 'wb' | 'ozon';
/** The marketplaces of this installation; with one there is nothing to switch, split or compare. */
export const MARKETS: readonly Market[] = MARKETPLACES;
export const LABELS: Record<Market, string> = { wb: 'WB', ozon: 'Ozon' };

/**
 * Periods of the summary; 30 by default. Full Moscow days ending
 * yesterday, the window of every other screen (today's partial day is not in the totals).
 */
export const PERIODS: readonly (readonly [number, string])[] = [
  [7, 'Неделя'],
  [30, '30 дней'],
  [90, '90 дней'],
];
export const DEFAULT_DAYS = 30;
/** Layouts of the summary cards behind the icon menu. */
export const LAYOUTS: readonly (readonly [number, string])[] = [
  [1, 'Плитки'],
  [2, 'Сетка'],
  ...(ONLY_MARKETPLACE ? [] : ([[3, 'WB vs Ozon']] as const)),
];
/** Days loaded: the longest period plus the day before it («Прирост к вчера» of its first day). */
export const LOADED_DAYS = 91;

export type MetricKey = 'orders' | 'orders_rub' | 'buyouts_rub' | 'ads_rub' | 'drr';
export type Unit = 'шт.' | '₽' | '%';
export const METRICS: readonly (readonly [MetricKey, string, Unit])[] = [
  ['orders', 'Заказы', 'шт.'],
  ['orders_rub', 'Выручка в заказах', '₽'],
  ['buyouts_rub', 'Выкупы', '₽'],
  ['ads_rub', 'Реклама', '₽'],
  ['drr', 'ДРР', '%'],
];

/**
 * Orders of WB and Ozon have one base, the limit price («предельная цена»: the seller's price
 * before SPP and marketplace discounts), and ДРР is counted from it.
 * The price the buyer paid belongs only to buyouts («Выкупы»).
 */
export const LIMIT_PRICE = 'по предельной цене';
/** СПП is a discount of WB only. */
const DISCOUNTS = `${perMarketplace({ wb: 'СПП и ' })}скидок`;
/** «?» next to a metric: how it is calculated. */
export function hint(k: MetricKey): string {
  switch (k) {
    case 'orders':
      return `Сколько товаров заказали за период, по дате заказа (МСК). Отменённые заказы тоже считаются. ${perMarketplace({ wb: 'WB – отчёт о заказах', ozon: 'Ozon – отправления FBO и FBS' }, ', ')}.`;
    case 'orders_rub':
      return `Сумма заказов по предельной цене – цене, которую ставит продавец, до ${DISCOUNTS} маркетплейса и до комиссии. По дате заказа (МСК), отменённые входят. ${perMarketplace({ wb: 'WB – цена продавца из ленты заказов, иначе цена со скидкой продавца из отчёта о заказах', ozon: 'Ozon – цена товара в отправлении × количество' }, '; ')}. Другой базы у заказов нет. Пока заказов без цены меньше 2%, сумма и доли считаются по заказам с ценой; от 2% – «неполные данные».`;
    case 'buyouts_rub':
      return `Выкупы – товары, которые покупатель выкупил, по дате выкупа (продажи без возвратов). ${perMarketplace({ wb: 'Сумма по цене покупателя – сколько он заплатил после СПП и скидок: WB – цена покупателя из отчёта о продажах.', ozon: 'Ozon – сумма продажи из начислений, приходит с задержкой; цены покупателя в начислениях нет.' }, ' ')}`;
    case 'ads_rub':
      return `Расход на рекламу за период по статистике ${ONLY_MARKETPLACE ? 'рекламного кабинета' : 'рекламных кабинетов'}: ${perMarketplace({ wb: 'WB Продвижение', ozon: 'Ozon Performance' }, ' и ')}.`;
    case 'drr':
      return 'Доля рекламных расходов: расход на рекламу / сумма заказов по предельной цене за те же дни × 100; за неделю, 30 и 90 дней – сумма расходов / сумма заказов. Чем меньше, тем дешевле обходится заказ. Пока заказов без цены меньше 2%, ДРР считается по заказам с ценой; от 2% не показывается.';
  }
}

export interface DayRow {
  orders: number | null;
  /** Orders at the seller price (предельная цена); null – no order of the day has one. */
  orders_rub: number | null;
  /** Ordered units without a seller price: orders_rub is partial when above 0. */
  orders_unpriced?: number | null;
  /** Buyout units: the base of the share of unpriced ones. */
  buyouts?: number | null;
  /** Buyouts («Выкупы»), at the buyer price where the source has it (WB finishedPrice); null – no buyout of the day has one. */
  buyouts_rub: number | null;
  /** Sold units without a buyer price: buyouts_rub is partial when above 0. */
  buyouts_unpriced?: number | null;
  /** The sale accruals of Ozon are not loaded for the day: its buyouts are unknown, not 0. */
  buyouts_unknown?: boolean;
  ads_rub: number | null;
  /** No ad report of Ozon covers the day: its spend is unknown, not 0. */
  ads_unknown?: boolean;
}
export type SumKey = Exclude<MetricKey, 'drr'>;
/** Additive fields of a day row. */
type Count = 'orders' | 'buyouts' | 'orders_unpriced' | 'buyouts_unpriced';

export interface SummaryData {
  days: string[];
  wb: DayRow[];
  ozon: DayRow[];
  /**
   * First day with orders per marketplace (HistoryFrom.orders of @mpdash/queries, the whole mart,
   * not only the loaded days); absent or null – nothing is known before the loaded days.
   */
  history?: Partial<Record<Market, string | null>>;
  /** Days with loaded accruals of Ozon, for the note next to unknown buyouts. */
  accruals?: AccrualsLoaded | null;
  missingOzonReport?: boolean;
  missingCombinedReport?: boolean;
}

export interface View {
  data: SummaryData;
  /** 7, 30 or 90 last days; another number for the days of a saved link (lib/summary-link.ts). */
  period: number;
  /** '' – both marketplaces. */
  market: Market | '';
  /** The last day is today and is not over: nothing is compared with it. */
  partial?: boolean;
  /** false – a saved link without the comparison. */
  compare?: boolean;
}

/** Text of a missing value; a sum without any known price is a dash, its note stands next to it. */
export function emptyText(v: View, k: MetricKey, market: Market | '' = v.market): string {
  if (k === 'drr' && (partialBase(v, market) || hasUnknown(rowsOf(v, market), k))) return PARTIAL;
  if (partialSum(v, k, market)) return DASH;
  return 'уточняется';
}

export function missingAdReport(noReport: boolean, historyFrom: string | null): boolean {
  return noReport && historyFrom === null;
}

/** ru-RU number, one minus sign and no «-0». */
export const fmt = (n: number, d = 0): string => ruNumber(n, d);

/** v3 amount: «56,60 млн ₽», «1 234 шт.», «2,97 %»; null – «уточняется» (or the given text). */
export function amount(n: number | null, u: Unit, empty = 'уточняется'): string {
  if (n === null) return empty;
  return `${u === '₽' && n >= 1e6 ? `${ruNumber(n / 1e6, 2, 2)} млн` : fmt(n, u === '%' ? 2 : 0)} ${u}`;
}

/** 'YYYY-MM-DD' -> 'DD.MM'. */
export const date = (s: string): string => `${s.slice(8)}.${s.slice(5, 7)}`;

export const visibleMarket = (v: View, m: Market): boolean => !v.market || v.market === m;

/** Rows of the period (or of the period before it). */
export function rows(v: View, m: Market, previous = false): DayRow[] {
  const end = v.data.days.length - (previous ? v.period : 0);
  return v.data[m].slice(Math.max(0, end - v.period), Math.max(0, end));
}

function sumOf(list: readonly DayRow[], k: SumKey | Count): number | null {
  let s: number | null = null;
  for (const r of list) {
    const x = r[k] ?? null;
    if (x !== null) s = (s ?? 0) + x;
  }
  return s;
}

/** Unpriced units and all units of a base over the rows. */
function base(list: readonly DayRow[], kind: 'orders' | 'buyouts'): { unpriced: number; units: number | null } {
  return { unpriced: sumOf(list, `${kind}_unpriced`) ?? 0, units: sumOf(list, kind) };
}

/** The units a sum is counted over; null – the metric has no unpriced units. */
const unitsOf = (k: SumKey): 'orders' | 'buyouts' | null => (k === 'orders_rub' ? 'orders' : k === 'buyouts_rub' ? 'buyouts' : null);

/** The buyouts or the ad spend of some day are unknown: a part of them is not the sum, and no ДРР stands on it. */
const hasUnknown = (list: readonly DayRow[], k: MetricKey): boolean =>
  list.some((r) => (k === 'buyouts_rub' ? r.buyouts_unknown === true : (k === 'ads_rub' || k === 'drr') && r.ads_unknown === true));

/** Sum of a metric over day rows: null as a whole while none of their units has a price, or a day is unknown. */
function amountOf(list: readonly DayRow[], k: SumKey): number | null {
  if (hasUnknown(list, k)) return null;
  const kind = unitsOf(k);
  const sum = sumOf(list, k);
  if (!kind) return sum;
  const b = base(list, kind);
  return knownAmount(sum, b.unpriced, b.units);
}

const rowsOf = (v: View, market: Market | '', previous = false): DayRow[] =>
  (market ? [market] : MARKETS).flatMap((m) => rows(v, m, previous));

/**
 * 2% of the orders of the window or more have no seller price: the sum is marked
 * «неполные данные», no ДРР, share or change over it.
 */
export function partialBase(v: View, market: Market | '' = v.market, previous = false): boolean {
  const b = base(rowsOf(v, market, previous), 'orders');
  return hidesBase(b.unpriced, b.units);
}

/** The base of a money sum is hidden: unpriced orders, buyouts without a buyer price, or an unknown day. */
function partialSum(v: View, k: MetricKey, market: Market | '', previous = false): boolean {
  if (k === 'orders_rub') return partialBase(v, market, previous);
  const list = rowsOf(v, market, previous);
  if (hasUnknown(list, k)) return true;
  if (k !== 'buyouts_rub') return false;
  const b = base(list, 'buyouts');
  return hidesBase(b.unpriced, b.units);
}

/** «без цены N заказов (X%)» or «неполные данные» next to a sum or ДРР; '' for a full base. */
export function partialNote(v: View, k: MetricKey, market: Market | '' = v.market): string {
  const list = rowsOf(v, market);
  if (hasUnknown(list, k)) return PARTIAL;
  if (k !== 'orders_rub' && k !== 'buyouts_rub' && k !== 'drr') return '';
  const kind = k === 'buyouts_rub' ? 'buyouts' : 'orders';
  const b = base(list, kind);
  return unpricedNote(b.unpriced, b.units, kind);
}

/**
 * Total of a metric for the selected (or given) marketplace; null when no day of the period
 * has a value. ДРР = ad spend / orders at the limit price × 100 over the same days.
 */
export function total(v: View, key: MetricKey, market: Market | '' = v.market, previous = false): number | null {
  const sum = (k: SumKey): number | null => amountOf(rowsOf(v, market, previous), k);
  if (key === 'drr') {
    if (partialBase(v, market, previous)) return null;
    const rev = sum('orders_rub');
    const ads = sum('ads_rub');
    return rev && ads !== null ? (100 * ads) / rev : null;
  }
  return sum(key);
}

/**
 * The window of a comparison: the loaded days end yesterday, so all of them are complete.
 * null – no comparison: a saved link without it or with today's unfinished day, 30 and 90 days, too few days, or the
 * previous window starts before the history (no «+500 %» against an empty start).
 */
function comparable(v: View): View | null {
  if (v.compare === false || v.partial || v.period >= 30 || v.data.days.length < v.period * 2) return null;
  const from = v.data.days.at(-2 * v.period);
  const first = historyFrom(v);
  if (!from || (first !== null && from < first)) return null;
  return v;
}

/** Names the compared windows. */
export function comparisonCaption(v: View): string {
  const done = comparable(v);
  if (!done) return '';
  const { days } = done.data;
  const range = (from: number, to: number): string => `${date(days.at(from) ?? '')}–${date(days.at(to) ?? '')}`;
  return `изменение: ${range(-v.period, -1)} к ${range(-2 * v.period, -v.period - 1)}`;
}

/**
 * The first day with orders of the visible marketplaces, from the server (the latest start of
 * them, as the ads history); null – unknown or no orders at all. A marketplace without orders
 * does not move it (never guessed from the loaded days).
 */
export function historyFrom(v: View): string | null {
  let first: string | null = null;
  for (const m of MARKETS) {
    if (!visibleMarket(v, m)) continue;
    const d = v.data.history?.[m] ?? null;
    if (d !== null && (first === null || d > first)) first = d;
  }
  return first;
}

/** «история с 20.08»: the period starts before the first day with data. */
export function historyNote(v: View): string {
  const from = v.data.days.at(-v.period) ?? v.data.days[0];
  const first = historyFrom(v);
  if (!from || first === null || first <= from) return '';
  return `история с ${date(first)}: раньше данных нет, суммы за период неполные`;
}

/** Why the buyouts of the period are not shown; '' while they are known. */
export const buyoutsNote = (v: View): string => (hasUnknown(rowsOf(v, v.market), 'buyouts_rub') ? accrualsNote(v.data.accruals ?? null) : '');

/** « · +3,2%»: complete days against the previous period of the same length (comparable). */
export function change(v: View, key: MetricKey, market: Market | '' = v.market): string {
  const done = comparable(v);
  if (!done) return '';
  const a = total(done, key, market);
  const b = total(done, key, market, true);
  if (a === null || b === null) return '';
  // A partial sum compared with another sum says nothing.
  if (partialSum(done, key, market) || partialSum(done, key, market, true)) return '';
  if (!b && key !== 'drr') return ' · база сравнения равна нулю';
  const d = key === 'drr' ? a - b : (a / b - 1) * 100;
  // One format of a change on every screen: «+3,8 %», «−0,6 %», «+0,5 п. п.».
  const r = Math.round(Math.abs(d) * 10) / 10;
  const sign = r === 0 ? '' : d > 0 ? '+' : MINUS;
  return ` · ${sign}${fmt(r, 1)}${key === 'drr' ? ' п. п.' : ' %'}`;
}

export function dayChange(value: number | null, previous: number | null): string {
  if (value === null || previous === null) return '—';
  if (previous === 0) return value === 0 ? '→ 0%' : 'База равна нулю';
  const delta = (100 * (value - previous)) / previous;
  const r = Math.round(Math.abs(delta) * 10) / 10;
  return `${r === 0 ? '→ ' : delta > 0 ? '↑ ' : '↓ '}${fmt(r, 1)} %`;
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function tipRow(label: string, value: string, cls = ''): string {
  return `<div class="tip-row"><i class="${cls}"></i><span>${esc(label)}</span><b>${esc(value)}</b></div>`;
}

/** Sum of a day over the visible marketplaces; null when no marketplace has a value. */
export function daySum(v: View, index: number, field: SumKey): number | null {
  const list = dayRows(v, index);
  if (field === 'ads_rub' && list.some((r) => r.ads_rub === null)) return null;
  return amountOf(list, field);
}

/** The visible rows of one day. */
const dayRows = (v: View, index: number): DayRow[] =>
  MARKETS.flatMap((m) => (visibleMarket(v, m) ? (v.data[m][index] ?? []) : []));

/** 2% of the day's orders or more have no seller price. */
const dayPartial = (v: View, index: number): boolean => {
  const b = base(dayRows(v, index), 'orders');
  return hidesBase(b.unpriced, b.units);
};

/** ДРР of a day, % – null without a full base. index – into data.days. */
export function dayDrr(v: View, index: number): number | null {
  if (dayPartial(v, index)) return null;
  const revenue = daySum(v, index, 'orders_rub');
  const ads = daySum(v, index, 'ads_rub');
  return revenue && ads !== null ? (100 * ads) / revenue : null;
}

/** Points of the ДРР line for the days of the period. */
export function drrSeries(v: View): (number | null)[] {
  const offset = v.data.days.length - v.period;
  return Array.from({ length: Math.min(v.period, v.data.days.length) }, (_, j) => dayDrr(v, Math.max(0, offset) + j));
}

/**
 * Revenue of each marketplace for the share chart, in MARKETS order; null when 2% or more of the
 * orders of either one have no price.
 */
export function shares(v: View): number[] | null {
  const out: number[] = [];
  for (const m of MARKETS) {
    if (partialBase(v, m)) return null;
    out.push(total(v, 'orders_rub', m) ?? 0);
  }
  return out;
}

/** The title and the «?» of the share chart. */
export const SHARE_TITLE = 'Доля WB и Ozon в заказах';
export const SHARE_HINT = 'Какая часть суммы заказов по предельной цене пришлась на WB и на Ozon за период';

/** Titles and «?» of the summary charts; the captions under them moved here. The last one needs two marketplaces. */
export const CHARTS: readonly { title: string; hint: string }[] = [
  { title: 'Выручка в заказах, ₽', hint: `Сумма заказов по дням, ₽, по предельной цене – цене продавца до ${DISCOUNTS} маркетплейса. Полные дни по МСК, до вчерашнего.` },
  { title: 'Заказы по дням, шт', hint: 'Количество заказанных товаров по дням (МСК), шт.; отменённые входят.' },
  { title: 'Расход на рекламу и ДРР', hint: 'Столбцы – расход на рекламу, ₽. Линия – ДРР, %: расход / сумма заказов по предельной цене за тот же день.' },
  ...(ONLY_MARKETPLACE ? [] : [{ title: SHARE_TITLE, hint: SHARE_HINT }]),
];

/** «?» of the page title: the days of the period and the compared windows. */
export function periodHint(v: View): string {
  const last = v.data.days.at(-1);
  if (!last) return 'Данных по дням пока нет.';
  const first = v.data.days.at(-v.period) ?? v.data.days[0] ?? last;
  const compared = comparisonCaption(v);
  const range = `${date(first)} – ${date(last)}.${last.slice(0, 4)}`;
  if (v.partial) return `Дни по МСК: ${range}, сегодняшний день ещё не закончился – цифры на сейчас, без сравнения с прошлым периодом.`;
  const usual = 'Изменение к прошлому периоду показано только для недели.';
  return [
    `Полные дни по МСК: ${range}, сегодняшний день не входит – как на других экранах.`,
    compared ? `Изменение в карточках: ${compared.replace('изменение: ', '')}.` : v.compare === false ? 'Без сравнения с прошлым периодом.' : usual,
  ].join(' ');
}

/**
 * Tooltip of a day (click or hover on a chart point): per marketplace (one alone is the total), «Всего», «Прирост к
 * вчера»; on the ads chart the day's ДРР. index – into data.days. HTML with classes only.
 */
export function dailyTip(v: View, chart: 0 | 1 | 2, index: number): string {
  const active = MARKETS.filter((m) => visibleMarket(v, m));
  const key: SumKey = chart === 0 ? 'orders_rub' : chart === 1 ? 'orders' : 'ads_rub';
  const unit = chart === 1 ? ' шт.' : ' ₽';
  const value = daySum(v, index, key);
  let html = `<div class="tip-title">${esc(date(v.data.days[index] ?? ''))}</div>`;
  for (const m of ONLY_MARKETPLACE && chart !== 2 ? [] : active) {
    const x = v.data[m][index]?.[key] ?? null;
    html += tipRow(ONLY_MARKETPLACE ? 'Расход' : LABELS[m], x === null ? '—' : fmt(x) + unit, m === 'wb' ? 'wb' : 'oz');
  }
  if (chart === 2) {
    const drr = dayDrr(v, index);
    html += tipRow('ДРР', drr === null ? '—' : `${fmt(drr, 2)}%`, 'oz');
  } else {
    html += tipRow('Всего', value === null ? '—' : fmt(value) + unit);
    // Growth of a partial seller sum or of an unfinished day against another day says nothing.
    const partial =
      (v.partial === true && index === v.data.days.length - 1) || (chart === 0 && (dayPartial(v, index) || (index > 0 && dayPartial(v, index - 1))));
    html += tipRow('Прирост к вчера', partial ? '—' : dayChange(value, index ? daySum(v, index - 1, key) : null));
  }
  if (chart !== 1) {
    const b = base(dayRows(v, index), 'orders');
    const note = unpricedNote(b.unpriced, b.units);
    if (note) html += `<div class="tip-note">${esc(note)}</div>`;
  }
  return html;
}

/**
 * Axis labels of v3: «1,5 млн», «900 тыс.». As many digits as the tick needs (ruNumber drops
 * the zeros): «1,45 тыс.» next to «1,5 тыс.», so close ticks never read the same.
 */
export function axisLabel(n: number): string {
  return n >= 1e6 ? `${fmt(n / 1e6, 8)} млн` : n >= 1e3 ? `${fmt(n / 1e3, 5)} тыс.` : fmt(n, 4);
}

/** The value axis of the v3 plots (ECharts options). */
export function valueAxis(color: { line: string; muted: string }): Record<string, unknown> {
  return {
    type: 'value',
    splitNumber: 3,
    splitLine: { lineStyle: { color: color.line } },
    axisLabel: { color: color.muted, formatter: axisLabel },
  };
}

/**
 * The axis of «Выручка в заказах»: it need not start at 0, so close days still differ. ECharts
 * starts it at a round number under the lowest day (`scale`).
 */
export function revenueAxis(color: { line: string; muted: string }): Record<string, unknown> {
  return { ...valueAxis(color), scale: true, axisLabel: { color: color.muted, formatter: axisLabel, hideOverlap: true } };
}
