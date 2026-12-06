#!/usr/bin/env bash
# deploy/caddy/mpdash.caddy uses {client_ip} (Caddy >= 2.7) and is routed on Caddy 2.11
# (deploy/tests/test-caddy-routes.sh). On another version the route test must stop at once
# with a message that names the versions, not report misleading route failures. Fake `caddy`
# binaries answer only `version`; no network, no real Caddy needed.
#
# Usage: deploy/tests/test-caddy-version-guard.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-caddyguard.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
failures=0
ok() { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }

fake_caddy() {  # fake_caddy VERSION_LINE – path of a stub that prints it for `version`
  local p="$tmp/caddy-$RANDOM"
  {
    echo '#!/usr/bin/env bash'
    echo "if [ \"\${1:-}\" = version ]; then echo '$1'; exit 0; fi"
    echo 'echo "unexpected call: $*" >&2'
    echo 'exit 99'
  } >"$p"
  chmod 755 "$p"
  printf '%s\n' "$p"
}

old="$(fake_caddy 'v2.6.2 h1:fake')"
rc=0
out="$(MPDASH_CADDY_BIN="$old" "$here/test-caddy-routes.sh" 2>&1)" || rc=$?
if [ "$rc" -ne 0 ]; then ok "Caddy 2.6.2: the route test fails"; else bad "Caddy 2.6.2: the route test passed"; fi
case "$out" in
  *"needs Caddy 2.11"*"v2.6.2"*) ok "Caddy 2.6.2: the message names the needed and the found version" ;;
  *) bad "Caddy 2.6.2: no clear version message: $out" ;;
esac
case "$out" in
  *"password, repeated grant_type"* | *"{client_ip}"*) bad "Caddy 2.6.2: route checks ran on the wrong version" ;;
  *) ok "Caddy 2.6.2: no route check ran" ;;
esac

new="$(fake_caddy 'v3.0.0 h1:fake')"
rc=0
out="$(MPDASH_CADDY_BIN="$new" "$here/test-caddy-routes.sh" 2>&1)" || rc=$?
if [ "$rc" -ne 0 ] && [[ "$out" == *"needs Caddy 2.11"* ]]; then ok "Caddy 3.0.0 is not taken for 2.11"; else bad "Caddy 3.0.0 accepted: $out"; fi

rc=0
out="$(MPDASH_CADDY_BIN="$tmp/no-such-caddy" "$here/test-caddy-routes.sh" 2>&1)" || rc=$?
if [ "$rc" -ne 0 ] && [[ "$out" == *"$tmp/no-such-caddy"* ]]; then ok "a missing Caddy binary: the test fails and names the path"; else bad "a missing binary is not reported: rc=$rc $out"; fi

echo "---"
if [ "$failures" -eq 0 ]; then echo "test-caddy-version-guard: PASS"; else echo "test-caddy-version-guard: FAIL ($failures)"; exit 1; fi
