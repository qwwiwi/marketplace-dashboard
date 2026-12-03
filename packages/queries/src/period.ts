// Common period parameters (docs/architecture.md 4.2, 5.3) and their resolution to Moscow
// calendar dates. "Yesterday" is the last full day in Moscow; the previous period has the
// same length and ends right before the current one.
import { z } from 'zod';

import { QueryError } from './common.ts';
import { MARKETPLACES, ONLY_MARKETPLACE } from './marketplaces.ts';
import { addDays, boolParam, daysInclusive, intParam, IsoDate, MARKETPLACE_VALUES, mskDate } from './util.ts';

export const MAX_PERIOD_DAYS = 366;

/**
 * The periods of the cabinet are week, 30d and 90d; day, today and
 * month (= 30d) stay accepted for the clients that already send them.
 */
export const PERIOD_KINDS = ['week', '30d', '90d', 'day', 'today', 'month', 'custom'] as const;
export const PeriodKind = z
  .enum(PERIOD_KINDS)
  .meta({
    description:
      'week, 30d, 90d – 7, 30, 90 full days ending yesterday (Moscow); custom – from..to; also day (yesterday), today, month (= 30d)',
  });

export const MarketplaceFilter = z
  .enum(['all', ...MARKETPLACES])
  .meta({ description: `all – ${ONLY_MARKETPLACE ? 'the whole cabinet' : 'both marketplaces'}, ${MARKETPLACE_VALUES}` });

/** Raw fields; every endpoint with a period extends this and adds periodRefine. */
export const periodFields = {
  period: PeriodKind.default('week'),
  from: IsoDate.optional().meta({ description: 'First day, only with period=custom (YYYY-MM-DD)' }),
  to: IsoDate.optional().meta({ description: 'Last day, only with period=custom (YYYY-MM-DD)' }),
  compare: boolParam().default(true).meta({ description: 'Add the previous period of the same length' }),
  marketplace: MarketplaceFilter.default('all'),
};

export const pageFields = {
  limit: intParam(1, 200).default(50).meta({ description: 'Page size, 1..200' }),
  offset: intParam(0, 1_000_000).default(0).meta({ description: 'Rows to skip' }),
};

interface PeriodInputShape {
  period: z.infer<typeof PeriodKind>;
  from?: string | undefined;
  to?: string | undefined;
}

/** Cross-field rules of 5.3: from/to only and always with custom, to >= from, at most 366 days. */
export function periodRefine(v: PeriodInputShape, ctx: z.RefinementCtx): void {
  if (v.period !== 'custom') {
    if (v.from !== undefined || v.to !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['from'], message: 'from and to are allowed only with period=custom' });
    }
    return;
  }
  if (v.from === undefined || v.to === undefined) {
    ctx.addIssue({ code: 'custom', path: ['from'], message: 'period=custom needs from and to' });
    return;
  }
  if (v.to < v.from) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must not be earlier than from' });
    return;
  }
  if (daysInclusive(v.from, v.to) > MAX_PERIOD_DAYS) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: `period longer than ${MAX_PERIOD_DAYS} days` });
  }
}

export const PeriodQuery = z.object(periodFields).superRefine(periodRefine);
export type PeriodQuery = z.infer<typeof PeriodQuery>;

export interface DateRange {
  from: string;
  to: string;
}

export interface ResolvedPeriod extends DateRange {
  kind: z.infer<typeof PeriodKind>;
  days: number;
  /** The range ends today (period=today or custom up to today): the numbers are as of `asOf`. */
  partial: boolean;
  asOf: Date;
  compare: (DateRange & { until: Date | null }) | null;
}

/**
 * Resolves a period at `now`. For a partial range (ending today) the comparison is the
 * previous range up to the same time of day (`until`), only with `sameTimeCompare`; only
 * orders can be compared that way (4.2). Throws QueryError for a range ending after today.
 */
export function resolvePeriod(
  p: { period: z.infer<typeof PeriodKind>; from?: string | undefined; to?: string | undefined },
  compare: boolean,
  now: Date,
  opts: { sameTimeCompare?: boolean } = {},
): ResolvedPeriod {
  const today = mskDate(now);
  const yesterday = addDays(today, -1);
  let from: string;
  let to: string;
  switch (p.period) {
    case 'today':
      from = today;
      to = today;
      break;
    case 'day':
      from = yesterday;
      to = yesterday;
      break;
    case 'week':
      from = addDays(yesterday, -6);
      to = yesterday;
      break;
    case '30d':
    case 'month':
      from = addDays(yesterday, -29);
      to = yesterday;
      break;
    case '90d':
      from = addDays(yesterday, -89);
      to = yesterday;
      break;
    case 'custom':
      // periodRefine guarantees both dates for custom.
      from = p.from ?? yesterday;
      to = p.to ?? yesterday;
      break;
  }
  // Only now is known here (periodRefine has no clock): a range cannot end in the future.
  if (to > today) throw new QueryError('invalid_params', `to must not be later than today (${today}, Moscow)`);
  const days = daysInclusive(from, to);
  // Any range whose last day is today is partial, not only period=today.
  const partial = to === today;
  // An unfinished range can be compared only by a caller that reads both sides up to the
  // same time of day (summary: orders from core.order_line); mart has whole days, so the
  // others return no comparison rather than a false drop against a full previous period.
  // The previous range is `days` days earlier and Moscow has no DST: the same instant is
  // now − days × 24 h.
  const cmp = compare && (!partial || opts.sameTimeCompare === true)
    ? {
        from: addDays(from, -days),
        to: addDays(from, -1),
        until: partial ? new Date(now.getTime() - days * 86_400_000) : null,
      }
    : null;
  return { kind: p.period, from, to, days, partial, asOf: now, compare: cmp };
}
