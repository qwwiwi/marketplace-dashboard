// The part of the period state that the browser needs too: the periods of the picker and the
// query string of a state. Types only from lib/params.ts, so a client component takes this
// without the REST schemas and the database code of @mpdash/queries.
import { MARKETPLACES as ENABLED } from '@mpdash/queries/marketplaces';

import { mpName } from './format.ts';
import type { PeriodState } from './params.ts';

/**
 * The periods of every screen: «Неделя», «30 дней», «90 дней»,
 * 30 days by default. Older links (day, today, month) still open; month is the same range as
 * 30d. REST keeps its own default (week), so links to REST spell the period out.
 */
export const PICKER_PERIODS = [
  { kind: 'week', label: 'Неделя' },
  { kind: '30d', label: '30 дней' },
  { kind: '90d', label: '90 дней' },
] as const satisfies readonly { kind: PeriodState['period']; label: string }[];
export const DEFAULT_PERIOD = '30d' satisfies PeriodState['period'];

/** The picker option of a state: month of an old link is «30 дней». */
export const pickerActive = (period: PeriodState['period'], kind: PeriodState['period']): boolean =>
  period === kind || (period === 'month' && kind === '30d');

/** The marketplace filter of every screen; not shown in an installation with one marketplace. */
export const MARKETPLACES: readonly { mp: PeriodState['marketplace']; label: string }[] = [
  { mp: 'all', label: 'Все' },
  ...ENABLED.map((mp) => ({ mp, label: mpName(mp) })),
];

/** Query string of a period state; defaults are left out to keep links short. */
export function periodQuery(s: PeriodState, extra: Record<string, string | undefined> = {}): string {
  const q = new URLSearchParams();
  if (s.period !== DEFAULT_PERIOD) q.set('period', s.period);
  if (s.period === 'custom') {
    if (s.from) q.set('from', s.from);
    if (s.to) q.set('to', s.to);
  }
  if (!s.compare) q.set('compare', 'false');
  if (s.marketplace !== 'all') q.set('marketplace', s.marketplace);
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== '') q.set(k, v);
  const t = q.toString();
  return t ? `?${t}` : '';
}
