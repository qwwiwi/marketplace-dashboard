-- 0014: REST API needs two things mpdash_read could not do (docs/architecture.md 4.3, 5.2):
--   1. record key use: app.api_key.last_used_at, at most once a minute. mpdash_read has no
--      privilege on app.api_key; one SECURITY DEFINER function updates only that column of
--      one valid key (rules of 0009: owner mpdash_owner, search_path = '', EXECUTE only for
--      mpdash_read). mpdash_read sessions are read-only by default, so the API calls it in an
--      explicit read-write transaction; no table privilege is added.
--   2. key expiry on GET /sync/status and the «Состояние» screen: ops.key_status holds only
--      the source, the expiry date and the check time (no key values) – SELECT for the readers.
-- Idempotent.
set local role mpdash_owner;

create or replace function app.touch_api_key(p_key_id uuid)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update app.api_key
  set last_used_at = now()
  where id = p_key_id
    and revoked_at is null
    and expires_at > now()
    and (last_used_at is null or last_used_at < now() - interval '1 minute');
$$;
revoke all on function app.touch_api_key(uuid) from public;
grant execute on function app.touch_api_key(uuid) to mpdash_read;

grant select on ops.key_status to mpdash_app, mpdash_read;
drop policy if exists mpdash_app_select on ops.key_status;
create policy mpdash_app_select on ops.key_status for select to mpdash_app using (true);
drop policy if exists mpdash_read_select on ops.key_status;
create policy mpdash_read_select on ops.key_status for select to mpdash_read using (true);
