-- Summary of a local live run (scripts/local-live-run.sh). Counts, dates, job statuses and
-- error messages from the closed code list only: no payloads, headers or keys are selected.
--   psql ... [-v since_id=N] -f scripts/local-live-summary.sql
-- since_id: errors are shown for ops.sync_run rows after it (default 0 = all).
\pset pager off
\pset footer off
\if :{?since_id}
\else
  \set since_id 0
\endif
set default_transaction_read_only = on;

\echo
\echo '== Таблицы: число строк и глубина данных (даты по Москве)'
select 'raw.api_response' as "table", count(*) as rows,
       min((fetched_at at time zone 'Europe/Moscow')::date) as min_date,
       max((fetched_at at time zone 'Europe/Moscow')::date) as max_date
from raw.api_response
union all select 'core.account', count(*), null, null from core.account
union all select 'core.product', count(*), null, null from core.product
union all select 'core.product_ref', count(*), null, null from core.product_ref
union all
select 'core.order_line', count(*), min((ordered_at at time zone 'Europe/Moscow')::date),
       max((ordered_at at time zone 'Europe/Moscow')::date)
from core.order_line
union all
select 'core.sale_event', count(*), min((event_at at time zone 'Europe/Moscow')::date),
       max((event_at at time zone 'Europe/Moscow')::date)
from core.sale_event
union all select 'core.stock_snapshot', count(*), min(snapshot_date), max(snapshot_date) from core.stock_snapshot
union all select 'core.finance_line', count(*), min(operation_date), max(operation_date) from core.finance_line
union all select 'core.finance_day', count(*), min(day), max(day) from core.finance_day
union all
select 'core.ad_campaign', count(*), min((created_at at time zone 'Europe/Moscow')::date),
       max((created_at at time zone 'Europe/Moscow')::date)
from core.ad_campaign
union all select 'core.ad_stat_daily', count(*), min(stat_date), max(stat_date) from core.ad_stat_daily
union all select 'core.funnel_daily', count(*), min(stat_date), max(stat_date) from core.funnel_daily
union all
select 'core.review', count(*), min((created_at at time zone 'Europe/Moscow')::date),
       max((created_at at time zone 'Europe/Moscow')::date)
from core.review
union all select 'core.price_snapshot', count(*), min(snapshot_date), max(snapshot_date) from core.price_snapshot
union all select 'mart.product_day', count(*), min(day), max(day) from mart.product_day
union all select 'mart.account_day', count(*), min(day), max(day) from mart.account_day
union all select 'mart.total_day', count(*), min(day), max(day) from mart.total_day
union all
select 'ops.sync_run', count(*), min((started_at at time zone 'Europe/Moscow')::date),
       max((started_at at time zone 'Europe/Moscow')::date)
from ops.sync_run
union all select 'ops.sync_cursor', count(*), null, null from ops.sync_cursor
union all select 'ops.backfill_task', count(*), min(window_from), max(window_to) from ops.backfill_task
union all select 'ops.key_status', count(*), null, null from ops.key_status
union all select 'ops.ingest_unit', count(*), min((fetched_at at time zone 'Europe/Moscow')::date),
       max((fetched_at at time zone 'Europe/Moscow')::date) from ops.ingest_unit
union all select 'ops.ingest_batch', count(*), null, null from ops.ingest_batch
union all select 'ops.schema_migration', count(*), null, null from ops.schema_migration;

\echo
\echo '== Сырые ответы по методам (storage и returns хранятся только здесь; даты – когда получены)'
select endpoint, count(*) as rows,
       min((fetched_at at time zone 'Europe/Moscow')::date) as first_fetched,
       max((fetched_at at time zone 'Europe/Moscow')::date) as last_fetched
from raw.api_response
group by endpoint order by endpoint;

\echo
\echo '== Последний запуск каждой задачи'
select distinct on (job) job, mode, status, error as code, http_status as http, rows_raw, rows_upserted,
       to_char(finished_at at time zone 'Europe/Moscow', 'YYYY-MM-DD HH24:MI') as finished_msk
from ops.sync_run
order by job, id desc;

\echo
\echo '== Очередь бэкфилла'
select job, status, count(*) as windows, min(window_from) as window_from, max(window_to) as window_to
from ops.backfill_task
group by job, status order by job, status;

\echo
\echo '== Ошибки этого запуска'
select job, mode, count(*) as runs,
       left(coalesce(ops.sync_error_message(error, http_status),
                     case when source = 'qa' then 'проверка качества не пройдена'
                          else 'запуск не выполнен полностью' end), 120) as message
from ops.sync_run
where id > :since_id and status in ('error', 'partial')
group by job, mode, message
order by job, mode, message;
