-- 0001: roles, schemas and the migration ledger (docs/architecture.md 2.1, 2.2).
-- Runs as a superuser (supabase_admin on the server). Idempotent: safe to re-run.
-- No passwords here: LOGIN roles get their passwords from deploy/scripts/bootstrap.sh.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'mpdash_owner') then
    create role mpdash_owner nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'mpdash_sync') then
    create role mpdash_sync login;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'mpdash_app') then
    create role mpdash_app login;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'mpdash_read') then
    create role mpdash_read login;
  end if;
end
$$;

-- No role of ours is privileged; RLS applies to every one except the owner.
alter role mpdash_owner nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
alter role mpdash_sync  login   nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;
alter role mpdash_app   login   nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;
alter role mpdash_read  login   nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;

-- REST API and MCP: read-only sessions with a short statement timeout. These are session
-- defaults: a client with raw SQL can SET them back, so writes stay closed by grants, and
-- raw SQL is never handed to an agent – REST/MCP run only their own fixed queries.
alter role mpdash_read set default_transaction_read_only = on;
alter role mpdash_read set statement_timeout = '5s';

do $$
declare
  s text;
begin
  foreach s in array array['raw', 'core', 'mart', 'ops', 'app'] loop
    execute format('create schema if not exists %I authorization mpdash_owner', s);
    execute format('alter schema %I owner to mpdash_owner', s);
    execute format('revoke all on schema %I from public', s);
  end loop;
end
$$;

-- Supabase API roles never get anything in mpdash's schemas.
do $$
declare
  r text;
  s text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      foreach s in array array['raw', 'core', 'mart', 'ops', 'app'] loop
        execute format('revoke all on schema %I from %I', s, r);
        execute format('revoke all on all tables in schema %I from %I', s, r);
        execute format('revoke all on all sequences in schema %I from %I', s, r);
        execute format('revoke all on all functions in schema %I from %I', s, r);
      end loop;
    end if;
  end loop;
end
$$;

-- Ledger of applied migrations; written by deploy/scripts/migrate.sh.
set local role mpdash_owner;

create table if not exists ops.schema_migration (
  version     text primary key,           -- file name, e.g. '0001_roles_schemas.sql'
  checksum    text not null,              -- sha256 of the file
  applied_at  timestamptz not null default now()
);
alter table ops.schema_migration enable row level security;
