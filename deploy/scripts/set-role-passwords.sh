#!/usr/bin/env bash
# Set LOGIN passwords of mpdash_sync / mpdash_app / mpdash_read from $MPDASH_SECRETS_DIR/db-<role>.password
# and of the service roles supabase_auth_admin (auth) / authenticator (rest) from the stack
# env file (AUTH_ADMIN_DB_PASSWORD / AUTHENTICATOR_DB_PASSWORD; 99-roles.sql sets the same
# values on the first start). Run after migrate.sh (roles are created by 0001). Safe to re-run.
# Only SCRAM-SHA-256 verifiers reach the server (computed here, lib.sh scram_verifier), via
# psql stdin; statement logging is also off for this transaction and server-wide.
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

check_pw() {
  [[ "$2" =~ ^[A-Za-z0-9]+$ ]] || die "unexpected characters in the password of $1"
}
# verifier ROLE PASSWORD – SCRAM verifier, checked for its shape before it goes into SQL.
verifier() {
  local v
  v="$(printf '%s' "$2" | scram_verifier)" || die "cannot compute the SCRAM verifier of $1"
  [[ "$v" =~ ^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$ ]] || die "bad SCRAM verifier for $1"
  printf '%s\n' "$v"
}

{
  echo "set local log_statement = 'none';"
  echo "set local pgaudit.log = 'none';"
  # pg_stat_statements (preloaded in supabase/postgres) would keep the utility statement
  # text; a failing statement would be logged with its text via log_min_error_statement.
  echo "set local pg_stat_statements.track_utility = off;"
  echo "set local log_min_error_statement = panic;"
  for role in "${MPDASH_LOGIN_ROLES[@]}"; do
    pwfile="$MPDASH_SECRETS_DIR/db-$role.password"
    [ -s "$pwfile" ] || die "password file missing: $pwfile (run gen-secrets.sh)"
    pw="$(<"$pwfile")"
    check_pw "$role" "$pw"
    printf "alter role %s with login password '%s';\n" "$role" "$(verifier "$role" "$pw")"
  done
  for pair in supabase_auth_admin:AUTH_ADMIN_DB_PASSWORD authenticator:AUTHENTICATOR_DB_PASSWORD; do
    role="${pair%%:*}"
    pw="$(env_value "${pair#*:}")"
    check_pw "$role" "$pw"
    printf "alter role %s with password '%s';\n" "$role" "$(verifier "$role" "$pw")"
  done
} | psql_admin -1 -f -

log "passwords set for: ${MPDASH_LOGIN_ROLES[*]} supabase_auth_admin authenticator"
