#!/usr/bin/env bash
# Integration test of scripts/local-live-run.sh: real local Postgres 17 cluster, real
# deploy/scripts and worker, but no network – a preload replaces fetch() in every node
# process and answers every WB call with 401. Needs Postgres 17 binaries and
# apps/worker/node_modules (npm ci), otherwise SKIP.
#
# Usage: scripts/tests/test-local-live-run.sh

# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
run="$repo/scripts/local-live-run.sh"

if [ -z "${PG_BIN:-}" ]; then
  for d in /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin /usr/lib/postgresql/17/bin; do
    if [ -x "$d/initdb" ]; then PG_BIN="$d"; break; fi
  done
fi
[ -n "${PG_BIN:-}" ] && [ -x "$PG_BIN/initdb" ] || { echo "SKIP: no Postgres 17 binaries"; exit 0; }
export PG_BIN
[ -d "$repo/apps/worker/node_modules/postgres" ] || { echo "SKIP: apps/worker/node_modules missing (npm ci)"; exit 0; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/rlive.XXXXXX")"
live="$tmp/live"
cleanup() {
  local rc=$?
  local version
  while IFS= read -r version; do
    "$PG_BIN/pg_ctl" -D "$(dirname "$version")" -m immediate stop >/dev/null 2>&1 || true
  done < <(find "$tmp" -path '*/data/PG_VERSION')
  if [ -n "${holder:-}" ]; then kill "$holder" 2>/dev/null || true; fi
  rm -rf "$tmp"
  if [ "$rc" -ne 0 ]; then echo "test-local-live-run: ABORTED (exit $rc)"; fi
  exit "$rc"
}
trap cleanup EXIT

failures=0
ok()   { echo "ok   - $*"; }
bad()  { echo "FAIL - $*"; failures=$((failures + 1)); }
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
# run_live OUT ARGS... – runs the script, keeps its exit code in $rc.
rc=0
run_live() {
  local out="$1"
  shift
  rc=0
  "$run" "$@" >"$out" 2>&1 || rc=$?
}

# --- dummy key (JWT shape, no real secret) and the fetch stub ---------------------------
keyfile="$tmp/wb.key"
node -e '
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const s = 2 ** 30 + [1, 2, 3, 5, 6, 7, 13].reduce((a, n) => a + 2 ** n, 0);
  const exp = Math.floor(Date.now() / 1000) + 90 * 86400;
  process.stdout.write(b({ alg: "ES256" }) + "." + b({ exp, s }) + ".TESTKEYSIGMARKER");' >"$keyfile"
chmod 600 "$keyfile"
cat >"$tmp/fetch-stub.mjs" <<'EOF'
import { appendFileSync, readFileSync } from 'node:fs';
const key = readFileSync(process.env.STUB_KEY_FILE, 'utf8').trim();
globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  const auth = init?.headers?.Authorization === key ? 'key-ok' : 'key-bad';
  appendFileSync(process.env.STUB_LOG, `${u.host} ${u.pathname} ${auth}\n`);
  return new Response('{"detail":"STUBRESPONSEMARKER"}', { status: 401 });
};
EOF
export STUB_KEY_FILE="$keyfile" STUB_LOG="$tmp/requests.log"
export NODE_OPTIONS="--import=$tmp/fetch-stub.mjs"
: >"$STUB_LOG"

# --- T1 argument checks: nothing is created, nothing is called --------------------------
usage_case() {
  local name="$1"
  shift
  run_live "$tmp/usage.out" "$@"
  if [ "$rc" -eq 2 ] && [ ! -e "$live" ]; then ok "T1 $name: exit 2, nothing created"; else bad "T1 $name: exit $rc: $(tail -3 "$tmp/usage.out")"; fi
}
usage_case "no arguments"
usage_case "no --key-file" --dir "$live"
usage_case "missing key file" --dir "$live" --key-file "$tmp/nope.key"
usage_case "bad --days" --dir "$live" --key-file "$keyfile" --days 0
usage_case "bad --backfill-from" --dir "$live" --key-file "$keyfile" --backfill-from 2026-02-30
usage_case "future --backfill-from" --dir "$live" --key-file "$keyfile" --backfill-from 2999-01-01
usage_case "unknown option" --dir "$live" --key-file "$keyfile" --force

run_live "$tmp/inrepo.out" --dir "$repo/live-test-dir" --key-file "$keyfile"
[ "$rc" -ne 0 ] && [ ! -e "$repo/live-test-dir" ] && grep -q 'inside the repository' "$tmp/inrepo.out" \
  && ok "T2a --dir inside the repository refused" || bad "T2a exit $rc: $(cat "$tmp/inrepo.out")"
mkdir -p "$tmp/foreign"
echo "someone else's file" >"$tmp/foreign/file"
chmod 755 "$tmp/foreign"
run_live "$tmp/foreign.out" --dir "$tmp/foreign" --key-file "$keyfile"
[ "$rc" -ne 0 ] && [ "$(mode_of "$tmp/foreign")" = "755" ] && [ "$(find "$tmp/foreign" -mindepth 1 | wc -l | tr -d ' ')" = "1" ] \
  && ok "T2b a non-empty directory of someone else is left untouched" || bad "T2b exit $rc: $(cat "$tmp/foreign.out")"
[ ! -s "$STUB_LOG" ] && ok "T2c no request before the arguments are accepted" || bad "T2c requests: $(cat "$STUB_LOG")"

# --- T3 first run: bootstrap, every job, backfill, summary -------------------------------
today="$(node -e 'process.stdout.write(new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10))')"
first="$tmp/run1.out"
# The run starts on a port file naming a port that nothing listens on but that cannot be bound (a
# connect() sees it closed; this is how a port held by an outgoing connection looks to the
# script): it must pick another port, and from below the ephemeral range (the kernel hands
# out 32768-60999 to outgoing connections, so random ports up there fail to bind now and then).
# shellcheck source=../../deploy/tests/lib-free-ports.sh
source "$repo/deploy/tests/lib-free-ports.sh"
held_port="$(free_port_base 1)"
python3 -I -c '
import socket, sys, time
s = socket.socket()
s.bind(("127.0.0.1", int(sys.argv[1])))
print("up", flush=True)
time.sleep(600)
' "$held_port" >"$tmp/holder.out" &
holder=$!
for _ in $(seq 1 50); do grep -q up "$tmp/holder.out" && break; sleep 0.1; done
mkdir -p "$live"
chmod 700 "$live"
: >"$live/.mpdash-live"
echo "$held_port" >"$live/port"
MPDASH_LIVE_BACKFILL_JOBS="wb.orders" run_live "$first" --dir "$live" --key-file "$keyfile" --days 3 --backfill-from "$today"
kill "$holder" 2>/dev/null || true
wait "$holder" 2>/dev/null || true
picked="$(cat "$live/port" 2>/dev/null || true)"
[[ "$picked" =~ ^[0-9]+$ ]] && [ "$picked" != "$held_port" ] && [ "$picked" -ge 20000 ] && [ "$picked" -lt 32768 ] \
  && ok "T3g a port that cannot be bound is not kept; the pick is in 20000-32767 (held $held_port, got $picked)" \
  || bad "T3g held port $held_port, port file '$picked' (want another port in 20000-32767)"
[ "$rc" -eq 3 ] && ok "T3a failed jobs: exit 3" || { bad "T3a exit $rc"; cat "$first"; }
wb_jobs=(orders sales order_feed stocks ads ad_costs finance storage returns cards prices feedbacks)
missing=""
for j in "${wb_jobs[@]}"; do
  grep -qE "^step wb\.$j: error auth_failed http=401 \(exit 1\)$" "$first" || missing="$missing wb.$j"
done
[ -z "$missing" ] && ok "T3b ${#wb_jobs[@]} wb jobs ran and failed cleanly on 401" || { bad "T3b missing:$missing"; cat "$first"; }
# The funnel asks only for known products: none here (cards failed), so no request, 0 rows.
[ "$(grep -cE '^step wb\.' "$first")" = "13" ] && grep -qE '^step wb\.funnel: ok$' "$first" \
  && [ "$(grep -m1 -oE '^step wb\.[a-z_]+' "$first")" = "step wb.cards" ] \
  && ok "T3b2 13 wb steps, cards before the funnel" || { bad "T3b2"; grep '^step' "$first" || true; }
grep -qE '^step ops\.check_keys: ok' "$first" && grep -qE '^step mart\.recompute: ok' "$first" \
  && grep -qE '^step qa\.wb_finance_week: skipped' "$first" && grep -qE '^step qa\.mart_gaps: skipped' "$first" \
  && grep -qE '^step qa\.stocks_fresh: error' "$first" && grep -qE '^step qa\.key_expiry: ok' "$first" \
  && ok "T3c check_keys, mart.recompute and the 4 qa jobs ran after the wb jobs" || { bad "T3c"; grep '^step' "$first" || true; }
grep -qE '^step backfill wb\.orders: error 1 of 1 windows failed' "$first" \
  && ok "T3d backfill ran its window and its failure is reported" || { bad "T3d"; grep 'backfill' "$first" || true; }
if [ -s "$STUB_LOG" ] && ! grep -v -E '^[a-z-]+-api\.wildberries\.ru /[^ ]+ key-ok$' "$STUB_LOG" >/dev/null; then
  ok "T3e $(wc -l <"$STUB_LOG" | tr -d ' ') requests, all to WB API hosts with the key of --key-file"
else
  bad "T3e requests: $(cat "$STUB_LOG")"
fi
grep -qE '^ core\.order_line +\| +0 ' "$first" && grep -qE '^ ops\.sync_run +\| +[1-9]' "$first" \
  && grep -q 'маркетплейс отклонил ключ API (HTTP 401)' "$first" \
  && ok "T3f summary: table counts, job statuses and error messages" || { bad "T3f summary"; cat "$first"; }

# --- T4 secrets -------------------------------------------------------------------------
port="$(sed -n 4p "$live/data/postmaster.pid")"
sock="$(sed -n 5p "$live/data/postmaster.pid")"
[ "$(mode_of "$live")" = "700" ] && [ "$(mode_of "$live/secrets")" = "700" ] && [ "$(mode_of "$sock")" = "700" ] \
  && [ "$(mode_of "$live/secrets/db-mpdash_sync.password")" = "600" ] && [ "$(mode_of "$live/secrets/supabase.env")" = "600" ] \
  && ok "T4a dir, secrets and socket 700, secret files 600" || bad "T4a modes"
found=0
grep -rqF --exclude='.s.PGSQL.*' -e TESTKEYSIGMARKER "$live" "$first" || found=$?
printed=0
grep -rqF -e STUBRESPONSEMARKER "$live/logs" "$live/pg.log" "$first" || printed=$?
# grep: 1 = searched everything and found nothing.
if [ "$found" -eq 1 ] && [ "$printed" -eq 1 ]; then
  ok "T4b the key is nowhere in the output or --dir; the error answer is not printed or logged"
else
  bad "T4b key in the output or --dir (grep exit $found), or the answer printed or logged (grep exit $printed)"
fi
details="$("$PG_BIN/psql" -X -At -h "$sock" -p "$port" -U supabase_admin -d postgres \
  -c "select count(*) from ops.sync_run where http_status = 401 and error_detail like '%STUBRESPONSEMARKER%'")"
[ "$details" -ge 12 ] && ok "T4f the error answer is kept in ops.sync_run.error_detail ($details runs)" \
  || bad "T4f error_detail rows: $details"
leak=0
for role in mpdash_sync mpdash_app mpdash_read; do
  pw="$(cat "$live/secrets/db-$role.password")"
  if grep -qF "$pw" "$first" "$live/pg.log" || grep -rqF "$pw" "$live/logs"; then leak=1; fi
done
[ "$leak" -eq 0 ] && ok "T4c no role password in the output or logs" || bad "T4c password leaked"
if grep -qE '^host +all +[a-z_,]+ +[^ ]+ +trust' "$live/data/pg_hba.conf"; then
  bad "T4d trust over TCP in a persistent cluster"
else
  ok "T4d TCP logins need a password; trust only on the 700 socket"
fi
# Every table of the data schemas is in the summary (guard for new migrations).
q() { "$PG_BIN/psql" -X -At -h "$sock" -p "$port" -U supabase_admin -d postgres -c "$1"; }
tables="$(q "select schemaname || '.' || tablename from pg_tables where schemaname in ('raw','core','mart','ops') order by 1")"
uncovered=""
for t in $tables; do
  grep -qF "'$t'" "$repo/scripts/local-live-summary.sql" || uncovered="$uncovered $t"
done
[ -n "$tables" ] && [ -z "$uncovered" ] && ok "T4e summary covers every raw/core/mart/ops table" || bad "T4e not in summary:$uncovered"

# --- T5 second run, stop, start again ----------------------------------------------------
sysid() { LC_ALL=C "$PG_BIN/pg_controldata" "$live/data" | grep 'system identifier'; }
id1="$(sysid)"
pw1="$(shasum -a 256 "$live/secrets/db-mpdash_sync.password")"
run_live "$tmp/run2.out" --dir "$live" --key-file "$keyfile" --days 2
[ "$rc" -eq 3 ] && grep -q 'cluster already running' "$tmp/run2.out" && grep -q 'migrations: applied 0' "$tmp/run2.out" \
  && [ "$(sysid)" = "$id1" ] && [ "$(shasum -a 256 "$live/secrets/db-mpdash_sync.password")" = "$pw1" ] \
  && ok "T5a second run reuses the running cluster and its secrets" || { bad "T5a exit $rc"; cat "$tmp/run2.out"; }
if grep -q '^step backfill' "$tmp/run2.out"; then bad "T5b backfill ran without --backfill-from"; else ok "T5b no backfill without --backfill-from"; fi
run_live "$tmp/stop.out" --dir "$live" --stop
[ "$rc" -eq 0 ] && ! "$PG_BIN/pg_ctl" -D "$live/data" status >/dev/null 2>&1 && [ -f "$live/data/PG_VERSION" ] \
  && ok "T5c --stop stops the cluster and keeps it" || bad "T5c exit $rc: $(cat "$tmp/stop.out")"
run_live "$tmp/stop2.out" --dir "$live" --stop
[ "$rc" -eq 0 ] && grep -q 'not running' "$tmp/stop2.out" && ok "T5d --stop twice is fine" || bad "T5d exit $rc"
run_live "$tmp/run3.out" --dir "$live" --key-file "$keyfile" --days 2
[ "$rc" -eq 3 ] && grep -q 'cluster started' "$tmp/run3.out" && [ "$(sysid)" = "$id1" ] \
  && ok "T5e after --stop the same cluster starts again" || { bad "T5e exit $rc"; cat "$tmp/run3.out"; }
run_live "$tmp/stop3.out" --dir "$tmp/never-created" --stop
[ "$rc" -ne 0 ] && [ ! -e "$tmp/never-created" ] && ok "T5f --stop on a missing dir fails and creates nothing" || bad "T5f exit $rc"

# --- T6 a --dir too long for a unix socket path -----------------------------------------
long="$tmp/$(printf 'x%.0s' {1..90})/live"
mkdir -p "$(dirname "$long")"
run_live "$tmp/long.out" --dir "$long" --key-file "$keyfile" --days 1
long_sock="$(sed -n 5p "$long/data/postmaster.pid" 2>/dev/null || true)"
[ "$rc" -eq 3 ] && [[ "$long_sock" == /tmp/mpdash-live-* ]] && [ "$(mode_of "$long_sock")" = "700" ] \
  && ok "T6 long --dir: private short socket dir" || { bad "T6 exit $rc, socket '$long_sock'"; tail -20 "$tmp/long.out"; }
run_live "$tmp/long-stop.out" --dir "$long" --stop
[ "$rc" -eq 0 ] || bad "T6 stop: $(cat "$tmp/long-stop.out")"
if [[ "$long_sock" == /tmp/mpdash-live-* ]]; then rmdir "$long_sock" 2>/dev/null || true; fi

echo
if [ "$failures" -eq 0 ]; then
  echo "test-local-live-run: PASS"
else
  echo "test-local-live-run: FAIL ($failures)"
  exit 1
fi
