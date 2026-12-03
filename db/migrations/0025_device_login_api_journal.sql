-- 0025: login of the CLI and AI agents by a link and a 6-digit code (OAuth 2.0 Device
-- Authorization Grant, RFC 8628) and the journal of API events. DDL only, idempotent.
--
-- Tokens of the device flow are rows of app.api_key (same `mpd_` format, sha256 only, 90 days
-- at most – the CHECK of 0004 – revocation of 0004/0007), marked kind = 'device'. The REST
-- API accepts every valid key, the MCP server only device keys (apps/mcp/src/device.ts).
--
-- State of a login lives in app.device_auth and is reachable only through the SECURITY DEFINER
-- functions below (rules of 0009: owner mpdash_owner, search_path = '', EXECUTE granted by name):
--   app.device_start    web (mpdash_app): POST /oauth/device/code; per-address and global caps
--   app.device_poll     web (mpdash_app): POST /oauth/token; slow_down, single issue of the key
--   app.device_lookup   web (mpdash_app): the code typed on /device; wrong codes counted per user
--                       and per address, locked after 5 (user) / 20 (address) in 10 minutes
--   app.device_decide   web (mpdash_app): «Разрешить» / «Отклонить», needs the confirm nonce of
--                       the lookup (CSRF token bound to the user and the request); approving
--                       always needs the explicit «я запустил этот вход сам» acknowledgement
--   app.device_approved web (mpdash_app): approved logins whose key is not collected yet, for
--                       «Подключения и API»; app.device_cancel – «Отменить» one of them
-- An "address" for the limits is the caller's bucket: an IPv4 address, an IPv6 /64 (the web
-- passes it next to the exact address, which is only shown); its "wider network" an IPv4 /24
-- or an IPv6 /48 (packages/queries/src/net.ts).
--   app.verify_access_token  REST (mpdash_read) and MCP (mpdash_mcp through mpdash_read): who holds
--                       the key, also for a revoked or expired one (the journal names it)
--   app.log_api_event   REST, MCP: kind 'request' only; web: every kind
-- mpdash_app reads app.api_event (the «Подключения и API» screen); nobody writes it directly.
--   app.purge_api_journal  worker (mpdash_sync), job ops.journal_cleanup every night: retention
--                       by time – events and device logins older than 90 days, failed code
--                       attempts older than one day (not tied to the traffic)
-- A device key belongs to the GoTrue user id (sub) of the approver, not to an e-mail
-- (app.api_key.owner_user_id): re-binding an e-mail to another account never moves the key.
-- No device function waits for a lock long (the cabinet pool must never be held by
-- the device login): each carries `set lock_timeout = '1s'` – every single lock wait gives up
-- after 1 s (a function with two or three waits, like device_lookup, at most a few seconds in
-- all) – and the callers answer «busy»
-- (503, retry) on SQLSTATE 55P03; the web runs the OAuth endpoints on a pool of their own.
--
-- Locks: the only statements on an existing table are the ALTERs of app.api_key –
-- ADD COLUMN with a constant default or none (catalog only), three CHECKs and one index. app.api_key holds
-- a handful of manual keys (owner and seller, a few each), so the CHECK scans and the index
-- build take milliseconds and the file stays one transaction (worker migrate, migrate.sh -1).
-- lock_timeout gives up after 5 s instead of queueing behind a long reader of app.api_key (and
-- holding everyone else behind the queued ACCESS EXCLUSIVE); statement_timeout caps every
-- statement at 30 s, so the deploy can never hang on this file. A failure rolls everything back
-- and a rerun starts over (idempotent).
set local role mpdash_owner;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Tokens: the kind of the key and its scope. Only scope 'read' exists (every endpoint and
-- tool is read-only); a new scope needs a new migration. mpdash_app's column grants of 0007
-- (name, prefix, key_hash, created_by, expires_at) are unchanged: the web can issue only
-- manual keys, a device key is written by app.device_poll. owner_user_id: the GoTrue user id
-- of the approver (app.allowed_user.auth_user_id, 0018), required for a device key.
alter table app.api_key add column if not exists kind text not null default 'manual';
alter table app.api_key add column if not exists scope text not null default 'read';
alter table app.api_key add column if not exists owner_user_id uuid;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'api_key_kind' and conrelid = 'app.api_key'::regclass) then
    alter table app.api_key add constraint api_key_kind check (kind in ('manual', 'device'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'api_key_scope' and conrelid = 'app.api_key'::regclass) then
    alter table app.api_key add constraint api_key_scope check (scope in ('read'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'api_key_device_owner' and conrelid = 'app.api_key'::regclass) then
    alter table app.api_key add constraint api_key_device_owner check (kind = 'manual' or owner_user_id is not null);
  end if;
end
$$;
create index if not exists api_key_kind_idx on app.api_key (kind, created_at desc);

-- One login of a device: from POST /oauth/device/code to the issued key (or denial / expiry).
create table if not exists app.device_auth (
  id                uuid primary key default gen_random_uuid(),
  device_code_hash  bytea not null unique check (octet_length(device_code_hash) = 32),
  user_code         text not null check (user_code ~ '^[0-9]{6}$'),
  client_id         text not null check (client_id in ('mpdash-cli')),
  client_name       text not null check (length(client_name) between 1 and 100),
  scope             text not null default 'read' check (scope in ('read')),
  status            text not null default 'pending'
                    check (status in ('pending', 'approved', 'denied', 'issued', 'expired')),
  request_ip        text check (length(request_ip) <= 64),
  request_bucket    text check (length(request_bucket) <= 64),
  -- The wider network of the address (IPv6 /48, IPv4 /24): one more start limit.
  request_wide      text check (length(request_wide) <= 64),
  created_at        timestamptz not null default now(),
  expires_at        timestamptz not null,
  interval_sec      integer not null default 5 check (interval_sec between 5 and 60),
  last_poll_at      timestamptz,
  confirm_hash      bytea check (octet_length(confirm_hash) = 32),
  confirm_by        text,
  confirm_at        timestamptz,
  decided_by        text,
  decided_user_id   uuid,
  decided_at        timestamptz,
  key_id            uuid references app.api_key(id),
  constraint device_auth_ttl check (expires_at > created_at and expires_at <= created_at + interval '15 minutes')
);
-- A user code points to one pending login at a time.
create unique index if not exists device_auth_pending_code_idx on app.device_auth (user_code) where status = 'pending';
create index if not exists device_auth_bucket_idx on app.device_auth (request_bucket, created_at);
create index if not exists device_auth_wide_idx on app.device_auth (request_wide, created_at);
create index if not exists device_auth_pending_idx on app.device_auth (created_at) where status = 'pending';
create index if not exists device_auth_created_idx on app.device_auth (created_at);
create index if not exists device_auth_key_idx on app.device_auth (key_id);

-- Wrong codes typed on /device: per signed-in user and per address.
create table if not exists app.device_attempt (
  id     bigserial primary key,
  at     timestamptz not null default now(),
  actor  text not null check (length(actor) <= 320),
  ip     text not null check (length(ip) <= 64)
);
create index if not exists device_attempt_actor_idx on app.device_attempt (actor, at);
create index if not exists device_attempt_ip_idx on app.device_attempt (ip, at);
create index if not exists device_attempt_at_idx on app.device_attempt (at);

-- Journal of API events: every REST / MCP request with a token, every step of a device login,
-- every issued and revoked token. No request bodies, no query strings, no token values:
-- endpoint is a route template or a tool name, detail a closed code.
create table if not exists app.api_event (
  id           bigserial primary key,
  at           timestamptz not null default now(),
  kind         text not null check (kind in (
                 'request', 'device.start', 'device.code_wrong', 'device.locked', 'device.approved',
                 'device.denied', 'token.issued', 'token.revoked')),
  surface      text not null check (surface in ('rest', 'mcp', 'oauth', 'web')),
  key_id       uuid,
  client_name  text check (length(client_name) <= 100),
  endpoint     text check (length(endpoint) <= 200),
  status       smallint check (status between 100 and 599),
  latency_ms   integer check (latency_ms >= 0),
  ip           text check (length(ip) <= 64),
  actor        text check (length(actor) <= 320),
  detail       text check (length(detail) <= 200)
);
create index if not exists api_event_at_idx on app.api_event (at desc, id desc);
create index if not exists api_event_key_idx on app.api_event (key_id, id desc);

-- RLS on, policies by name (0007 rule for every app table). Only the journal is readable, by the web.
alter table app.device_auth enable row level security;
alter table app.device_attempt enable row level security;
alter table app.api_event enable row level security;
revoke all on app.device_auth, app.device_attempt, app.api_event from public, mpdash_app, mpdash_read, mpdash_sync;
grant select on app.api_event to mpdash_app;
drop policy if exists mpdash_app_select on app.api_event;
create policy mpdash_app_select on app.api_event for select to mpdash_app using (true);

-- Journal write. Any caller with EXECUTE may write 'request' events (REST, MCP); every other
-- kind only the web (mpdash_app) – an allow-list, so a new login role cannot forge an approval or
-- a revocation. Retention is app.purge_api_journal (by time, never by the traffic).
create or replace function app.log_api_event(
  p_kind text, p_surface text, p_key_id uuid, p_client_name text, p_endpoint text,
  p_status integer, p_latency_ms integer, p_ip text, p_actor text, p_detail text
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if p_kind is distinct from 'request' and session_user <> 'mpdash_app' then
    raise exception 'app.log_api_event: only the web writes events other than request' using errcode = '42501';
  end if;
  insert into app.api_event (kind, surface, key_id, client_name, endpoint, status, latency_ms, ip, actor, detail)
  values (p_kind, p_surface, p_key_id, left(p_client_name, 100), left(p_endpoint, 200), p_status,
          case when p_latency_ms is null then null else greatest(p_latency_ms, 0) end,
          left(p_ip, 64), left(p_actor, 320), left(p_detail, 200));
end;
$$;

-- Retention by time: the nightly worker job ops.journal_cleanup (mpdash_sync) calls
-- it; also usable by hand. Each table at most p_batch rows a call; the job repeats the call
-- until nothing is left. Returns the number of rows removed.
create or replace function app.purge_api_journal(p_batch integer default 10000)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_batch integer := least(greatest(coalesce(p_batch, 10000), 1), 100000);
  n integer;
  total integer := 0;
begin
  delete from app.api_event
  where id in (select e.id from app.api_event e where e.at < now() - interval '90 days' order by e.at limit v_batch);
  get diagnostics n = row_count;
  total := total + n;
  delete from app.device_auth
  where id in (select d.id from app.device_auth d where d.created_at < now() - interval '90 days' order by d.created_at limit v_batch);
  get diagnostics n = row_count;
  total := total + n;
  delete from app.device_attempt
  where id in (select a.id from app.device_attempt a where a.at < now() - interval '1 day' order by a.at limit v_batch);
  get diagnostics n = row_count;
  return total + n;
end;
$$;

-- Who holds a key: valid = not revoked, not expired, the holder still an allowed user. A row
-- for an invalid key too, so the journal can name the device whose request was refused.
-- The holder of a device key is found by its owner_user_id (the GoTrue id of the approver),
-- never by an e-mail: an e-mail re-bound to another account leaves the key without a holder
-- (invalid), and the old account keeps nothing under a new e-mail it was not approved for
-- either – the row must still carry the e-mail of the approval (created_by). A manual key keeps
-- the e-mail rule of 0004/0007. user_id = app.allowed_user.auth_user_id: the MCP server checks
-- it against its own allowlist.
create or replace function app.verify_access_token(p_key_hash bytea)
returns table (key_id uuid, user_email text, user_role text, user_id uuid, owner_user_id uuid, kind text, scope text,
               name text, created_at timestamptz, expires_at timestamptz, valid boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select k.id, u.email, u.role, u.auth_user_id, k.owner_user_id, k.kind, k.scope, k.name, k.created_at, k.expires_at,
         (k.revoked_at is null and k.expires_at > now() and u.email is not null)
  from app.api_key k
  left join app.allowed_user u
    on case when k.kind = 'device'
            then u.auth_user_id = k.owner_user_id and u.email = k.created_by
            else u.email = k.created_by end
  where k.key_hash = p_key_hash;
$$;

-- POST /oauth/device/code. Outcomes: ok, invalid_client, invalid_scope, slow_down (the rate
-- of the address bucket: 5 logins in 10 minutes; of its wider network – IPv6 /48, IPv4 /24 – 15
-- in 10 minutes), busy (a queue is full: 2 pending per bucket, 6 per wider network, 50 overall;
-- or the start lock was not free within lock_timeout), code_taken (the caller draws another code).
-- 50 pending overall keeps the chance of a guessed code below 50 / 10^6 per try (only signed-in
-- allowed users can try). Nothing is ever evicted: an
-- accepted login lives its full TTL, a full queue answers busy – an anonymous flood can make the
-- CLI login unavailable for a while (honest 503), never break a login already shown to a user,
-- and the cabinet itself is not affected. One transaction-level advisory lock serialises the
-- starts, so the counts and the insert are atomic; it waits at most lock_timeout. Expired
-- pending rows are marked with SKIP LOCKED: a start never waits for a row a poll or a lookup holds.
create or replace function app.device_start(
  p_device_code_hash bytea, p_user_code text, p_client_id text, p_client_name text, p_scope text,
  p_ip text, p_bucket text, p_wide text, p_ttl_sec integer
)
returns table (outcome text, id uuid, expires_at timestamptz, interval_sec integer)
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1s'
as $$
#variable_conflict use_column
declare
  v_id uuid;
  v_exp timestamptz;
  v_bucket text := left(coalesce(p_bucket, 'unknown'), 64);
  v_wide text := left(coalesce(p_wide, p_bucket, 'unknown'), 64);
begin
  if p_client_id is distinct from 'mpdash-cli' then
    return query select 'invalid_client'::text, null::uuid, null::timestamptz, null::integer;
    return;
  end if;
  if coalesce(p_scope, 'read') <> 'read' then
    return query select 'invalid_scope'::text, null::uuid, null::timestamptz, null::integer;
    return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('app.device_start', 0));
  update app.device_auth d set status = 'expired'
  where d.id in (select x.id from app.device_auth x
                 where x.status = 'pending' and x.expires_at <= now()
                 for update skip locked);
  if (select count(*) from app.device_auth d where d.request_bucket = v_bucket and d.created_at > now() - interval '10 minutes') >= 5
     or (select count(*) from app.device_auth d where d.request_wide = v_wide and d.created_at > now() - interval '10 minutes') >= 15 then
    return query select 'slow_down'::text, null::uuid, null::timestamptz, null::integer;
    return;
  end if;
  -- Pending = not expired yet (a row the sweep above skipped because it was locked still counts
  -- as gone once its time is up).
  if (select count(*) from app.device_auth d where d.request_bucket = v_bucket and d.status = 'pending' and d.expires_at > now()) >= 2
     or (select count(*) from app.device_auth d where d.request_wide = v_wide and d.status = 'pending' and d.expires_at > now()) >= 6
     or (select count(*) from app.device_auth d where d.status = 'pending' and d.expires_at > now()) >= 50 then
    return query select 'busy'::text, null::uuid, null::timestamptz, null::integer;
    return;
  end if;
  insert into app.device_auth (device_code_hash, user_code, client_id, client_name, scope, request_ip, request_bucket, request_wide, expires_at)
  values (p_device_code_hash, p_user_code, p_client_id, p_client_name, 'read', left(p_ip, 64), v_bucket, v_wide,
          now() + make_interval(secs => least(greatest(p_ttl_sec, 60), 900)))
  on conflict (user_code) where status = 'pending' do nothing
  returning device_auth.id, device_auth.expires_at into v_id, v_exp;
  if v_id is null then
    return query select 'code_taken'::text, null::uuid, null::timestamptz, null::integer;
    return;
  end if;
  insert into app.api_event (kind, surface, client_name, endpoint, status, ip)
  values ('device.start', 'oauth', p_client_name, '/oauth/device/code', 200, left(p_ip, 64));
  return query select 'ok'::text, v_id, v_exp, 5;
end;
$$;

-- POST /oauth/token (grant urn:ietf:params:oauth:grant-type:device_code). The caller passes a
-- fresh key's sha256 and prefix on every poll; it is stored only when the login is approved.
-- Outcomes: authorization_pending, slow_down (polled before the interval; interval + 5 s),
-- expired_token, access_denied, invalid_grant (unknown or already used code), issued.
create or replace function app.device_poll(p_device_code_hash bytea, p_key_hash bytea, p_prefix text, p_ip text)
returns table (outcome text, interval_sec integer, key_id uuid, key_expires_at timestamptz, client_name text, scope text)
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1s'
as $$
#variable_conflict use_column
declare
  d app.device_auth%rowtype;
  v_key uuid;
  v_exp timestamptz;
begin
  select * into d from app.device_auth x where x.device_code_hash = p_device_code_hash for update;
  if not found or d.status in ('issued') then
    return query select 'invalid_grant'::text, null::integer, null::uuid, null::timestamptz, null::text, null::text;
    return;
  end if;
  -- An approved login may still be collected for 60 s past the code's expiry: «Разрешить» a
  -- moment before the end must not show «разрешён» to a device that then gets expired_token.
  if d.status = 'expired' or (d.expires_at <= now() and not (d.status = 'approved' and now() < d.expires_at + interval '60 seconds')) then
    update app.device_auth x set status = 'expired' where x.id = d.id and x.status in ('pending', 'approved');
    return query select 'expired_token'::text, null::integer, null::uuid, null::timestamptz, null::text, null::text;
    return;
  end if;
  if d.status = 'denied' then
    return query select 'access_denied'::text, null::integer, null::uuid, null::timestamptz, null::text, null::text;
    return;
  end if;
  -- Half a second of slack for network jitter of a client that waits exactly the interval.
  if d.last_poll_at is not null and now() < d.last_poll_at + make_interval(secs => d.interval_sec) - interval '0.5 seconds' then
    update app.device_auth x set interval_sec = least(x.interval_sec + 5, 60), last_poll_at = now() where x.id = d.id
    returning x.interval_sec into d.interval_sec;
    return query select 'slow_down'::text, d.interval_sec, null::uuid, null::timestamptz, null::text, null::text;
    return;
  end if;
  update app.device_auth x set last_poll_at = now() where x.id = d.id;
  if d.status = 'pending' then
    return query select 'authorization_pending'::text, d.interval_sec, null::uuid, null::timestamptz, null::text, null::text;
    return;
  end if;
  -- Approved: the approver must still be an allowed user bound to the same GoTrue id.
  if d.decided_user_id is null
     or not exists (select 1 from app.allowed_user u where u.email = d.decided_by and u.auth_user_id = d.decided_user_id) then
    update app.device_auth x set status = 'denied' where x.id = d.id;
    return query select 'access_denied'::text, null::integer, null::uuid, null::timestamptz, null::text, null::text;
    return;
  end if;
  insert into app.api_key (name, prefix, key_hash, created_by, owner_user_id, expires_at, kind, scope)
  values (d.client_name, p_prefix, p_key_hash, d.decided_by, d.decided_user_id, now() + interval '90 days', 'device', d.scope)
  returning id, expires_at into v_key, v_exp;
  update app.device_auth x set status = 'issued', key_id = v_key where x.id = d.id;
  insert into app.api_event (kind, surface, key_id, client_name, endpoint, status, ip, actor)
  values ('token.issued', 'oauth', v_key, d.client_name, '/oauth/token', 200, left(p_ip, 64), d.decided_by);
  return query select 'issued'::text, d.interval_sec, v_key, v_exp, d.client_name, d.scope;
end;
$$;

-- The code typed on /device by a signed-in allowed user. p_actor_id is the verified `sub` of
-- the web session: the allowed-user row of the e-mail must be bound to exactly this GoTrue id
-- (0018), else nothing is shown (unbound / forbidden). Outcomes: ok (with the request and the
-- confirm nonce stored as its sha256), not_found, locked, forbidden, unbound. Advisory locks on
-- the user and on the address bucket make the attempt count and its insert atomic: parallel
-- lookups cannot try more codes than the limits allow.
create or replace function app.device_lookup(
  p_user_code text, p_actor text, p_actor_id uuid, p_ip text, p_bucket text, p_confirm_hash bytea
)
returns table (outcome text, id uuid, user_code text, client_name text, scope text, request_ip text,
               created_at timestamptz, expires_at timestamptz)
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1s'
as $$
#variable_conflict use_column
declare
  v_actor text;
  v_bound uuid;
  v_bucket text := left(coalesce(p_bucket, 'unknown'), 64);
  d app.device_auth%rowtype;
begin
  select u.email, u.auth_user_id into v_actor, v_bound from app.allowed_user u where lower(u.email) = lower(p_actor) limit 1;
  if v_actor is null or p_confirm_hash is null or octet_length(p_confirm_hash) <> 32 then
    return query select 'forbidden'::text, null::uuid, null::text, null::text, null::text, null::text, null::timestamptz, null::timestamptz;
    return;
  end if;
  if v_bound is null then
    return query select 'unbound'::text, null::uuid, null::text, null::text, null::text, null::text, null::timestamptz, null::timestamptz;
    return;
  end if;
  if p_actor_id is null or v_bound <> p_actor_id then
    return query select 'forbidden'::text, null::uuid, null::text, null::text, null::text, null::text, null::timestamptz, null::timestamptz;
    return;
  end if;
  -- Always the user first, then the address: one order, no deadlock between two lookups.
  perform pg_advisory_xact_lock(hashtextextended('app.device_attempt:actor:' || v_actor, 0));
  perform pg_advisory_xact_lock(hashtextextended('app.device_attempt:ip:' || v_bucket, 0));
  if (select count(*) from app.device_attempt a where a.actor = v_actor and a.at > now() - interval '10 minutes') >= 5
     or (select count(*) from app.device_attempt a where a.ip = v_bucket and a.at > now() - interval '10 minutes') >= 20 then
    return query select 'locked'::text, null::uuid, null::text, null::text, null::text, null::text, null::timestamptz, null::timestamptz;
    return;
  end if;
  if p_user_code ~ '^[0-9]{6}$' then
    select * into d from app.device_auth x
    where x.user_code = p_user_code and x.status = 'pending' and x.expires_at > now()
    for update;
  end if;
  if d.id is null then
    insert into app.device_attempt (actor, ip) values (v_actor, v_bucket);
    insert into app.api_event (kind, surface, endpoint, ip, actor) values ('device.code_wrong', 'web', '/device', left(p_ip, 64), v_actor);
    if (select count(*) from app.device_attempt a where a.actor = v_actor and a.at > now() - interval '10 minutes') >= 5 then
      insert into app.api_event (kind, surface, endpoint, ip, actor) values ('device.locked', 'web', '/device', left(p_ip, 64), v_actor);
      return query select 'locked'::text, null::uuid, null::text, null::text, null::text, null::text, null::timestamptz, null::timestamptz;
      return;
    end if;
    return query select 'not_found'::text, null::uuid, null::text, null::text, null::text, null::text, null::timestamptz, null::timestamptz;
    return;
  end if;
  update app.device_auth x set confirm_hash = p_confirm_hash, confirm_by = v_actor, confirm_at = now() where x.id = d.id;
  return query select 'ok'::text, d.id, d.user_code, d.client_name, d.scope, d.request_ip, d.created_at, d.expires_at;
end;
$$;

-- «Разрешить» / «Отклонить». Valid only with the nonce of the last lookup by the same user and
-- the same GoTrue id (10 minutes); the nonce is cleared, so a decision is made once. Approving
-- always needs p_ack – the «я запустил этот вход сам» box, next to the code to compare (RFC 8628
-- 5.4: device-code phishing works from any network, also the user's own, so the box never
-- depends on the address). Outcomes: approved, denied, ack_required (nothing changed, the nonce
-- stays), invalid, expired, forbidden.
create or replace function app.device_decide(
  p_id uuid, p_confirm_hash bytea, p_actor text, p_actor_id uuid, p_approve boolean, p_ip text, p_bucket text, p_ack boolean
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1s'
as $$
#variable_conflict use_column
declare
  v_actor text;
  d app.device_auth%rowtype;
begin
  select u.email into v_actor from app.allowed_user u
  where lower(u.email) = lower(p_actor) and u.auth_user_id = p_actor_id limit 1;
  if v_actor is null then
    return 'forbidden';
  end if;
  select * into d from app.device_auth x
  where x.id = p_id and x.status = 'pending' and x.confirm_by = v_actor
    and x.confirm_hash = p_confirm_hash and x.confirm_at > now() - interval '10 minutes'
  for update;
  if not found then
    return 'invalid';
  end if;
  if d.expires_at <= now() then
    update app.device_auth x set status = 'expired', confirm_hash = null where x.id = d.id;
    return 'expired';
  end if;
  if p_approve and p_ack is not true then
    return 'ack_required';
  end if;
  update app.device_auth x
  set status = case when p_approve then 'approved' else 'denied' end,
      decided_by = v_actor, decided_user_id = p_actor_id, decided_at = now(), confirm_hash = null
  where x.id = d.id;
  insert into app.api_event (kind, surface, client_name, endpoint, status, ip, actor)
  values (case when p_approve then 'device.approved' else 'device.denied' end, 'web', d.client_name, '/device', 200,
          left(p_ip, 64), v_actor);
  return case when p_approve then 'approved' else 'denied' end;
end;
$$;

-- Approved logins whose key the device has not collected yet («Подключения и API»):
-- between «Разрешить» and the device's next poll nothing could be undone so far. Every allowed
-- user sees them, like the device keys. Collectable = approved and within the 60 s of grace of
-- app.device_poll.
create or replace function app.device_approved()
returns table (id uuid, client_name text, request_ip text, decided_by text, decided_at timestamptz, expires_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select d.id, d.client_name, d.request_ip, d.decided_by, d.decided_at, d.expires_at
  from app.device_auth d
  where d.status = 'approved' and now() < d.expires_at + interval '60 seconds'
  order by d.decided_at desc
  limit 50;
$$;

-- «Отменить» an approved login before its key is issued: the request becomes denied, the
-- device's next poll gets access_denied and no key. An allowed user bound to the GoTrue id
-- (p_actor_id) only. Outcomes: cancelled, gone (not approved any more – issued, expired, denied;
-- an issued key is switched off with «Отключить»), forbidden. A poll that holds the row is
-- waited for at most lock_timeout (then 55P03, the caller answers «busy»).
create or replace function app.device_cancel(p_id uuid, p_actor text, p_actor_id uuid, p_ip text)
returns text
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1s'
as $$
#variable_conflict use_column
declare
  v_actor text;
  v_name text;
begin
  select u.email into v_actor from app.allowed_user u
  where lower(u.email) = lower(p_actor) and u.auth_user_id = p_actor_id limit 1;
  if v_actor is null then
    return 'forbidden';
  end if;
  update app.device_auth x set status = 'denied', decided_by = v_actor, decided_user_id = p_actor_id, decided_at = now()
  where x.id = p_id and x.status = 'approved'
  returning x.client_name into v_name;
  if not found then
    return 'gone';
  end if;
  insert into app.api_event (kind, surface, client_name, endpoint, status, ip, actor, detail)
  values ('device.denied', 'web', v_name, '/connections', 200, left(p_ip, 64), v_actor, 'cancelled');
  return 'cancelled';
end;
$$;

revoke all on function app.log_api_event(text, text, uuid, text, text, integer, integer, text, text, text) from public;
revoke all on function app.purge_api_journal(integer) from public;
revoke all on function app.verify_access_token(bytea) from public;
revoke all on function app.device_start(bytea, text, text, text, text, text, text, text, integer) from public;
revoke all on function app.device_poll(bytea, bytea, text, text) from public;
revoke all on function app.device_lookup(text, text, uuid, text, text, bytea) from public;
revoke all on function app.device_decide(uuid, bytea, text, uuid, boolean, text, text, boolean) from public;
revoke all on function app.device_approved() from public;
revoke all on function app.device_cancel(uuid, text, uuid, text) from public;

grant execute on function app.log_api_event(text, text, uuid, text, text, integer, integer, text, text, text) to mpdash_read, mpdash_app;
grant execute on function app.purge_api_journal(integer) to mpdash_sync;
grant execute on function app.verify_access_token(bytea) to mpdash_read;
grant execute on function app.device_start(bytea, text, text, text, text, text, text, text, integer) to mpdash_app;
grant execute on function app.device_poll(bytea, bytea, text, text) to mpdash_app;
grant execute on function app.device_lookup(text, text, uuid, text, text, bytea) to mpdash_app;
grant execute on function app.device_decide(uuid, bytea, text, uuid, boolean, text, text, boolean) to mpdash_app;
grant execute on function app.device_approved() to mpdash_app;
grant execute on function app.device_cancel(uuid, text, uuid, text) to mpdash_app;
