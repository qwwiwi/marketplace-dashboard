-- 0021: the MCP resource URI comes from the deployment, not from SQL. Idempotent.
--
-- 0017 and 0018 carry an example address. Every installation has its own domain, so the hook now
-- reads the resource from app.mcp_config: one row, written by deploy/shared/up.sh from
-- MPDASH_MCP_DOMAIN after the migrations, equal to MPDASH_MCP_RESOURCE of the mcp service.
-- No row: the token keeps aud = 'authenticated' and the MCP server refuses it (fail closed).
-- Rules of 0009 and 0018: owner mpdash_owner, search_path = '', no table access for the callers.
set local role mpdash_owner;

create table if not exists app.mcp_config (
  only_row  boolean primary key default true check (only_row),
  resource  text not null check (resource ~ '^https://[a-z0-9.-]+(:[0-9]{1,5})?/mcp$')
);
alter table app.mcp_config enable row level security;
revoke all on app.mcp_config from public;

create or replace function app.mcp_resource()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select c.resource from app.mcp_config c;
$$;
revoke all on function app.mcp_resource() from public;
grant execute on function app.mcp_resource() to mpdash_mcp;

-- 0018 body, aud from app.mcp_resource().
create or replace function app.mcp_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  claims jsonb := event -> 'claims';
  resource text;
begin
  if jsonb_typeof(claims) = 'object' and coalesce(claims ->> 'client_id', '') <> ''
     and app.is_mcp_client(claims ->> 'client_id') then
    resource := app.mcp_resource();
    if resource is not null then
      claims := jsonb_set(claims, '{aud}', to_jsonb(resource));
      return jsonb_set(event, '{claims}', claims);
    end if;
  end if;
  return event;
end;
$$;
revoke all on function app.mcp_access_token_hook(jsonb) from public;

-- GoTrue's role calls the hook, so it needs the lookup too (see 0018 for a missing role).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant execute on function app.mcp_access_token_hook(jsonb) to supabase_auth_admin;
    grant execute on function app.mcp_resource() to supabase_auth_admin;
  end if;
end;
$$;
