-- 0004: app layer – manual input and access (docs/architecture.md 2.5). Idempotent.
set local role mpdash_owner;

create table if not exists app.item (                -- one "mpdash product" on both marketplaces
  id        bigserial primary key,
  name      text not null,
  sku_code  text unique                 -- mpdash's article, default = offer_id
);

create table if not exists app.item_cost (           -- cost price history: not available from APIs
  item_id     bigint not null references app.item(id),
  valid_from  date not null,
  unit_cost   numeric(14,2) not null,
  note        text,
  primary key (item_id, valid_from)
);

create table if not exists app.allowed_user (        -- who may use web, REST keys and MCP consent
  email   text primary key,
  role    text not null check (role in ('owner','seller'))
);
-- Web login is a one-time link from the Telegram bot: the bot
-- maps the Telegram account to the allowed user. Value is set by an operator, not here.
alter table app.allowed_user add column if not exists telegram_id bigint unique;

create table if not exists app.api_key (             -- REST API keys, only hashes stored
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  prefix        text not null,         -- first 8 chars, shown in UI
  key_hash      bytea not null unique, -- sha256 of the full key
  created_by    text not null references app.allowed_user(email),
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,  -- max 90 days
  last_used_at  timestamptz,
  revoked_at    timestamptz
);

-- Keys live at most 90 days – enforced by the database, not only by the UI.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'api_key_max_90_days' and conrelid = 'app.api_key'::regclass
  ) then
    alter table app.api_key add constraint api_key_max_90_days
      check (expires_at > created_at and expires_at <= created_at + interval '90 days');
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'api_key_revoked_after_created' and conrelid = 'app.api_key'::regclass
  ) then
    alter table app.api_key add constraint api_key_revoked_after_created
      check (revoked_at is null or revoked_at >= created_at);
  end if;
end
$$;

-- Revocation is one-way and a key's identity never changes, for every role (the column
-- grants in 0007 already limit mpdash_app to revoked_at; this also covers the owner).
create or replace function app.api_key_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception 'app.api_key: revocation is final' using errcode = '23514';
  end if;
  if new.key_hash <> old.key_hash or new.created_by <> old.created_by or new.created_at <> old.created_at then
    raise exception 'app.api_key: key_hash, created_by and created_at never change' using errcode = '23514';
  end if;
  return new;
end
$$;
revoke all on function app.api_key_guard() from public;
drop trigger if exists api_key_guard on app.api_key;
create trigger api_key_guard before update on app.api_key
  for each row execute function app.api_key_guard();
