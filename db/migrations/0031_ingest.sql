-- 0031: Ozon data from a collector on the seller's computer (MPDASH_OZON_SOURCE=ingest,
-- docs/ozon-ingest.md). An installation that asks Ozon itself never writes these tables.
--
--   ops.ingest_unit   one row per set of answers the collector names (a window, a day, a snapshot):
--                     applied once, or refused with a reason from a closed list;
--   ops.ingest_batch  the stored answers those sets name. The directory they come from keeps them
--                     for 14 days, and an answer that did not change is sent once only: the sets of
--                     the following weeks still name it. Dropped 30 days after the last use;
--   ops.ingest_run_message   the reason in plain words for the status screen;
--   ops.ozon_ads_unknown     the days whose Ozon ads no report covers: without it a missing ad
--                            report would be read as zero spend.
-- Idempotent.
set local role mpdash_owner;

create table if not exists ops.ingest_unit (
  unit_key      text primary key,        -- hash of the job, the window, the answers and the time of fetching
  job           text not null,           -- the job that reads the set, or 'accrual_types'
  scope         text not null default '',-- the day of a finance set
  mode          text not null check (mode in ('normal', 'full', 'backfill')),
  fetched_at    timestamptz not null,
  -- Days the set writes. On a set that was not applied: days it wrote in part before it failed,
  -- until the marts have followed.
  day_from      date,
  day_to        date,
  -- Days outside of these where rows of the set were or went to (a return has the day of its event,
  -- not of the request), until the marts have followed.
  moved_days    date[] not null default '{}',
  keys          text[] not null,
  -- loaded: the rows are in core, the marts are not computed yet.
  status        text not null check (status in ('waiting', 'loaded', 'applied', 'skipped', 'stale', 'refused')),
  reason        text,
  run_id        bigint,                  -- ops.sync_run
  attempts      smallint not null default 0, -- starts that failed or never came to an end
  -- Order of writing within a job. An older set with a higher number has written over a newer one:
  -- the newer one is loaded once more.
  wrote_no      bigint not null default 0,
  first_seen_at timestamptz not null,
  updated_at    timestamptz not null default now()
);
alter table ops.ingest_unit drop constraint if exists ingest_unit_reason;
alter table ops.ingest_unit add constraint ingest_unit_reason check (
  reason is null or reason in ('incomplete', 'unproven', 'missing_batches', 'request_mismatch', 'bad_answer', 'too_big', 'no_types',
                               'no_products', 'forbidden', 'keys_missing', 'keys_invalid', 'failed'));
create index if not exists ingest_unit_job_idx on ops.ingest_unit (job, scope, fetched_at desc);
create index if not exists ingest_unit_run_idx on ops.ingest_unit (run_id);
create index if not exists ingest_unit_open_idx on ops.ingest_unit (first_seen_at) where status in ('waiting', 'loaded');
create index if not exists ingest_unit_wrote_idx on ops.ingest_unit (job, wrote_no desc);
create index if not exists ingest_unit_left_idx on ops.ingest_unit (job) where status in ('loaded', 'refused', 'stale') and day_from is not null;

create table if not exists ops.ingest_batch (
  idempotency_key text primary key,
  dataset         text not null,
  endpoint        text not null,
  request         jsonb not null,
  fetched_at      timestamptz not null,
  received_at     timestamptz not null,
  run_id          text not null,
  seq             integer not null,
  payload         bytea not null,        -- gzip of the JSON answer, without the data of buyers
  bytes           integer not null,      -- its size unpacked
  imported_at     timestamptz not null default now(),
  used_at         timestamptz not null default now()
);
create index if not exists ingest_batch_used_idx on ops.ingest_batch (used_at);

alter table ops.ingest_unit enable row level security;
alter table ops.ingest_batch enable row level security;
grant select, insert, update on ops.ingest_unit, ops.ingest_batch to mpdash_sync;
grant delete on ops.ingest_batch to mpdash_sync;
drop policy if exists mpdash_sync_all on ops.ingest_unit;
create policy mpdash_sync_all on ops.ingest_unit for all to mpdash_sync using (true) with check (true);
drop policy if exists mpdash_sync_select on ops.ingest_batch;
create policy mpdash_sync_select on ops.ingest_batch for select to mpdash_sync using (true);
drop policy if exists mpdash_sync_insert on ops.ingest_batch;
create policy mpdash_sync_insert on ops.ingest_batch for insert to mpdash_sync with check (true);
drop policy if exists mpdash_sync_update on ops.ingest_batch;
create policy mpdash_sync_update on ops.ingest_batch for update to mpdash_sync using (true) with check (true);
drop policy if exists mpdash_sync_delete on ops.ingest_batch;
create policy mpdash_sync_delete on ops.ingest_batch for delete to mpdash_sync using (used_at < now() - interval '30 days');

-- The message of a run that stands for a set which was not applied. The readers get the text only:
-- neither the table nor the id of a run.
create or replace function ops.ingest_run_message(p_job text, p_started_at timestamptz)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case u.reason
    when 'incomplete'       then 'сборщик не получил от Ozon все страницы: прежние данные оставлены'
    when 'missing_batches'  then 'часть данных сборщика так и не дошла: прежние данные оставлены'
    when 'request_mismatch' then 'сборщик запросил данные в другом виде: они не загружены, обновите сборщик'
    when 'bad_answer'       then 'ответ Ozon, который прислал сборщик, не удалось разобрать'
    when 'too_big'          then 'набор данных слишком большой для памяти программы: загрузите историю частями покороче'
    when 'no_types'         then 'сборщик не прислал справочник начислений: начисления не загружены'
    when 'no_products'      then 'товары ещё не загружены'
    when 'forbidden'        then 'Ozon не даёт эти данные без подписки'
    when 'keys_missing'     then 'на компьютере со сборщиком не введены ключи Ozon'
    when 'keys_invalid'     then 'Ozon отклонил ключи, введённые на компьютере со сборщиком'
    when 'failed'           then 'данные сборщика не удалось записать'
  end
  from ops.sync_run r
  join ops.ingest_unit u on u.run_id = r.id
  where r.job = p_job and r.started_at = p_started_at and u.reason is not null
  order by u.fetched_at desc
  limit 1
$$;
revoke all on function ops.ingest_run_message(text, timestamptz) from public;
grant execute on function ops.ingest_run_message(text, timestamptz) to mpdash_app, mpdash_read;

-- Days of a range whose Ozon ads are unknown: no finished ad report covers them. Only where the
-- data comes, or once came, from a collector: it sends the orders and no ads. Where the worker has
-- always asked Ozon itself, no day is unknown. A report counts for the days it was asked about, not
-- for the day it was loaded, and switching back to the worker's own requests makes no day known.
create or replace function ops.ozon_ads_unknown(p_from date, p_to date)
returns setof date
language sql
stable
security definer
set search_path = ''
as $$
  with known as (
    select range_agg(tstzrange(window_from, window_to)) as r from ops.sync_run
    where source = 'ozon_perf' and job = 'ozon_perf.ads' and status = 'ok' and window_from < window_to)
  select d.day from known, (select p_from + i as day from generate_series(0, p_to - p_from) i) d
  where (exists (select 1 from ops.ingest_unit)
         -- Written by the first look at the collector's directory, before any data.
         or exists (select 1 from ops.sync_cursor where source = 'ozon' and job = 'ingest'))
    and not coalesce(known.r @> tstzrange(d.day::timestamp at time zone 'Europe/Moscow', (d.day + 1)::timestamp at time zone 'Europe/Moscow'), false)
$$;
revoke all on function ops.ozon_ads_unknown(date, date) from public;
grant execute on function ops.ozon_ads_unknown(date, date) to mpdash_app, mpdash_read;
