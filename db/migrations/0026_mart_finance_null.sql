-- 0026: no financial report is not 0 RUB.
-- «К перечислению 0 ₽», «комиссия 0 ₽» and a margin of minus the ad spend were shown for every
-- WB month whose report was not loaded: the marts wrote a missing ledger as 0. Now mart.ts writes
-- the ledger columns of a cabinet day without a loaded report (core.finance_day below) as null;
-- here those columns lose NOT NULL and the default 0, and mart.period_compare gives payout only
-- when every day of the period has it (margin already needs every day). Old mart rows keep
-- their 0 until the recompute (docs/architecture.md 2.6, `worker job mart.recompute`).
--
-- Locks: DROP NOT NULL / DROP DEFAULT are catalog-only (ACCESS EXCLUSIVE for a moment, no table
-- scan); lock_timeout gives up after 5 s instead of queueing behind a long reader; one transaction.
-- Idempotent: dropping an absent NOT NULL or default is a no-op, «if not exists», «on conflict
-- do nothing», the function is dropped and created again.
--
-- core.finance_day: the cabinet days whose financial report is loaded – WB: the days of a report
-- of the ledger period (list dateFrom..dateTo) after its detail was read to the end; Ozon: a
-- day of accruals before today read to an empty last_id. It is the only proof of a loaded day: a
-- report line may come from a walk that failed on a later page. 0028 empties
-- the marts of every other day, the whole history before the upgrade included. A loaded day
-- without lines of a product, or without any line, is 0 (not unknown); any other day is null in
-- the marts. The worker may insert, never delete (0007 rule).
set local role mpdash_owner;
set local lock_timeout = '5s';

create table if not exists core.finance_day (
  account_id  smallint not null references core.account (id),
  day         date not null,
  loaded_at   timestamptz not null default now(),   -- first load of the day's report
  primary key (account_id, day)
);
comment on table core.finance_day is
  'Cabinet days with a loaded financial report (0026): mart ledger columns are null on other days';
alter table core.finance_day enable row level security;
grant select, insert, update on core.finance_day to mpdash_sync;
revoke delete, truncate on core.finance_day from mpdash_sync;
grant select on core.finance_day to mpdash_app, mpdash_read;
drop policy if exists mpdash_sync_all on core.finance_day;
create policy mpdash_sync_all on core.finance_day for all to mpdash_sync using (true) with check (true);
drop policy if exists mpdash_app_select on core.finance_day;
create policy mpdash_app_select on core.finance_day for select to mpdash_app using (true);
drop policy if exists mpdash_read_select on core.finance_day;
create policy mpdash_read_select on core.finance_day for select to mpdash_read using (true);


alter table mart.product_day alter column commission drop not null, alter column commission drop default;
alter table mart.product_day alter column logistics drop not null, alter column logistics drop default;
alter table mart.product_day alter column storage drop not null, alter column storage drop default;
alter table mart.product_day alter column penalties drop not null, alter column penalties drop default;
alter table mart.product_day alter column acquiring drop not null, alter column acquiring drop default;
alter table mart.product_day alter column other_fees drop not null, alter column other_fees drop default;
alter table mart.product_day alter column payout drop not null, alter column payout drop default;
alter table mart.account_day alter column commission drop not null, alter column commission drop default;
alter table mart.account_day alter column logistics drop not null, alter column logistics drop default;
alter table mart.account_day alter column storage drop not null, alter column storage drop default;
alter table mart.account_day alter column penalties drop not null, alter column penalties drop default;
alter table mart.account_day alter column acquiring drop not null, alter column acquiring drop default;
alter table mart.account_day alter column other_fees drop not null, alter column other_fees drop default;
alter table mart.account_day alter column payout drop not null, alter column payout drop default;
alter table mart.account_day alter column storage_unallocated drop not null, alter column storage_unallocated drop default;
alter table mart.total_day alter column commission drop not null, alter column commission drop default;
alter table mart.total_day alter column logistics drop not null, alter column logistics drop default;
alter table mart.total_day alter column storage drop not null, alter column storage drop default;
alter table mart.total_day alter column penalties drop not null, alter column penalties drop default;
alter table mart.total_day alter column acquiring drop not null, alter column acquiring drop default;
alter table mart.total_day alter column other_fees drop not null, alter column other_fees drop default;
alter table mart.total_day alter column payout drop not null, alter column payout drop default;

comment on column mart.product_day.payout is
  'Σ finance_line without category advertising; null on a cabinet day without any financial report line (0026)';
comment on column mart.account_day.payout is
  'Σ finance_line without category advertising; null on a day without any financial report line (0026)';
comment on column mart.total_day.payout is
  'Σ account_day.payout; null while any cabinet day has no financial report (0026)';

drop function if exists mart.period_compare(date, date, text);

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
  payout        numeric(14,2), -- null unless every day has a financial report (0026)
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
           -- 0026: a day without a financial report has payout null; part of the period
           -- would show as the whole period's payout.
           case when n_cab > 0 and count(d.payout) = len * (case when p_marketplace = 'all' then 1 else n_cab end)
                then coalesce(sum(d.payout), 0) end::numeric(14,2) as payout,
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
