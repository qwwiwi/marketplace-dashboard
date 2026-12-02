-- 0019: single use of the Telegram logins of the web app (docs/web/README.md, «Вход через
-- Telegram»). Idempotent.
--
-- Two credentials end in a GoTrue session of an allowed user: the Mini App's initData
-- (signed by Telegram) and the one-time link of the bot (signed with a key derived from the
-- bot token, packages/queries/src/login-link.ts). Both must work only once. The web backend
-- passes the SHA-256 of the credential – never the credential itself – and its expiry;
-- app.consume_login_nonce() records it and returns true exactly once.
--
-- mpdash_app gets EXECUTE on the function and nothing on the table: it cannot read the list,
-- delete a mark (which would make a used link work again) or store anything but a digest.
-- The bot needs no right here at all (it signs, it does not store). Old marks are removed by
-- the function itself one day after their expiry, when the credential is long invalid.
set local role mpdash_owner;

create table if not exists app.login_nonce (
  digest      bytea primary key check (octet_length(digest) = 32),
  kind        text not null check (kind in ('initdata', 'link')),
  expires_at  timestamptz not null,
  used_at     timestamptz not null default now()
);
create index if not exists login_nonce_expires_idx on app.login_nonce (expires_at);
-- RLS on, no policy: no role but the owner sees a row (0007 rule for every app table).
alter table app.login_nonce enable row level security;
revoke all on app.login_nonce from public, mpdash_app, mpdash_read, mpdash_sync;

create or replace function app.consume_login_nonce(p_digest bytea, p_kind text, p_expires_at timestamptz)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  if p_digest is null or octet_length(p_digest) <> 32 or p_kind is null or p_expires_at is null then
    return false;
  end if;
  -- An expired credential is refused here too, so a deleted old mark never reopens it.
  if p_expires_at <= now() then
    return false;
  end if;
  delete from app.login_nonce where expires_at < now() - interval '1 day';
  insert into app.login_nonce (digest, kind, expires_at)
  values (p_digest, p_kind, least(p_expires_at, now() + interval '1 day'))
  on conflict (digest) do nothing;
  get diagnostics n = row_count;
  return n = 1;
end;
$$;

revoke all on function app.consume_login_nonce(bytea, text, timestamptz) from public;
grant execute on function app.consume_login_nonce(bytea, text, timestamptz) to mpdash_app;
