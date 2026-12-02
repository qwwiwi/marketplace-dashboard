-- 0008: indexes on FK / filter columns, connection limits,
-- RLS-respecting status view. Idempotent.
--
-- Rules: index every foreign key column that is not the
-- leading column of another index; index the columns the worker and the query layer filter
-- by; cap connections per role; views must not bypass RLS (security_invoker).

-- Connection budget: db max_connections = 60 (deploy/compose.yml), GoTrue pool 10,
-- PostgREST pool 2, Supabase internals and psql sessions take the rest.
alter role mpdash_sync connection limit 5;
alter role mpdash_app  connection limit 10;
alter role mpdash_read connection limit 10;
-- A crashed client must not hold locks or a snapshot forever.
alter role mpdash_sync set idle_in_transaction_session_timeout = '5min';
alter role mpdash_app  set idle_in_transaction_session_timeout = '60s';
alter role mpdash_read set idle_in_transaction_session_timeout = '30s';

set local role mpdash_owner;

-- Foreign keys without a covering index (checked by healthcheck.sh).
create index if not exists product_ref_product_idx    on core.product_ref (product_id);
create index if not exists order_line_product_idx     on core.order_line (product_id, ordered_at);
create index if not exists sale_event_product_idx     on core.sale_event (product_id, event_at);
create index if not exists stock_snapshot_product_idx on core.stock_snapshot (product_id, snapshot_date);
create index if not exists finance_line_product_idx   on core.finance_line (product_id, operation_date);
create index if not exists ad_stat_daily_product_idx  on core.ad_stat_daily (product_id, stat_date);
create index if not exists funnel_daily_product_idx   on core.funnel_daily (product_id, stat_date);
create index if not exists review_product_idx         on core.review (product_id, created_at);
create index if not exists price_snapshot_product_idx on core.price_snapshot (product_id, snapshot_date);
create index if not exists api_key_created_by_idx     on app.api_key (created_by);

-- Date-range filters: the worker recomputes mart for a range of days, screens filter by period.
create index if not exists order_line_ordered_idx       on core.order_line (account_id, ordered_at);
create index if not exists sale_event_event_idx         on core.sale_event (account_id, event_at);
create index if not exists finance_line_operation_idx   on core.finance_line (account_id, operation_date);
create index if not exists ad_stat_daily_date_idx       on core.ad_stat_daily (account_id, stat_date);
create index if not exists funnel_daily_date_idx        on core.funnel_daily (account_id, stat_date);
create index if not exists review_created_idx           on core.review (account_id, created_at);
-- Product daily series: /products/{id}/daily, get_daily_series.
create index if not exists product_day_product_idx      on mart.product_day (product_id, day);

-- ops.sync_status: security_invoker, so RLS and grants of the caller apply. The reader
-- roles get exactly the view's columns of ops.sync_run (no counters, no windows).
alter view ops.sync_status set (security_invoker = true);
grant usage on schema ops to mpdash_app, mpdash_read;
grant select (source, job, status, started_at, finished_at, error) on ops.sync_run to mpdash_app, mpdash_read;
drop policy if exists mpdash_app_select on ops.sync_run;
create policy mpdash_app_select on ops.sync_run for select to mpdash_app using (true);
drop policy if exists mpdash_read_select on ops.sync_run;
create policy mpdash_read_select on ops.sync_run for select to mpdash_read using (true);
