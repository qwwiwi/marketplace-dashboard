-- 0002: raw layer – API responses as received (docs/architecture.md 2.3). Idempotent.
set local role mpdash_owner;

create table if not exists raw.api_response (
  id            bigserial primary key,
  source        text not null check (source in ('wb','ozon','ozon_perf')),
  account_id    smallint not null,
  endpoint      text not null,          -- e.g. 'statistics-api:/api/v1/supplier/orders'
  request       jsonb not null,         -- query/body, never headers or secrets
  http_status   smallint not null,
  fetched_at    timestamptz not null default now(),
  sync_run_id   bigint,
  payload       jsonb not null,         -- CSV reports stored as {"csv": "..."}
  payload_sha   bytea not null,         -- sha256(payload) for dedupe
  unique (source, endpoint, payload_sha)
);

-- Nightly retention cleanup (120 days for hourly snapshots) scans by time.
create index if not exists api_response_fetched_idx on raw.api_response (source, endpoint, fetched_at);
