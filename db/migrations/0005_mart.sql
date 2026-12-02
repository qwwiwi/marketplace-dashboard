-- 0005: mart layer – daily showcases (docs/architecture.md 2.6). Idempotent.
-- Plain tables; the worker (M2) recomputes a date range in one transaction.
-- mart.period_compare() is part of the query layer work (M2/M3), not created here.
set local role mpdash_owner;

create table if not exists mart.product_day (
  day            date not null,
  account_id     smallint not null,
  product_id     bigint not null,
  marketplace    core.marketplace not null,
  orders_qty     integer not null default 0,        -- core.order_line by ordered_at
  orders_sum     numeric(14,2) not null default 0,
  cancels_qty    integer not null default 0,
  buyouts_qty    integer not null default 0,        -- core.sale_event 'sale' by event_at
  buyouts_sum    numeric(14,2) not null default 0,
  returns_qty    integer not null default 0,        -- core.sale_event 'return'
  returns_sum    numeric(14,2) not null default 0,
  views          bigint,                            -- core.funnel_daily
  add_to_cart    bigint,
  ad_spend       numeric(14,2) not null default 0,  -- core.ad_stat_daily, conversion_type = 'direct'
  ad_orders      integer not null default 0,
  ad_orders_sum  numeric(14,2) not null default 0,
  drr            numeric(12,4),                     -- ad_spend / nullif(orders_sum, 0)
  drr_buyouts    numeric(12,4),                     -- ad_spend / nullif(buyouts_sum, 0)
  commission     numeric(14,2) not null default 0,  -- core.finance_line by category
  logistics      numeric(14,2) not null default 0,
  storage        numeric(14,2) not null default 0,
  penalties      numeric(14,2) not null default 0,
  acquiring      numeric(14,2) not null default 0,
  other_fees     numeric(14,2) not null default 0,
  payout         numeric(14,2) not null default 0,  -- finance_line without 'advertising'
  cogs           numeric(14,2),                     -- null while cost price is unknown
  margin         numeric(14,2),                     -- payout - ad_spend - cogs
  margin_pct     numeric(12,4),                     -- margin / nullif(buyouts_sum, 0)
  computed_at    timestamptz not null default now(),
  primary key (day, account_id, product_id)
);

-- Same per cabinet plus costs without a product (storage, ads without breakdown).
create table if not exists mart.account_day (
  day                    date not null,
  account_id             smallint not null,
  marketplace            core.marketplace not null,
  orders_qty             integer not null default 0,
  orders_sum             numeric(14,2) not null default 0,
  cancels_qty            integer not null default 0,
  buyouts_qty            integer not null default 0,
  buyouts_sum            numeric(14,2) not null default 0,
  returns_qty            integer not null default 0,
  returns_sum            numeric(14,2) not null default 0,
  views                  bigint,
  add_to_cart            bigint,
  ad_spend               numeric(14,2) not null default 0,
  ad_orders              integer not null default 0,
  ad_orders_sum          numeric(14,2) not null default 0,
  drr                    numeric(12,4),
  drr_buyouts            numeric(12,4),
  commission             numeric(14,2) not null default 0,
  logistics              numeric(14,2) not null default 0,
  storage                numeric(14,2) not null default 0,
  penalties              numeric(14,2) not null default 0,
  acquiring              numeric(14,2) not null default 0,
  other_fees             numeric(14,2) not null default 0,
  payout                 numeric(14,2) not null default 0,
  cogs                   numeric(14,2),
  margin                 numeric(14,2),
  margin_pct             numeric(12,4),
  storage_unallocated    numeric(14,2) not null default 0,  -- storage without a product
  ad_spend_unallocated   numeric(14,2) not null default 0,  -- ads without product breakdown
  computed_at            timestamptz not null default now(),
  primary key (day, account_id)
);

-- Sum over marketplaces.
create table if not exists mart.total_day (
  day                    date primary key,
  orders_qty             integer not null default 0,
  orders_sum             numeric(14,2) not null default 0,
  cancels_qty            integer not null default 0,
  buyouts_qty            integer not null default 0,
  buyouts_sum            numeric(14,2) not null default 0,
  returns_qty            integer not null default 0,
  returns_sum            numeric(14,2) not null default 0,
  views                  bigint,
  add_to_cart            bigint,
  ad_spend               numeric(14,2) not null default 0,
  ad_orders              integer not null default 0,
  ad_orders_sum          numeric(14,2) not null default 0,
  drr                    numeric(12,4),
  drr_buyouts            numeric(12,4),
  commission             numeric(14,2) not null default 0,
  logistics              numeric(14,2) not null default 0,
  storage                numeric(14,2) not null default 0,
  penalties              numeric(14,2) not null default 0,
  acquiring              numeric(14,2) not null default 0,
  other_fees             numeric(14,2) not null default 0,
  payout                 numeric(14,2) not null default 0,
  cogs                   numeric(14,2),
  margin                 numeric(14,2),
  margin_pct             numeric(12,4),
  computed_at            timestamptz not null default now()
);
