// Query-string state of the screens: period, comparison, marketplace (docs/architecture.md
// 4.2, 5.3). Parsed with the same Zod schema as REST and MCP (@mpdash/queries), so the rules for
// today, custom ranges and the 366-day limit are identical everywhere.
import { z } from 'zod';

import { PeriodQuery } from '@mpdash/queries';
import { ALL_MARKETPLACES, ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import { DEFAULT_PERIOD, periodQuery, PICKER_PERIODS, pickerActive } from './period-query.ts';

export type SearchParams = Record<string, string | string[] | undefined>;

export type PeriodState = z.infer<typeof PeriodQuery>;

export interface ParsedPeriod {
  state: PeriodState;
  /** Russian message when the query string was invalid and the default was used. */
  error: string | null;
}

export { DEFAULT_PERIOD, periodQuery, PICKER_PERIODS, pickerActive };

const DEFAULT: PeriodState = { period: DEFAULT_PERIOD, compare: true, marketplace: 'all' };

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
  // No period in the link: the cabinet's default, not the one of REST.
  if (raw.period === undefined) raw.period = DEFAULT_PERIOD;
  // One marketplace: a link saved with either of them opens the whole cabinet, which is that one.
  if (ONLY_MARKETPLACE && ALL_MARKETPLACES.some((m) => m === raw.marketplace)) delete raw.marketplace;
  const p = PeriodQuery.safeParse(raw);
  if (p.success) return { state: p.data, error: null };
  const issue = p.error.issues[0];
  const msg = issue?.message ?? '';
  const shown = 'показаны 30 дней';
  let error = `Неверные параметры периода – ${shown}.`;
  if (msg.includes('366')) error = `Период длиннее 366 дней – ${shown}.`;
  else if (msg.includes('earlier')) error = `Дата «по» раньше даты «с» – ${shown}.`;
  else if (msg.includes('needs from and to')) error = `Для произвольного периода нужны обе даты – ${shown}.`;
  else if (msg.includes('date') || msg.includes('calendar')) error = `Неверная дата – ${shown}.`;
  return { state: { ...DEFAULT, marketplace: raw.marketplace === 'wb' || raw.marketplace === 'ozon' ? raw.marketplace : 'all' }, error };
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
