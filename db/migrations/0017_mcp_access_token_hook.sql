-- 0017: MCP (docs/architecture.md 6.4, 6.5). Supabase Auth issues every access token
-- with aud = 'authenticated'; the MCP server must accept only tokens issued for it. GoTrue's
-- Custom Access Token Hook (pg-functions://postgres/app/mcp_access_token_hook) sets
-- aud = the MCP resource URI for tokens of OAuth clients (claim client_id present); web
-- sessions keep aud = 'authenticated' and the MCP server rejects them.
-- Pure function of the event: no table access, no SECURITY DEFINER. Rules of 0009: owner
-- mpdash_owner, search_path = '', no EXECUTE for PUBLIC or the Supabase API roles; only
-- supabase_auth_admin (GoTrue) may call it. Idempotent.
set local role mpdash_owner;

create or replace function app.mcp_access_token_hook(event jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  claims jsonb := event -> 'claims';
begin
  if jsonb_typeof(claims) = 'object' and coalesce(claims ->> 'client_id', '') <> '' then
    -- Example address; 0021 reads the real one from app.mcp_config.
    claims := jsonb_set(claims, '{aud}', to_jsonb('https://mpdash-mcp.example.com/mcp'::text));
    return jsonb_set(event, '{claims}', claims);
  end if;
  return event;
end;
$$;

revoke all on function app.mcp_access_token_hook(jsonb) from public;

-- GoTrue's database role exists in the Supabase stack (deploy/supabase roles); a bare local
-- cluster without it still migrates.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant usage on schema app to supabase_auth_admin;
    grant execute on function app.mcp_access_token_hook(jsonb) to supabase_auth_admin;
  end if;
end;
$$;
