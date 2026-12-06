#!/usr/bin/env bash
# The port picker of the local-server tests (lib-free-ports.sh). Route tests start a Caddy on a
# block of ports and a temporary Postgres on one: "address already in use" there is not a defect
# of what they test. On a busy host (many outgoing connections, TIME_WAIT sockets, other jobs)
# about 6% of random ports in 40000-49999 refused a bind, because that range lies inside the
# kernel's ephemeral range (Linux 32768-60999, macOS/BSD 49152-65535) and a connect() probe sees
# listeners only. The picker must (1) probe with the same bind a server makes, (2) stay below
# the ephemeral ranges, (3) be the only way the tests choose a port.
#
# Usage: deploy/tests/test-free-ports.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
deploy_dir="$here/.."
command -v python3 >/dev/null 2>&1 || { echo "FAIL: python3 not installed (the picker and this test bind with it)"; exit 1; }
# shellcheck source=lib-free-ports.sh
source "$here/lib-free-ports.sh"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-freeports.XXXXXX")"
holder=""
cleanup() {
  if [ -n "$holder" ]; then kill "$holder" 2>/dev/null || true; wait "$holder" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
failures=0
ok() { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }

# hold MODE PORT – a process that keeps PORT: listen = a listener; bound = bound, never listening
# (a connect() is refused, a bind() is not allowed: what an outgoing connection's port looks like);
# v4only = a listener on 127.0.0.1 only (a wildcard bind still fails).
hold() {
  : >"$tmp/holder.out"
  python3 -I -c '
import socket, sys, time
mode, port = sys.argv[1], int(sys.argv[2])
s = socket.socket()
s.bind(("127.0.0.1" if mode == "v4only" else "0.0.0.0", port))
if mode != "bound":
    s.listen(1)
print("up", flush=True)
time.sleep(60)
' "$1" "$2" >"$tmp/holder.out" &
  holder=$!
  for _ in $(seq 1 50); do grep -q up "$tmp/holder.out" && return 0; sleep 0.1; done
  echo "holder did not start"; return 1
}
release() { kill "$holder" 2>/dev/null || true; wait "$holder" 2>/dev/null || true; holder=""; }

base=24000
for mode in listen bound v4only; do
  hold "$mode" $((base + 2))
  got="$(MPDASH_TEST_PORT_BASE=$base free_port_base 4)"
  if [ -n "$got" ] && [ "$got" != "$base" ] && { [ "$got" -ge $((base + 3)) ] || [ "$got" -le $((base - 4)) ]; }; then
    ok "a port held as '$mode' in the first block is skipped (got $got)"
  else
    bad "a block with a port held as '$mode' was handed out: '$got'"
  fi
  release
done
got="$(MPDASH_TEST_PORT_BASE=$base free_port_base 4)"
if [ "$got" = "$base" ]; then ok "a free block is taken as asked"; else bad "a free block was not taken as asked: '$got'"; fi

# The route test starts a second Caddy (F6, socket gone) on the port after its fifth; the block it
# asks the picker for must cover every port it binds. Hold only that sixth port of the first
# candidate block: the route test must move to another block and still pass, not fail on a bind.
if caddy211="$("$deploy_dir/shared/tests/caddy-pinned.sh" 2.11.9 2>/dev/null)" && command -v curl >/dev/null 2>&1; then
  hold listen $((base + 5))
  rc=0
  out="$(MPDASH_TEST_PORT_BASE=$base MPDASH_CADDY_BIN="$caddy211" "$here/test-caddy-routes.sh" 2>&1)" || rc=$?
  release
  if [ "$rc" -eq 0 ]; then ok "route test: only base+5 of the first block held -> another block, test passes"; else bad "route test failed with only base+5 held (rc=$rc): $(tail -4 <<<"$out")"; fi
else
  bad "pinned Caddy 2.11.9 (deploy/shared/tests/caddy-pinned.sh 2.11.9) or curl not available: the route test's second listener port is not checked"
fi

# The default pick stays below every ephemeral range and above the well-known ports.
out_of_range=""
for _ in $(seq 1 40); do
  got="$(free_port_base 5)"
  if [ "$got" -lt 20000 ] || [ $((got + 4)) -ge 32768 ]; then out_of_range="$out_of_range $got"; fi
done
if [ -z "$out_of_range" ]; then ok "40 default picks of 5 ports are all inside 20000-32767"; else bad "default picks outside 20000-32767:$out_of_range"; fi

# Nobody else picks a port: every test script gets it from the picker.
blind="$(grep -rnE '(4|5)0000 \+ RANDOM|\$\{?RANDOM\}? % [0-9]{4,}' "$deploy_dir" --include='test-*.sh' | grep -v 'test-free-ports.sh' || true)"
if [ -z "$blind" ]; then ok "no test script picks a port by RANDOM"; else bad "blind random ports in: $blind"; fi
unsourced=""
for f in deploy/tests/test-caddy-routes.sh deploy/tests/test-root-scripts.sh deploy/tests/test-db-local.sh deploy/shared/tests/test-mpdash-caddy-routes.sh; do
  if ! grep -q 'lib-free-ports.sh' "$deploy_dir/../$f"; then unsourced="$unsourced $f"; fi
done
if [ -z "$unsourced" ]; then ok "the Caddy route tests, the root-scripts test and the db test use lib-free-ports.sh"; else bad "not using lib-free-ports.sh:$unsourced"; fi

echo "---"
if [ "$failures" -eq 0 ]; then echo "test-free-ports: PASS"; else echo "test-free-ports: FAIL ($failures)"; exit 1; fi
