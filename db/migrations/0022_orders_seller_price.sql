-- 0022: orders at «предельная цена» – the price the seller sets, before SPP and marketplace
-- discounts and before commission (docs/architecture.md 2.6).
-- core.order_line keeps both bases; the mart has orders_sum / drr at the seller price and the
-- second base «Обычные» (what the buyer paid) as orders_sum_buyer / drr_buyer.
--   price_seller    – WB sellerPrice of the order feed; Ozon financial_data.products[].price × quantity
--   price_with_disc – WB priceWithDisc of statistics orders (the seller price when the feed has none)
--   price_buyer     – WB finishedPrice; Ozon customer_price × quantity (null when Ozon gives none)
--   orders_unpriced_qty (mart) – ordered units without any seller price: the sum is partial and
--                     drr is null while it is above 0.
--
-- History written before 0022: this file is DDL
-- only – nullable columns without a default (catalog-only ALTERs, no table rewrite), no UPDATE
-- of the history, nothing copied between columns. What the new columns mean on old rows:
--   core.order_line – price_seller and price_with_disc are null: the line is «без предельной
--          цены» (WB before 0022 kept only finishedPrice in price_buyer; Ozon kept products[].price
--          there: the next ozon.postings runs write the seller price of the lines they read);
--          mart.ts counts it in orders_unpriced_qty from the row data on every recompute;
--   mart.* – orders_unpriced_qty null = a row not recomputed since 0022: its orders_sum is the
--          old base (WB finishedPrice). Readers take such a row as fully unpriced (unpriced =
--          orders_qty, orders_sum 0, so drr null): period_compare below and
--          packages/queries/src/metrics.ts (MART_ORDERS_SUM, MART_UNPRICED). A recompute writes
--          the real counter.
-- Re-backfill after the deploy: docs/architecture.md 2.6 «Повторный бэкфилл после 0022»; WB
-- lines older than ~89 days stay «без предельной цены» (the API gives no older orders).
--
-- Locks: ADD COLUMN takes ACCESS EXCLUSIVE for a catalog change only; lock_timeout
-- gives up after 5 s instead of queueing behind a long reader while core.order_line is already
-- locked; the whole file is one transaction (worker migrate, migrate.sh psql -1), a failure
-- rolls everything back and a rerun starts over. No statement here reads or writes table rows,
-- so there is no long statement to time out. Idempotent: «if not exists» on every column,
-- the function is dropped and created again.
set local role mpdash_owner;
set local lock_timeout = '5s';

alter table core.order_line add column if not exists price_seller numeric(14,2);
alter table core.order_line add column if not exists price_with_disc numeric(14,2);
comment on column core.order_line.price_seller is
  'Line total at the seller price (предельная цена): WB sellerPrice (order feed), Ozon financial_data.products[].price x quantity; null on lines written before 0022';
comment on column core.order_line.price_with_disc is
  'WB priceWithDisc of statistics orders: the seller price when the order feed gave none';
comment on column core.order_line.price_buyer is
  'Line total paid by the buyer («Обычные»): WB finishedPrice, Ozon customer_price x quantity; null if unknown';

alter table mart.product_day add column if not exists orders_sum_buyer numeric(14,2);
alter table mart.product_day add column if not exists drr_buyer numeric(12,4);
alter table mart.product_day add column if not exists orders_unpriced_qty integer;
alter table mart.account_day add column if not exists orders_sum_buyer numeric(14,2);
alter table mart.account_day add column if not exists drr_buyer numeric(12,4);
alter table mart.account_day add column if not exists orders_unpriced_qty integer;
alter table mart.total_day add column if not exists orders_sum_buyer numeric(14,2);
alter table mart.total_day add column if not exists drr_buyer numeric(12,4);
alter table mart.total_day add column if not exists orders_unpriced_qty integer;
comment on column mart.product_day.orders_sum is
  'Orders at the seller price: Σ coalesce(price_seller, price_with_disc) of the lines that have one';
comment on column mart.product_day.orders_unpriced_qty is
  'Ordered units without a seller price: orders_sum partial and drr null while above 0; null = row not recomputed since 0022 (read as all units unpriced, orders_sum 0)';
comment on column mart.product_day.orders_sum_buyer is 'Orders at the buyer price; null unless every order line has price_buyer';
comment on column mart.product_day.drr_buyer is 'ad_spend / nullif(orders_sum_buyer, 0)';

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
