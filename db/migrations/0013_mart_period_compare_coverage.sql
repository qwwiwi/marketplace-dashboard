-- 0013: cost coverage of mart.period_compare counted over core.account x calendar days.
-- 0010 counted mart.account_day rows; that table has no FK to core.account,
-- so a row of an unknown cabinet could stand in for a missing known one and a partial
-- margin was shown as the period's margin. Here every (cabinet in scope, day) pair is
-- joined to mart.account_day by account_id and day; only a pair with cogs (margin) counts.
-- Same signature and result as 0010 otherwise. Idempotent (create or replace).
set local role mpdash_owner;

create or replace function mart.period_compare(p_from date, p_to date, p_marketplace text default 'all')
returns table (
  period        text,          -- 'current' | 'previous'
  period_from   date,
  period_to     date,
  orders_qty    bigint,
  orders_sum    numeric(14,2),
  cancels_qty   bigint,
  buyouts_qty   bigint,
  buyouts_sum   numeric(14,2),
  returns_qty   bigint,
  returns_sum   numeric(14,2),
  ad_spend      numeric(14,2),
  ad_orders     bigint,
  drr           numeric,       -- round(x, 4), unbounded
  drr_buyouts   numeric,
  payout        numeric(14,2),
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
    select t.day, t.orders_qty, t.orders_sum, t.cancels_qty, t.buyouts_qty, t.buyouts_sum,
           t.returns_qty, t.returns_sum, t.ad_spend, t.ad_orders, t.payout, t.cogs, t.margin
    from mart.total_day t
    where p_marketplace = 'all' and t.day between p_from - len and p_to
    union all
    select a.day, a.orders_qty, a.orders_sum, a.cancels_qty, a.buyouts_qty, a.buyouts_sum,
           a.returns_qty, a.returns_sum, a.ad_spend, a.ad_orders, a.payout, a.cogs, a.margin
    from mart.account_day a
    where p_marketplace <> 'all' and a.marketplace = p_marketplace::core.marketplace
      and a.day between p_from - len and p_to
  ),
  -- Cost price coverage per known cabinet and day (core.account x days of the period),
  -- whatever table the sums come from. A row of a cabinet missing from core.account never
  -- counts; mart.account_day has one row per (day, account_id) at most.
  cab as (
    select p.period, count(a.cogs) as n_cogs, count(a.margin) as n_margin
    from periods p
    cross join lateral generate_series(p.period_from, p.period_to, interval '1 day') as g(d)
    join core.account acc
      on p_marketplace = 'all' or acc.marketplace = p_marketplace::core.marketplace
    left join mart.account_day a
      on a.account_id = acc.id and a.day = g.d::date
    group by p.period
  ),
  sums as (
    select p.period, p.period_from, p.period_to,
           coalesce(sum(d.orders_qty), 0)::bigint          as orders_qty,
           coalesce(sum(d.orders_sum), 0)::numeric(14,2)   as orders_sum,
           coalesce(sum(d.cancels_qty), 0)::bigint         as cancels_qty,
           coalesce(sum(d.buyouts_qty), 0)::bigint         as buyouts_qty,
           coalesce(sum(d.buyouts_sum), 0)::numeric(14,2)  as buyouts_sum,
           coalesce(sum(d.returns_qty), 0)::bigint         as returns_qty,
           coalesce(sum(d.returns_sum), 0)::numeric(14,2)  as returns_sum,
           coalesce(sum(d.ad_spend), 0)::numeric(14,2)     as ad_spend,
           coalesce(sum(d.ad_orders), 0)::bigint           as ad_orders,
           coalesce(sum(d.payout), 0)::numeric(14,2)       as payout,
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
           case when n_cab > 0 and c.n_cogs = len * n_cab
                 and s.n_cogs = len * (case when p_marketplace = 'all' then 1 else n_cab end)
                then s.cogs_sum end::numeric(14,2)      as cogs,
           case when n_cab > 0 and c.n_margin = len * n_cab
                 and s.n_margin = len * (case when p_marketplace = 'all' then 1 else n_cab end)
                then s.margin_sum end::numeric(14,2)    as margin
    from sums s join cab c on c.period = s.period
  )
  select s.period, s.period_from, s.period_to,
         s.orders_qty, s.orders_sum, s.cancels_qty, s.buyouts_qty, s.buyouts_sum,
         s.returns_qty, s.returns_sum, s.ad_spend, s.ad_orders,
         round(s.ad_spend / nullif(s.orders_sum, 0), 4),
         round(s.ad_spend / nullif(s.buyouts_sum, 0), 4),
         s.payout, s.cogs, s.margin,
         round(s.margin / nullif(s.buyouts_sum, 0), 4)
  from full_cost s
  order by s.period;
end
$$;

revoke all on function mart.period_compare(date, date, text) from public;
grant execute on function mart.period_compare(date, date, text) to mpdash_app, mpdash_read;
