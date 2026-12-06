#!/usr/bin/env bash
# Access lists of the stack, as the DB superuser inside the db container (values passed as
# psql variables, quoted by psql – no SQL built from the arguments):
#   allowed-user EMAIL owner|seller [AUTH_USER_UUID]  – web / REST keys / MCP consent
#   link-telegram EMAIL|AUTH_USER_UUID TG_ID          – login by Telegram as that allowed user
#                                                       (needs its UUID; TG_ID 0 removes the link)
#   mcp-client CLIENT_ID NAME                         – OAuth client allowed for MCP
#   hook-check                                        – grants of the access token hook
#                                                       (docs/mcp/README.md, deploy 2)
#   list                                              – both lists
#
# Usage: sudo deploy/shared/seed-access.sh <command> [args]
set -euo pipefail

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() { sed -n '2,10p' "$0" >&2; exit 2; }
uuid_re='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

cmd="${1:-}"
[ -n "$cmd" ] || usage
shift
case "$cmd" in
  allowed-user)
    if ! { [ $# -ge 2 ] && [ $# -le 3 ]; }; then usage; fi
    email="$1" role="$2" uid="${3:-}"
    if ! { [[ "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] && [ "${#email}" -le 254 ]; }; then die "bad email"; fi
    [[ "$role" =~ ^(owner|seller)$ ]] || die "role must be owner or seller"
    [ -z "$uid" ] || [[ "$uid" =~ $uuid_re ]] || die "AUTH_USER_UUID must be a lowercase UUID"
    psql_admin -v email="$email" -v role="$role" -v uid="$uid" <<'SQL'
insert into app.allowed_user (email, role, auth_user_id)
values (lower(:'email'), :'role', nullif(:'uid', '')::uuid)
on conflict (email) do update
  set role = excluded.role,
      auth_user_id = coalesce(excluded.auth_user_id, app.allowed_user.auth_user_id);
SQL
    log "allowed_user upserted"
    ;;
  link-telegram)
    [ $# -eq 2 ] || usage
    who="$1" tg="$2"
    [[ "$tg" =~ ^(0|[1-9][0-9]{0,15})$ ]] || die "TG_ID must be a Telegram user id (digits) or 0"
    if [[ "$who" =~ $uuid_re ]]; then
      email="" uid="$who"
    elif [[ "$who" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] && [ "${#who}" -le 254 ]; then
      email="$who" uid=""
    else
      die "first argument: the e-mail or the lowercase auth user UUID of an allowed user"
    fi
    # One Telegram account opens one cabinet user: the id is taken from any other row first,
    # in the same transaction. Exactly one allowed user must match, else nothing changes.
    out="$(psql_admin -At -v email="$email" -v uid="$uid" -v tg="$tg" <<'SQL'
begin;
update app.allowed_user set telegram_id = null
 where :'tg' <> '0' and telegram_id = :'tg'::bigint
   and not coalesce((:'email' <> '' and lower(email) = lower(:'email')) or auth_user_id = nullif(:'uid', '')::uuid, false);
with t as (
  update app.allowed_user set telegram_id = nullif(:'tg', '0')::bigint
   where ((:'email' <> '' and lower(email) = lower(:'email'))
      or (:'uid' <> '' and auth_user_id = nullif(:'uid', '')::uuid))
     and (:'tg' = '0' or auth_user_id is not null)
  returning 1
)
select count(*) = 1 as one from t \gset
\if :one
commit;
\echo linked
\else
rollback;
\echo nomatch
\endif
SQL
)" || die "link-telegram: SQL failed, nothing changed"
    case "$out" in
      *linked) log "telegram id linked (0 = link removed)" ;;
      *) die "no single allowed user with a stored auth user UUID matches – add it first: $0 allowed-user EMAIL owner|seller UUID" ;;
    esac
    ;;
  mcp-client)
    [ $# -eq 2 ] || usage
    cid="$1" name="$2"
    [[ "$cid" =~ ^[A-Za-z0-9._:-]{1,200}$ ]] || die "bad client_id"
    [[ "$name" =~ ^[[:print:]]{1,100}$ ]] || die "name: 1-100 printable characters"
    psql_admin -v cid="$cid" -v name="$name" <<'SQL'
insert into app.mcp_client (client_id, name) values (:'cid', :'name')
on conflict (client_id) do update set name = excluded.name;
SQL
    log "mcp_client upserted"
    ;;
  hook-check)
    [ $# -eq 0 ] || usage
    out="$(psql_admin -At <<'SQL'
select has_function_privilege('supabase_auth_admin', 'app.mcp_access_token_hook(jsonb)', 'execute')::text
    || ' ' || has_function_privilege('supabase_auth_admin', 'app.is_mcp_client(text)', 'execute')::text
    || ' ' || has_function_privilege('supabase_auth_admin', 'app.mcp_resource()', 'execute')::text
    || ' ' || coalesce(app.mcp_resource(), 'no-resource')
    || ' ' || has_table_privilege('supabase_auth_admin', 'app.mcp_client', 'select')::text;
begin;
set local role supabase_auth_admin;
-- Both calls must return the claims unchanged, without an error (docs/mcp/README.md).
select app.mcp_access_token_hook(j) = j from (select '{"claims": {"aud": "authenticated", "sub": "x"}}'::jsonb as j) s;
select app.mcp_access_token_hook(j) = j from (select '{"claims": {"aud": "authenticated", "sub": "x", "client_id": "smoke"}}'::jsonb as j) s;
rollback;
SQL
)" || die "hook-check: SQL failed – do NOT enable the hook (worker migrate --reapply, then again)"
    expected="true true true https://$(env_value MPDASH_MCP_DOMAIN)/mcp false"$'\nt\nt'
    if [ "$out" = "$expected" ]; then
      echo "hook-check: OK – MCP_HOOK_ENABLED=true may be set in $MPDASH_ENV_FILE"
    else
      echo "hook-check: FAIL – got: $(tr '\n' ' ' <<<"$out")(want: $(tr '\n' ' ' <<<"$expected")); do NOT enable the hook"
      exit 1
    fi
    ;;
  list)
    psql_admin -c "select email, role, auth_user_id, telegram_id from app.allowed_user order by email" \
      -c "select client_id, name, created_at from app.mcp_client order by created_at" </dev/null
    ;;
  *) usage ;;
esac
