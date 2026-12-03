// The first view of the summary from its query string. The screen itself keeps no state in the
// URL, so the parameters come from links saved from the first published version (docs/architecture.md
// 4.2): period=day|today|week|month|custom, from, to, compare, marketplace.
import { addDays, mskDate, QueryError, resolvePeriod } from '@mpdash/queries';

import { parsePeriod, periodRaw, type SearchParams } from './params.ts';
import { date, DEFAULT_DAYS, type Market, PERIODS } from './summary-v3.ts';

/** Days that are none of the usual periods: one more button of the period switch. */
export interface LinkedWindow {
  label: string;
  from: string;
  to: string;
  days: number;
  /** The last day is today and is not over. */
  partial: boolean;
}

export interface SummaryOpening {
  market: Market | '';
  /** One of PERIODS; ignored when there is a window. */
  period: number;
  window: LinkedWindow | null;
  /** false – the link was saved with the comparison switched off. */
  compare: boolean;
  /** Russian message: the link was broken and the default period is shown. */
  error: string | null;
}

/** «21.11–23.11», one day «22.11»; with years unless all of it is in the current one. */
function rangeLabel(from: string, to: string, today: string): string {
  const year = today.slice(0, 4);
  const full = from.slice(0, 4) !== year || to.slice(0, 4) !== year;
  const one = (d: string): string => (full ? `${date(d)}.${d.slice(2, 4)}` : date(d));
  return from === to ? one(from) : `${one(from)}–${one(to)}`;
}

export function openSummary(sp: SearchParams, now: Date): SummaryOpening {
  const raw = periodRaw(sp);
  const keys = Object.keys(raw);
  if (keys.length === 0) return { market: '', period: DEFAULT_DAYS, window: null, compare: true, error: null };
  // The published version left its default period, the week, out of the link.
  const week = raw.period === undefined && raw.from === undefined && raw.to === undefined;
  const { state, error } = parsePeriod(week ? { ...raw, period: 'week' } : raw);
  const market = state.marketplace === 'all' ? '' : state.marketplace;
  const usual = (period: number, text: string | null = null): SummaryOpening => ({ market, period, window: null, compare: state.compare, error: text });
  if (error) return usual(DEFAULT_DAYS, error);
  let p: ReturnType<typeof resolvePeriod>;
  try {
    p = resolvePeriod(state, false, now);
  } catch (e) {
    if (e instanceof QueryError) return usual(DEFAULT_DAYS, 'Дата «по» позже сегодняшней – показаны 30 дней.');
    throw e;
  }
  const today = mskDate(now);
  if (p.to === addDays(today, -1) && PERIODS.some(([d]) => d === p.days)) return usual(p.days);
  const label = state.period === 'day' ? 'Вчера' : state.period === 'today' ? 'Сегодня' : rangeLabel(p.from, p.to, today);
  return { market, period: DEFAULT_DAYS, window: { label, from: p.from, to: p.to, days: p.days, partial: p.partial }, compare: state.compare, error: null };
}
