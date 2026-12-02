// Query-string state of the screens: period, comparison, marketplace (docs/architecture.md
// 4.2, 5.3). Parsed with the same Zod schema as REST and MCP (@mpdash/queries), so the rules for
// today, custom ranges and the 366-day limit are identical everywhere.
import { z } from 'zod';

import { PeriodQuery } from '@mpdash/queries';

export type SearchParams = Record<string, string | string[] | undefined>;

export type PeriodState = z.infer<typeof PeriodQuery>;

export interface ParsedPeriod {
  state: PeriodState;
  /** Russian message when the query string was invalid and the default was used. */
  error: string | null;
}

const DEFAULT: PeriodState = { period: 'week', compare: true, marketplace: 'all' };

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** Only the period keys, empty values dropped (an empty date input sends ""). */
export function periodRaw(sp: SearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['period', 'from', 'to', 'compare', 'marketplace'] as const) {
    const v = first(sp[k]);
    if (v !== undefined && v !== '') out[k] = v;
  }
  return out;
}

export function parsePeriod(sp: SearchParams): ParsedPeriod {
  const raw = periodRaw(sp);
  // A custom range without the custom kind: the form sends period=custom, links may not.
  if (raw.period === undefined && (raw.from !== undefined || raw.to !== undefined)) raw.period = 'custom';
  const p = PeriodQuery.safeParse(raw);
  if (p.success) return { state: p.data, error: null };
  const issue = p.error.issues[0];
  const msg = issue?.message ?? '';
  let error = 'Неверные параметры периода – показана неделя.';
  if (msg.includes('366')) error = 'Период длиннее 366 дней – показана неделя.';
  else if (msg.includes('earlier')) error = 'Дата «по» раньше даты «с» – показана неделя.';
  else if (msg.includes('needs from and to')) error = 'Для произвольного периода нужны обе даты – показана неделя.';
  else if (msg.includes('date') || msg.includes('calendar')) error = 'Неверная дата – показана неделя.';
  return { state: { ...DEFAULT, marketplace: raw.marketplace === 'wb' || raw.marketplace === 'ozon' ? raw.marketplace : 'all' }, error };
}

/** Query string of a period state; defaults are left out to keep links short. */
export function periodQuery(s: PeriodState, extra: Record<string, string | undefined> = {}): string {
  const q = new URLSearchParams();
  if (s.period !== 'week') q.set('period', s.period);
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

export function textParam(sp: SearchParams, key: string, max = 100): string | undefined {
  const v = first(sp[key])?.trim();
  return v && v.length <= max ? v : undefined;
}

export function intParamOf(sp: SearchParams, key: string, min: number, max: number): number | undefined {
  const v = first(sp[key]);
  if (v === undefined || !/^\d{1,9}$/.test(v)) return undefined;
  const n = Number(v);
  return n >= min && n <= max ? n : undefined;
}

export function enumParam<const T extends readonly string[]>(sp: SearchParams, key: string, allowed: T): T[number] | undefined {
  const v = first(sp[key]);
  return v !== undefined && (allowed as readonly string[]).includes(v) ? (v as T[number]) : undefined;
}
