-- 0006: ops layer – runs, cursors, backfill, key expiry (docs/architecture.md 2.7). Idempotent.
set local role mpdash_owner;

create table if not exists ops.sync_run (
  id            bigserial primary key,
  source        text not null,
  job           text not null,          -- 'wb.orders', 'ozon.finance', ...
  mode          text not null check (mode in ('hourly','nightly','backfill','manual')),
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  status        text not null default 'running'
                check (status in ('running','ok','partial','skipped','error')),
  rows_raw      integer default 0,
  rows_upserted integer default 0,
  window_from   timestamptz,
  window_to     timestamptz,
  error         text                    -- message only, never headers or keys
);
create index if not exists sync_run_job_idx on ops.sync_run (source, job, started_at desc);

create table if not exists ops.sync_cursor (
  source      text not null,
  job         text not null,
  account_id  smallint not null,
  cursor      jsonb not null,           -- {"lastChangeDate": ...} / {"rrdId": ...} / {"updatedAt":..,"nmID":..}
  updated_at  timestamptz not null default now(),
  primary key (source, job, account_id)
);

create table if not exists ops.backfill_task (
  id          bigserial primary key,
  source      text not null,
  job         text not null,
  window_from date not null,
  window_to   date not null,
  status      text not null default 'pending',  -- pending|running|done|error
  attempts    smallint not null default 0,
  unique (source, job, window_from, window_to)
);

create table if not exists ops.key_status (          -- expiry of marketplace keys, no values
  source      text primary key,         -- 'wb','ozon','ozon_perf'
  expires_at  timestamptz,
  checked_at  timestamptz not null
);

-- security_invoker: the caller's grants and RLS on ops.sync_run apply (0008 grants the
-- readers exactly these columns). The option is set here too, so a full re-apply
-- (MPDASH_MIGRATE_REAPPLY=1) never leaves the view with the owner's rights in between.
create or replace view ops.sync_status with (security_invoker = true) as
select distinct on (source, job) source, job, status, finished_at, error
from ops.sync_run order by source, job, started_at desc;

-- ops.sync_run.error reaches mpdash_read (REST API, MCP) through ops.sync_status, so it never
-- keeps a secret: before insert/update it is cut to 1000 characters and cleaned of
-- Bearer/Basic credentials, key=value pairs whose name contains a token-like word
-- (db_password=, accessToken:, bot_token=, ...) and any run of 32+
-- token characters (JWT parts, hex/base64 keys, UUID-like API keys). Dots and slashes end
-- a run, so host names and API paths stay readable.
create or replace function ops.redact_error() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.error is not null then
    new.error := left(
      regexp_replace(
        regexp_replace(
          regexp_replace(new.error, '(?i)\m(bearer|basic)\s+\S+', '\1 [redacted]', 'g'),
          '(?i)([a-z0-9_-]*(api[_-]?key|token|secret|password|passwd|authorization))(["'']?\s*[:=]\s*)[^\s,;&]+',
          '\1\3[redacted]', 'g'),
        '[A-Za-z0-9_+=-]{32,}', '[redacted]', 'g'),
      1000);
  end if;
  return new;
end
$$;
revoke all on function ops.redact_error() from public;

drop trigger if exists sync_run_redact_error on ops.sync_run;
create trigger sync_run_redact_error before insert or update of error on ops.sync_run
  for each row execute function ops.redact_error();
