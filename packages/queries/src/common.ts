// Response envelope shared by REST, MCP and web (docs/architecture.md 5.4): period,
// compare_period, currency, data, generated_at, data_fresh_at.
import { z } from 'zod';

import type { Db } from './db.ts';
import { FRESHNESS_SOURCES, hasMarketplace, MARKETPLACES, type MarketplaceId, ONLY_MARKETPLACE } from './marketplaces.ts';
import type { ResolvedPeriod } from './period.ts';
import { iso, orNull } from './util.ts';

export interface Ctx {
  /** Clock of the request; tests pin it. */
  now: Date;
  /**
   * Source of data_fresh_at. The web app passes a short-lived shared one, so a screen does not
   * run the freshness query again for every response; without it each response asks its own db.
   * Never pass one that takes another connection of the pool to a query inside a transaction:
   * transactions that hold the whole pool would wait for each other for ever.
   */
  freshAt?: () => Promise<string | null>;
}

export class QueryError extends Error {
  readonly code: 'not_found' | 'invalid_params';
  constructor(code: 'not_found' | 'invalid_params', message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The filter a query runs with: «all» of an installation with one marketplace is that one. A
 * marketplace it does not have is refused here, in the query itself: a caller that went past
 * the REST and MCP schemas must not read its stored data.
 */
export function scopeOf(filter: 'all' | MarketplaceId): 'all' | MarketplaceId {
  if (filter === 'all') return ONLY_MARKETPLACE ?? 'all';
  if (!hasMarketplace(filter)) throw new QueryError('invalid_params', `marketplace must be all or ${MARKETPLACES.join(' or ')}`);
  return filter;
}

export const PeriodOut = z
  .object({
    kind: z.enum(['week', '30d', '90d', 'day', 'today', 'month', 'custom']),
    from: z.string().meta({ description: 'First day, YYYY-MM-DD (Moscow)' }),
    to: z.string().meta({ description: 'Last day, YYYY-MM-DD (Moscow)' }),
    days: z.number().int(),
    partial: z.boolean().meta({ description: 'true when the range ends today (period=today or custom up to today): the last day is not over' }),
    as_of: z.string().meta({ description: 'Instant the period was resolved at (ISO 8601)' }),
  })
  .meta({ id: 'Period' });

export const ComparePeriodOut = z
  .object({
    from: z.string(),
    to: z.string(),
    until: z
      .string()
      .nullable()
      .meta({
        description:
          'Range ending today (/summary only; elsewhere compare_period is null): the previous range is counted up to this instant, the same time of day, only orders',
      }),
  })
  .meta({ id: 'ComparePeriod' });

export const Page = z
  .object({ limit: z.number().int(), offset: z.number().int(), total: z.number().int() })
  .meta({ id: 'Page' });
export type Page = z.infer<typeof Page>;

export function envelope<T extends z.ZodType>(data: T) {
  return z.object({
    period: orNull(PeriodOut),
    compare_period: orNull(ComparePeriodOut),
    currency: z.literal('RUB'),
    data,
    generated_at: z.string().meta({ description: 'Response time (ISO 8601)' }),
    data_fresh_at: z
      .string()
      .nullable()
      .meta({ description: 'Oldest of the last successful syncs per source (ISO 8601); null before the first one' }),
  });
}

export interface Envelope<T> {
  period: z.infer<typeof PeriodOut> | null;
  compare_period: z.infer<typeof ComparePeriodOut> | null;
  currency: 'RUB';
  data: T;
  generated_at: string;
  data_fresh_at: string | null;
}

/**
 * Freshness: per source the last successful run, then the oldest of them – every source is
 * at least that fresh. With one marketplace only the data sources count (FRESHNESS_SOURCES).
 * Columns of ops.sync_run granted to mpdash_read (0008) only.
 */
export async function dataFreshAt(db: Db): Promise<string | null> {
  const rows = await db<{ fresh: Date | null }[]>`
    select min(last_ok) as fresh from (
      select max(finished_at) as last_ok from ops.sync_run
      where status = 'ok' and (${FRESHNESS_SOURCES === null} or source = any(${[...(FRESHNESS_SOURCES ?? [])]}::text[]))
      group by source
    ) s`;
  return iso(rows[0]?.fresh ?? null);
}

export async function wrap<T>(db: Db, period: ResolvedPeriod | null, data: T, ctx: Ctx): Promise<Envelope<T>> {
  return {
    period: period
      ? { kind: period.kind, from: period.from, to: period.to, days: period.days, partial: period.partial, as_of: period.asOf.toISOString() }
      : null,
    compare_period: period?.compare
      ? { from: period.compare.from, to: period.compare.to, until: iso(period.compare.until) }
      : null,
    currency: 'RUB',
    data,
    generated_at: ctx.now.toISOString(),
    data_fresh_at: await (ctx.freshAt ? ctx.freshAt() : dataFreshAt(db)),
  };
}

/** abs and relative change of a metric; pct is null when the base is 0 or unknown. */
export const Change = z
  .object({ abs: z.number().nullable(), pct: z.number().nullable().meta({ description: '0.1 = +10%' }) })
  .meta({ id: 'Change' });
export type Change = z.infer<typeof Change>;

export function change(cur: number | null, prev: number | null): Change {
  if (cur === null || prev === null) return { abs: null, pct: null };
  const abs = Math.round((cur - prev) * 10_000) / 10_000;
  const pct = prev === 0 ? null : Math.round(((cur - prev) / Math.abs(prev)) * 10_000) / 10_000;
  return { abs, pct };
}

export function changes<K extends string>(
  cur: Record<K, number | null>,
  prev: Record<K, number | null>,
  keys: readonly K[],
): Record<K, Change> {
  const out = {} as Record<K, Change>;
  for (const k of keys) out[k] = change(cur[k], prev[k]);
  return out;
}
