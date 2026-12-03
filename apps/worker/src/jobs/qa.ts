// Nightly quality checks (architecture 3.5). Result goes to ops.sync_run of job 'qa.*':
// ok / error (a failed check; error code stays null – a check failure is not one of the run
// error codes of 0011) / skipped (nothing to check); rows_raw = items checked,
// rows_upserted = items that failed.
import { MARKETPLACES } from '../../../../packages/queries/src/marketplaces.ts';
import { addDays, mskDate, mskParts } from '../time.ts';
import { FOR_PAY_SOURCE_TYPES } from './wb.ts';
import type { JobContext, JobDef } from './types.ts';

const LIST_ENDPOINT = 'finance-api:/api/finance/v1/sales-reports/list';

/** Monday..Sunday of the last fully closed week before today (Moscow). */
export function lastClosedWeek(now: Date): { from: string; to: string } {
  const today = mskDate(now);
  const wd = mskParts(now).weekday; // 0 = Sunday
  const monday = addDays(today, -((wd + 6) % 7));
  return { from: addDays(monday, -7), to: addDays(monday, -1) };
}

export interface FinanceWeekCheck {
  from: string;
  to: string;
  expected: string | null; // forPaySum of the report list
  actual: string; // sum of the forPay part of the ledger
  weeklyReports: number;
  dailyReports: number;
}

/**
 * Closed week: forPaySum of the weekly report(s) of the list (or of the daily reports of the
 * week when no weekly list was fetched) vs the forPay part of finance_line of the week's
 * reports – daily or weekly, whichever the cabinet's ledger is built from (wb.finance keeps one
 * period, so no report is counted twice). Latest stored list answer per report wins.
 */
export async function financeWeek(ctx: Pick<JobContext, 'sql' | 'accountId'>, from: string, to: string): Promise<FinanceWeekCheck> {
  const rows = await ctx.sql<{ expected: string | null; actual: string; weekly: number; daily: number }[]>`
    with lists as (
      select r.fetched_at, coalesce(r.request -> 'body' ->> 'period', 'weekly') as period, e as rep
      from raw.api_response r,
           jsonb_array_elements(case when jsonb_typeof(r.payload) = 'array' then r.payload else r.payload -> 'data' end) e
      where r.source = 'wb' and r.account_id = ${ctx.accountId} and r.endpoint = ${LIST_ENDPOINT}),
    reps as (
      select distinct on (period, rep ->> 'reportId') period, rep ->> 'reportId' as report_id,
             left(rep ->> 'dateFrom', 10)::date as date_from, left(rep ->> 'dateTo', 10)::date as date_to,
             (rep ->> 'forPaySum')::numeric as for_pay_sum
      from lists order by period, rep ->> 'reportId', fetched_at desc),
    wk as (select * from reps where date_from >= ${from}::date and date_to <= ${to}::date),
    daily as (select * from wk where period = 'daily'),
    weekly as (select * from wk where period = 'weekly')
    select
      coalesce((select sum(for_pay_sum) from weekly), (select sum(for_pay_sum) from daily))::numeric(14,2)::text as expected,
      coalesce((select sum(f.amount) from core.finance_line f
                where f.account_id = ${ctx.accountId} and f.report_id in (select report_id from wk)
                  and f.source_type = any(${[...FOR_PAY_SOURCE_TYPES]}::text[])), 0)::numeric(14,2)::text as actual,
      (select count(*) from weekly)::int as weekly,
      (select count(*) from daily)::int as daily`;
  const r = rows[0];
  return {
    from,
    to,
    expected: r?.expected ?? null,
    actual: r?.actual ?? '0.00',
    weeklyReports: r?.weekly ?? 0,
    dailyReports: r?.daily ?? 0,
  };
}

const financeWeekJob: JobDef = {
  name: 'qa.wb_finance_week',
  source: 'qa',
  async run(ctx) {
    const w = ctx.params.from && ctx.params.to ? { from: ctx.params.from, to: ctx.params.to } : lastClosedWeek(ctx.now());
    ctx.from = w.from;
    ctx.to = w.to;
    const c = await financeWeek(ctx, w.from, w.to);
    ctx.counters.rowsRaw = c.weeklyReports + c.dailyReports;
    if (c.expected === null) {
      ctx.outcome.status = 'skipped';
      return;
    }
    if (c.expected !== c.actual) {
      ctx.counters.rowsUpserted = 1;
      ctx.outcome.status = 'error';
    }
  },
};

const martGapsJob: JobDef = {
  name: 'qa.mart_gaps',
  source: 'qa',
  async run(ctx) {
    const today = mskDate(ctx.now());
    const to = addDays(today, -1);
    // The last 30 closed days, but nothing before the earliest day any successful recompute
    // covered: a shorter first load (30 days including today) is not a hole. Without such a
    // run all 30 days are expected.
    const first = await ctx.sql<{ day: string }[]>`
      select greatest(
               ${addDays(today, -30)}::date,
               min((window_from at time zone 'Europe/Moscow')::date))::text as day
      from ops.sync_run where job = 'mart.recompute' and status = 'ok'`;
    const from = first[0]?.day ?? addDays(today, -30);
    if (from <= to) {
      ctx.from = from;
      ctx.to = to;
    }
    // A hole = a day of a cabinet that has data at all, but no mart row, or neither orders
    // nor funnel views (mart rows exist for every day, so they alone prove nothing).
    const got = await ctx.sql<{ checked: number; missing: number }[]>`
      select count(*)::int as checked,
             count(*) filter (where m.day is null or (coalesce(m.orders_qty, 0) = 0 and m.views is null))::int as missing
      from core.account a
      cross join generate_series(${from}::date, ${to}::date, interval '1 day') g
      left join mart.account_day m on m.account_id = a.id and m.day = g::date
      where a.marketplace::text = any(${[...MARKETPLACES]}::text[])
        and exists (select 1 from core.order_line o where o.account_id = a.id)`;
    ctx.counters.rowsRaw = got[0]?.checked ?? 0;
    ctx.counters.rowsUpserted = got[0]?.missing ?? 0;
    if (ctx.counters.rowsRaw === 0) ctx.outcome.status = 'skipped';
    else if (ctx.counters.rowsUpserted > 0) ctx.outcome.status = 'error';
  },
};

/** The marketplaces (column m) whose data must be there: Ozon next to WB only once its cabinet exists. */
const configured = (ctx: Pick<JobContext, 'sql'>) => ctx.sql`(
  select e.m from unnest(${[...MARKETPLACES]}::text[]) as e(m)
  where e.m <> 'ozon' or ${MARKETPLACES.length === 1} or exists (select 1 from core.account where marketplace = 'ozon')) c`;

const stocksFreshJob: JobDef = {
  name: 'qa.stocks_fresh',
  source: 'qa',
  async run(ctx) {
    // Every configured source of this installation on its own: WB always, Ozon once its
    // cabinet exists (always, when it is the only one). A source without any successful run fails – a healthy WB masks nothing.
    // The seller's own warehouses (ozon.stocks_fbs) are watched from their first load: a collector may not send them.
    const got = await ctx.sql<{ fresh: boolean }[]>`
      select coalesce(bool_and(coalesce(j.last_ok > now() - interval '2 hours', false)), false) as fresh
      from (select c.m || '.stocks' as job from ${configured(ctx)}
            union all
            select 'ozon.stocks_fbs' from ${configured(ctx)}
            where c.m = 'ozon' and exists (select 1 from ops.sync_run where job = 'ozon.stocks_fbs' and status = 'ok')) s
      left join (select job, max(finished_at) as last_ok from ops.sync_run
                 where job in ('wb.stocks', 'ozon.stocks', 'ozon.stocks_fbs') and status = 'ok' group by job) j on j.job = s.job`;
    ctx.counters.rowsRaw = 1;
    if (!got[0]?.fresh) {
      ctx.counters.rowsUpserted = 1;
      ctx.outcome.status = 'error';
    }
  },
};

const keyExpiryJob: JobDef = {
  name: 'qa.key_expiry',
  source: 'qa',
  async run(ctx) {
    // Each configured source explicitly: a missing row or a NULL expiry
    // fails the check instead of being skipped by bool_and.
    const got = await ctx.sql<{ ok: boolean }[]>`
      select coalesce(bool_and(coalesce(k.expires_at > now() + interval '14 days', false)), false) as ok
      from (select c.m as source from ${configured(ctx)}) s
      left join ops.key_status k on k.source = s.source`;
    ctx.counters.rowsRaw = 1;
    if (!got[0]?.ok) {
      ctx.counters.rowsUpserted = 1;
      ctx.outcome.status = 'error';
    }
  },
};

export const QA_JOBS: JobDef[] = [financeWeekJob, martGapsJob, stocksFreshJob, keyExpiryJob];
