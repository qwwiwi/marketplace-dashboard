-- 0020: indexes for the slow screens of the web app.
-- Idempotent. Plain CREATE INDEX (a migration is one transaction, CONCURRENTLY is not possible
-- in it): while an index is built the table does not accept writes, so the sync worker would
-- wait behind it (and the index build behind its open transaction).
--
-- HOW TO APPLY: only through deploy/shared/up.sh. It stops worker, api, mcp and web before the
-- migrations (up.sh, «The writers of the previous version stop first»), so nothing writes to
-- these tables. A manual run on a live database: stop ALL writers first (worker, api, mcp, web);
-- the lock_timeout below makes a run that cannot get its table lock fail in 5 s (the whole
-- migration rolls back) instead of hanging and blocking the worker behind itself.
--
-- IF NOT EXISTS skips an index of the same name even when it is INVALID (left by an interrupted
-- CREATE INDEX CONCURRENTLY run by hand): check pg_index.indisvalid after the run
-- (docs/deploy-shared.md, «Миграция 0020»); an invalid one is dropped and the migration is
-- repeated.
--
-- What the screens ask and what answers it now:
--   * ops.sync_run – «Данные обновлены» in the header of every screen and data_fresh_at of every
--     response: the last successful run per source / per job. Only status = 'ok' rows matter, so
--     a partial index over them is an index-only scan that does not grow with failed or skipped
--     runs. (The last run per job of «Состояние» is served by sync_run_job_idx from 0006.)
--   * core.ad_stat_daily – the advertising screen: direct stats of a date range for ALL cabinets.
--     0008 has (account_id, stat_date), which cannot serve a range over every account without a
--     scan; the primary key starts with account_id too.
--   * core.order_line – «Сегодня» of the summary counts orders of the unfinished day live
--     (ordered_at range, no account): 0008 has (account_id, ordered_at) only. The covering
--     columns make it an index-only scan over one day.
set local lock_timeout = '5s';
set local role mpdash_owner;

create index if not exists sync_run_ok_idx
  on ops.sync_run (source, job, finished_at)
  where status = 'ok';

create index if not exists ad_stat_daily_direct_date_idx
  on core.ad_stat_daily (stat_date, account_id, campaign_id)
  where conversion_type = 'direct';

create index if not exists order_line_live_idx
  on core.order_line (ordered_at)
  include (marketplace, quantity, price_buyer)
  where product_id is not null;
