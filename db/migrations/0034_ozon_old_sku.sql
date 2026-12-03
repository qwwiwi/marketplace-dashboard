-- 0034: sales under an old Ozon sku belong to the product with the same article.
--
-- Ozon gives a product a new sku when its card is made again or its scheme changes. A posting of the
-- old one names the article (offer_id) too; accruals, returns, analytics and stocks only the sku.
--
--   core.order_line.offer_id   the article the posting names. Kept, because the product may be loaded
--     later than the posting. Rows without a product get it here from the stored answer they came
--     from (raw_id); the next ozon.products (or postings) run links them. Any other row gets it on
--     its next load.
--   core.product.listed        false: an Ozon product that was not in the last complete product list
--     (archived or deleted). Of two products with one article the listed one has it.
--   core.product_ref 'ozon_sku_old'   a sku no card names, remembered by the article of its postings.
--     'ozon_sku' (named by a card) always goes first.
--   ops.backfill_task.rev, retry_at   the months of linked rows are queued as 'mart.recompute' in the
--     transaction that links them. rev: how often the window was asked for again, so that a run does
--     not end a task that was asked for meanwhile. retry_at: a failed recompute is not tried before.
--
-- The columns have no or a constant default: no row is rewritten by them. lock_timeout: a run that
-- cannot get a lock fails in 5 s and rolls back. Idempotent.
set local lock_timeout = '5s';
set local role mpdash_owner;

alter table core.order_line add column if not exists offer_id text;
comment on column core.order_line.offer_id is 'Ozon: the article (offer_id) the posting names for the sku of order_key; null for WB';

alter table core.product add column if not exists listed boolean not null default true;
comment on column core.product.listed is 'false: not in the last complete Ozon product list (archived or deleted there)';

alter table ops.backfill_task add column if not exists rev integer not null default 0;
alter table ops.backfill_task add column if not exists retry_at timestamptz;
comment on column ops.backfill_task.rev is 'How often the window was asked for again; a run ends the task only when it is unchanged';
comment on column ops.backfill_task.retry_at is 'mart.recompute that did not go through: not tried before this time';

alter table core.product_ref drop constraint if exists product_ref_ref_type_check;
alter table core.product_ref add constraint product_ref_ref_type_check check (ref_type in
  ('wb_nm', 'wb_chrt', 'wb_barcode', 'ozon_product_id', 'ozon_sku', 'ozon_sku_old', 'ozon_offer_id'));

-- The answers come bare, as {"result": {"postings": [...]}} or as {"result": [...]}. Without planner
-- statistics (a database just restored) the rows would be joined one by one, in quadratic time.
set local enable_nestloop = off;
update core.order_line o
set offer_id = x.offer_id
from (
  select r.id as raw_id, r.account_id, (p ->> 'posting_number') || ':' || (i ->> 'sku') as order_key, min(i ->> 'offer_id') as offer_id
  from raw.api_response r
  cross join lateral (select case when r.payload ? 'result' then r.payload -> 'result' else r.payload end as body) b
  cross join lateral (select case when jsonb_typeof(b.body) = 'array' then b.body else b.body -> 'postings' end as list) l
  cross join lateral jsonb_array_elements(case when jsonb_typeof(l.list) = 'array' then l.list else '[]' end) p
  cross join lateral jsonb_array_elements(case when jsonb_typeof(p -> 'products') = 'array' then p -> 'products' else '[]' end) i
  where r.source = 'ozon'
    and r.id in (select raw_id from core.order_line where marketplace = 'ozon' and product_id is null and offer_id is null)
  group by 1, 2, 3
) x
where o.marketplace = 'ozon' and o.product_id is null and o.offer_id is null
  and o.raw_id = x.raw_id and o.account_id = x.account_id and o.order_key = x.order_key
  and x.offer_id <> '';
set local enable_nestloop = default;
