// The ads dashboard of «Реклама» and of a campaign: the KPI
// tiles and the daily ECharts plots from the numbers of /ads/overview (the same as REST and
// MCP). Pure functions, so the page and the tests agree; nothing here invents a value.
import type { AdsOverviewData, CampaignData } from '@mpdash/queries';

import { hasMarketplace, ONLY_MARKETPLACE, perMarketplace } from '@mpdash/queries/marketplaces';

import { DASH, int, pct, rub, rub2, signedPct, signedPp } from './format.ts';
import { PARTIAL, unpricedNote } from './unpriced-note.ts';

export type Market = 'wb' | 'ozon';
type Block = AdsOverviewData['total'];
export type AdValues = Block['metrics'];
type Key = keyof NonNullable<Block['change']>;
type ChangeValue = { abs: number | null; pct: number | null };

const NAMES: Record<Market, string> = { wb: 'WB', ozon: 'Ozon' };

export const STATUS_RU: Record<string, string> = { active: 'Идёт', paused: 'Пауза', finished: 'Завершена', other: 'Другое' };

/**
 * Campaign types as the cabinets send them: WB – the number of the
 * advert type (8 automatic, 9 auction; 4–7 the old placements), Ozon Performance – advObjectType
 * (docs/apis/ozon-performance.md). An unknown code stays visible as «тип N», never dropped.
 */
const TYPE_RU: Record<Market, Record<string, string>> = {
  wb: { '4': 'В каталоге', '5': 'В карточке товара', '6': 'В поиске', '7': 'В рекомендациях', '8': 'Автоматическая', '9': 'Аукцион' },
  ozon: { SKU: 'Оплата за клик', SEARCH_PROMO: 'Оплата за заказ', BANNER: 'Баннер', VIDEO_BANNER: 'Видеобаннер', REF_VK: 'Трафик из VK' },
};

export function campaignType(marketplace: Market, type: string | null | undefined): string {
  if (!type) return 'тип не указан';
  return TYPE_RU[marketplace][type] ?? `тип ${type}`;
}

export function campaignStatus(status: string | null | undefined): string {
  if (!status) return 'статус не указан';
  return STATUS_RU[status] ?? STATUS_RU.other ?? status;
}

/** A campaign without a name is still something to tap: «Кампания №id». */
export function campaignTitle(name: string | null | undefined, campaignId: string): string {
  const n = name?.trim();
  return n ? n : `Кампания №${campaignId}`;
}

/**
 * The link to a campaign keeps its cabinet: the same id in two cabinets of one
 * marketplace opens the right one. `query` – the period query of the screen («?…» or '').
 */
export function campaignHref(c: { marketplace: Market; campaign_id: string; account_id: number }, query: string): string {
  const q = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  q.set('account_id', String(c.account_id));
  return `/ads/${c.marketplace}/${encodeURIComponent(c.campaign_id)}?${q.toString()}`;
}

/** «1,7 млн ₽» from a million, so a sum fits a phone tile. */
export function money(v: number | null | undefined): string {
  if (v === null || v === undefined) return DASH;
  return Math.abs(v) >= 1e6 ? `${(v / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} млн ₽` : rub(v);
}

export function count(v: number | null | undefined): string {
  if (v === null || v === undefined) return DASH;
  return Math.abs(v) >= 1e6 ? `${(v / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} млн` : int(v);
}

/** CTR and CR are small: two digits after the comma. */
export function share(v: number | null | undefined): string {
  return v === null || v === undefined ? DASH : `${(v * 100).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`;
}

interface Spec {
  key: Key;
  label: string;
  fmt: (v: number | null) => string;
  /** A ratio changes in percentage points. */
  points?: boolean;
  /** null – neither direction is good by itself (spend, impressions of a paid channel). */
  better: 'up' | 'down' | null;
  hint: string;
}

/** Ozon Performance reports no carts: without WB there is nothing to show. */
export const HAS_CARTS = hasMarketplace('wb');
const CART_KEYS: readonly Key[] = ['add_to_cart', 'cart_rate', 'cost_per_cart'];

const RULE = 'Пока заказов без цены меньше 2%, считается по заказам с ценой; от 2% не показывается.';

const ALL_SPECS: readonly Spec[] = [
  { key: 'spend', label: 'Расход', fmt: money, better: null, hint: `Расход на рекламу за период: статистика кампаний ${perMarketplace({ wb: 'WB', ozon: 'Ozon Performance' }, ' и ')}${perMarketplace({ ozon: ' плюс продвижение Ozon, которое видно только в начислениях' })}. То же число, что «Реклама» в сводке.` },
  { key: 'drr', label: 'ДРР', fmt: pct, points: true, better: 'down', hint: `Расход на рекламу / сумма всех заказов по предельной цене за те же дни. ${RULE}` },
  { key: 'views', label: 'Показы', fmt: count, better: null, hint: 'Показы объявлений по статистике кампаний.' },
  { key: 'clicks', label: 'Клики', fmt: count, better: 'up', hint: 'Клики по объявлениям по статистике кампаний.' },
  { key: 'ctr', label: 'CTR', fmt: share, points: true, better: 'up', hint: 'Кликабельность: клики по объявлениям / их показы.' },
  { key: 'cpc', label: 'CPC', fmt: rub2, better: 'down', hint: 'Цена клика: расход по статистике кампаний / клики.' },
  { key: 'cpm', label: 'CPM', fmt: rub2, better: 'down', hint: 'Цена тысячи показов: расход по статистике кампаний / показы × 1000.' },
  { key: 'orders', label: 'Заказы с рекламы', fmt: count, better: 'up', hint: 'Заказанные товары по рекламному отчёту маркетплейса, шт.' },
  { key: 'cr', label: 'CR', fmt: share, points: true, better: 'up', hint: 'Заказы с рекламы / клики.' },
  { key: 'add_to_cart', label: 'Корзины', fmt: count, better: 'up', hint: `Добавления в корзину по рекламному отчёту.${ONLY_MARKETPLACE ? '' : ' Есть только у WB: Ozon Performance их не отдаёт.'}` },
  { key: 'cart_rate', label: 'CR в корзину', fmt: share, points: true, better: 'up', hint: 'Корзины / клики тех кампаний, где корзины есть (WB).' },
  { key: 'cost_per_cart', label: 'Цена корзины', fmt: rub2, better: 'down', hint: 'Расход тех кампаний, где корзины есть (WB), / корзины.' },
  { key: 'cost_per_order', label: 'Цена заказа', fmt: rub2, better: 'down', hint: 'Расход по статистике кампаний / заказы с рекламы.' },
  { key: 'ad_orders_sum', label: 'Заказы с рекламы, ₽', fmt: money, better: 'up', hint: `Заказы рекламного отчёта × предельная цена одного товара (средняя за тот же день, иначе за период) – оценка. ${RULE}` },
  { key: 'ad_drr', label: 'ДРР рекламных заказов', fmt: pct, points: true, better: 'down', hint: `Расход по статистике кампаний / сумма заказов с рекламы по предельной цене. ${RULE}` },
  { key: 'orders_sum', label: 'Все заказы, ₽', fmt: money, better: 'up', hint: `Все заказы периода по предельной цене (не только с рекламы) – база ДРР. ${RULE}` },
  { key: 'spend_campaigns', label: 'Расход по кампаниям', fmt: money, better: null, hint: `Расход по статистике кампаний – база CPC, CPM${HAS_CARTS ? ', цены корзины и заказа' : ' и цены заказа'}.${perMarketplace({ ozon: ' Разница с «Расходом» – продвижение Ozon из начислений.' })}` },
  { key: 'charged', label: 'Списано WB', fmt: money, better: null, hint: `Фактические списания по истории затрат WB. Справочно: в расход не добавляется.${perMarketplace({ ozon: ' Для Ozon таких данных нет.' })}` },
];
const SPECS = ALL_SPECS.filter((s) => HAS_CARTS || !CART_KEYS.includes(s.key));

/** The tiles of one campaign: its orders sum and ДРР are the campaign ones. */
const CAMPAIGN_KEYS: readonly Key[] = [
  'spend', 'ad_drr', 'views', 'clicks', 'ctr', 'cpc', 'cpm', 'orders', 'cr', 'add_to_cart', 'cart_rate', 'cost_per_cart',
  'cost_per_order', 'ad_orders_sum',
];

export interface Delta {
  text: string;
  tone: 'up' | 'down' | null;
}

export function delta(change: ChangeValue | undefined, spec: Pick<Spec, 'points' | 'better'>): Delta | null {
  const v = spec.points ? change?.abs : change?.pct;
  if (v === null || v === undefined) return null;
  const tone = spec.better === null || v === 0 ? null : (v > 0) === (spec.better === 'up') ? 'up' : 'down';
  return { text: spec.points ? signedPp(v) : signedPct(v), tone };
}

/** The data flag of a value: unpriced orders, carts that only WB reports. */
export function flag(key: Key, m: AdValues): string {
  if (key === 'drr' || key === 'orders_sum') return unpricedNote(m.orders_unpriced_qty, m.orders_qty);
  if (key === 'ad_drr' || key === 'ad_orders_sum') return unpricedNote(m.ad_orders_unpriced_qty, m.orders);
  if (key === 'add_to_cart' || key === 'cart_rate' || key === 'cost_per_cart') {
    if (!m.add_to_cart_partial) return '';
    return m.add_to_cart === null ? 'нет данных' : 'только WB';
  }
  return '';
}

export interface Row {
  market: Market;
  value: string;
  delta: Delta | null;
  note: string;
}

export interface Kpi {
  key: Key;
  label: string;
  hint: string;
  value: string;
  delta: Delta | null;
  previous: string | null;
  note: string;
  split: Row[];
}

function textOf(spec: Spec, m: AdValues): { value: string; note: string } {
  const v = m[spec.key];
  const note = flag(spec.key, m);
  // A ratio hidden by the 2% rule says why in place of the value.
  if (v === null && note === PARTIAL) return { value: DASH, note };
  return { value: spec.fmt(v), note };
}

function kpiOf(spec: Spec, block: Block, split: [Market, Block][]): Kpi {
  const t = textOf(spec, block.metrics);
  return {
    key: spec.key,
    label: spec.label,
    hint: spec.hint,
    ...t,
    delta: delta(block.change?.[spec.key], spec),
    previous: block.previous && block.change ? spec.fmt(block.previous[spec.key]) : null,
    // «Списано» exists for WB only.
    split: split
      .filter(([m]) => spec.key !== 'charged' || m === 'wb')
      .map(([market, b]) => ({ market, ...textOf(spec, b.metrics), delta: delta(b.change?.[spec.key], spec) })),
  };
}

export function overviewKpis(d: AdsOverviewData): Kpi[] {
  const split: [Market, Block][] = [];
  if (d.wb && d.ozon) split.push(['wb', d.wb], ['ozon', d.ozon]);
  return SPECS.filter((s) => s.key !== 'charged' || d.wb).map((s) => kpiOf(s, d.total, split));
}

/** Why there is no change: a marketplace whose previous period is not fully collected. */
export function noChangeNote(d: AdsOverviewData, compare: boolean): string {
  if (!compare || !d.total.previous_partial) return '';
  const starts = (['wb', 'ozon'] as const).flatMap((m) => {
    const b = d[m];
    if (!b?.previous_partial) return [];
    return [b.history_from ? `${NAMES[m]} с ${b.history_from.split('-').reverse().join('.')}` : `${NAMES[m]} – данных нет`];
  });
  return `Без сравнения: прошлый период собран не весь (${starts.join(', ') || 'статистики нет'}).`;
}

/** A day of a campaign has no spend before its cabinet's statistics start. */
/**
 * «история с DD.MM» of a period that starts before the ad statistics:
 * its sums are partial. Marketplaces that never advertised say nothing.
 */
export function historyStartNote(d: AdsOverviewData): string {
  const starts = (['wb', 'ozon'] as const).flatMap((m) => {
    const b = d[m];
    return b?.current_partial && b.history_from ? [`${NAMES[m]} – с ${b.history_from.split('-').reverse().slice(0, 2).join('.')}`] : [];
  });
  return starts.length ? `История рекламы: ${starts.join(', ')}. Раньше статистики нет, суммы за период неполные.` : '';
}

type Stats = Omit<CampaignData['stats'], 'spend'> & { spend: number | null };

/** A campaign's stats in the shape of the overview, so both screens draw the same tiles. */
export function campaignValues(s: Stats, marketplace: Market): AdValues {
  return {
    spend: s.spend,
    spend_campaigns: s.spend,
    views: s.views,
    clicks: s.clicks,
    add_to_cart: s.add_to_cart,
    add_to_cart_partial: marketplace === 'ozon',
    orders: s.orders,
    ctr: s.ctr,
    cpc: s.cpc,
    cpm: s.cpm,
    cr: s.cr,
    cart_rate: s.cart_rate,
    cost_per_cart: s.cost_per_cart,
    cost_per_order: s.cost_per_order,
    orders_sum: null,
    orders_qty: null,
    orders_unpriced_qty: 0,
    orders_unpriced_share: null,
    drr: null,
    ad_orders_sum: s.orders_sum,
    ad_orders_unpriced_qty: s.orders_unpriced_qty ?? 0,
    ad_orders_unpriced_share: s.orders_unpriced_share,
    ad_drr: s.drr,
    charged: null,
  };
}

export function campaignKpis(d: CampaignData): Kpi[] {
  const mp = d.campaign.marketplace;
  const c = d.change;
  const block: Block = {
    metrics: campaignValues(d.stats, mp),
    previous: d.previous ? campaignValues(d.previous, mp) : null,
    change: c
      ? ({ ...c, ad_orders_sum: c.orders_sum, ad_drr: c.drr, spend_campaigns: c.spend } as unknown as Block['change'])
      : null,
    history_from: d.history_from,
    current_partial: d.current_partial,
    previous_partial: d.previous_partial,
  };
  return CAMPAIGN_KEYS.flatMap((key) => {
    const spec = SPECS.find((s) => s.key === key);
    if (!spec) return [];
    return [kpiOf(key === 'ad_drr' ? { ...spec, label: 'ДРР' } : spec, block, [])];
  });
}

// --- daily plots -------------------------------------------------------------------------------

export interface AdDay {
  day: string;
  /** Spend per marketplace; undefined – the marketplace is not on this screen. */
  wb?: number | null;
  ozon?: number | null;
  total: AdValues;
  /** false – the statistics of the cabinet start later: a gap, not 0 ₽. */
  collected?: boolean;
}

export const NOT_COLLECTED = 'статистики за этот день ещё нет';

export function overviewDays(d: AdsOverviewData): AdDay[] {
  return d.daily.map((x) => ({
    day: x.day,
    ...(x.wb ? { wb: x.wb.spend } : {}),
    ...(x.ozon ? { ozon: x.ozon.spend } : {}),
    total: x.total,
  }));
}

export function campaignDays(d: CampaignData): AdDay[] {
  const mp = d.campaign.marketplace;
  return d.daily.map((x) => {
    // A day before the statistics start has no spend to show, not 0 of them.
    const total = campaignValues(x, mp);
    const base = { day: x.day, total, collected: x.collected };
    return mp === 'wb' ? { ...base, wb: x.spend } : { ...base, ozon: x.spend };
  });
}

export interface AdPlot {
  id: 'spend' | 'drr' | 'traffic' | 'clicks' | 'orders';
  title: string;
  hint: string;
}

/** The plots of a screen; on a campaign ДРР is the campaign one. */
export function adPlots(campaign: boolean): AdPlot[] {
  return [
    { id: 'spend', title: 'Расход по дням, ₽', hint: `Расход на рекламу по дням (МСК)${ONLY_MARKETPLACE ? '' : ', столбцы WB и Ozon складываются'}.` },
    {
      id: 'drr',
      title: 'ДРР по дням, %',
      hint: campaign
        ? `Расход кампании / её заказы по предельной цене за тот же день. ${RULE}`
        : `Расход на рекламу / все заказы по предельной цене за тот же день. ${RULE}`,
    },
    { id: 'traffic', title: 'Показы и клики', hint: 'Столбцы – показы (левая шкала), линия – клики (правая шкала), по статистике кампаний.' },
    { id: 'clicks', title: 'CTR, % и CPC, ₽', hint: 'CTR – клики / показы (левая шкала). CPC – расход / клики (правая шкала). CPM – в подсказке дня.' },
    {
      id: 'orders',
      title: HAS_CARTS ? 'Заказы, корзины и CR' : 'Заказы и CR',
      hint: `Столбцы – заказы${HAS_CARTS ? ' и корзины' : ''} с рекламы, шт.${ONLY_MARKETPLACE ? '' : ' (корзины только у WB).'} Линия – CR, заказы / клики, %.`,
    },
  ];
}

const dayShort = (s: string): string => `${s.slice(8, 10)}.${s.slice(5, 7)}`;

const asPct = (v: number | null): number | null => (v === null ? null : Math.round(v * 1_000_000) / 10_000);

const drrOf = (d: AdDay, campaign: boolean): number | null => (campaign ? d.total.ad_drr : d.total.drr);

function tipRow(label: string, value: string, cls = ''): string {
  return `<div class="tip-row"><i class="${cls}"></i><span>${label}</span><b>${value}</b></div>`;
}

/** Tooltip of a day (HTML with classes only – strict CSP; every text here is made by us). */
export function adTip(plot: AdPlot['id'], d: AdDay, campaign = false): string {
  const t = d.total;
  const rows: string[] = [`<div class="tip-title">${dayShort(d.day)}</div>`];
  let note = '';
  if (plot === 'spend') {
    // One marketplace alone is the total.
    if (!ONLY_MARKETPLACE && d.wb !== undefined) rows.push(tipRow('WB', rub(d.wb), 'wb'));
    if (!ONLY_MARKETPLACE && d.ozon !== undefined) rows.push(tipRow('Ozon', rub(d.ozon), 'oz'));
    rows.push(tipRow('Всего', rub(t.spend)));
  } else if (plot === 'drr') {
    rows.push(tipRow('ДРР', pct(drrOf(d, campaign))), tipRow('Расход', rub(campaign ? t.spend_campaigns : t.spend)));
    rows.push(tipRow('Заказы', rub(campaign ? t.ad_orders_sum : t.orders_sum)));
    note = flag(campaign ? 'ad_drr' : 'drr', t);
  } else if (plot === 'traffic') {
    rows.push(tipRow('Показы', int(t.views)), tipRow('Клики', int(t.clicks)));
  } else if (plot === 'clicks') {
    rows.push(tipRow('CTR', share(t.ctr)), tipRow('CPC', rub2(t.cpc)), tipRow('CPM', rub2(t.cpm)));
  } else {
    rows.push(tipRow('Заказы', int(t.orders)));
    if (HAS_CARTS) {
      rows.push(tipRow('Корзины', int(t.add_to_cart)));
      note = flag('add_to_cart', t);
    }
    rows.push(tipRow('CR', share(t.cr)), tipRow('Цена заказа', rub2(t.cost_per_order)));
  }
  if (d.collected === false) note = NOT_COLLECTED;
  if (note) rows.push(`<div class="tip-note">${note}</div>`);
  return rows.join('');
}

export interface AdColors {
  wb: string;
  ozon: string;
  muted: string;
  ink: string;
  line: string;
}

/** Series and axes of one plot; the frame (grid, tooltip, zoom) is the caller's. */
export function adSeries(
  plot: AdPlot['id'],
  days: readonly AdDay[],
  c: AdColors,
  campaign = false,
): { colors: string[]; units: string[]; series: Record<string, unknown>[] } {
  const bar = (name: string, data: (number | null)[], extra: Record<string, unknown> = {}) => ({ name, type: 'bar', barMaxWidth: 28, data, ...extra });
  const line = (name: string, data: (number | null)[], yAxisIndex = 0) => ({ name, type: 'line', yAxisIndex, data });
  const col = (f: (v: AdValues) => number | null) => days.map((d) => f(d.total));
  if (plot === 'spend') {
    const used = (['wb', 'ozon'] as const).filter((m) => days.some((d) => d[m] !== undefined));
    return {
      colors: used.map((m) => c[m]),
      units: ['money'],
      series: used.map((m) => bar(NAMES[m], days.map((d) => d[m] ?? null), { stack: 'spend' })),
    };
  }
  if (plot === 'drr') {
    return { colors: [c.ozon], units: ['pct'], series: [line('ДРР', days.map((d) => asPct(drrOf(d, campaign))))] };
  }
  if (plot === 'traffic') {
    return {
      colors: [c.muted, c.ozon],
      units: ['count', 'count'],
      series: [bar('Показы', col((t) => t.views)), line('Клики', col((t) => t.clicks), 1)],
    };
  }
  if (plot === 'clicks') {
    return {
      colors: [c.ozon, c.wb],
      units: ['pct', 'money'],
      series: [line('CTR', col((t) => asPct(t.ctr))), line('CPC', col((t) => t.cpc), 1)],
    };
  }
  return {
    colors: HAS_CARTS ? [c.ozon, c.muted, c.wb] : [c.ozon, c.wb],
    units: ['count', 'pct'],
    series: [bar('Заказы', col((t) => t.orders)), ...(HAS_CARTS ? [bar('Корзины', col((t) => t.add_to_cart))] : []), line('CR', col((t) => asPct(t.cr)), 1)],
  };
}

export const dayLabels = (days: readonly AdDay[]): string[] => days.map((d) => dayShort(d.day));
