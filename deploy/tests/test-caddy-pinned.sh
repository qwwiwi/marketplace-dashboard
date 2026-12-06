#!/usr/bin/env bash
# The cache of deploy/shared/tests/caddy-pinned.sh: a cached Caddy is used only when the binary
# itself matches the pinned sha256, not merely when the marker of the archive it came from is
# there. Anyone (or any process) able to write the cache could swap the executable and leave the
# marker; the tests then run that executable. Needs the network once (the pinned release is
# downloaded into a temporary cache) – like every check that uses the pinned Caddy.
#
# Usage: deploy/tests/test-caddy-pinned.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pinned="$here/../shared/tests/caddy-pinned.sh"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-caddypinned.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
failures=0
ok() { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }

export MPDASH_TOOLS_CACHE="$tmp/cache"
version=2.11.9
bin="$("$pinned" "$version" 2>"$tmp/first.err")" || { echo "FAIL: cold fetch of the pinned Caddy $version failed: $(tail -3 "$tmp/first.err")"; exit 1; }
dir="$(dirname "$bin")"
case "$bin" in "$tmp/cache/"*) ok "cold fetch: the binary is in the test cache ($bin)" ;; *) bad "cold fetch: the binary is outside the test cache: $bin" ;; esac
if [ -f "$dir/.archive-sha256" ]; then ok "cold fetch: marker written after the binary validated"; else bad "cold fetch: no marker"; fi
cp "$bin" "$tmp/genuine"

# A warm cache is reused: no second download.
out="$("$pinned" "$version" 2>&1)"
case "$out" in *"download"*) bad "warm cache: downloaded again: $out" ;; *) ok "warm cache: the genuine binary is reused without a download" ;; esac

# A valid marker, a replaced executable: the cache entry must not be trusted.
printf '#!/bin/sh\necho "v%s h1:replaced"\n' "$version" >"$bin"
chmod 755 "$bin"
rc=0
got="$("$pinned" "$version" 2>"$tmp/second.err")" || rc=$?
if [ "$rc" -eq 0 ] && [ "$got" = "$bin" ] && cmp -s "$bin" "$tmp/genuine"; then
  ok "valid marker + replaced executable: the entry was rejected and the genuine binary restored"
else
  bad "valid marker + replaced executable: rc=$rc, path '$got', replaced binary still in the cache: $(cmp -s "$bin" "$tmp/genuine" && echo no || echo yes)"
fi

# A marker of another archive with a genuine binary is no better than a missing one.
printf 'deadbeef\n' >"$dir/.archive-sha256"
rc=0
"$pinned" "$version" >/dev/null 2>"$tmp/third.err" || rc=$?
if [ "$rc" -eq 0 ] && grep -q download "$tmp/third.err" && [ "$(cat "$dir/.archive-sha256")" != deadbeef ]; then
  ok "wrong marker: the entry was fetched again and the marker rewritten"
else
  bad "wrong marker: rc=$rc, marker '$(cat "$dir/.archive-sha256" 2>/dev/null)'"
fi

echo "---"
if [ "$failures" -eq 0 ]; then echo "test-caddy-pinned: PASS"; else echo "test-caddy-pinned: FAIL ($failures)"; exit 1; fi
