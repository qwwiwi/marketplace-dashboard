-- 0032: stocks of the seller's own warehouses (Ozon FBS) beside the ones of the marketplace.
--
--   core.stock_snapshot.seller_warehouse   true: a warehouse of the seller (job ozon.stocks_fbs);
--     false: a warehouse of the marketplace, as every row before. It is a part of the primary key:
--     a warehouse of the seller may have the name of one of the marketplace.
--   stock_snapshot_kind_idx   the last snapshot of a product is looked up per kind (the two kinds
--     are loaded by two jobs and may stand at different days); replaces stock_snapshot_product_idx.
--
-- The column has a constant default: no row is rewritten. The primary key and the index are built
-- anew while the table is locked: apply through deploy/shared/up.sh, which stops the services
-- first. lock_timeout: a run that cannot get the lock fails in 5 s and rolls back. Idempotent.
set local lock_timeout = '5s';
set local role mpdash_owner;

alter table core.stock_snapshot add column if not exists seller_warehouse boolean not null default false;
comment on column core.stock_snapshot.seller_warehouse is
  'true: a warehouse of the seller (Ozon FBS, ozon.stocks_fbs); false: a warehouse of the marketplace';

do $$
begin
  if not exists (
    select 1 from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
    where c.conrelid = 'core.stock_snapshot'::regclass and c.contype = 'p' and a.attname = 'seller_warehouse'
  ) then
    alter table core.stock_snapshot
      drop constraint stock_snapshot_pkey,
      add constraint stock_snapshot_pkey primary key (account_id, product_id, warehouse, snapshot_date, seller_warehouse);
  end if;
end $$;

create index if not exists stock_snapshot_kind_idx on core.stock_snapshot (product_id, seller_warehouse, snapshot_date);
drop index if exists core.stock_snapshot_product_idx;
