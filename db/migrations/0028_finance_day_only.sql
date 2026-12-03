-- 0028: a cabinet day has its financial report only by core.finance_day.
-- Until now mart.ts also took every day with a report line as loaded,
-- and the readers took a non-null mart value as loaded. Both were wrong:
--   (a) – a mart row computed before 0026 keeps payout 0 on a day without any report until a
--        recompute, so a range with such a day showed the reported days as the whole range;
--   (b) – a WB report walk stores each page in its own transaction: when a later page fails,
--        the lines of the first pages made their days look loaded.
-- Now mart.ts reads core.finance_day alone (written only after a whole walk), and REST, MCP and
-- mart.period_compare decide the coverage of a range by core.finance_day over every calendar
-- day of it. This migration brings the stored data to the same rule:
--   1. no day of the history is taken as loaded: the code before this release left no trace that
--      tells a report read to the end from a half-read one. Every old day stays unknown until its
--      reports are loaded again (docs/deploy-shared.md, «После обновления через 0022»);
--   2. the ledger columns of every mart row of a day without core.finance_day become null, so the
--      marts agree with core.finance_day before the API starts – no full recompute is needed at
--      deploy;
--   3. mart.period_compare gives payout and margin only when core.finance_day has every
--      cabinet day of the period.
-- Why here and not a recompute of the whole history in deploy/shared/up.sh: this runs in the
-- migration transaction (all or nothing, before api/web start, no network, no long job of the
-- worker); the recompute of 2024..today would hold up every deploy and stop half way on a failure.
--
-- Locks: row locks of the updated mart rows only (the worker is stopped while migrations run);
-- lock_timeout gives up after 5 s instead of queueing behind a long reader. Step 2 runs once: a
-- reapply (MPDASH_MIGRATE_REAPPLY=1) finds the file in ops.schema_migration and changes no row.
-- The function is created again.
set local role mpdash_owner;
set local lock_timeout = '5s';

do $$
begin
  if exists (select 1 from ops.schema_migration where version = '0028_finance_day_only.sql') then
    return;
  end if;

  -- 2. Ledger columns of the marts on days without a loaded report: null, not the old value.
  update mart.product_day m
  set commission = null, logistics = null, storage = null, penalties = null, acquiring = null,
      other_fees = null, payout = null, margin = null, margin_pct = null
  where coalesce(m.commission, m.logistics, m.storage, m.penalties, m.acquiring, m.other_fees, m.payout, m.margin, m.margin_pct) is not null
    and not exists (select 1 from core.finance_day f where f.account_id = m.account_id and f.day = m.day);

  update mart.account_day m
  set commission = null, logistics = null, storage = null, penalties = null, acquiring = null,
      other_fees = null, payout = null, storage_unallocated = null, margin = null, margin_pct = null
  where coalesce(m.commission, m.logistics, m.storage, m.penalties, m.acquiring, m.other_fees, m.payout,
                 m.storage_unallocated, m.margin, m.margin_pct) is not null
    and not exists (select 1 from core.finance_day f where f.account_id = m.account_id and f.day = m.day);

  -- total_day is null while any cabinet's day is (mart.ts).
  update mart.total_day t
  set commission = null, logistics = null, storage = null, penalties = null, acquiring = null,
      other_fees = null, payout = null, margin = null, margin_pct = null
  where coalesce(t.commission, t.logistics, t.storage, t.penalties, t.acquiring, t.other_fees, t.payout, t.margin, t.margin_pct) is not null
    and exists (
      select 1 from core.account a
      where not exists (select 1 from core.finance_day f where f.account_id = a.id and f.day = t.day));
end
$$;

-- 3. mart.period_compare (0026) with the coverage of core.finance_day.
create or replace function mart.period_compare(p_from date, p_to date, p_marketplace text default 'all')
returns table (
  period        text,          -- 'current' | 'previous'
  period_from   date,
  period_to     date,
  orders_qty    bigint,
  orders_sum    numeric(14,2), -- at the seller price (предельная цена), 0022
  orders_sum_buyer numeric(14,2), -- at the buyer price («Обычные»); null unless every day has it
  orders_unpriced_qty bigint,     -- units without a seller price: orders_sum partial, drr null (0022)
  cancels_qty   bigint,
  buyouts_qty   bigint,
  buyouts_sum   numeric(14,2),
  returns_qty   bigint,
  returns_sum   numeric(14,2),
  ad_spend      numeric(14,2),
  ad_orders     bigint,
  drr           numeric,       -- round(x, 4), unbounded; null while orders_unpriced_qty > 0
  drr_buyouts   numeric,
  drr_buyer     numeric,       -- ad_spend / orders_sum_buyer
  payout        numeric(14,2), -- null unless core.finance_day has every cabinet day (0026, 0028)
  cogs          numeric(14,2),
  margin        numeric(14,2),
  margin_pct    numeric
)
language plpgsql
stable
set search_path = ''
as $$
#variable_conflict use_column
declare
  len integer;
  n_cab integer;        -- mart rows expected per calendar day
begin
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'mart.period_compare: need from <= to (got % .. %)', p_from, p_to
      using errcode = '22023';
  end if;
  len := p_to - p_from + 1;
  if len > 366 then
    raise exception 'mart.period_compare: period longer than 366 days (%)', len using errcode = '22023';
  end if;
  if p_marketplace is null or p_marketplace not in ('all', 'wb', 'ozon') then
    raise exception 'mart.period_compare: marketplace must be all, wb or ozon' using errcode = '22023';
  end if;

  select count(*)::integer into n_cab from core.account a
  where p_marketplace = 'all' or a.marketplace = p_marketplace::core.marketplace;

  return query
  with periods (period, period_from, period_to) as (
    values ('current'::text, p_from, p_to),
           ('previous'::text, p_from - len, p_from - 1)
  ),
  days as (
    -- A row not recomputed since 0022 (counter null) has no seller-price base: every unit is
    -- unpriced and its old orders_sum (WB finishedPrice) is not used.
    select t.day, t.orders_qty, case when t.orders_unpriced_qty is null then 0 else t.orders_sum end as orders_sum,
           t.orders_sum_buyer, coalesce(t.orders_unpriced_qty, t.orders_qty) as orders_unpriced_qty, t.cancels_qty, t.buyouts_qty, t.buyouts_sum,
           t.returns_qty, t.returns_sum, t.ad_spend, t.ad_orders, t.payout, t.cogs, t.margin
    from mart.total_day t
    where p_marketplace = 'all' and t.day between p_from - len and p_to
    union all
    select a.day, a.orders_qty, case when a.orders_unpriced_qty is null then 0 else a.orders_sum end,
           a.orders_sum_buyer, coalesce(a.orders_unpriced_qty, a.orders_qty), a.cancels_qty, a.buyouts_qty, a.buyouts_sum,
           a.returns_qty, a.returns_sum, a.ad_spend, a.ad_orders, a.payout, a.cogs, a.margin
    from mart.account_day a
    where p_marketplace <> 'all' and a.marketplace = p_marketplace::core.marketplace
      and a.day between p_from - len and p_to
  ),
  -- Cost price and report coverage per known cabinet and day (core.account x days of the
  -- period), whatever table the sums come from. A row of a cabinet missing from core.account
  -- never counts; mart.account_day has one row per (day, account_id) at most. A day counts as
  -- reported only by core.finance_day (0028), never by a non-null mart payout.
  cab as (
    select p.period, count(a.cogs) as n_cogs, count(a.margin) as n_margin, count(fd.day) as n_fin
    from periods p
    cross join lateral generate_series(p.period_from, p.period_to, interval '1 day') as g(d)
    join core.account acc
      on p_marketplace = 'all' or acc.marketplace = p_marketplace::core.marketplace
    left join mart.account_day a
      on a.account_id = acc.id and a.day = g.d::date
    left join core.finance_day fd
      on fd.account_id = acc.id and fd.day = g.d::date
    group by p.period
  ),
  sums as (
    select p.period, p.period_from, p.period_to,
           coalesce(sum(d.orders_qty), 0)::bigint          as orders_qty,
           coalesce(sum(d.orders_sum), 0)::numeric(14,2)   as orders_sum,
           -- A day without the buyer price of every order would show part of the sum as all of it.
           case when count(d.day) = count(d.orders_sum_buyer)
                then coalesce(sum(d.orders_sum_buyer), 0) end::numeric(14,2) as orders_sum_buyer,
           coalesce(sum(d.orders_unpriced_qty), 0)::bigint as orders_unpriced_qty,
           coalesce(sum(d.cancels_qty), 0)::bigint         as cancels_qty,
           coalesce(sum(d.buyouts_qty), 0)::bigint         as buyouts_qty,
           coalesce(sum(d.buyouts_sum), 0)::numeric(14,2)  as buyouts_sum,
           coalesce(sum(d.returns_qty), 0)::bigint         as returns_qty,
           coalesce(sum(d.returns_sum), 0)::numeric(14,2)  as returns_sum,
           coalesce(sum(d.ad_spend), 0)::numeric(14,2)     as ad_spend,
           coalesce(sum(d.ad_orders), 0)::bigint           as ad_orders,
           count(d.payout)                                 as n_payout,
           sum(d.payout)                                   as payout_sum,
           -- Partial cost data would show part of the margin as the whole period's margin.
           count(d.cogs)                                   as n_cogs,
           count(d.margin)                                 as n_margin,
           sum(d.cogs)                                     as cogs_sum,
           sum(d.margin)                                   as margin_sum
    from periods p
    left join days d on d.day between p.period_from and p.period_to
    group by p.period, p.period_from, p.period_to
  )
  , full_cost as (
    select s.*,
           -- Rows expected in the summed table: one per day ('all'), one per cabinet and day.
           -- 0026, 0028: a day without a loaded report would show part of the period's payout
           -- as all of it – every cabinet day in core.finance_day and a mart row with a payout.
           case when n_cab > 0 and c.n_fin = len * n_cab
                 and s.n_payout = len * (case when p_marketplace = 'all' then 1 else n_cab end)
                then coalesce(s.payout_sum, 0) end::numeric(14,2) as payout,
           case when n_cab > 0 and c.n_cogs = len * n_cab
                 and s.n_cogs = len * (case when p_marketplace = 'all' then 1 else n_cab end)
                then s.cogs_sum end::numeric(14,2)      as cogs,
           case when n_cab > 0 and c.n_margin = len * n_cab and c.n_fin = len * n_cab
                 and s.n_margin = len * (case when p_marketplace = 'all' then 1 else n_cab end)
                then s.margin_sum end::numeric(14,2)    as margin
    from sums s join cab c on c.period = s.period
  )
  select s.period, s.period_from, s.period_to,
         s.orders_qty, s.orders_sum, s.orders_sum_buyer, s.orders_unpriced_qty, s.cancels_qty, s.buyouts_qty, s.buyouts_sum,
         s.returns_qty, s.returns_sum, s.ad_spend, s.ad_orders,
         -- A partial seller-price base gives no ДРР.
         case when s.orders_unpriced_qty = 0 then round(s.ad_spend / nullif(s.orders_sum, 0), 4) end,
         round(s.ad_spend / nullif(s.buyouts_sum, 0), 4),
         round(s.ad_spend / nullif(s.orders_sum_buyer, 0), 4),
         s.payout, s.cogs, s.margin,
         round(s.margin / nullif(s.buyouts_sum, 0), 4)
  from full_cost s
  order by s.period;
end
$$;

revoke all on function mart.period_compare(date, date, text) from public;
grant execute on function mart.period_compare(date, date, text) to mpdash_app, mpdash_read;
