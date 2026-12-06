#!/usr/bin/env bash
# deploy/caddy/mpdash.caddy uses {client_ip} (Caddy >= 2.7) and is routed on Caddy 2.11
# (deploy/tests/test-caddy-routes.sh). On another version the route test must stop at once
# with a message that names the versions, not report misleading route failures. Fake `caddy`
# binaries answer only `version`. The last checks run the route tests for real, without
# MPDASH_CADDY_BIN: they must take the pinned release (fetched once by caddy-pinned.sh), not the
# caddy in PATH. The port picker has its own test, test-free-ports.sh.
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

# Without MPDASH_CADDY_BIN the route tests take the pinned release (caddy-pinned.sh), never the
# caddy that happens to be first in PATH: a host runs its own Caddy (packaged 2.6.2 or other).
# The decoys in PATH answer `version` with the wrong version and exit 99 for anything else.
mkdir -p "$tmp/decoy"
cp "$old" "$tmp/decoy/caddy"
rc=0
out="$(env -u MPDASH_CADDY_BIN PATH="$tmp/decoy:$PATH" "$here/test-caddy-routes.sh" 2>&1)" || rc=$?
case "$out" in
  *"caddy: v2.11."*"caddy-2.11.9"*) ok "no MPDASH_CADDY_BIN: the route test ran on the pinned 2.11 and not on the caddy in PATH" ;;
  *) bad "no MPDASH_CADDY_BIN: the pinned 2.11 was not used (rc=$rc): $(tail -5 <<<"$out")" ;;
esac
if [ "$rc" -eq 0 ]; then ok "no MPDASH_CADDY_BIN: the route test passes on the pinned release next to a foreign caddy"; else bad "no MPDASH_CADDY_BIN: the route test failed (rc=$rc)"; fi
rc=0
out="$(env -u MPDASH_CADDY_BIN PATH="$tmp/decoy:$PATH" "$here/../shared/tests/test-mpdash-caddy-routes.sh" 2>&1)" || rc=$?
case "$out" in
  *"caddy: v2.6.2 "*"caddy-2.6.2"*) ok "no MPDASH_CADDY_BIN: the shared-host route test ran on the pinned 2.6.2 binary" ;;
  *) bad "no MPDASH_CADDY_BIN: the shared-host route test did not use the pinned 2.6.2 (rc=$rc): $(tail -5 <<<"$out")" ;;
esac
if [ "$rc" -eq 0 ]; then ok "no MPDASH_CADDY_BIN: the shared-host route test passes next to a foreign caddy"; else bad "no MPDASH_CADDY_BIN: the shared-host route test failed (rc=$rc)"; fi

# MPDASH_CADDY_BIN may have any file name (e.g. caddy-2.11.9). The root-scripts test must run
# exactly that file and give the scripts under test a `caddy` that leads to it, even when a
# foreign `caddy` (the decoy above: v2.6.2, exits 99 on anything but `version`) is in PATH.
if pinned211="$("$here/../shared/tests/caddy-pinned.sh" 2.11.9 2>/dev/null)"; then
  mkdir -p "$tmp/override"
  ln -s "$pinned211" "$tmp/override/caddy-2.11.9"
  rc=0
  out="$(PATH="$tmp/decoy:$PATH" MPDASH_CADDY_BIN="$tmp/override/caddy-2.11.9" "$here/test-root-scripts.sh" 2>&1)" || rc=$?
  case "$out" in
    *"caddy: v2.11."*"($tmp/override/caddy-2.11.9)"*) ok "an override named caddy-2.11.9: the root-scripts test ran exactly that file" ;;
    *) bad "an override named caddy-2.11.9 was not used by the root-scripts test (rc=$rc): $(grep -m3 -E 'caddy:|FAIL' <<<"$out")" ;;
  esac
  if [ "$rc" -eq 0 ]; then ok "an override named caddy-2.11.9 with a foreign caddy in PATH: the root-scripts test passes"; else bad "root-scripts test failed with the override (rc=$rc): $(grep -m3 FAIL <<<"$out")"; fi
else
  bad "pinned Caddy 2.11.9 not available: the override-name case cannot run"
fi

echo "---"
if [ "$failures" -eq 0 ]; then echo "test-caddy-version-guard: PASS"; else echo "test-caddy-version-guard: FAIL ($failures)"; exit 1; fi
