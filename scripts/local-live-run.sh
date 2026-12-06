#!/usr/bin/env bash
# Live run of the WB worker against a real read-only key into a local Postgres 17 cluster,
# before the server is up. Run by hand; usage: docs/local-live-run.md.
#
# The cluster and its secrets live in --dir and are kept; the cluster keeps running until
# --stop. Bootstrap is the one of deploy/tests/test-db-local.sh (Supabase roles emulated,
# deploy/scripts in MPDASH_DB_MODE=direct), except that nothing is trusted over TCP.
# The WB key is only passed to the worker as a path (MPDASH_WB_KEY_FILE): never read here.
# MPDASH_LIVE_BACKFILL_JOBS="wb.orders ..." narrows the backfill to these jobs.
#
# Exit code: 0 all steps ok, 1 setup failed, 2 wrong arguments, 3 some steps failed.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

usage_text() {
  cat <<'EOF'
usage: scripts/local-live-run.sh --dir DIR --key-file FILE [--days N] [--backfill-from YYYY-MM-DD]
       scripts/local-live-run.sh --dir DIR --stop
EOF
}
usage_error() {
  echo "ERROR: $*" >&2
  usage_text >&2
  exit 2
}

# is_date VALUE – a real calendar date YYYY-MM-DD (2026-02-30 is not one).
is_date() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 1
  node -e 'const d = process.argv[1]; const t = new Date(d + "T00:00:00Z");
    process.exit(!Number.isNaN(t.getTime()) && t.toISOString().startsWith(d) ? 0 : 1)' "$1" 2>/dev/null
}

# --- arguments --------------------------------------------------------------------------
dir="" key_file="" days=30 backfill_from="" stop=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dir | --key-file | --days | --backfill-from)
      if ! { [ $# -ge 2 ] && [ -n "$2" ]; }; then usage_error "$1 needs a value"; fi
      case "$1" in
        --dir) dir="$2" ;;
        --key-file) key_file="$2" ;;
        --days) days="$2" ;;
        --backfill-from) backfill_from="$2" ;;
      esac
      shift 2
      ;;
    --stop) stop=1; shift ;;
    -h | --help) usage_text; exit 0 ;;
    # The value is not echoed: it may be a key pasted by mistake.
    *) usage_error "unknown argument" ;;
  esac
done

[ -n "$dir" ] || usage_error "--dir is required"
today=""
if [ "$stop" -eq 0 ]; then
  [ -n "$key_file" ] || usage_error "--key-file is required"
  if ! { [ -f "$key_file" ] && [ -r "$key_file" ] && [ -s "$key_file" ]; }; then usage_error "--key-file: no readable non-empty file there"; fi
  [[ "$days" =~ ^[1-9][0-9]{0,3}$ ]] || usage_error "--days must be a number from 1 to 9999"
  command -v node >/dev/null 2>&1 || { echo "ERROR: node (>= 22.18) not found" >&2; exit 1; }
  # Moscow date (UTC+3, no daylight saving), as the worker counts days.
  today="$(node -e 'process.stdout.write(new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10))')"
  if [ -n "$backfill_from" ]; then
    is_date "$backfill_from" || usage_error "--backfill-from must be a date YYYY-MM-DD"
    [[ ! "$backfill_from" > "$today" ]] || usage_error "--backfill-from is in the future"
  fi
fi

command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 not found" >&2; exit 1; }
real_path() { python3 -I -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"; }
dir="$(real_path "$dir")"

# deploy/scripts take everything from the environment; set it all, inherit nothing.
export MPDASH_DB_MODE=direct
export MPDASH_DB_ADMIN_USER=supabase_admin MPDASH_DB_NAME=postgres
export MPDASH_SECRETS_DIR="$dir/secrets" MPDASH_ENV_FILE="$dir/secrets/supabase.env"
export MPDASH_MIGRATIONS_DIR="$repo/db/migrations"
export MPDASH_ROLE_HOST=127.0.0.1
unset MPDASH_MIGRATE_REAPPLY
# shellcheck source=deploy/scripts/lib.sh
source "$repo/deploy/scripts/lib.sh"
scripts="$repo/deploy/scripts"

case "$dir" in
  *"'"* | *,*) die "--dir must not contain quotes or commas" ;;
esac
case "$dir/" in
  "$repo"/*) die "--dir is inside the repository: secrets and data must live outside it" ;;
esac

if [ -z "${PG_BIN:-}" ]; then
  for d in /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin /usr/lib/postgresql/17/bin; do
    if [ -x "$d/initdb" ]; then PG_BIN="$d"; break; fi
  done
fi
if ! { [ -n "${PG_BIN:-}" ] && [ -x "$PG_BIN/initdb" ]; }; then die "Postgres 17 binaries not found (set PG_BIN)"; fi
export PATH="$PG_BIN:$PATH"
[[ "$(postgres --version)" == *" 17."* ]] || die "Postgres 17 is needed, found: $(postgres --version)"

data="$dir/data"
marker="$dir/.mpdash-live"
cluster_running() { pg_ctl -D "$data" status >/dev/null 2>&1; }

# --- stop -------------------------------------------------------------------------------
if [ "$stop" -eq 1 ]; then
  if ! { [ -f "$marker" ] && [ -f "$data/PG_VERSION" ]; }; then die "no cluster of this script in $dir"; fi
  if cluster_running; then
    pg_ctl -D "$data" -m fast -w stop >/dev/null
    log "cluster stopped, data and secrets kept in $dir"
  else
    log "cluster is not running"
  fi
  exit 0
fi

key_file="$(real_path "$key_file")"

# --- directory --------------------------------------------------------------------------
if [ -e "$dir" ]; then
  if ! { [ -d "$dir" ] && [ -O "$dir" ]; }; then die "$dir is not a directory of $(id -un)"; fi
  if [ ! -f "$marker" ] && [ -n "$(ls -A "$dir")" ]; then
    die "$dir is not empty and was not created by this script"
  fi
fi
umask 077
mkdir -p "$dir"
chmod 700 "$dir"
: >"$marker"

if [ ! -d "$repo/apps/worker/node_modules/postgres" ]; then
  log "npm ci in apps/worker"
  npm ci --prefix "$repo/apps/worker" --no-audit --no-fund >/dev/null || die "npm ci in apps/worker failed"
fi

# --- cluster ----------------------------------------------------------------------------
export LC_ALL=C LANG=C
if [ ! -f "$data/PG_VERSION" ]; then
  log "initdb $data"
  initdb -D "$data" -U supabase_admin -A trust --locale=C -E UTF8 >/dev/null
fi

if cluster_running; then
  port="$(sed -n 4p "$data/postmaster.pid")"
  sock="$(sed -n 5p "$data/postmaster.pid")"
  log "cluster already running (port $port)"
else
  sock="$dir/sock"
  # A unix socket path is limited to 103 bytes (macOS): a long --dir gets a short one.
  if [ "$(printf '%s' "$sock/.s.PGSQL.65535" | wc -c)" -gt 103 ]; then
    sock="/tmp/mpdash-live-$(id -u)-$(printf '%s' "$dir" | cksum | cut -d' ' -f1)"
  fi
  mkdir -p "$sock"
  if ! { [ ! -L "$sock" ] && [ -O "$sock" ]; }; then die "socket dir $sock is not a directory of $(id -un)"; fi
  chmod 700 "$sock"

  port=""
  if [ -f "$dir/port" ]; then port="$(<"$dir/port")"; fi
  # A port is free when the server can bind it: a connect() probe misses ports held by outgoing
  # connections (nothing listens there, the bind still fails). The kernel hands 32768-60999 out
  # to outgoing connections, so new ports come from 20000-32767.
  port_is_bindable() {
    python3 -I -c '
import socket, sys
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    s.bind(("127.0.0.1", int(sys.argv[1])))
    s.listen(1)
except OSError:
    sys.exit(1)
finally:
    s.close()
' "$1"
  }
  tries=0
  until [[ "$port" =~ ^[0-9]+$ ]] && port_is_bindable "$port"; do
    tries=$((tries + 1))
    [ "$tries" -le 20 ] || die "no free local port found"
    port=$((20000 + RANDOM % 12768))
  done
  echo "$port" >"$dir/port"

  # Admin over the private unix socket; every TCP login (the worker) needs its password.
  cat >"$data/pg_hba.conf" <<'EOF'
local all all              trust
host  all all 127.0.0.1/32 scram-sha-256
EOF
  # The server settings of the db service in deploy/compose.yml (no statement logging), as
  # in deploy/tests/test-db-local.sh.
  compose_pg_opts="$(grep -oE '"-c", "[a-z_.]+=[^"]*"' "$repo/deploy/compose.yml" | sed -E 's/^"-c", "(.*)"$/-c \1/' \
    | grep -v 'config_file=' | tr '\n' ' ')"
  pg_ctl -D "$data" -l "$dir/pg.log" -w \
    -o "-p $port -k '$sock' -c listen_addresses=127.0.0.1 -c unix_socket_permissions=0700 -c password_encryption=scram-sha-256 $compose_pg_opts" \
    start >/dev/null || die "Postgres did not start, see $dir/pg.log"
  log "cluster started (port $port)"
fi
export MPDASH_DIRECT_ADMIN_HOST="$sock" MPDASH_DIRECT_PORT="$port" MPDASH_ROLE_PORT="$port"

admin() { psql -X -q -v ON_ERROR_STOP=1 -h "$sock" -p "$port" -U supabase_admin -d postgres "$@"; }
echo 'select 1;' | admin -At >/dev/null || die "cannot connect to the cluster – run with --stop, then again"

# Supabase API roles and their default grants in `public` (as in test-db-local.sh), idempotent.
admin >/dev/null <<'EOF'
select format('create role %I %s', v.name, v.opts)
from (values
  ('anon', 'nologin noinherit'),
  ('authenticated', 'nologin noinherit'),
  ('service_role', 'nologin noinherit bypassrls'),
  ('authenticator', 'login noinherit'),
  ('supabase_auth_admin', 'login noinherit'),
  ('pgbouncer', 'login noinherit'),
  ('supabase_functions_admin', 'login noinherit'),
  ('supabase_storage_admin', 'login noinherit')
) as v(name, opts)
where not exists (select 1 from pg_roles r where r.rolname = v.name)
\gexec
grant anon, authenticated, service_role to authenticator;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
EOF

"$scripts/gen-secrets.sh"
PGOPTIONS='-c client_min_messages=warning' "$scripts/migrate.sh"
"$scripts/set-role-passwords.sh"

# --- worker steps -----------------------------------------------------------------------
logs="$dir/logs"
mkdir -p "$logs"
log_file="$logs/run-$(date -u +%Y%m%dT%H%M%SZ)-$$.log"
step_file="$logs/.step.$$"
# Keep the exit status (bash 3.2: an aborted run must not end with 0).
trap 'rc=$?; rm -f "$step_file"; exit "$rc"' EXIT

worker() {
  MPDASH_DB_HOST=127.0.0.1 MPDASH_DB_PORT="$port" MPDASH_DB_USER=mpdash_sync \
    MPDASH_DB_PASSWORD_FILE="$MPDASH_SECRETS_DIR/db-mpdash_sync.password" MPDASH_WB_KEY_FILE="$key_file" \
    node "$repo/apps/worker/src/main.ts" "$@"
}
# worker_logged ARGS... – output to the step file and the run log; returns the exit code.
worker_logged() {
  local rc=0
  worker "$@" >"$step_file" 2>&1 || rc=$?
  cat "$step_file" >>"$log_file"
  return "$rc"
}
# field LINE NAME – a value of a JSON log line of the worker (closed set of fields).
field() { sed -nE "s/.*\"$2\":\"?([A-Za-z0-9_.]+)\"?[,}].*/\\1/p" <<<"$1"; }
last_run_id() { echo 'select coalesce(max(id), 0) from ops.sync_run;' | admin -At; }

failed=0
# run_job NAME ARGS... – one job; a failure is counted and the run goes on.
run_job() {
  local name="$1" rc=0 line status code http text
  shift
  log "running $name"
  worker_logged job "$name" "$@" || rc=$?
  line="$(grep -E '"event":"job\.(finish|skipped)"' "$step_file" | tail -1 || true)"
  status="$(field "$line" status)"
  [[ "$line" != *'"event":"job.skipped"'* ]] || status=skipped
  if [ -z "$status" ]; then
    # The worker stopped before the job (database, key file, crash): details in the log.
    line="$(grep -E '"event":"worker\.stop"' "$step_file" | tail -1 || true)"
    status="no result, see the log"
    failed=$((failed + 1))
  elif [ "$rc" -ne 0 ] || [ "$status" = "partial" ]; then
    failed=$((failed + 1))
  fi
  code="$(field "$line" code)"
  http="$(field "$line" http_status)"
  text="$status"
  [ -z "$code" ] || text="$text $code"
  [ -z "$http" ] || [ "$http" = "null" ] || text="$text http=$http"
  [ "$rc" -eq 0 ] || text="$text (exit $rc)"
  echo "step $name: $text"
}

# run_backfill JOB – queue the windows from --backfill-from and run the queue. The CLI exits
# 0 even when windows fail, so the result is read from the runs of this call.
run_backfill() {
  local job="$1" rc=0 since total bad_n why
  log "running backfill $job from $backfill_from"
  since="$(last_run_id)"
  worker_logged backfill wb "$job" --from "$backfill_from" --run || rc=$?
  # Latest attempt of every window of this job.
  IFS='|' read -r total bad_n why < <(admin -At -v since="$since" -v job="$job" <<'EOF'
select count(*), count(*) filter (where status <> 'ok'),
       coalesce(string_agg(distinct error || coalesce(' http=' || http_status, ''), ', ') filter (where status <> 'ok'), '')
from (select distinct on (window_from, window_to) status, error, http_status
      from ops.sync_run
      where id > :since and job = :'job' and mode = 'backfill'
      order by window_from, window_to, id desc) t;
EOF
  ) || die "cannot read the backfill result of $job"
  if [ "$rc" -ne 0 ] || [ "$total" -eq 0 ]; then
    failed=$((failed + 1))
    echo "step backfill $job: error, no result (exit $rc), see the log"
  elif [ "$bad_n" -ne 0 ]; then
    failed=$((failed + 1))
    echo "step backfill $job: error $bad_n of $total windows failed${why:+ ($why)}"
  else
    echo "step backfill $job: ok, $total windows"
  fi
}

since_id="$(last_run_id)"
log "worker log: $log_file"
run_job ops.check_keys
# All 13 wb jobs. cards goes first, as in the nightly entry of config/schedule.json:
# wb.funnel asks only for the products already in core.product.
for job in cards orders sales order_feed stocks funnel ads ad_costs finance storage returns prices feedbacks; do
  run_job "wb.$job" --days "$days"
done

if [ -n "$backfill_from" ]; then
  # Jobs with history in the API (stocks, cards and prices have none).
  read -r -a backfill_jobs <<<"${MPDASH_LIVE_BACKFILL_JOBS:-wb.orders wb.sales wb.order_feed wb.funnel wb.ads wb.ad_costs wb.finance wb.storage wb.returns wb.feedbacks}"
  for job in "${backfill_jobs[@]}"; do
    run_backfill "$job"
  done
fi

# Marts over everything that was just loaded: the longer of --days and the backfill.
window_start="$(node -e 'process.stdout.write(new Date(Date.parse(process.argv[1]) - (Number(process.argv[2]) - 1) * 864e5).toISOString().slice(0, 10))' "$today" "$days")"
if [ -n "$backfill_from" ] && [[ "$backfill_from" < "$window_start" ]]; then
  run_job mart.recompute --from "$backfill_from"
else
  run_job mart.recompute --days "$days"
fi
for job in wb_finance_week mart_gaps stocks_fresh key_expiry; do
  run_job "qa.$job"
done

# --- summary ----------------------------------------------------------------------------
admin -v since_id="$since_id" -f "$repo/scripts/local-live-summary.sql"

echo
echo "steps failed: $failed"
echo "worker log: $log_file"
echo "cluster is running; stop it: scripts/local-live-run.sh --dir '$dir' --stop"
if [ "$failed" -ne 0 ]; then exit 3; fi
