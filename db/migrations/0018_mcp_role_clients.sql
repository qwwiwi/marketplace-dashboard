-- 0018: MCP role and client list (docs/architecture.md 6.4, 6.5). Idempotent.
--
-- Own login role mpdash_mcp for the MCP server. It reads what mpdash_read reads – through
-- membership in mpdash_read (INHERIT, no SET ROLE), so the policies and grants of 0007–0014
-- apply without a second policy set (no policy names mpdash_mcp; the EXECUTE grants below do,
-- so a restore with grants needs the role, one with --no-acl does not) – but it may
-- not write: app.touch_api_key (0014, the REST key-use write of last_used_at) refuses any
-- session that is not mpdash_read. Same session defaults as mpdash_read (0001, 0008): read-only,
-- statement_timeout 5 s, idle transactions ended. The password comes from the deploy
-- (db-mpdash_mcp.password, like the other roles; no passwords here).
-- Runs as a superuser (CREATE ROLE, GRANT of a role); objects below as mpdash_owner.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'mpdash_mcp') then
    create role mpdash_mcp login;
  end if;
end
$$;
alter role mpdash_mcp login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;
alter role mpdash_mcp connection limit 5;
alter role mpdash_mcp set default_transaction_read_only = on;
alter role mpdash_mcp set statement_timeout = '5s';
alter role mpdash_mcp set idle_in_transaction_session_timeout = '30s';
-- PostgreSQL 16+: per-grant INHERIT (privileges and policies of mpdash_read) and no SET ROLE.
grant mpdash_read to mpdash_mcp with inherit true, set false;

set local role mpdash_owner;

-- 0014 body, plus: only the REST API's own role records key use.
create or replace function app.touch_api_key(p_key_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if session_user <> 'mpdash_read' then
    raise exception 'app.touch_api_key: only mpdash_read records key use' using errcode = '42501';
  end if;
  update app.api_key
  set last_used_at = now()
  where id = p_key_id
    and revoked_at is null
    and expires_at > now()
    and (last_used_at is null or last_used_at < now() - interval '1 minute');
end;
$$;
revoke all on function app.touch_api_key(uuid) from public;
grant execute on function app.touch_api_key(uuid) to mpdash_read;

-- MCP clients. Only OAuth clients listed here get tokens for the MCP server: the
-- hook below sets aud = the MCP resource only for them, and the MCP server checks the token's
-- client_id against the same list on every request. Any other OAuth client of GoTrue (one
-- registered by DCR, say) keeps aud = 'authenticated' and is refused by the MCP server. The
-- operator adds a client after registering it in GoTrue (docs/mcp/README.md); mpdash_app (the
-- web) cannot write here. No policy: only the owner role reads it, through the function.
create table if not exists app.mcp_client (
  client_id   text primary key check (length(client_id) between 1 and 200),
  name        text not null check (length(name) between 1 and 100),
  created_at  timestamptz not null default now()
);
alter table app.mcp_client enable row level security;
revoke all on app.mcp_client from public;

create or replace function app.is_mcp_client(p_client_id text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from app.mcp_client c where c.client_id = p_client_id);
$$;
revoke all on function app.is_mcp_client(text) from public;
grant execute on function app.is_mcp_client(text) to mpdash_mcp;

-- 0017 hook, plus the client list: aud = the MCP resource only for a listed client.
-- STABLE now (reads the list through app.is_mcp_client); still invoker rights, no table access.
create or replace function app.mcp_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  claims jsonb := event -> 'claims';
begin
  if jsonb_typeof(claims) = 'object' and coalesce(claims ->> 'client_id', '') <> ''
     and app.is_mcp_client(claims ->> 'client_id') then
    -- Example address; 0021 reads the real one from app.mcp_config.
    claims := jsonb_set(claims, '{aud}', to_jsonb('https://mpdash-mcp.example.com/mcp'::text));
    return jsonb_set(event, '{claims}', claims);
  end if;
  return event;
end;
$$;
revoke all on function app.mcp_access_token_hook(jsonb) from public;

-- GoTrue's role calls the hook, so it needs the lookup too (no table privilege). Without the
-- role (a bare local cluster) the migration still applies; the deploy smoke check
-- (docs/mcp/README.md, «Деплой») verifies both privileges before the hook is switched on.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant usage on schema app to supabase_auth_admin;
    grant execute on function app.mcp_access_token_hook(jsonb) to supabase_auth_admin;
    grant execute on function app.is_mcp_client(text) to supabase_auth_admin;
  end if;
end;
$$;

-- Bind the MCP allowlist to the GoTrue user id (docs/mcp/README.md): an e-mail can
-- move to another account, a `sub` cannot. NULL until the operator binds the row
-- (docs/mcp/README.md); an unbound row gives no MCP access. Web and REST keys keep using e-mail.
alter table app.allowed_user add column if not exists auth_user_id uuid unique;

-- MCP user check: the allowed user with this e-mail AND this GoTrue user id.
create or replace function app.mcp_allowed_user(p_user_id uuid, p_email text)
returns table (user_email text, user_role text)
language sql
stable
security definer
set search_path = ''
as $$
  select u.email, u.role from app.allowed_user u
  where u.auth_user_id = p_user_id and lower(u.email) = lower(p_email);
$$;
revoke all on function app.mcp_allowed_user(uuid, text) from public;
grant execute on function app.mcp_allowed_user(uuid, text) to mpdash_mcp;
