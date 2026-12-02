#!/usr/bin/env bash
# Health and isolation checks of mpdash's stack. Prints one PASS/FAIL/SKIP line per check,
# exits 1 if anything failed. Read-only: every write attempt runs in a rolled-back transaction.
#
# Usage: deploy/scripts/healthcheck.sh
#   In MPDASH_DB_MODE=direct (local tests) container, port and HTTP checks are skipped.
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

failures=0
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; failures=$((failures + 1)); }
skip() { echo "SKIP: $*"; }

# run_ok NAME ROLE SQL – PASS if the SQL succeeds as ROLE (admin = superuser).
run_ok() {
  local name="$1" role="$2" sql="$3" err
  if [ "$role" = "admin" ]; then
    err="$(echo "$sql" | psql_admin -At 2>&1 >/dev/null)" && { pass "$name"; return; }
  else
    err="$(echo "$sql" | psql_role "$role" -At 2>&1 >/dev/null)" && { pass "$name"; return; }
  fi
  fail "$name – ${err//$'\n'/ }"
}

# run_denied NAME ROLE SQL PATTERN – PASS if the SQL fails and stderr matches PATTERN.
run_denied() {
  local name="$1" role="$2" sql="$3" pattern="$4" err
  if err="$(echo "$sql" | psql_role "$role" -At 2>&1 >/dev/null)"; then
    fail "$name – statement succeeded"
    return
  fi
  if [[ "$err" =~ $pattern ]]; then
    pass "$name"
  else
    fail "$name – unexpected error: ${err//$'\n'/ }"
  fi
}

# expect_value NAME ROLE SQL EXPECTED – PASS if the single value equals EXPECTED.
expect_value() {
  local name="$1" role="$2" sql="$3" expected="$4" out
  if [ "$role" = "admin" ]; then
    out="$(echo "$sql" | psql_admin -At 2>&1)" || true
  else
    out="$(echo "$sql" | psql_role "$role" -At 2>&1)" || true
  fi
  if [ "$out" = "$expected" ]; then
    pass "$name"
  else
    fail "$name – got '${out//$'\n'/ }', expected '$expected'"
  fi
}

# --- Containers, ports, HTTP (server only) ---------------------------------------------
if [ "$MPDASH_DB_MODE" = "compose" ]; then
  require_rootless_docker && pass "docker daemon is rootless"

  ps_out="$(compose ps --format '{{.Service}} {{.State}} {{.Health}}')"
  for svc in "${MPDASH_CORE_SERVICES[@]}"; do
    line="$(grep -E "^${svc} " <<<"$ps_out" || true)"
    if [[ "$line" == "$svc running healthy" ]]; then
      pass "container $svc running and healthy"
    else
      fail "container $svc – '${line:-not found}'"
    fi
  done

  # No published port at all: Caddy reaches api-gw only through the unix socket.
  pub_out="$(compose ps --format '{{.Service}}{{range .Publishers}} {{.URL}}:{{.PublishedPort}}{{end}}')"
  bad_pub="$(tr ' ' '\n' <<<"$pub_out" | grep -E ':[0-9]+$' | grep -E -v ':0$' || true)"
  if [ -z "$bad_pub" ]; then
    pass "no container publishes a port on the host"
  else
    fail "ports published on the host: ${bad_pub//$'\n'/ }"
  fi
  if command -v ss >/dev/null 2>&1; then
    # ss -p shows the processes of this user only: none of them (rootlesskit included)
    # may listen on TCP, so no port of the stack exists on the host.
    own_tcp="$(ss -tlnpH 2>/dev/null | grep 'pid=' || true)"
    if [ -z "$own_tcp" ]; then
      pass "ss: no TCP listener owned by $(id -un)"
    else
      fail "ss: TCP listeners of $(id -un): ${own_tcp//$'\n'/ }"
    fi
  else
    skip "ss not installed – host TCP listener check"
  fi

  # Gateway socket: made by Envoy in the private dir; the default ACL gives it
  # u:caddy:rw- and nothing to the group (stat shows 660 = mask). The public dir with the
  # hard link Caddy uses belongs to root: this user can see its owner, mode and ACL, but
  # not its entries (root checks the link after publishing, publish-gw-socket.sh).
  caddy_uid="$(getent passwd "$MPDASH_CADDY_USER" 2>/dev/null | cut -d: -f3 || true)"
  if gw_meta="$(path_meta "$MPDASH_GW_PRIVATE_DIR")" \
    && [ "$(cut -d' ' -f1,3 <<<"$gw_meta")" = "$(id -u) 700" ] && [ ! -L "$MPDASH_GW_PRIVATE_DIR" ] \
    && [ -n "$caddy_uid" ] && [ "$(acl_of "$MPDASH_GW_PRIVATE_DIR" || true)" = "$(gw_private_acl "$caddy_uid")" ]; then
    pass "private gateway dir $MPDASH_GW_PRIVATE_DIR: $(id -un) 700, default ACL u:caddy:rw-"
  else
    fail "private gateway dir $MPDASH_GW_PRIVATE_DIR: '${gw_meta:-missing}' or ACL differs from phase 1"
  fi
  if [ -S "$MPDASH_GW_SOCKET" ] && [ ! -L "$MPDASH_GW_SOCKET" ] && gs_meta="$(path_meta "$MPDASH_GW_SOCKET")" \
    && [ "$(cut -d' ' -f1,3 <<<"$gs_meta")" = "$(id -u) 660" ] \
    && [ -n "$caddy_uid" ] && [ "$(acl_of "$MPDASH_GW_SOCKET" || true)" = "$(gw_socket_acl "$caddy_uid")" ]; then
    pass "gateway socket $MPDASH_GW_SOCKET: $(id -un), ACL u:caddy:rw-, group and others none"
  else
    fail "gateway socket $MPDASH_GW_SOCKET: '${gs_meta:-not a socket}' or its ACL is not u:caddy:rw- only"
  fi
  if gp_meta="$(path_meta "$MPDASH_GW_PUBLIC_DIR")" && [ "$(cut -d' ' -f1,3 <<<"$gp_meta")" = "0 750" ] \
    && [ ! -L "$MPDASH_GW_PUBLIC_DIR" ] && [ ! -x "$MPDASH_GW_PUBLIC_DIR" ] \
    && [ -n "$caddy_uid" ] && [ "$(acl_of "$MPDASH_GW_PUBLIC_DIR" || true)" = "$(gw_public_acl "$caddy_uid")" ]; then
    pass "public gateway dir $MPDASH_GW_PUBLIC_DIR: root, ACL u:caddy:rx only, not searchable by $(id -un)"
  else
    fail "public gateway dir $MPDASH_GW_PUBLIC_DIR: '${gp_meta:-missing}', searchable by $(id -un), or ACL differs from phase 1"
  fi

  # Service roles of auth/rest do not share the superuser password (compared, never printed).
  if [ "$(env_value POSTGRES_PASSWORD)" != "$(env_value AUTH_ADMIN_DB_PASSWORD)" ] \
    && [ "$(env_value POSTGRES_PASSWORD)" != "$(env_value AUTHENTICATOR_DB_PASSWORD)" ] \
    && [ "$(env_value AUTH_ADMIN_DB_PASSWORD)" != "$(env_value AUTHENTICATOR_DB_PASSWORD)" ]; then
    pass "auth / rest / superuser DB passwords are three different values"
  else
    fail "a service role shares a DB password"
  fi
  # supabase_admin over the compose network: rejected by pg_hba even with the right
  # password (PGPASSWORD of the db container is the superuser password).
  hba_err="$(compose exec -T db psql -X -h db -U supabase_admin -d postgres -c 'select 1' 2>&1 >/dev/null || true)"
  if [[ "$hba_err" == *"rejects connection"* ]]; then
    pass "pg_hba rejects supabase_admin over the network"
  else
    fail "supabase_admin over the network: '${hba_err//$'\n'/ }'"
  fi

  if command -v curl >/dev/null 2>&1; then
    # Same path as Caddy: the unix socket. The anon key goes in via stdin (-H @-), not argv.
    code="$(printf 'apikey: %s\n' "$(env_value ANON_KEY)" \
      | curl -sS -o /dev/null -w '%{http_code}' -H @- --unix-socket "$MPDASH_GW_SOCKET" "http://localhost/auth/v1/health" || true)"
    if [ "$code" = "200" ]; then
      pass "auth health via the api-gw socket: 200"
    else
      fail "auth health via api-gw: $code"
    fi
    # Second layer behind Caddy: the email provider is off inside GoTrue itself. A refused
    # grant alone proves nothing (an unknown user is refused too), so the setting is read
    # from the running container; the grants below must still issue no token.
    email_on="$(compose exec -T auth printenv GOTRUE_EXTERNAL_EMAIL_ENABLED 2>/dev/null || true)"
    if [ "$email_on" = "false" ]; then
      pass "GoTrue email provider off (GOTRUE_EXTERNAL_EMAIL_ENABLED=false): no password login"
    else
      fail "GOTRUE_EXTERNAL_EMAIL_ENABLED='$email_on' in the auth container, want false"
    fi
    for body in "form:grant_type=password&email=healthcheck@example.invalid&password=healthcheck" \
                'json:{"email":"healthcheck@example.invalid","password":"healthcheck"}'; do
      kind="${body%%:*}"
      ctype="application/x-www-form-urlencoded"
      [ "$kind" = "json" ] && ctype="application/json"
      resp="$(printf 'apikey: %s\nContent-Type: %s\n' "$(env_value ANON_KEY)" "$ctype" \
        | curl -sS -w '\n%{http_code}' -H @- --data-raw "${body#*:}" --unix-socket "$MPDASH_GW_SOCKET" \
          "http://localhost/auth/v1/token?grant_type=password" || true)"
      code="${resp##*$'\n'}"
      if [[ "$code" =~ ^4[0-9][0-9]$ ]] && [[ "$resp" != *access_token* ]]; then
        pass "password grant ($kind body) via api-gw: $code, no token"
      else
        fail "password grant ($kind body) via api-gw: $code"
      fi
    done
  else
    skip "curl not installed – auth health, password grant"
  fi

  # The compose network has no route out, and containers must not reach the
  # host (slirp's 10.0.2.2), its addresses or neighbour. Positive control first (the probe
  # reaches api-gw's own 127.0.0.1:8000); a probe that fails to run (exec error, unknown
  # error text) is a FAIL, never "no access".
  net_internal="$(docker network inspect mpdash_default --format '{{.Internal}}' 2>/dev/null || echo error)"
  if [ "$net_internal" = "true" ]; then
    pass "compose network mpdash_default is internal"
  else
    fail "compose network mpdash_default internal='$net_internal', want true"
  fi
  # shellcheck disable=SC2016  # $0/$1 expand inside the container's bash
  probe() {
    local err rc=0
    err="$(compose exec -T api-gw timeout 2 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$1" "$2" 2>&1 >/dev/null)" || rc=$?
    if [ "$rc" -eq 0 ]; then
      echo open
    elif [ "$rc" -eq 124 ]; then
      echo closed:timeout
    else
      case "$err" in
        *"Connection refused"*) echo closed:refused ;;
        *"Network is unreachable"* | *"No route to host"*) echo closed:unreachable ;;
        *) echo "error:rc=$rc" ;;
      esac
    fi
  }
  if [ "$(probe 127.0.0.1 8000)" = "open" ]; then
    # neighbour ports and host addresses from phase 0 (ss.txt) are mandatory, not optional.
    for var in MPDASH_FOREIGN_PORTS MPDASH_HOST_PROBE_ADDRS; do
      if [ -n "${!var:-}" ]; then pass "$var set: ${!var}"; else fail "$var is empty – set it from phase 0 (ss.txt: neighbour ports / host addresses)"; fi
    done
    for addr in 10.0.2.2 ${MPDASH_HOST_PROBE_ADDRS:-}; do
      for port in 22 2019 ${MPDASH_FOREIGN_PORTS:-}; do
        r="$(probe "$addr" "$port")"
        case "$r" in
          open) fail "container api-gw reaches host $addr:$port" ;;
          closed:*) pass "container api-gw cannot reach host $addr:$port (${r#closed:})" ;;
          *) fail "probe of $addr:$port from api-gw failed ($r) – not a proof of no access" ;;
        esac
      done
    done
  else
    fail "loopback probe broken: api-gw cannot reach its own 127.0.0.1:8000"
  fi
else
  skip "containers/ports/http (MPDASH_DB_MODE=$MPDASH_DB_MODE)"
fi

# --- Disk guard (no quota for rootless volumes on the shared disk) --------------------
db_max_mb="${MPDASH_DB_MAX_MB:-10240}"
backup_max_mb="${MPDASH_BACKUP_MAX_MB:-20480}"
expect_value "database + WAL within MPDASH_DB_MAX_MB=$db_max_mb" admin "
  select (select sum(pg_database_size(oid)) from pg_database)
       + (select coalesce(sum(size), 0) from pg_ls_waldir()) <= ${db_max_mb}::bigint * 1024 * 1024;" "t"
if [ -d "$MPDASH_BACKUP_DIR" ]; then
  backup_kb="$(du -sk "$MPDASH_BACKUP_DIR" | awk '{print $1}')"
else
  backup_kb=0
fi
if [ "$backup_kb" -le $((backup_max_mb * 1024)) ]; then
  pass "backups ${backup_kb} KiB within MPDASH_BACKUP_MAX_MB=$backup_max_mb"
else
  fail "backups take ${backup_kb} KiB, over MPDASH_BACKUP_MAX_MB=$backup_max_mb"
fi
space_dir="$MPDASH_BACKUP_DIR"
[ -d "$space_dir" ] || space_dir="$MPDASH_HOME"
[ -d "$space_dir" ] || space_dir="$HOME"
if (require_free_space "$space_dir" 0 "healthcheck") 2>/dev/null; then
  pass "free space on the disk of $space_dir above MPDASH_MIN_FREE_MB=${MPDASH_MIN_FREE_MB:-5120}"
else
  fail "free space on the disk of $space_dir below MPDASH_MIN_FREE_MB=${MPDASH_MIN_FREE_MB:-5120}"
fi

# --- Migrations -----------------------------------------------------------------------
file_count="$(find "$MPDASH_MIGRATIONS_DIR" -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' | wc -l | tr -d ' ')"
[ "$file_count" -gt 0 ] || fail "no migration files in $MPDASH_MIGRATIONS_DIR"
expect_value "all $file_count migrations recorded" admin \
  "select count(*) from ops.schema_migration;" "$file_count"

# No statement text in the server log (the image config sets log_statement=ddl;
# compose.yml overrides it on the command line, also for the init server of the first start).
expect_value "server log keeps no statement text (log_statement, error and duration logging off)" admin "
  select current_setting('log_statement') = 'none'
     and current_setting('log_min_error_statement') = 'panic'
     and current_setting('log_min_duration_statement') = '-1'
     and coalesce(current_setting('pg_stat_statements.track_utility', true), 'off') = 'off';" "t"

expect_value "pg_hba.conf has no invalid lines" admin \
  "select count(*) from pg_hba_file_rules where error is not null;" "0"

# --- Isolation from Supabase API roles -----------------------------------
expect_value "anon/authenticated/service_role/authenticator: no privileges on mpdash schemas" admin "
  select count(*) from pg_roles r cross join pg_namespace n
  where r.rolname in ('anon', 'authenticated', 'service_role', 'authenticator')
    and n.nspname in ('raw', 'core', 'mart', 'ops', 'app')
    and (has_schema_privilege(r.oid, n.oid, 'USAGE') or has_schema_privilege(r.oid, n.oid, 'CREATE'));" "0"
expect_value "anon/authenticated/service_role: no table privileges in mpdash schemas" admin "
  select count(*) from pg_roles r cross join pg_class c join pg_namespace n on n.oid = c.relnamespace
  where r.rolname in ('anon', 'authenticated', 'service_role', 'authenticator')
    and n.nspname in ('raw', 'core', 'mart', 'ops', 'app') and c.relkind in ('r', 'p', 'v', 'm')
    and has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE');" "0"
expect_value "RLS enabled on every table in mpdash schemas" admin "
  select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('raw', 'core', 'mart', 'ops', 'app') and c.relkind in ('r', 'p')
    and not c.relrowsecurity;" "0"
expect_value "mpdash roles are not superuser and do not bypass RLS" admin "
  select count(*) from pg_roles where rolname like 'mpdash\_%' and (rolsuper or rolbypassrls or rolcreaterole);" "0"
expect_value "mpdash schemas owned by mpdash_owner" admin "
  select count(*) from pg_namespace where nspname in ('raw', 'core', 'mart', 'ops', 'app')
    and nspowner = 'mpdash_owner'::regrole;" "5"
expect_value "RLS enabled on every table in the exposed schema public (PostgREST)" admin "
  select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity;" "0"
expect_value "every view in mpdash schemas is security_invoker (views must not bypass RLS)" admin "
  select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('raw', 'core', 'mart', 'ops', 'app') and c.relkind = 'v'
    and not coalesce('security_invoker=true' = any(c.reloptions), false);" "0"
expect_value "every function in mpdash schemas has a fixed search_path" admin "
  select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('raw', 'core', 'mart', 'ops', 'app') and p.prokind = 'f'
    and not exists (select 1 from unnest(p.proconfig) c where c like 'search\_path=%');" "0"
expect_value "no function in mpdash schemas is executable by PUBLIC or Supabase API roles" admin "
  select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  cross join pg_roles r
  where n.nspname in ('raw', 'core', 'mart', 'ops', 'app')
    and r.rolname in ('anon', 'authenticated', 'service_role', 'authenticator')
    and has_function_privilege(r.oid, p.oid, 'EXECUTE');" "0"
expect_value "every foreign key in mpdash schemas has an index with its columns first" admin "
  select count(*) from pg_constraint k join pg_namespace n on n.oid = k.connamespace
  where k.contype = 'f' and n.nspname in ('raw', 'core', 'mart', 'ops', 'app')
    and not exists (
      select 1 from pg_index i
      where i.indrelid = k.conrelid
        and (i.indkey::int2[])[0:cardinality(k.conkey) - 1] @> k.conkey
        and (i.indkey::int2[])[0:cardinality(k.conkey) - 1] <@ k.conkey);" "0"
expect_value "mpdash login roles have a connection limit (max_connections is shared with Supabase)" admin "
  select count(*) from pg_roles
  where rolname in ('mpdash_sync', 'mpdash_app', 'mpdash_read') and rolconnlimit between 1 and 20;" "3"
expect_value "mpdash login roles end idle transactions" admin "
  select count(*) from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
  where r.rolname in ('mpdash_sync', 'mpdash_app', 'mpdash_read')
    and exists (select 1 from unnest(s.setconfig) c where c like 'idle\_in\_transaction\_session\_timeout=%');" "3"
expect_value "every table, view, sequence and type in mpdash schemas owned by mpdash_owner" admin "
  select (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('raw', 'core', 'mart', 'ops', 'app') and c.relowner <> 'mpdash_owner'::regrole)
       + (select count(*) from pg_type t join pg_namespace n on n.oid = t.typnamespace
          where n.nspname in ('raw', 'core', 'mart', 'ops', 'app') and t.typtype = 'e'
            and t.typowner <> 'mpdash_owner'::regrole);" "0"

# --- mpdash_read: REST API and MCP -------------------------------------------------------
run_ok "mpdash_read can SELECT core, mart, ops.sync_status" mpdash_read "
  select count(*) from core.product;
  select count(*) from core.order_line;
  select count(*) from mart.product_day;
  select count(*) from mart.total_day;
  select count(*) from ops.sync_status;"
expect_value "mpdash_read default_transaction_read_only = on" mpdash_read "show default_transaction_read_only;" "on"
expect_value "mpdash_read statement_timeout = 5s" mpdash_read "show statement_timeout;" "5s"
run_denied "mpdash_read cannot INSERT (read-only session)" mpdash_read "
  insert into core.account (marketplace, name, external_id) values ('wb', 'healthcheck', 'hc');" \
  "read-only transaction"
run_denied "mpdash_read cannot INSERT even in a read-write transaction" mpdash_read "
  begin read write;
  insert into core.account (marketplace, name, external_id) values ('wb', 'healthcheck', 'hc');
  rollback;" "permission denied"
run_denied "mpdash_read cannot read raw" mpdash_read "select count(*) from raw.api_response;" "permission denied"
run_denied "mpdash_read cannot read app.api_key" mpdash_read "select count(*) from app.api_key;" "permission denied"
run_denied "mpdash_read cannot read app.allowed_user" mpdash_read "select count(*) from app.allowed_user;" "permission denied"
run_denied "mpdash_read cannot read ops.sync_run beyond the sync_status columns" mpdash_read \
  "select rows_raw from ops.sync_run;" "permission denied"
# ops.sync_run.error reaches mpdash_read: only a code from the closed list of 0011, no free text.
expect_value "ops.sync_run.error: closed list of codes, numeric HTTP status (0011)" admin "
  select count(*) from pg_constraint
  where conrelid = 'ops.sync_run'::regclass and contype = 'c'
    and conname in ('sync_run_error_code', 'sync_run_http_status');" "2"
run_ok "mpdash_read can verify an API key hash and an e-mail via app.* functions" mpdash_read "
  select count(*) from app.verify_api_key(sha256('healthcheck'::bytea));
  select count(*) from app.allowed_user_by_email('healthcheck@invalid');"
run_denied "mpdash_read cannot look up Telegram users (web backend only)" mpdash_read "
  select count(*) from app.allowed_user_by_telegram(0);" "permission denied"
run_ok "mpdash_read can call mart.period_compare" mpdash_read "
  select count(*) from mart.period_compare(current_date - 6, current_date, 'all');"

# --- mpdash_sync: worker -----------------------------------------------------------------
run_ok "mpdash_sync can write raw, core, mart, ops (rolled back)" mpdash_sync "
  begin;
  insert into raw.api_response (source, account_id, endpoint, request, http_status, payload, payload_sha)
    values ('wb', 1, 'healthcheck', '{}', 200, '{}', sha256('healthcheck'::bytea));
  insert into core.account (marketplace, name, external_id) values ('wb', 'healthcheck', 'hc');
  insert into mart.total_day (day) values ('1970-01-01');
  insert into ops.sync_run (source, job, mode) values ('wb', 'healthcheck', 'manual');
  select count(*) from app.item;
  rollback;"
run_denied "mpdash_sync cannot write app.api_key" mpdash_sync "
  begin;
  delete from app.api_key;
  rollback;" "permission denied"
run_ok "mpdash_sync can delete in mart and raw (rolled back)" mpdash_sync "
  begin;
  delete from mart.total_day where day = '1970-01-01';
  delete from raw.api_response where false;
  rollback;"
run_denied "mpdash_sync cannot DELETE in core (upserts only)" mpdash_sync "
  begin;
  delete from core.account where false;
  rollback;" "permission denied"

# --- mpdash_app: web backend -------------------------------------------------------------
run_ok "mpdash_app can read core/mart and write app.item (rolled back)" mpdash_app "
  begin;
  select count(*) from mart.product_day;
  select count(*) from ops.sync_status;
  select count(*) from app.allowed_user;
  insert into app.item (name) values ('healthcheck');
  rollback;"
run_ok "mpdash_app can look up a Telegram user" mpdash_app "
  select count(*) from app.allowed_user_by_telegram(0);"
run_denied "mpdash_app cannot change an API key hash" mpdash_app "
  begin;
  update app.api_key set key_hash = sha256('healthcheck'::bytea) where false;
  rollback;" "permission denied"
run_denied "mpdash_app cannot delete API keys" mpdash_app "
  begin;
  delete from app.api_key where false;
  rollback;" "permission denied"
expect_value "app.api_key: 90-day limit and one-way revocation are enforced by the database" admin "
  select (select count(*) from pg_constraint where conrelid = 'app.api_key'::regclass and conname = 'api_key_max_90_days')
       + (select count(*) from pg_trigger where tgrelid = 'app.api_key'::regclass and tgname = 'api_key_guard' and tgenabled = 'O');" "2"
run_denied "mpdash_app cannot write core" mpdash_app "
  begin;
  insert into core.account (marketplace, name, external_id) values ('wb', 'healthcheck', 'hc');
  rollback;" "permission denied"
run_ok "mpdash_app has the column privilege on core.product.item_id (rolled back)" mpdash_app "
  begin;
  update core.product set item_id = null where false;
  rollback;"
# Without an UPDATE policy the statement above still succeeds and updates 0 rows.
expect_value "RLS UPDATE policy for mpdash_app on core.product (USING and WITH CHECK)" admin "
  select count(*) from pg_policies
  where schemaname = 'core' and tablename = 'product' and cmd = 'UPDATE'
    and 'mpdash_app' = any(roles) and qual is not null and with_check is not null;" "1"
run_denied "mpdash_app cannot change other core.product columns" mpdash_app "
  begin;
  update core.product set title = 'healthcheck' where false;
  rollback;" "permission denied"

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "RESULT: PASS"
else
  echo "RESULT: FAIL ($failures)"
  exit 1
fi
