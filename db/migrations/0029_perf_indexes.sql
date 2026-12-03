-- 0029: the live-orders index follows the order price of 0022 (seller price, not buyer price).
-- 0020 created the same three indexes; the first two statements do nothing after it.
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
--     columns make it an index-only scan over one day. They are those of ordersUntil
--     (packages/queries/src/summary.ts): the seller price of 0022, not price_buyer. No
--     «product_id is not null»: the summary counts lines without a product too, and a partial
--     index could not answer it. The index of 0020 has the same name, that condition and
--     price_buyer, so IF NOT EXISTS alone would keep it: it is replaced. Only the index of 0020
--     is partial, so a repeated run does not rebuild the new one. The new index is built under
--     another name first: DROP INDEX locks the table against readers until the end of the
--     transaction, and would hold them for the whole build (docs/deploy-shared.md has the time).
set local lock_timeout = '5s';
set local role mpdash_owner;

create index if not exists sync_run_ok_idx
  on ops.sync_run (source, job, finished_at)
  where status = 'ok';

create index if not exists ad_stat_daily_direct_date_idx
  on core.ad_stat_daily (stat_date, account_id, campaign_id)
  where conversion_type = 'direct';

do $$
begin
  if exists (
    select 1 from pg_index
    where indexrelid = to_regclass('core.order_line_live_idx') and indpred is not null
  ) then
    create index order_line_live_idx_new
      on core.order_line (ordered_at)
      include (marketplace, quantity, price_seller, price_with_disc);
    drop index core.order_line_live_idx;
    alter index core.order_line_live_idx_new rename to order_line_live_idx;
  end if;
end $$;

-- Only when the index of 0020 was missing altogether.
create index if not exists order_line_live_idx
  on core.order_line (ordered_at)
  include (marketplace, quantity, price_seller, price_with_disc);
