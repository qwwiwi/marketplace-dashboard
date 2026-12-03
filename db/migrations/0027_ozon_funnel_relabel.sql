-- 0027: Ozon funnel rows written by the positional parse.
-- Without Premium Plus /v1/analytics/data returns two values per row – ordered_units,
-- revenue – and the old worker stored them as views and add_to_cart, leaving orders and
-- orders_amount null. Such a row is recognised by exactly that: an Ozon cabinet, orders and
-- orders_amount null, views or add_to_cart set. The ordered units go back to orders; views and
-- add_to_cart become null (unknown without the subscription). orders_amount stays null: the
-- revenue was rounded into the bigint add_to_cart, so the next `ozon.analytics` run (3 months
-- back at most) writes it exactly. Rows older than that keep orders and lose only the wrong
-- views and cart. The marts read views and add_to_cart: recompute after (docs/architecture.md 2.6).
--
-- One UPDATE of core.funnel_daily rows of the Ozon cabinet (row locks only); lock_timeout gives
-- up after 5 s. Runs once: a reapply (MPDASH_MIGRATE_REAPPLY=1) finds the file in
-- ops.schema_migration and changes nothing – a row the fixed worker writes later (Premium Plus
-- with null units and revenue) is never touched.
set local role mpdash_owner;
set local lock_timeout = '5s';

update core.funnel_daily f
set orders = f.views, views = null, add_to_cart = null
from core.account a
where a.id = f.account_id and a.marketplace = 'ozon'
  and f.orders is null and f.orders_amount is null
  and (f.views is not null or f.add_to_cart is not null)
  and not exists (select 1 from ops.schema_migration m where m.version = '0027_ozon_funnel_relabel.sql');
