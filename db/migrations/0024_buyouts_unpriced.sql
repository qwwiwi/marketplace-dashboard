-- 0024: buyouts and returns without a buyer price. WB answers
-- finishedPrice 0 for a while: the price is unknown, not 0 RUB. The mart counts such units, so
-- readers show buyouts_sum / returns_sum as partial and give no drr_buyouts and margin_pct.
--   buyouts_unpriced_qty – sold units without a buyer price (amount_buyer null; WB also 0)
--   returns_unpriced_qty – the same for returned units
--
-- DDL only, as 0022: nullable columns without a default (catalog-only ALTERs), no UPDATE: an ALTER
-- keeps readers out of the marts until the transaction ends. The old WB buyouts are marked in a
-- file of their own, 0030. Null = a row not recomputed since and not marked there (Ozon, or
-- nothing sold): readers take it as 0. mart.period_compare is not changed: the query layer reads
-- the counters itself (packages/queries/src/summary.ts). Table grants of 0007 cover the new
-- columns. lock_timeout gives up after 5 s; idempotent.
set local role mpdash_owner;
set local lock_timeout = '5s';

alter table mart.product_day add column if not exists buyouts_unpriced_qty integer;
alter table mart.product_day add column if not exists returns_unpriced_qty integer;
alter table mart.account_day add column if not exists buyouts_unpriced_qty integer;
alter table mart.account_day add column if not exists returns_unpriced_qty integer;
alter table mart.total_day add column if not exists buyouts_unpriced_qty integer;
alter table mart.total_day add column if not exists returns_unpriced_qty integer;
comment on column mart.product_day.buyouts_unpriced_qty is
  'Sold units without a buyer price: buyouts_sum partial, drr_buyouts and margin_pct null while above 0; null = row not recomputed since 0024, no unpriced units';
comment on column mart.product_day.returns_unpriced_qty is
  'Returned units without a buyer price: returns_sum partial while above 0; null = row not recomputed since 0024, no unpriced units';
