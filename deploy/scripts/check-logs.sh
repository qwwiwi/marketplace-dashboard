#!/usr/bin/env bash
# No secret in the logs of mpdash's containers. Reads the logs of every service of
# the compose project (stdout and stderr, from the first start of a clean volume on) into a
# private temp file and looks for every secret value: the stack env file (passwords, keys,
# JWT secrets) and the db-<role>.password files, plus synthetic values given as arguments
# (a test token sent through Caddy). Prints only counts, never a value.
#
# A failed or empty read is a FAIL, not "nothing found". Any match is a FAIL: publication
# stops (docs/deploy-rootless.md, phase 2 and acceptance).
#
# Usage: deploy/scripts/check-logs.sh [synthetic-value...]
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_mpdash_user
[ "$MPDASH_DB_MODE" = "compose" ] || die "check-logs runs only with MPDASH_DB_MODE=compose"
[ -f "$MPDASH_ENV_FILE" ] || die "env file missing: $MPDASH_ENV_FILE"

umask 077
work="$(mktemp -d "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/mpdash-logs.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# Secret values, one per line (grep -F patterns). Values shorter than 8 characters (flags,
# ports, usernames) would match everywhere and are not secrets.
{
  grep -E '^[A-Z0-9_]*(PASSWORD|SECRET|KEY|KEYS|JWKS)[A-Z0-9_]*=' "$MPDASH_ENV_FILE" | cut -d= -f2-
  for f in "$MPDASH_SECRETS_DIR"/db-*.password; do
    [ -f "$f" ] && cat "$f" && echo
  done
  for v in "$@"; do printf '%s\n' "$v"; done
} | awk 'length($0) >= 8' >"$work/patterns"
n_patterns="$(wc -l <"$work/patterns" | tr -d ' ')"
[ "$n_patterns" -gt 0 ] || die "no secret values found to look for"

failures=0
if compose logs --no-color --timestamps >"$work/logs" 2>"$work/logs.err" && [ -s "$work/logs" ]; then
  echo "PASS: logs of the compose project read ($(wc -l <"$work/logs" | tr -d ' ') lines)"
else
  echo "FAIL: logs of the compose project could not be read (or are empty) – not a proof of no secrets"
  failures=$((failures + 1))
fi
if [ -s "$work/logs" ]; then
  hits="$(grep -cF -f "$work/patterns" "$work/logs" || true)"
  if [ "${hits:-0}" = "0" ]; then
    echo "PASS: none of $n_patterns secret values in the container logs"
  else
    echo "FAIL: $hits log lines contain a secret value – stop, report to the owner"
    failures=$((failures + 1))
  fi
fi

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "LOGS: PASS"
else
  echo "LOGS: FAIL ($failures)"
  exit 1
fi
