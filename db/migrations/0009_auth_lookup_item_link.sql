-- 0009: key / user lookup for mpdash_read and mpdash_app, product linking for mpdash_app
-- (docs/architecture.md 2.2, 2.5, 5.2, 6.5). Idempotent.
--
-- mpdash_read (REST API, MCP) must check an API key and an allowed user without reading
-- app.api_key / app.allowed_user. Three SECURITY DEFINER functions do exactly one lookup each:
--   - owner mpdash_owner (NOLOGIN, not superuser, no BYPASSRLS; owns the tables, so RLS does
--     not filter its own reads – that is the point and the only privilege they add);
--   - search_path = '' and fully qualified names (no object shadowing);
--   - schema app is not exposed (PostgREST serves only `public`), EXECUTE revoked from
--     PUBLIC; verify_api_key and allowed_user_by_email go to mpdash_read (REST API, MCP),
--     allowed_user_by_telegram to mpdash_app only (the web backend handles the bot login);
--     anon/authenticated never reach them.
-- Callers are server processes with a DB role, not Supabase JWT users, so there is no
-- auth.uid() to check; the functions return the minimum: who the key/user is and the role.
set local role mpdash_owner;

-- API key: the caller hashes the presented key (sha256, docs 5.2) and passes only the hash,
-- so the key itself never reaches SQL text or logs. Valid = not revoked, not expired and the
-- creator is still an allowed user.
create or replace function app.verify_api_key(p_key_hash bytea)
returns table (key_id uuid, user_email text, user_role text)
language sql
stable
security definer
set search_path = ''
as $$
  select k.id, u.email, u.role
  from app.api_key k
  join app.allowed_user u on u.email = k.created_by
  where k.key_hash = p_key_hash
    and k.revoked_at is null
    and k.expires_at > now();
$$;

-- Web login via the Telegram bot: is this Telegram account allowed?
create or replace function app.allowed_user_by_telegram(p_telegram_id bigint)
returns table (user_email text, user_role text)
language sql
stable
security definer
set search_path = ''
as $$
  select u.email, u.role from app.allowed_user u where u.telegram_id = p_telegram_id;
$$;

-- MCP token check (docs 6.5 step 5): is the token's e-mail an allowed user? Case-insensitive.
create or replace function app.allowed_user_by_email(p_email text)
returns table (user_email text, user_role text)
language sql
stable
security definer
set search_path = ''
as $$
  select u.email, u.role from app.allowed_user u where lower(u.email) = lower(p_email);
$$;

create index if not exists allowed_user_email_lower_idx on app.allowed_user (lower(email));

revoke all on function app.verify_api_key(bytea) from public;
revoke all on function app.allowed_user_by_telegram(bigint) from public;
revoke all on function app.allowed_user_by_email(text) from public;
-- USAGE on app lets mpdash_read resolve the function names; it still has no table privilege there.
grant usage on schema app to mpdash_read;
grant execute on function app.verify_api_key(bytea) to mpdash_read;
revoke execute on function app.allowed_user_by_telegram(bigint) from mpdash_read;
grant execute on function app.allowed_user_by_telegram(bigint) to mpdash_app;
grant execute on function app.allowed_user_by_email(text) to mpdash_read;

-- core.product.item_id: the "Products" screen links WB and Ozon cards to one app.item
-- (docs 2.5). mpdash_app may change only this column; the worker sets the default link.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'product_item_fk' and conrelid = 'core.product'::regclass
  ) then
    alter table core.product
      add constraint product_item_fk foreign key (item_id) references app.item(id) on delete set null;
  end if;
end
$$;
create index if not exists product_item_idx on core.product (item_id);

grant update (item_id) on core.product to mpdash_app;
-- UPDATE needs a SELECT policy too (mpdash_app_select from 0007 is there); both clauses set.
drop policy if exists mpdash_app_update on core.product;
create policy mpdash_app_update on core.product for update to mpdash_app using (true) with check (true);
