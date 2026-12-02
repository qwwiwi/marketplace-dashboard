-- 0007: grants, RLS and policies for mpdash's roles (docs/architecture.md 2.1, 2.2). Idempotent.
--
--   mpdash_sync  append to raw (no UPDATE); write core, mart, ops; read app.item, app.item_cost (worker)
--              DELETE only on named tables: raw.api_response, allowlisted non-financial
--              snapshots past the 120-day retention (policy below; financial responses
--              are kept forever, architecture 2.3), and the mart day
--              tables (range recompute: delete ... where day between ...; insert ...);
--              no DELETE on tables added later; core and ops are upserted, never deleted from
--   mpdash_app   read core, mart, ops.sync_status; write app.item, app.item_cost;
--              app.api_key: read, issue (insert of the key columns), revoke
--              (update of revoked_at only, one-way – trigger in 0004), no delete;
--              read app.allowed_user                                            (web backend)
--   mpdash_read  read core, mart, ops.sync_status only                            (REST API, MCP)
--
-- RLS is on for EVERY table in raw/core/mart/ops/app; a role sees rows only through
-- a policy below. anon/authenticated/service_role get nothing (0001 revokes, no policy).
-- New tables in later migrations: add them to the policy matrix here or in their own file.
set local role mpdash_owner;

-- Schema usage
grant usage on schema raw, core, mart, ops, app to mpdash_sync;
grant usage on schema core, mart, ops, app to mpdash_app;
grant usage on schema core, mart, ops to mpdash_read;

-- Table privileges (policies below narrow them further)
-- raw is append-only (insert ... on conflict do nothing): an UPDATE could rewrite a financial
-- response into the deletable allowlist or overwrite its payload (retention policy below).
grant select, insert on all tables in schema raw to mpdash_sync;
revoke update on all tables in schema raw from mpdash_sync;
grant select, insert, update on all tables in schema core, mart to mpdash_sync;
-- Re-apply safety: an earlier version of this file granted DELETE on every raw/mart table.
revoke delete, truncate on all tables in schema raw, mart from mpdash_sync;
grant delete on raw.api_response, mart.product_day, mart.account_day, mart.total_day to mpdash_sync;
grant select, insert, update on ops.sync_run, ops.sync_cursor, ops.backfill_task, ops.key_status to mpdash_sync;
-- Re-apply safety: an earlier version of this file granted more.
revoke delete, truncate on all tables in schema core from mpdash_sync;
revoke delete, truncate on ops.sync_run, ops.sync_cursor, ops.backfill_task, ops.key_status from mpdash_sync;
grant select on ops.sync_status to mpdash_sync;
grant select on app.item, app.item_cost to mpdash_sync;

grant select on all tables in schema core, mart to mpdash_app;
grant select on ops.sync_status to mpdash_app;
grant select, insert, update, delete on app.item, app.item_cost to mpdash_app;
-- app.api_key: column grants only (REVOKE ALL also drops earlier column grants).
revoke all on app.api_key from mpdash_app;
grant select on app.api_key to mpdash_app;
grant insert (name, prefix, key_hash, created_by, expires_at) on app.api_key to mpdash_app;
grant update (revoked_at) on app.api_key to mpdash_app;
grant select on app.allowed_user to mpdash_app;

grant select on all tables in schema core, mart to mpdash_read;
grant select on ops.sync_status to mpdash_read;

-- Sequences for bigserial ids
grant usage, select on all sequences in schema raw, core, ops to mpdash_sync;
grant usage, select on sequence app.item_id_seq to mpdash_app;

-- Future objects created by mpdash_owner
alter default privileges for role mpdash_owner in schema raw
  grant select, insert on tables to mpdash_sync;
alter default privileges for role mpdash_owner in schema raw
  revoke update on tables from mpdash_sync;
alter default privileges for role mpdash_owner in schema core, mart
  grant select, insert, update on tables to mpdash_sync;
alter default privileges for role mpdash_owner in schema raw, core, mart
  revoke delete, truncate on tables from mpdash_sync;
alter default privileges for role mpdash_owner in schema core, mart
  grant select on tables to mpdash_app, mpdash_read;
alter default privileges for role mpdash_owner in schema raw, core, ops
  grant usage, select on sequences to mpdash_sync;
-- Functions are not callable by PUBLIC unless granted explicitly.
alter default privileges for role mpdash_owner revoke execute on functions from public;

-- RLS on every table of mpdash's schemas
do $$
declare
  t record;
begin
  for t in
    select n.nspname as s, c.relname as r
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('raw', 'core', 'mart', 'ops', 'app') and c.relkind in ('r', 'p')
  loop
    execute format('alter table %I.%I enable row level security', t.s, t.r);
  end loop;
end
$$;

-- Policy matrix: (schema, table or '*' for all tables of the schema, role, command)
do $$
declare
  m record;
  t record;
  pol text;
begin
  for m in
    select * from (values
      ('raw',  '*',              'mpdash_sync', 'write'),
      ('core', '*',              'mpdash_sync', 'all'),
      ('core', '*',              'mpdash_app',  'select'),
      ('core', '*',              'mpdash_read', 'select'),
      ('mart', '*',              'mpdash_sync', 'all'),
      ('mart', '*',              'mpdash_app',  'select'),
      ('mart', '*',              'mpdash_read', 'select'),
      ('ops',  'sync_run',       'mpdash_sync', 'all'),
      ('ops',  'sync_cursor',    'mpdash_sync', 'all'),
      ('ops',  'backfill_task',  'mpdash_sync', 'all'),
      ('ops',  'key_status',     'mpdash_sync', 'all'),
      ('app',  'item',           'mpdash_sync', 'select'),
      ('app',  'item_cost',      'mpdash_sync', 'select'),
      ('app',  'item',           'mpdash_app',  'all'),
      ('app',  'item_cost',      'mpdash_app',  'all'),
      ('app',  'api_key',        'mpdash_app',  'all'),
      ('app',  'allowed_user',   'mpdash_app',  'select')
    ) as v(s, tbl, role_name, cmd)
  loop
    for t in
      select c.relname as r
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = m.s and c.relkind in ('r', 'p') and (m.tbl = '*' or c.relname = m.tbl)
    loop
      pol := format('%s_%s', m.role_name, m.cmd);
      execute format('drop policy if exists %I on %I.%I', pol, m.s, t.r);
      if m.cmd = 'select' then
        execute format('create policy %I on %I.%I for select to %I using (true)', pol, m.s, t.r, m.role_name);
      elsif m.cmd = 'write' then
        -- select, insert; no UPDATE (append-only) and no DELETE policy (retention policy below)
        execute format('drop policy if exists %I on %I.%I', m.role_name || '_all', m.s, t.r);
        execute format('drop policy if exists %I on %I.%I', m.role_name || '_insert', m.s, t.r);
        execute format('drop policy if exists %I on %I.%I', m.role_name || '_update', m.s, t.r);
        execute format('create policy %I on %I.%I for select to %I using (true)', pol, m.s, t.r, m.role_name);
        execute format('create policy %I on %I.%I for insert to %I with check (true)', m.role_name || '_insert', m.s, t.r, m.role_name);
      else
        execute format('create policy %I on %I.%I for all to %I using (true) with check (true)', pol, m.s, t.r, m.role_name);
      end if;
    end loop;
  end loop;
end
$$;

-- raw cleanup (architecture 2.3): the worker deletes only hourly snapshots past the 120-day
-- retention. Financial responses (finance / sales reports, accruals, realization, payouts,
-- fines and penalties, transactions) are kept forever: they are the only source of money
-- deeper than 90 days. The policy is an ALLOWLIST of (source, path) pairs – the path with an
-- optional '<host>:' prefix stripped ('seller-analytics-api:/api/...' or '/v1/...'), matched
-- exactly. Any endpoint not listed here, including every new one, is never deleted.
-- Listed: stock snapshots and the WB order feed ("today"), docs/apis/*.md.
drop policy if exists mpdash_sync_delete_expired on raw.api_response;
create policy mpdash_sync_delete_expired on raw.api_response for delete to mpdash_sync
  using (
    fetched_at < now() - interval '120 days'
    and (source, regexp_replace(endpoint, '^[a-z0-9.-]+:/', '/')) in (
      ('wb',   '/api/analytics/v1/stocks-report/wb-warehouses'),
      ('wb',   '/api/analytics/v1/order-feed'),
      ('ozon', '/v1/analytics/stocks'),
      ('ozon', '/v4/product/info/stocks'),
      ('ozon', '/v2/product/info/stocks-by-warehouse/fbs')
    )
  );
