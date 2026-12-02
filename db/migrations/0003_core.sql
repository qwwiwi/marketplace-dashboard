-- 0003: core layer – unified WB + Ozon model (docs/architecture.md 2.4). Idempotent.
set local role mpdash_owner;

do $$
begin
  if not exists (
    select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'core' and t.typname = 'marketplace'
  ) then
    create type core.marketplace as enum ('wb','ozon');
  end if;
end
$$;

create table if not exists core.account (            -- seller cabinet; Ozon Performance belongs to the Ozon account
  id           smallserial primary key,
  marketplace  core.marketplace not null,
  name         text not null,
  external_id  text,                    -- Ozon Client-Id; WB seller id (sid) if needed
  unique (marketplace, external_id)
);

create table if not exists core.product (            -- WB nmID / Ozon product_id
  id            bigserial primary key,
  account_id    smallint not null references core.account(id),
  marketplace   core.marketplace not null,
  external_id   text not null,
  offer_id      text,                   -- WB vendorCode / Ozon offer_id (seller article)
  title         text,
  brand         text,
  category      text,
  item_id       bigint,                 -- -> app.item (cross-marketplace grouping)
  is_archived   boolean not null default false,
  updated_at    timestamptz not null default now(),
  raw_id        bigint,
  unique (account_id, external_id)
);

create table if not exists core.product_ref (        -- any identifier met in other APIs -> product
  account_id  smallint not null,
  ref_type    text not null check (ref_type in
              ('wb_nm','wb_chrt','wb_barcode','ozon_product_id','ozon_sku','ozon_offer_id')),
  ref_value   text not null,
  product_id  bigint not null references core.product(id),
  primary key (account_id, ref_type, ref_value)
);

create table if not exists core.order_line (         -- one ordered unit / position
  id              bigserial primary key,
  account_id      smallint not null,
  marketplace     core.marketplace not null,
  order_key       text not null,        -- WB srid / Ozon posting_number||':'||sku
  product_id      bigint references core.product(id),
  ordered_at      timestamptz not null,
  scheme          text,                 -- FBW/FBS/DBS (WB), FBO/FBS/rFBS (Ozon)
  warehouse       text,
  region          text,
  quantity        integer not null,
  price_full      numeric(14,2),        -- before seller discount (WB totalPrice)
  price_buyer     numeric(14,2),        -- buyer price (WB finishedPrice / Ozon price)
  status          text not null,        -- ordered|cancelled|delivered|returned
  cancelled_at    timestamptz,
  source_updated  timestamptz,          -- WB lastChangeDate / Ozon status change
  raw_id          bigint,
  unique (account_id, order_key)
);

create table if not exists core.sale_event (         -- buyout or return
  id            bigserial primary key,
  account_id    smallint not null,
  marketplace   core.marketplace not null,
  event_key     text not null,          -- WB saleID / Ozon accrual or return id
  event_type    text not null check (event_type in ('sale','return')),
  product_id    bigint references core.product(id),
  order_key     text,
  event_at      timestamptz not null,
  quantity      integer not null,
  amount_buyer  numeric(14,2),          -- signed: return < 0
  amount_payout numeric(14,2),          -- preliminary payout (WB forPay)
  raw_id        bigint,
  unique (account_id, event_key)
);

create table if not exists core.stock_snapshot (     -- hourly overwrite, one row per day kept
  account_id         smallint not null,
  product_id         bigint not null references core.product(id),
  warehouse          text not null,
  snapshot_date      date not null,
  snapshot_at        timestamptz not null,
  available          integer not null,
  in_way_to_client   integer,
  in_way_from_client integer,
  reserved           integer,
  raw_id             bigint,
  primary key (account_id, product_id, warehouse, snapshot_date)
);

create table if not exists core.finance_line (       -- unified ledger: one line = one money component
  id             bigserial primary key,
  account_id     smallint not null,
  marketplace    core.marketplace not null,
  line_key       text not null,         -- WB rrdId||':'||field / Ozon accrual key||':'||component
  operation_date date not null,
  report_id      text,                  -- WB reportId
  category       text not null check (category in (
                   'sale','return','commission','logistics','reverse_logistics','storage',
                   'acceptance','penalty','acquiring','advertising','compensation','deduction','other')),
  source_type    text not null,         -- original field / accrual type name
  product_id     bigint references core.product(id),
  order_key      text,
  quantity       integer,
  amount         numeric(14,2) not null,
  raw_id         bigint,
  unique (account_id, line_key)
);

create table if not exists core.ad_campaign (
  account_id    smallint not null,
  marketplace   core.marketplace not null,
  campaign_id   text not null,
  name          text,
  type          text,
  status        text,                   -- active|paused|finished|other
  payment_model text,                   -- cpm|cpc|cpo|other
  created_at    timestamptz,
  updated_at    timestamptz,
  raw_id        bigint,
  primary key (account_id, campaign_id)
);

create table if not exists core.ad_stat_daily (      -- per campaign, day and product ('' = campaign total)
  account_id      smallint not null,
  campaign_id     text not null,
  stat_date       date not null,
  product_key     text not null default '',
  product_id      bigint references core.product(id),
  conversion_type text not null default 'direct',  -- WB v4: direct|associated|multicard
  views           bigint,
  clicks          bigint,
  add_to_cart     bigint,
  orders          integer,
  orders_amount   numeric(14,2),
  spend           numeric(14,2) not null,
  raw_id          bigint,
  primary key (account_id, campaign_id, stat_date, product_key, conversion_type)
);

create table if not exists core.funnel_daily (       -- WB sales-funnel history, Ozon analytics/data
  account_id     smallint not null,
  product_id     bigint not null references core.product(id),
  stat_date      date not null,
  views          bigint,                -- WB openCount / Ozon hits_view
  add_to_cart    bigint,
  orders         integer,
  orders_amount  numeric(14,2),
  buyouts        integer,               -- WB: attributed to order date
  buyouts_amount numeric(14,2),
  raw_id         bigint,
  primary key (account_id, product_id, stat_date)
);

create table if not exists core.review (
  account_id   smallint not null,
  review_id    text not null,
  product_id   bigint references core.product(id),
  created_at   timestamptz not null,
  rating       smallint,
  text         text,                    -- untrusted third-party text
  is_answered  boolean,
  raw_id       bigint,
  primary key (account_id, review_id)
);

create table if not exists core.price_snapshot (     -- optional, nightly
  account_id     smallint not null,
  product_id     bigint not null references core.product(id),
  snapshot_date  date not null,
  price          numeric(14,2),
  price_discount numeric(14,2),
  primary key (account_id, product_id, snapshot_date)
);
