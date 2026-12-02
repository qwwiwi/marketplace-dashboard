-- 0010: mart.period_compare(from, to, marketplace) – a period and the previous period of the
-- same length (docs/architecture.md 2.6, 5.3 `compare`). Not stored; computed from
-- mart.total_day ('all') or mart.account_day ('wb' / 'ozon'). Idempotent.
--
-- SECURITY INVOKER (default): the caller's grants and RLS on mart apply. search_path = ''.
-- Ratios are recomputed from the period sums, never averaged over days, rounded to 4
-- digits as unbounded numeric (a tiny denominator must not overflow and abort the call).
-- cogs / margin are null unless the period is complete: every calendar day has them in
-- one mart.account_day row for every cabinet in scope (all cabinets of core.account for
-- 'all', those of the marketplace for 'wb'/'ozon'), and for 'all' also in the
-- mart.total_day row of that day. A missing day or cabinet is treated like a day without
-- cost price, so a partial margin is never shown as the period's margin.
set local role mpdash_owner;

drop function if exists mart.period_compare(date, date, text);
create function mart.period_compare(p_from date, p_to date, p_marketplace text default 'all')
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
  -- Cost price coverage per cabinet and day, whatever table the sums come from.
  cab as (
    select p.period, count(a.cogs) as n_cogs, count(a.margin) as n_margin
    from periods p
    left join mart.account_day a
      on a.day between p.period_from and p.period_to
     and (p_marketplace = 'all' or a.marketplace = p_marketplace::core.marketplace)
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
