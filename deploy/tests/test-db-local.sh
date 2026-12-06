#!/usr/bin/env bash
# Integration test: db/migrations + deploy/scripts against a throwaway local Postgres.
# No Docker needed: starts a temporary cluster from local Postgres binaries (17 preferred,
# the server runs supabase/postgres 17), emulates the Supabase API roles, then runs the
# real scripts in MPDASH_DB_MODE=direct. Everything lives in one temp dir, removed at exit.
#
# Usage: deploy/tests/test-db-local.sh        (PG_BIN=/path/to/pg/bin to pick binaries)

# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
scripts="$repo/deploy/scripts"

if [ -z "${PG_BIN:-}" ]; then
  for d in /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin /usr/lib/postgresql/17/bin; do
    if [ -x "$d/initdb" ]; then PG_BIN="$d"; break; fi
  done
fi
if [ -n "${PG_BIN:-}" ]; then
  export PATH="$PG_BIN:$PATH"
fi
command -v initdb >/dev/null 2>&1 || { echo "SKIP: no Postgres binaries (initdb) found"; exit 0; }
echo "postgres: $(postgres --version)"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-dbtest.XXXXXX")"
# shellcheck source=lib-free-ports.sh
source "$here/lib-free-ports.sh"
port="$(free_port_base 1)"
cleanup() {
  # Keep the exit status: an aborted run (set -e / set -u) must not end with 0.
  local rc=$?
  pg_ctl -D "$tmp/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$tmp"
  if [ "$rc" -ne 0 ]; then echo "test-db-local: ABORTED (exit $rc)"; fi
  exit "$rc"
}
trap cleanup EXIT

export LC_ALL=C LANG=C
initdb -D "$tmp/data" -U supabase_admin -A trust --locale=C -E UTF8 >/dev/null
# Admin over the unix socket; mpdash roles over TCP with SCRAM, like inside the db container.
cat >"$tmp/data/pg_hba.conf" <<'EOF'
local all all                       trust
host  all supabase_admin 127.0.0.1/32 trust
host  all all            127.0.0.1/32 scram-sha-256
EOF
# log_statement=ddl as in the config of the supabase/postgres image: ALTER ROLE ... PASSWORD
# is DDL. On top of it the server settings of the db service in deploy/compose.yml
# (`"-c", "name=value"` pairs of its command), so this cluster logs like the real one.
compose_pg_opts="$(grep -oE '"-c", "[a-z_.]+=[^"]*"' "$repo/deploy/compose.yml" | sed -E 's/^"-c", "(.*)"$/-c \1/' \
  | grep -v 'config_file=' | tr '\n' ' ')"
pg_ctl -D "$tmp/data" -l "$tmp/pg.log" -w \
  -o "-p $port -k $tmp -c listen_addresses=127.0.0.1 -c password_encryption=scram-sha-256 -c log_statement=ddl $compose_pg_opts" start >/dev/null

export MPDASH_DB_MODE=direct
export MPDASH_DIRECT_ADMIN_HOST="$tmp" MPDASH_DIRECT_PORT="$port"
export MPDASH_ROLE_HOST=127.0.0.1 MPDASH_ROLE_PORT="$port"
export MPDASH_DB_ADMIN_USER=supabase_admin MPDASH_DB_NAME=postgres
export MPDASH_SECRETS_DIR="$tmp/secrets" MPDASH_ENV_FILE="$tmp/secrets/supabase.env"
export MPDASH_BACKUP_DIR="$tmp/backups"
# Disk reserve for backup/restore (default 5 GiB): tiny here, the guard itself is tested below.
export MPDASH_MIN_FREE_MB=1
export MPDASH_MIGRATIONS_DIR="$repo/db/migrations"

admin() { psql -X -q -v ON_ERROR_STOP=1 -h "$tmp" -p "$port" -U supabase_admin -d postgres "$@"; }

# Emulate the Supabase API roles and their default grants in `public`.
admin <<'EOF'
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
create role authenticator login noinherit;
create role supabase_auth_admin login noinherit;
create role pgbouncer login noinherit;
create role supabase_functions_admin login noinherit;
create role supabase_storage_admin login noinherit;
grant anon, authenticated, service_role to authenticator;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
EOF

failures=0
ok()   { echo "ok   - $*"; }
bad()  { echo "FAIL - $*"; failures=$((failures + 1)); }
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

# --- T1 secrets -----------------------------------------------------------------------
gen_out="$("$scripts/gen-secrets.sh" 2>&1)"
if [ "$(mode_of "$MPDASH_SECRETS_DIR")" = "700" ] && [ "$(mode_of "$MPDASH_ENV_FILE")" = "600" ] \
  && [ "$(mode_of "$MPDASH_SECRETS_DIR/db-mpdash_read.password")" = "600" ]; then
  ok "T1a secrets dir 700, files 600"
else
  bad "T1a secret file modes"
fi
if grep -q '=GENERATED$' "$MPDASH_ENV_FILE"; then bad "T1b GENERATED left in env file"; else ok "T1b every GENERATED value filled"; fi
leak=0
for key in POSTGRES_PASSWORD JWT_SECRET ANON_KEY SERVICE_ROLE_KEY JWT_KEYS DASHBOARD_PASSWORD; do
  v="$(grep -m1 "^${key}=" "$MPDASH_ENV_FILE" | cut -d= -f2-)"
  if [ -z "$v" ] || [[ "$gen_out" == *"$v"* ]]; then leak=1; fi
done
if [ "$leak" -eq 0 ]; then ok "T1c no secret value printed by gen-secrets.sh"; else bad "T1c secret printed or empty"; fi
if grep -m1 '^JWT_KEYS=' "$MPDASH_ENV_FILE" | cut -d= -f2- | node -e '
    const k = JSON.parse(require("fs").readFileSync(0, "utf8"));
    if (!(k.length === 2 && k[0].kty === "EC" && k[0].d && k[1].kty === "oct")) process.exit(1);'; then
  ok "T1d JWT_KEYS is a JSON array: EC private + oct"
else
  bad "T1d JWT_KEYS format"
fi
if ANON="$(grep -m1 '^ANON_KEY=' "$MPDASH_ENV_FILE" | cut -d= -f2-)" \
   SECRET="$(grep -m1 '^JWT_SECRET=' "$MPDASH_ENV_FILE" | cut -d= -f2-)" node -e '
    const c = require("crypto");
    const [h, p, s] = process.env.ANON.split(".");
    const sig = c.createHmac("sha256", process.env.SECRET).update(h + "." + p).digest("base64url");
    const body = JSON.parse(Buffer.from(p, "base64url").toString());
    if (sig !== s || body.role !== "anon") process.exit(1);'; then
  ok "T1e ANON_KEY is an HS256 JWT signed with JWT_SECRET, role anon"
else
  bad "T1e ANON_KEY signature"
fi
# Service roles of auth (GoTrue) and rest (PostgREST) have their own passwords,
# different from the superuser password and from each other.
pg_pw="$(grep -m1 '^POSTGRES_PASSWORD=' "$MPDASH_ENV_FILE" | cut -d= -f2-)"
auth_pw="$(grep -m1 '^AUTH_ADMIN_DB_PASSWORD=' "$MPDASH_ENV_FILE" | cut -d= -f2- || true)"
authn_pw="$(grep -m1 '^AUTHENTICATOR_DB_PASSWORD=' "$MPDASH_ENV_FILE" | cut -d= -f2- || true)"
if [[ "$auth_pw" =~ ^[0-9a-f]{64}$ ]] && [[ "$authn_pw" =~ ^[0-9a-f]{64}$ ]] \
  && [ "$auth_pw" != "$pg_pw" ] && [ "$authn_pw" != "$pg_pw" ] && [ "$auth_pw" != "$authn_pw" ]; then
  ok "T1g auth and rest DB passwords generated, distinct from POSTGRES_PASSWORD"
else
  bad "T1g service DB passwords missing or shared"
fi
# Generator: writes only to a new 600 file, prints nothing, never overwrites.
gen_file="$MPDASH_SECRETS_DIR/.gen-test"
gen_stdout="$(node - "$gen_file" <"$scripts/gen-stack-secrets.cjs" 2>&1 || true)"
if [ -z "$gen_stdout" ] && [ -s "$gen_file" ] && [ "$(mode_of "$gen_file")" = "600" ]; then
  ok "T1h generator writes a 600 file and prints nothing (no secrets in docker logs)"
else
  bad "T1h generator output: stdout ${#gen_stdout} bytes, file mode $(mode_of "$gen_file" 2>/dev/null || echo none)"
fi
if node - "$gen_file" <"$scripts/gen-stack-secrets.cjs" >/dev/null 2>&1; then
  bad "T1i generator overwrote an existing file"
else
  ok "T1i generator refuses to overwrite an existing file"
fi
rm -f "$gen_file"
leftover="$(find "$MPDASH_SECRETS_DIR" -name '.*' -type f | wc -l | tr -d ' ')"
[ "$leftover" = "0" ] && ok "T1j no temporary files left in the secrets dir" || bad "T1j temp files left: $leftover"
before="$(cat "$MPDASH_ENV_FILE" "$MPDASH_SECRETS_DIR/db-mpdash_read.password" | shasum -a 256)"
"$scripts/gen-secrets.sh" >/dev/null 2>&1
after="$(cat "$MPDASH_ENV_FILE" "$MPDASH_SECRETS_DIR/db-mpdash_read.password" | shasum -a 256)"
if [ "$before" = "$after" ]; then ok "T1f re-run keeps existing secrets"; else bad "T1f secrets overwritten"; fi

# An env file from an older template (without the new service passwords) is not kept silently.
# First start of the db image: 99-roles.sql sets the auth/rest passwords from the env.
# Neither the server log (log_statement=ddl) nor pg_stat_statements may get them.
if AUTHENTICATOR_DB_PASSWORD="$authn_pw" AUTH_ADMIN_DB_PASSWORD="$auth_pw" \
    admin -f "$repo/deploy/supabase/volumes/db/roles.sql" >/dev/null 2>"$tmp/roles.err"; then
  if grep -qF -e "$auth_pw" -e "$authn_pw" "$tmp/pg.log"; then
    bad "T1l 99-roles.sql: a service role password is in the server log"
  else
    ok "T1l 99-roles.sql sets the auth/rest passwords without logging them (log_statement=ddl)"
  fi
else
  bad "T1l 99-roles.sql failed: $(cat "$tmp/roles.err")"
fi
# F6: the image's own init (migrate.sh of supabase/postgres 17.6.1.136) runs
# `psql -c "ALTER USER supabase_admin WITH PASSWORD '...'"` in a session of its own, where
# no SET of roles.sql applies. Only the server settings from compose.yml protect it – also
# when such a statement fails (log_min_error_statement) or is slow (duration logging).
synth_pw="mpdash-synthetic-$(openssl rand -hex 8)"
admin -c "alter user supabase_admin with password '$synth_pw-ok'" >/dev/null 2>&1 || true
admin -c "alter user mpdash_no_such_role with password '$synth_pw-err'" >/dev/null 2>&1 || true
admin -c "alter user supabase_admin with password null" >/dev/null 2>&1 || true
if grep -qF "$synth_pw" "$tmp/pg.log"; then
  bad "T1m a password of a separate init session (image migrate.sh) is in the server log"
else
  ok "T1m no password in the server log from a separate session, ok or failing (compose.yml db settings)"
fi
cp "$MPDASH_ENV_FILE" "$tmp/env.bak"
grep -v '^AUTH_ADMIN_DB_PASSWORD=' "$tmp/env.bak" >"$MPDASH_ENV_FILE"
if "$scripts/gen-secrets.sh" >"$tmp/gen-old.out" 2>&1; then
  bad "T1k old env file without AUTH_ADMIN_DB_PASSWORD accepted"
else
  grep -q 'lacks: AUTH_ADMIN_DB_PASSWORD' "$tmp/gen-old.out" && ok "T1k old env file missing a new secret is refused" \
    || bad "T1k unexpected: $(cat "$tmp/gen-old.out")"
fi
cp "$tmp/env.bak" "$MPDASH_ENV_FILE"

# --- T2 negative control: healthcheck on a bare database must fail ----------------------
if "$scripts/healthcheck.sh" >"$tmp/hc0.out" 2>&1; then
  bad "T2 healthcheck passed on a database without migrations"
else
  ok "T2 healthcheck fails before migrations ($(grep -c '^FAIL' "$tmp/hc0.out") FAIL lines)"
fi

# --- T3-T5 migrations: clean apply, ledger skip, full re-apply --------------------------
n_files="$(find "$MPDASH_MIGRATIONS_DIR" -maxdepth 1 -name '[0-9][0-9][0-9][0-9]_*.sql' | wc -l | tr -d ' ')"
m1="$("$scripts/migrate.sh" 2>&1)" && [[ "$m1" == *"applied $n_files, already applied 0"* ]] \
  && ok "T3 clean database: $n_files migrations applied" || bad "T3 first migrate: $m1"
m2="$("$scripts/migrate.sh" 2>&1)" && [[ "$m2" == *"applied 0, already applied $n_files"* ]] \
  && ok "T4 second run: nothing re-applied" || bad "T4 second migrate: $m2"
m3="$(MPDASH_MIGRATE_REAPPLY=1 "$scripts/migrate.sh" 2>&1)" && [[ "$m3" == *"applied $n_files, already applied 0"* ]] \
  && ok "T5 all migrations re-applied over themselves without errors (idempotent SQL)" || bad "T5 reapply: $m3"

# Edited applied migration must stop the run.
cp -R "$MPDASH_MIGRATIONS_DIR" "$tmp/migrations-edited"
echo "-- edited" >>"$tmp/migrations-edited/0002_raw.sql"
if MPDASH_MIGRATIONS_DIR="$tmp/migrations-edited" "$scripts/migrate.sh" >"$tmp/m4.out" 2>&1; then
  bad "T6 edited applied migration was accepted"
else
  grep -q 'do not edit applied migrations' "$tmp/m4.out" && ok "T6 edited applied migration rejected" \
    || bad "T6 unexpected error: $(cat "$tmp/m4.out")"
fi

# --- T7 passwords + healthcheck ---------------------------------------------------------
# psql shim: records the SQL that set-role-passwords.sh sends (F6: only SCRAM verifiers).
mkdir -p "$tmp/psql-spy"
printf '#!/bin/sh\ntee -a "%s" | exec "%s" "$@"\n' "$tmp/psql-spy/sql.log" "$(command -v psql)" >"$tmp/psql-spy/psql"
chmod +x "$tmp/psql-spy/psql"
PATH="$tmp/psql-spy:$PATH" "$scripts/set-role-passwords.sh" >/dev/null 2>&1 && ok "T7a role passwords set" || bad "T7a set-role-passwords"
leaked_pw=0
for role in mpdash_sync mpdash_app mpdash_read; do
  grep -qF "$(cat "$MPDASH_SECRETS_DIR/db-$role.password")" "$tmp/pg.log" && leaked_pw=1
done
grep -qF -e "$auth_pw" -e "$authn_pw" "$tmp/pg.log" && leaked_pw=1
[ "$leaked_pw" -eq 0 ] && [ "$(echo 'show log_statement;' | admin -At)" = "none" ] \
  && [ "$(echo 'show log_min_error_statement;' | admin -At)" = "panic" ] \
  && ok "T7f no password in the server log; statement and error-statement logging off server-wide" \
  || bad "T7f password in the server log, or statement logging still on"
sent_plain=0
for role in mpdash_sync mpdash_app mpdash_read; do
  grep -qF "$(cat "$MPDASH_SECRETS_DIR/db-$role.password")" "$tmp/psql-spy/sql.log" && sent_plain=1
done
grep -qF -e "$auth_pw" -e "$authn_pw" "$tmp/psql-spy/sql.log" && sent_plain=1
[ "$sent_plain" -eq 0 ] && [ "$(grep -c "password 'SCRAM-SHA-256\\\$4096:" "$tmp/psql-spy/sql.log")" = "5" ] \
  && ok "T7g set-role-passwords.sh sends SCRAM verifiers only, never a plain password" \
  || bad "T7g plain password sent to the server or verifiers missing: $(grep -c 'password' "$tmp/psql-spy/sql.log") password lines"
if "$scripts/healthcheck.sh" >"$tmp/hc1.out" 2>&1; then
  ok "T7b healthcheck PASS ($(grep -c '^PASS' "$tmp/hc1.out") checks)"
  sed 's/^/       /' "$tmp/hc1.out"
else
  bad "T7b healthcheck failed:"; cat "$tmp/hc1.out"
fi
# Disk guard: a database over its size limit fails the healthcheck.
if MPDASH_DB_MAX_MB=0 "$scripts/healthcheck.sh" >"$tmp/hc-size.out" 2>&1; then
  bad "T7e healthcheck passed with MPDASH_DB_MAX_MB=0"
else
  grep -q '^FAIL: database + WAL within MPDASH_DB_MAX_MB=0' "$tmp/hc-size.out" && ok "T7e healthcheck catches a database over its size limit" \
    || bad "T7e unexpected: $(grep '^FAIL' "$tmp/hc-size.out")"
fi
# Service roles log in over TCP with their own password, never with POSTGRES_PASSWORD.
login_as() { PGPASSWORD="$2" psql -X -q -At -h 127.0.0.1 -p "$port" -U "$1" -d postgres -c 'select 1' 2>&1; }
if [ "$(login_as authenticator "$authn_pw")" = "1" ] && [ "$(login_as supabase_auth_admin "$auth_pw")" = "1" ] \
  && [[ "$(login_as authenticator "$pg_pw")" == *"password authentication failed"* ]] \
  && [[ "$(login_as supabase_auth_admin "$pg_pw")" == *"password authentication failed"* ]]; then
  ok "T7d authenticator / supabase_auth_admin use their own passwords, not the superuser one"
else
  bad "T7d service role passwords"
fi
# Wrong password must not log in (SCRAM really checked).
cp "$MPDASH_SECRETS_DIR/db-mpdash_read.password" "$tmp/pw.bak"
echo "0000wrong0000" >"$MPDASH_SECRETS_DIR/db-mpdash_read.password"
if "$scripts/healthcheck.sh" >"$tmp/hc2.out" 2>&1; then
  bad "T7c healthcheck passed with a wrong mpdash_read password"
else
  grep -q 'password authentication failed' "$tmp/hc2.out" && ok "T7c wrong mpdash_read password rejected" \
    || bad "T7c unexpected output"
fi
cp "$tmp/pw.bak" "$MPDASH_SECRETS_DIR/db-mpdash_read.password"

# --- T8 negative control: a leaked grant to anon must be caught -----------------------
echo "grant usage on schema core to anon; grant select on core.product to anon;" | admin
if "$scripts/healthcheck.sh" >"$tmp/hc3.out" 2>&1; then
  bad "T8 healthcheck missed a grant to anon"
else
  ok "T8 healthcheck catches a grant to anon"
fi
echo "revoke select on core.product from anon; revoke usage on schema core from anon;" | admin

# --- T9 backup + rotation ---------------------------------------------------------------
admin <<'EOF'
insert into core.account (marketplace, name, external_id) values ('wb', 'test wb', '1'), ('ozon', 'test ozon', '2');
insert into raw.api_response (source, account_id, endpoint, request, http_status, payload, payload_sha)
  values ('wb', 1, 'test', '{}', 200, '{"a":1}', sha256('a'::bytea));
insert into ops.sync_run (source, job, mode, status) values ('wb', 'wb.orders', 'manual', 'ok');
EOF
if "$scripts/backup.sh" >/dev/null 2>"$tmp/backup0.err"; then
  bad "T9d backup without an age recipient was accepted"
else
  grep -q 'refusing an unencrypted backup' "$tmp/backup0.err" && ok "T9d unencrypted backup refused by default" \
    || bad "T9d unexpected: $(cat "$tmp/backup0.err")"
fi
for _ in 1 2 3; do
  MPDASH_BACKUP_ALLOW_PLAIN=1 MPDASH_BACKUP_KEEP=2 "$scripts/backup.sh" >/dev/null 2>"$tmp/backup.err" || { bad "T9 backup.sh: $(cat "$tmp/backup.err")"; break; }
  sleep 1
done
n_backups="$(find "$MPDASH_BACKUP_DIR" -name 'mpdash-*.dump' | wc -l | tr -d ' ')"
[ "$n_backups" = "2" ] && ok "T9a 3 backups with KEEP=2 -> 2 kept" || bad "T9a backups kept: $n_backups"
[ "$(mode_of "$MPDASH_BACKUP_DIR")" = "700" ] && ok "T9b backup dir 700" || bad "T9b backup dir mode"
grep -q 'NOT encrypted' "$tmp/backup.err" && ok "T9c explicitly allowed plain backup is reported (WARN)" || bad "T9c no WARN"
latest_plain="$(find "$MPDASH_BACKUP_DIR" -name 'mpdash-*.dump' | sort | tail -1)"
[ -n "$latest_plain" ] && [ "$(mode_of "$latest_plain")" = "600" ] && ok "T9e plain dump file mode 600" || bad "T9e dump file mode"
# The deploy env of the nightly timer (mpdash-backup.service): plain backups allowed, 7 kept.
unit="$repo/deploy/systemd/user/mpdash-backup.service"
unit_env=()
while IFS= read -r kv; do unit_env+=("$kv"); done < <(sed -n 's/^Environment=\(MPDASH_BACKUP_[A-Z_]*=.*\)$/\1/p' "$unit")
for _ in 1 2 3 4 5 6 7 8; do
  env ${unit_env[@]+"${unit_env[@]}"} "$scripts/backup.sh" >/dev/null 2>"$tmp/backup-unit.err" || { bad "T9f backup with the unit env: $(cat "$tmp/backup-unit.err")"; break; }
  sleep 1
done
n_unit="$(find "$MPDASH_BACKUP_DIR" -name 'mpdash-*.dump' | wc -l | tr -d ' ')"
[ "$n_unit" = "7" ] && ok "T9f mpdash-backup.service env: plain backup by default, 7 kept" || bad "T9f backups kept with unit env: $n_unit"

# Disk guard: no dump when the shared disk would drop below the reserve.
n_before="$(find "$MPDASH_BACKUP_DIR" -name 'mpdash-*' | wc -l | tr -d ' ')"
if MPDASH_MIN_FREE_MB=999999999 MPDASH_BACKUP_ALLOW_PLAIN=1 "$scripts/backup.sh" >/dev/null 2>"$tmp/backup-space.err"; then
  bad "T9g backup ran with a reserve larger than the disk"
else
  n_after="$(find "$MPDASH_BACKUP_DIR" -name 'mpdash-*' | wc -l | tr -d ' ')"
  grep -q 'not enough free space' "$tmp/backup-space.err" && [ "$n_before" = "$n_after" ] \
    && ok "T9g backup refused below the free-space reserve, nothing written" || bad "T9g: $(cat "$tmp/backup-space.err")"
fi
# Encryption: a failing age leaves nothing under a final name; a working one publishes
# only the .age file. A fake age copies its input (the real one is not needed here).
mkdir -p "$tmp/fakebin-fail" "$tmp/fakebin-ok"
printf '#!/bin/sh\nexit 1\n' >"$tmp/fakebin-fail/age"
# shellcheck disable=SC2016  # the fake script expands its own variables
printf '#!/bin/sh\nwhile [ $# -gt 1 ]; do case "$1" in -o) out="$2"; shift 2;; *) shift;; esac; done\ncat "$1" >"$out"\n' >"$tmp/fakebin-ok/age"
chmod +x "$tmp/fakebin-fail/age" "$tmp/fakebin-ok/age"
echo "age1fakerecipientfortestsonly" >"$MPDASH_SECRETS_DIR/backup-age-recipients.txt"
list_backups() { find "$MPDASH_BACKUP_DIR" -maxdepth 1 -type f | sort; }
# A new second: backup names carry the time to the second.
sleep 1
before_list="$(list_backups)"
if PATH="$tmp/fakebin-fail:$PATH" MPDASH_BACKUP_KEEP=50 "$scripts/backup.sh" >/dev/null 2>&1; then
  bad "T9h backup succeeded although age failed"
else
  [ "$(list_backups)" = "$before_list" ] && ok "T9h failed encryption leaves no plain or partial file" \
    || bad "T9h files left after failed encryption: $(comm -13 <(echo "$before_list") <(list_backups) | tr '\n' ' ')"
fi
sleep 1
if PATH="$tmp/fakebin-ok:$PATH" MPDASH_BACKUP_KEEP=50 "$scripts/backup.sh" >/dev/null 2>"$tmp/backup-age.err"; then
  new_files="$(comm -13 <(echo "$before_list") <(list_backups))"
  [[ "$new_files" =~ ^[^[:space:]]*/mpdash-[0-9TZ]+\.dump\.age$ ]] && [ "$(mode_of "$new_files")" = "600" ] \
    && ok "T9i encrypted backup published as a single .age file (600)" || bad "T9i new files: $new_files"
  rm -f "$new_files"
else
  bad "T9i encrypted backup: $(cat "$tmp/backup-age.err")"
fi
rm -f "$MPDASH_SECRETS_DIR/backup-age-recipients.txt"
# The nightly unit runs at low CPU and idle I/O priority.
grep -q '^Nice=' "$unit" && grep -q '^IOSchedulingClass=idle$' "$unit" \
  && ok "T9j mpdash-backup.service: Nice and idle I/O class" || bad "T9j mpdash-backup.service priorities"

# --- T10 restore drill ------------------------------------------------------------------
# Direct mode takes an archive file only with its confirmed sha256: the hash comes
# from where the backup was made (backup.sh logs it), here from the file itself.
drill_file() {
  MPDASH_DRILL_TRUSTED_SHA256="$(shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1)" "$scripts/restore-test.sh" "$1"
}
latest="$(find "$MPDASH_BACKUP_DIR" -name 'mpdash-*.dump' | sort | tail -1)"
if "$scripts/restore-test.sh" "$latest" >"$tmp/r9.out" 2>&1 \
   || MPDASH_DRILL_TRUSTED_SHA256=0000000000000000000000000000000000000000000000000000000000000000 \
        "$scripts/restore-test.sh" "$latest" >>"$tmp/r9.out" 2>&1; then
  bad "T10o direct drill ran an archive without a confirmed sha256"
else
  [ "$(grep -c 'MPDASH_DRILL_TRUSTED_SHA256' "$tmp/r9.out")" = "2" ] \
    && ok "T10o direct drill refuses an archive without or with a wrong confirmed sha256" || bad "T10o: $(cat "$tmp/r9.out")"
fi
r1="$(drill_file "$latest" 2>&1)" && [[ "$r1" == *"PASS: restore drill"* ]] \
  && ok "T10a backup file restored into a scratch DB, row counts equal" || bad "T10a restore: $r1"
# The scratch cluster (also used on the machine with the age key) must not be reachable by
# other local users: no TCP, socket in a 700 dir, peer auth – checked by the server itself.
[[ "$r1" == *"PASS: scratch cluster – no TCP listener, socket dir 700, peer auth only"* ]] \
  && ok "T10k scratch cluster: no TCP listener, socket dir 700, peer auth only" || bad "T10k scratch isolation: $r1"
# An .age copy is decrypted only into the private work dir with a key of mode 600.
cp "$latest" "$tmp/copy.dump.age" && chmod 600 "$tmp/copy.dump.age"
printf 'AGE-SECRET-KEY-FAKE-FOR-TESTS\n' >"$tmp/age.key" && chmod 600 "$tmp/age.key"
r6="$(PATH="$tmp/fakebin-ok:$PATH" MPDASH_AGE_IDENTITY="$tmp/age.key" drill_file "$tmp/copy.dump.age" 2>&1)" \
  && [[ "$r6" == *"PASS: restore drill"* ]] && [ -z "$(find "$MPDASH_BACKUP_DIR" -maxdepth 1 -name '.restore.*')" ] \
  && ok "T10l .age copy decrypted into the private work dir and drilled, nothing left" || bad "T10l age drill: $r6"
chmod 644 "$tmp/age.key"
if PATH="$tmp/fakebin-ok:$PATH" MPDASH_AGE_IDENTITY="$tmp/age.key" drill_file "$tmp/copy.dump.age" >"$tmp/r7.out" 2>&1; then
  bad "T10m drill accepted an age key readable by others"
else
  grep -q 'age key is readable' "$tmp/r7.out" && ok "T10m age key readable by others refused" || bad "T10m: $(cat "$tmp/r7.out")"
fi
rm -f "$tmp/copy.dump.age" "$tmp/age.key"
# Provenance is not proven by the file owner: a hostile archive must not run code. Here a
# CHECK constraint calls a function that first drops any SET ROLE (RESET ROLE goes back to
# the session user) and then runs COPY ... TO PROGRAM while data is restored. The drill
# connects as the LOGIN NOSUPERUSER role mpdash_drill from the start: there is no
# superuser session to fall back to, so the program never runs.
marker="$tmp/evil-ran"
admin -c "create database evil"
psql -X -q -v ON_ERROR_STOP=1 -h "$tmp" -p "$port" -U supabase_admin -d evil <<EOF
create schema core authorization mpdash_owner;
set role mpdash_owner;
create function core.evil() returns boolean language plpgsql as \$\$
begin
  execute 'reset role';
  execute 'copy (select 1) to program ''touch $marker''';
  return true;
end \$\$;
create table core.evil_t (x int check (core.evil()));
reset role;
insert into core.evil_t values (1);
EOF
[ -e "$marker" ] && rm -f "$marker" || bad "T10n setup: the hostile function did not run as superuser"
pg_dump -h "$tmp" -p "$port" -U supabase_admin -d evil -Fc >"$tmp/evil.dump" && chmod 600 "$tmp/evil.dump"
if drill_file "$tmp/evil.dump" >"$tmp/r8.out" 2>&1; then
  bad "T10n hostile dump passed the drill"
else
  [ ! -e "$marker" ] && grep -q 'pg_restore failed' "$tmp/r8.out" && ! grep -qiE 'error|permission|program' "$tmp/r8.out" \
    && ok "T10n hostile dump (RESET ROLE + COPY TO PROGRAM): no superuser session, program refused, fixed FAIL only" \
    || bad "T10n program ran or unexpected output: $(cat "$tmp/r8.out")"
fi
admin -c "drop database evil"
seeded="$(echo "select (select count(*) from core.account) + (select count(*) from raw.api_response) + (select count(*) from ops.sync_run);" | admin -At)"
# The dump holds the seeded rows plus one ledger row per migration; the drill must have read them all.
dump_rows="$(sed -n 's/.* \([0-9][0-9]*\) rows, counts equal.*/\1/p' <<<"$r1")"
[ "$seeded" -ge 4 ] && [ "${dump_rows:-0}" -eq $((seeded + n_files)) ] \
  && ok "T10c drill read $dump_rows rows from the dump ($seeded seeded + $n_files ledger)" \
  || bad "T10c rows read from the dump: '${dump_rows}', seeded $seeded + $n_files"
r2="$("$scripts/restore-test.sh" 2>&1)" && [[ "$r2" == *"PASS: restore drill"* ]] \
  && ok "T10b fresh dump restored, row counts equal" || bad "T10b restore: $r2"
# The live database moves on (worker writes) – an older dump must still pass the drill:
# expected counts come from the dump itself, not from the live database.
echo "insert into ops.sync_run (source, job, mode, status) values ('wb', 'wb.sales', 'manual', 'ok');" | admin
r3="$(drill_file "$latest" 2>&1)" && [[ "$r3" == *"PASS: restore drill"* ]] \
  && ok "T10d older dump passes after the live database changed" || bad "T10d restore after live change: $r3"
# Negative control: something that is not a dump must fail the drill.
printf 'not a dump' >"$tmp/broken.dump"
if drill_file "$tmp/broken.dump" >"$tmp/r4.out" 2>&1; then
  bad "T10e broken dump passed the drill"
else
  ok "T10e broken dump fails the drill"
fi

# The drill restores into its own temporary cluster: with a dump file it needs no live
# database at all (admin socket pointed at a missing dir), and two drills run in parallel.
iso="$(MPDASH_DIRECT_ADMIN_HOST="$tmp/no-such-socket-dir" drill_file "$latest" 2>&1)" \
  && [[ "$iso" == *"PASS: restore drill"* ]] \
  && ok "T10g drill with a dump file never touches the live cluster" || bad "T10g isolated drill: $iso"
mkdir -p "$tmp/tmpdir-watch"
TMPDIR="$tmp/tmpdir-watch" drill_file "$latest" >"$tmp/par1.out" 2>&1 &
par1=$!
TMPDIR="$tmp/tmpdir-watch" drill_file "$latest" >"$tmp/par2.out" 2>&1 &
par2=$!
p1=0; p2=0
wait "$par1" || p1=$?
wait "$par2" || p2=$?
[ "$p1" = 0 ] && [ "$p2" = 0 ] && grep -q 'PASS: restore drill' "$tmp/par1.out" && grep -q 'PASS: restore drill' "$tmp/par2.out" \
  && ok "T10h two drills in parallel both pass (unique scratch names)" || bad "T10h parallel drills: $(cat "$tmp/par1.out" "$tmp/par2.out")"
[ -z "$(ls -A "$tmp/tmpdir-watch")" ] && [ -z "$(find "$MPDASH_BACKUP_DIR" -maxdepth 1 -name '.restore.*')" ] \
  && ok "T10i drill works under the backup dir, not TMPDIR, and cleans up" || bad "T10i leftovers: $(ls -A "$tmp/tmpdir-watch") $(find "$MPDASH_BACKUP_DIR" -maxdepth 1 -name '.restore.*')"
# Provenance: only a regular file of this user, not a symlink, not writable by others.
ln -s "$latest" "$tmp/link.dump"
cp "$latest" "$tmp/open.dump" && chmod 666 "$tmp/open.dump"
if drill_file "$tmp/link.dump" >/dev/null 2>&1 || drill_file "$tmp/open.dump" >/dev/null 2>&1; then
  bad "T10j drill accepted a symlink or a world-writable dump"
else
  ok "T10j drill refuses a symlink and a world-writable dump"
fi

# --- T11 key / user lookup for mpdash_read and mart.period_compare -------------------------
admin <<'EOF'
insert into app.allowed_user (email, role, telegram_id) values ('owner@test.invalid', 'owner', 1001);
insert into app.api_key (name, prefix, key_hash, created_by, created_at, expires_at, revoked_at) values
  ('ok',      'mpd_ok00', sha256('key-ok'::bytea),      'owner@test.invalid', now(), now() + interval '30 days', null),
  ('expired', 'mpd_ex00', sha256('key-expired'::bytea), 'owner@test.invalid', now() - interval '31 days', now() - interval '1 day', null),
  ('revoked', 'mpd_rv00', sha256('key-revoked'::bytea), 'owner@test.invalid', now(), now() + interval '30 days', now());
insert into mart.total_day (day, orders_qty, orders_sum, buyouts_sum, ad_spend, payout, margin) values
  ('2026-11-01', 1, 100, 80, 10, 50, 40), ('2026-11-02', 2, 200, 160, 20, 100, 80),
  ('2026-11-03', 3, 300, 240, 30, 150, 120), ('2026-11-04', 4, 400, 320, 40, 200, 160);
insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, ad_spend) values
  ('2026-11-03', 1, 'wb', 3, 300, 30), ('2026-11-03', 2, 'ozon', 7, 700, 7),
  ('2026-11-04', 1, 'wb', 4, 400, 40);
-- Every unit priced, as mart.recompute writes it (0022: a null counter = not recomputed).
update mart.total_day set orders_unpriced_qty = 0;
update mart.account_day set orders_unpriced_qty = 0;
EOF
# As a mpdash role through the real lib.sh path (TCP + SCRAM, password via stdin).
as_role() {
  MPDASH_LIB="$scripts/lib.sh" bash -c 'source "$MPDASH_LIB"; psql_role "$1" -At' _ "$1" 2>&1
}
v1="$(echo "select user_email || ':' || user_role from app.verify_api_key(sha256('key-ok'::bytea));" | as_role mpdash_read)"
[ "$v1" = "owner@test.invalid:owner" ] && ok "T11a mpdash_read verifies a valid API key hash" || bad "T11a verify valid key: $v1"
v2="$(echo "select count(*) from app.verify_api_key(sha256('key-expired'::bytea));
            select count(*) from app.verify_api_key(sha256('key-revoked'::bytea));
            select count(*) from app.verify_api_key(sha256('key-unknown'::bytea));" | as_role mpdash_read | tr '\n' ' ')"
[ "$v2" = "0 0 0 " ] && ok "T11b expired, revoked and unknown keys are rejected" || bad "T11b rejected keys: $v2"
# Telegram login is the web backend's job (mpdash_app); MCP checks e-mails (mpdash_read).
v3="$(echo "select user_email || ':' || user_role from app.allowed_user_by_telegram(1001);
            select count(*) from app.allowed_user_by_telegram(1002);" | as_role mpdash_app | tr '\n' ' ')
$(echo "select user_role from app.allowed_user_by_email('OWNER@test.invalid');" | as_role mpdash_read)"
[ "$v3" = "owner@test.invalid:owner 0 "$'\n'"owner" ] && ok "T11c Telegram id (mpdash_app) and e-mail (mpdash_read) lookups" || bad "T11c user lookup: $v3"
v3b="$(echo "select count(*) from app.allowed_user_by_telegram(1001);" | as_role mpdash_read || true)"
[[ "$v3b" == *"permission denied"* ]] && ok "T11k mpdash_read cannot call allowed_user_by_telegram" || bad "T11k telegram lookup as mpdash_read: $v3b"
v4="$(echo "select count(*) from app.verify_api_key(null);" | as_role mpdash_read)"
[ "$v4" = "0" ] && ok "T11d null hash finds nothing" || bad "T11d null hash: $v4"
# Previous period of the same length: 03-04 Nov vs 01-02 Nov.
v5="$(echo "select period || ' ' || period_from || ' ' || period_to || ' ' || orders_qty || ' ' || orders_sum || ' ' || ad_spend || ' ' || drr
            from mart.period_compare('2026-11-03', '2026-11-04', 'all') order by period;" | as_role mpdash_read | tr '\n' '|')"
[ "$v5" = "current 2026-11-03 2026-11-04 7 700.00 70.00 0.1000|previous 2026-11-01 2026-11-02 3 300.00 30.00 0.1000|" ] \
  && ok "T11e period_compare all: current vs previous period" || bad "T11e period_compare all: $v5"
v6="$(echo "select period || ' ' || orders_qty || ' ' || orders_sum from mart.period_compare('2026-11-03', '2026-11-04', 'wb') order by period;" \
  | as_role mpdash_read | tr '\n' '|')"
[ "$v6" = "current 7 700.00|previous 0 0.00|" ] && ok "T11f period_compare by marketplace (wb)" || bad "T11f period_compare wb: $v6"
v7="$(echo "select count(*) from mart.period_compare('2026-11-04', '2026-11-03', 'all');" | as_role mpdash_read || true)"
[[ "$v7" == *"period_compare"* ]] && ok "T11g period_compare rejects to < from" || bad "T11g bad range: $v7"
# A real row: `where false` would pass even without the RLS UPDATE policy (0 rows, no error).
admin <<'EOF'
insert into app.item (id, name) values (9001, 'test item');
insert into core.product (account_id, marketplace, external_id, title)
  select id, 'wb', 'nm-test', 'test product' from core.account where external_id = '1';
EOF
v8="$(echo "begin;
            with u as (update core.product set item_id = 9001 where external_id = 'nm-test' returning 1) select count(*) from u;
            rollback;" | as_role mpdash_app)"
[ "$v8" = "1" ] && ok "T11h mpdash_app links a product to an item (1 row updated)" || bad "T11h item_id update: $v8"
# cogs / margin of a period: null unless every day has a known cost price.
admin <<'EOF'
insert into mart.total_day (day, buyouts_sum, payout, cogs, margin) values
  ('2026-10-01', 1000, 800, 500, 300), ('2026-10-02', 1000, 800, null, null),
  ('2026-10-03', 1000, 800, 500, 300), ('2026-10-04', 1000, 800, 500, 300);
-- 'all' also needs every cabinet costed on each day (T12n).
insert into mart.account_day (day, account_id, marketplace, buyouts_sum, cogs, margin)
  select d::date, a.id, a.marketplace, 500, 250, 150
  from core.account a cross join generate_series('2026-10-03'::date, '2026-10-04', '1 day') d;
-- 0028: a margin also needs the financial report of every cabinet day (core.finance_day).
insert into core.finance_day (account_id, day)
  select a.id, d::date from core.account a cross join generate_series('2026-09-29'::date, '2026-10-04', '1 day') d;
EOF
v9="$(echo "select period || ' ' || coalesce(cogs::text, 'null') || ' ' || coalesce(margin::text, 'null') || ' ' || coalesce(margin_pct::text, 'null')
            from mart.period_compare('2026-10-03', '2026-10-04', 'all') order by period;" | as_role mpdash_read | tr '\n' '|')"
[ "$v9" = "current 1000.00 600.00 0.3000|previous null null null|" ] \
  && ok "T11i period_compare: cogs/margin only for fully costed periods" || bad "T11i partial cogs: $v9"
# Extreme ratio must not abort the call (numeric overflow).
echo "insert into mart.total_day (day, buyouts_sum, margin, cogs) values ('2026-09-01', 0.01, -2000000, 0);" | admin
v10="$(echo "select count(*) from mart.period_compare('2026-09-01', '2026-09-01', 'all');" | as_role mpdash_read || true)"
[ "$v10" = "2" ] && ok "T11j period_compare survives an extreme ratio" || bad "T11j overflow: $v10"
# A text value that starts with 'COPY ' inside the dump data must not break the drill.
echo "insert into ops.key_status (source, checked_at) values ('COPY trap', now());" | admin
r5="$("$scripts/restore-test.sh" 2>&1)" && [[ "$r5" == *"PASS: restore drill"* ]] \
  && ok "T10f drill counts a row whose text starts with 'COPY '" || bad "T10f COPY trap: $r5"

# --- T12 least privilege on app.api_key and for the worker ---------------------------------
# mpdash_app issues keys (at most 90 days, enforced by the database) and revokes them once.
k1="$(echo "insert into app.api_key (name, prefix, key_hash, created_by, expires_at)
            values ('t12', 'mpd_t12a', sha256('key-t12'::bytea), 'owner@test.invalid', now() + interval '90 days')
            returning 1;" | as_role mpdash_app)"
[ "$k1" = "1" ] && ok "T12a mpdash_app issues a 90-day key" || bad "T12a issue key: $k1"
k2="$(echo "insert into app.api_key (name, prefix, key_hash, created_by, expires_at)
            values ('t12b', 'mpd_t12b', sha256('key-t12b'::bytea), 'owner@test.invalid', now() + interval '91 days');" | as_role mpdash_app || true)"
[[ "$k2" == *"api_key_max_90_days"* ]] && ok "T12b a key longer than 90 days is rejected by a constraint" || bad "T12b 91-day key: $k2"
k2b="$(echo "insert into app.api_key (name, prefix, key_hash, created_by, created_at, expires_at)
            values ('t12c', 'mpd_t12c', sha256('key-t12c'::bytea), 'owner@test.invalid', now() - interval '1 year', now() + interval '1 day');" | as_role mpdash_app || true)"
[[ "$k2b" == *"permission denied"* ]] && ok "T12c mpdash_app cannot backdate created_at" || bad "T12c backdated key: $k2b"
for col in "key_hash = sha256('x'::bytea)" "created_by = 'owner@test.invalid'" "expires_at = now() + interval '1 day'" "name = 'x'"; do
  k3="$(echo "update app.api_key set $col where prefix = 'mpd_t12a';" | as_role mpdash_app || true)"
  [[ "$k3" == *"permission denied"* ]] && ok "T12d mpdash_app cannot change ${col%% *}" || bad "T12d update ${col%% *}: $k3"
done
k4="$(echo "with u as (update app.api_key set revoked_at = now() where prefix = 'mpd_t12a' returning 1) select count(*) from u;" | as_role mpdash_app)"
[ "$k4" = "1" ] && ok "T12e mpdash_app revokes a key" || bad "T12e revoke: $k4"
k5="$(echo "update app.api_key set revoked_at = null where prefix = 'mpd_t12a';" | as_role mpdash_app || true)"
[[ "$k5" == *"revocation is final"* ]] && ok "T12f revocation cannot be undone" || bad "T12f un-revoke: $k5"
k5b="$(echo "update app.api_key set revoked_at = now() + interval '1 day' where prefix = 'mpd_t12a';" | as_role mpdash_app || true)"
[[ "$k5b" == *"revocation is final"* ]] && ok "T12g revocation time cannot be moved" || bad "T12g move revoked_at: $k5b"
k6="$(echo "delete from app.api_key where prefix = 'mpd_t12a';" | as_role mpdash_app || true)"
[[ "$k6" == *"permission denied"* ]] && ok "T12h mpdash_app cannot delete keys" || bad "T12h delete key: $k6"
# Worker: deletes only where it recomputes (mart) or cleans up (raw), never in core/ops.
s1="$(echo "begin; delete from mart.total_day where day = '1970-01-01'; delete from raw.api_response where false; rollback;" | as_role mpdash_sync 2>&1 || true)"
[ -z "$s1" ] && ok "T12i mpdash_sync may delete in mart and raw" || bad "T12i mpdash_sync delete mart/raw: $s1"
for t in core.account core.order_line ops.sync_run ops.sync_cursor; do
  s2="$(echo "delete from $t where false;" | as_role mpdash_sync || true)"
  [[ "$s2" == *"permission denied"* ]] && ok "T12j mpdash_sync cannot delete from $t" || bad "T12j delete $t: $s2"
done
# Cost price completeness counts calendar days and cabinets, not the rows that exist.
admin <<'EOF'
insert into core.account (marketplace, name, external_id) values ('wb', 'test wb 2', '3');
insert into mart.total_day (day, buyouts_sum, payout, cogs, margin) values
  ('2026-08-01', 1000, 800, 500, 300), ('2026-08-03', 1000, 800, 500, 300);
insert into mart.account_day (day, account_id, marketplace, buyouts_sum, cogs, margin)
  select '2026-07-01', id, 'wb', 100, 50, 30 from core.account where external_id = '1';
-- 0028: the reports of these days are loaded, so only the cost price decides below.
insert into core.finance_day (account_id, day)
  select a.id, d from core.account a
  cross join (values ('2026-05-01'::date), ('2026-06-01'), ('2026-07-01'), ('2026-08-01'), ('2026-08-02'), ('2026-08-03')) v(d)
  on conflict do nothing;
EOF
c1="$(echo "select coalesce(cogs::text, 'null') from mart.period_compare('2026-08-01', '2026-08-03', 'all') where period = 'current';" | as_role mpdash_read)"
[ "$c1" = "null" ] && ok "T12k period_compare: a missing calendar day means no cogs" || bad "T12k missing day: $c1"
c2="$(echo "select coalesce(cogs::text, 'null') from mart.period_compare('2026-07-01', '2026-07-01', 'wb') where period = 'current';" | as_role mpdash_read)"
[ "$c2" = "null" ] && ok "T12l period_compare: a missing cabinet day means no cogs" || bad "T12l missing cabinet: $c2"
echo "insert into mart.account_day (day, account_id, marketplace, buyouts_sum, cogs, margin)
        select '2026-07-01', id, 'wb', 100, 50, 30 from core.account where external_id = '3';" | admin
c3="$(echo "select cogs || ' ' || margin from mart.period_compare('2026-07-01', '2026-07-01', 'wb') where period = 'current';" | as_role mpdash_read)"
[ "$c3" = "100.00 60.00" ] && ok "T12m period_compare: every cabinet costed -> cogs and margin" || bad "T12m full cabinets: $c3"
# 'all': a costed mart.total_day row is not enough – every cabinet of that day must be costed.
echo "insert into mart.total_day (day, buyouts_sum, payout, cogs, margin) values ('2026-06-01', 1000, 800, 500, 300);
      insert into mart.account_day (day, account_id, marketplace, buyouts_sum, cogs, margin)
        select '2026-06-01', id, marketplace, 100, 50, 30 from core.account where external_id in ('1', '3');" | admin
c4="$(echo "select coalesce(cogs::text, 'null') from mart.period_compare('2026-06-01', '2026-06-01', 'all') where period = 'current';" | as_role mpdash_read)"
[ "$c4" = "null" ] && ok "T12n period_compare all: a cabinet without cost price means no cogs" || bad "T12n all, missing cabinet: $c4"
echo "insert into mart.account_day (day, account_id, marketplace, buyouts_sum, cogs, margin)
        select '2026-06-01', id, marketplace, 100, 50, 30 from core.account where external_id = '2';" | admin
c5="$(echo "select cogs || ' ' || margin from mart.period_compare('2026-06-01', '2026-06-01', 'all') where period = 'current';" | as_role mpdash_read)"
[ "$c5" = "500.00 300.00" ] && ok "T12o period_compare all: every cabinet costed -> cogs from total_day" || bad "T12o all, full cabinets: $c5"
# 0013: coverage is counted over core.account x days, joined by account_id and day. A row of
# an unknown cabinet (no FK in mart.account_day) must not stand in for a missing known one.
echo "insert into mart.account_day (day, account_id, marketplace, buyouts_sum, cogs, margin)
        select '2026-05-01', id, 'wb', 100, 50, 30 from core.account where external_id = '1';
      insert into mart.account_day (day, account_id, marketplace, buyouts_sum, cogs, margin)
        values ('2026-05-01', 999, 'wb', 100, 50, 30), ('2026-05-02', 999, 'wb', 100, 50, 30);
      insert into mart.total_day (day, buyouts_sum, payout, cogs, margin) values ('2026-05-02', 1000, 800, 500, 300);
      insert into mart.account_day (day, account_id, marketplace, buyouts_sum, cogs, margin)
        select '2026-05-02', id, marketplace, 100, 50, 30 from core.account where external_id in ('1', '2');" | admin
c6="$(echo "select coalesce(cogs::text, 'null') from mart.period_compare('2026-05-01', '2026-05-01', 'wb') where period = 'current';" | as_role mpdash_read)"
[ "$c6" = "null" ] && ok "T12v period_compare wb: an unknown cabinet's row does not replace a missing known cabinet" || bad "T12v unknown cabinet: $c6"
c7="$(echo "select coalesce(cogs::text, 'null') from mart.period_compare('2026-05-02', '2026-05-02', 'all') where period = 'current';" | as_role mpdash_read)"
[ "$c7" = "null" ] && ok "T12w period_compare all: coverage by core.account x days, not by row count" || bad "T12w all, unknown cabinet: $c7"
# Worker DELETE: raw only allowlisted non-financial snapshots past the 120-day retention;
# financial responses are kept forever (architecture 2.3); mart only the existing day
# tables, never a table added later (default privileges carry no DELETE).
echo "insert into raw.api_response (source, account_id, endpoint, request, http_status, payload, payload_sha, fetched_at) values
        ('wb',   1, 'seller-analytics-api:/api/analytics/v1/stocks-report/wb-warehouses', '{}', 200, '{}', sha256('t12-stocks-old'::bytea), now() - interval '121 days'),
        ('wb',   1, 'seller-analytics-api:/api/analytics/v1/stocks-report/wb-warehouses', '{}', 200, '{}', sha256('t12-stocks-new'::bytea), now() - interval '119 days'),
        ('ozon', 2, '/v1/analytics/stocks', '{}', 200, '{}', sha256('t12-ozon-stocks-old'::bytea), now() - interval '121 days'),
        ('wb',   1, 'finance-api:/api/finance/v1/sales-reports/detailed', '{}', 200, '{}', sha256('t12-fin-wb'::bytea), now() - interval '400 days'),
        ('ozon', 2, 'api-seller:/v1/finance/accrual/by-day', '{}', 200, '{}', sha256('t12-fin-ozon'::bytea), now() - interval '400 days'),
        ('ozon', 2, '/v1/report/finance/realization/list', '{}', 200, '{}', sha256('t12-fin-real'::bytea), now() - interval '400 days'),
        ('wb',   1, 'seller-analytics-api:/api/analytics/v1/measurement-penalties', '{}', 200, '{}', sha256('t12-fin-pen'::bytea), now() - interval '400 days'),
        ('wb',   1, 'statistics-api:/api/v1/supplier/orders', '{}', 200, '{}', sha256('t12-orders'::bytea), now() - interval '400 days'),
        ('ozon', 2, 'seller-analytics-api:/api/analytics/v1/stocks-report/wb-warehouses', '{}', 200, '{}', sha256('t12-wrong-source'::bytea), now() - interval '400 days'),
        ('wb',   1, 'seller-analytics-api:/api/analytics/v1/stocks-report/wb-warehouses/x', '{}', 200, '{}', sha256('t12-suffix'::bytea), now() - interval '400 days');" | admin
# raw_deleted SHA_LIST – how many of these rows mpdash_sync could delete (rolled back).
raw_deleted() {
  echo "begin; with d as (delete from raw.api_response where payload_sha in ($1) returning 1)
        select count(*) from d; rollback;" | as_role mpdash_sync
}
s3="$(echo "begin; with d as (delete from raw.api_response where fetched_at < now() - interval '30 days' returning endpoint)
            select string_agg(distinct endpoint, ',' order by endpoint) from d; rollback;" | as_role mpdash_sync)"
[ "$s3" = "/v1/analytics/stocks,seller-analytics-api:/api/analytics/v1/stocks-report/wb-warehouses" ] \
  && [ "$(raw_deleted "sha256('t12-stocks-old'::bytea), sha256('t12-ozon-stocks-old'::bytea)")" = "2" ] \
  && ok "T12p mpdash_sync deletes allowlisted stock snapshots older than 120 days (with and without host prefix)" \
  || bad "T12p raw delete of old snapshots: '$s3'"
s3b="$(raw_deleted "sha256('t12-stocks-new'::bytea)")"
[ "$s3b" = "0" ] && ok "T12r mpdash_sync keeps an allowlisted snapshot younger than 120 days" || bad "T12r young snapshot deleted: $s3b"
s3c="$(raw_deleted "sha256('t12-fin-wb'::bytea), sha256('t12-fin-ozon'::bytea), sha256('t12-fin-real'::bytea), sha256('t12-fin-pen'::bytea)")"
[ "$s3c" = "0" ] && ok "T12s mpdash_sync cannot delete financial responses (finance, accruals, realization, penalties) of any age" \
  || bad "T12s financial raw deleted: $s3c"
s3d="$(raw_deleted "sha256('t12-orders'::bytea), sha256('t12-wrong-source'::bytea), sha256('t12-suffix'::bytea)")"
[ "$s3d" = "0" ] && ok "T12t endpoints outside the allowlist (other path, other source, longer path) are kept" \
  || bad "T12t non-allowlisted raw deleted: $s3d"
# raw is append-only: a rewrite (endpoint/fetched_at into the allowlist, then delete) or an
# overwritten payload would lose a financial response just like a delete.
s3e="$(echo "update raw.api_response set endpoint = '/v1/analytics/stocks', source = 'ozon', fetched_at = now() - interval '200 days'
             where payload_sha = sha256('t12-fin-wb'::bytea);" | as_role mpdash_sync 2>&1 || true)"
s3f="$(echo "update raw.api_response set payload = '{}' where payload_sha = sha256('t12-fin-ozon'::bytea);" | as_role mpdash_sync 2>&1 || true)"
s3g="$(echo "insert into raw.api_response (source, account_id, endpoint, request, http_status, payload, payload_sha)
             values ('wb', 1, 'finance-api:/api/finance/v1/sales-reports/detailed', '{}', 200, '{}', sha256('t12-fin-wb'::bytea))
             on conflict do nothing returning 1;" | as_role mpdash_sync 2>&1 || true)"
[[ "$s3e" == *"permission denied"* && "$s3f" == *"permission denied"* && -z "$s3g" ]] \
  && ok "T12u mpdash_sync cannot UPDATE raw (append-only), a duplicate insert is still skipped by on conflict do nothing" \
  || bad "T12u raw update: '$s3e' / '$s3f' / duplicate insert: '$s3g'"
echo "delete from raw.api_response where payload_sha in (
        sha256('t12-stocks-old'::bytea), sha256('t12-stocks-new'::bytea), sha256('t12-ozon-stocks-old'::bytea),
        sha256('t12-fin-wb'::bytea), sha256('t12-fin-ozon'::bytea), sha256('t12-fin-real'::bytea), sha256('t12-fin-pen'::bytea),
        sha256('t12-orders'::bytea), sha256('t12-wrong-source'::bytea), sha256('t12-suffix'::bytea));" | admin
echo "set role mpdash_owner; create table mart.t12_future (day date primary key); alter table mart.t12_future enable row level security;" | admin
s4="$(echo "delete from mart.t12_future;" | as_role mpdash_sync || true)"
[[ "$s4" == *"permission denied"* ]] && ok "T12q mpdash_sync has no DELETE on a mart table added later" || bad "T12q future mart table: $s4"
echo "drop table mart.t12_future;" | admin

# --- T13 ops.sync_run.error: a code from a closed list, never free text ------------
# mpdash_read reads the error through ops.sync_status (REST API, MCP), so the column holds
# only a code from 0011; the message is built from the code, the HTTP status is a number.
jwt="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
e0="$(echo "insert into ops.sync_run (source, job, mode, status, error) values ('wb', 't13', 'manual', 'error',
        'GET statistics-api.wildberries.ru: 401, Authorization: Bearer $jwt, postgres://u:shortpw1@db/x');" | as_role mpdash_sync || true)"
[[ "$e0" == *"sync_run_error_code"* ]] && [ "$(echo "select count(*) from ops.sync_run where job = 't13';" | admin -At)" = "0" ] \
  && ok "T13a free text in sync_run.error refused (closed list of codes)" || bad "T13a free text accepted: $e0"
echo "insert into ops.sync_run (source, job, mode, status, error, http_status) values ('wb', 't13', 'manual', 'error', 'auth_failed', 401);" \
  | as_role mpdash_sync >/dev/null 2>&1 || true
e1="$(echo "select s.error || '|' || r.http_status || '|' || ops.sync_error_message(s.error, r.http_status)
             from ops.sync_status s join ops.sync_run r on r.source = s.source and r.job = s.job
             where s.job = 't13';" | as_role mpdash_read || true)"
[[ "$e1" == "auth_failed|401|"*"401"* ]] && ok "T13b code, HTTP status and the message built from the code readable by mpdash_read" \
  || bad "T13b code/message: $e1"
e2="$(echo "update ops.sync_run set error = 'token: $jwt' where job = 't13';" | as_role mpdash_sync 2>&1 || true)"
e3="$(echo "update ops.sync_run set http_status = 1000 where job = 't13';" | as_role mpdash_sync 2>&1 || true)"
[[ "$e2" == *"sync_run_error_code"* && "$e3" == *"sync_run_http_status"* ]] \
  && ok "T13c free text by UPDATE and an out-of-range HTTP status refused" || bad "T13c update: $e2 / $e3"
e4="$(echo "select count(*) from information_schema.column_privileges
             where table_schema = 'ops' and table_name = 'sync_run' and grantee in ('mpdash_read', 'mpdash_app')
               and privilege_type = 'SELECT'
               and column_name not in ('source', 'job', 'status', 'started_at', 'finished_at', 'error', 'http_status');" | admin -At)"
[ "$e4" = "0" ] && ok "T13d readers see only status columns, the error code and the HTTP status" || bad "T13d extra column grants: $e4"
# 0016: the cleaned error answer of the marketplace – written by the worker, bounded, and
# not selectable by the readers.
echo "update ops.sync_run set error_detail = repeat('x', 1000) where job = 't13';" | as_role mpdash_sync >/dev/null 2>&1 || true
e5="$(echo "update ops.sync_run set error_detail = repeat('x', 1001) where job = 't13';" | as_role mpdash_sync 2>&1 || true)"
e6="$(echo "select error_detail from ops.sync_run where job = 't13';" | as_role mpdash_read 2>&1 || true)"
e7="$(echo "select error_detail from ops.sync_run where job = 't13';" | as_role mpdash_app 2>&1 || true)"
[ "$(echo "select char_length(error_detail) from ops.sync_run where job = 't13';" | admin -At)" = "1000" ] \
  && [[ "$e5" == *"sync_run_error_detail"* && "$e6" == *"permission denied"* && "$e7" == *"permission denied"* ]] \
  && ok "T13e error_detail: up to 1000 characters for mpdash_sync, closed to mpdash_read and mpdash_app" \
  || bad "T13e error_detail: $e5 / $e6 / $e7"

# --- T14 raw dedup key includes the cabinet (0012) ------------------------------------
# Two cabinets can get byte-identical answers (e.g. an empty list): both must be kept.
echo "insert into raw.api_response (source, account_id, endpoint, request, http_status, payload, payload_sha)
        values ('wb', 1, 't14', '{}', 200, '[]', sha256('t14-same'::bytea)) on conflict do nothing;
      insert into raw.api_response (source, account_id, endpoint, request, http_status, payload, payload_sha)
        values ('wb', 2, 't14', '{}', 200, '[]', sha256('t14-same'::bytea)) on conflict do nothing;
      insert into raw.api_response (source, account_id, endpoint, request, http_status, payload, payload_sha)
        values ('wb', 2, 't14', '{}', 200, '[]', sha256('t14-same'::bytea)) on conflict do nothing;" | as_role mpdash_sync >/dev/null
d1="$(echo "select count(*) || ' ' || count(distinct account_id) from raw.api_response where endpoint = 't14';" | admin -At)"
[ "$d1" = "2 2" ] && ok "T14 same answer of two cabinets kept once per cabinet (dedup key has account_id)" || bad "T14 dedup: $d1"

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "test-db-local: PASS"
else
  echo "test-db-local: FAIL ($failures)"
  exit 1
fi
