#!/usr/bin/env bash
# Test of deploy/supabase/volumes/api/envoy/docker-entrypoint.sh without Docker:
#   - no secret value reaches the argv of any process it starts (argv is world-readable
#     in /proc on a shared host);
#   - the rendered lds.yaml equals the template with every placeholder replaced literally;
#   - the rendered file is not readable by others;
#   - the access log format has no query string and no Referer (one-time login tokens).
# Every command the entrypoint runs is replaced by a shim that records its argv.
#
# Usage: deploy/tests/test-envoy-entrypoint.sh
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
envoy_dir="$here/../supabase/volumes/api/envoy"
command -v python3 >/dev/null 2>&1 || { echo "SKIP: python3 not installed"; exit 0; }
command -v openssl >/dev/null 2>&1 || { echo "SKIP: openssl not installed"; exit 0; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-envoytest.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/etc" "$tmp/shim"
cp "$envoy_dir/lds.template.yaml" "$tmp/etc/lds.template.yaml"
# Same script, only the config dir moved into the temp dir.
sed "s|/etc/envoy|$tmp/etc|g" "$envoy_dir/docker-entrypoint.sh" >"$tmp/entrypoint.sh"

# Shims: log argv (one line per process), then run the real tool. envoy itself is a stub.
for tool in sed awk openssl cat mv chmod rm mktemp; do
  real="$(command -v "$tool" || true)"
  [ -n "$real" ] || continue
  printf '#!/bin/sh\nprintf "%%s " "%s" "$@" >>"%s/argv.log"; echo >>"%s/argv.log"\nexec "%s" "$@"\n' \
    "$tool" "$tmp" "$tmp" "$real" >"$tmp/shim/$tool"
  chmod +x "$tmp/shim/$tool"
done
printf '#!/bin/sh\nprintf "%%s " envoy "$@" >>"%s/argv.log"; echo >>"%s/argv.log"\n' "$tmp" "$tmp" >"$tmp/shim/envoy"
chmod +x "$tmp/shim/envoy"

# Fake secrets with characters that break naive sed: / | & \ and a newline-free JWT shape.
rand() { openssl rand -hex 16; }
ANON_KEY="eyJanon.$(rand).sig/with|pipe"
SERVICE_ROLE_KEY="eyJservice.$(rand).sig&amp\\back"
ANON_KEY_ASYMMETRIC="eyJanonES.$(rand).s/i/g"
SERVICE_ROLE_KEY_ASYMMETRIC="eyJserviceES.$(rand).s|i&g"
SUPABASE_PUBLISHABLE_KEY=""
SUPABASE_SECRET_KEY=""
SUPABASE_PUBLIC_URL="https://mpdash.example.invalid"
DASHBOARD_USERNAME="mpdash-admin"
DASHBOARD_PASSWORD="dash-$(rand)"
export ANON_KEY SERVICE_ROLE_KEY ANON_KEY_ASYMMETRIC SERVICE_ROLE_KEY_ASYMMETRIC SUPABASE_PUBLISHABLE_KEY \
  SUPABASE_SECRET_KEY SUPABASE_PUBLIC_URL DASHBOARD_USERNAME DASHBOARD_PASSWORD

failures=0
ok()  { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }

if PATH="$tmp/shim:$PATH" sh "$tmp/entrypoint.sh" >"$tmp/out.log" 2>&1; then
  ok "entrypoint ran"
else
  bad "entrypoint failed: $(cat "$tmp/out.log")"
fi

leaks=0
for name in ANON_KEY SERVICE_ROLE_KEY ANON_KEY_ASYMMETRIC SERVICE_ROLE_KEY_ASYMMETRIC DASHBOARD_PASSWORD; do
  value="${!name}"
  if grep -qF -- "$value" "$tmp/argv.log" 2>/dev/null; then
    bad "$name appears in the argv of a child process"
    leaks=1
  fi
  if grep -qF -- "$value" "$tmp/out.log"; then
    bad "$name printed to the container log"
    leaks=1
  fi
done
[ "$leaks" -eq 0 ] && ok "no secret in child argv or stdout"
grep -q '^envoy -c ' "$tmp/argv.log" 2>/dev/null && ok "envoy started with -c" || bad "envoy not started"

# Expected render: literal replacement of every ${NAME} the template uses.
python3 -I - "$tmp/etc/lds.template.yaml" "$tmp/expected.yaml" <<'PY'
import base64, hashlib, os, sys
from pathlib import Path
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
pw_hash = base64.b64encode(hashlib.sha1(os.environ["DASHBOARD_PASSWORD"].encode()).digest()).decode()
values = {
    "DASHBOARD_BASIC_AUTH": f'{os.environ["DASHBOARD_USERNAME"]}:{{SHA}}{pw_hash}',
}
for name in ("ANON_KEY", "ANON_KEY_ASYMMETRIC", "SERVICE_ROLE_KEY", "SERVICE_ROLE_KEY_ASYMMETRIC",
             "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "SUPABASE_PUBLIC_URL"):
    values[name] = os.environ[name]
text = src.read_text()
# Longest names first, so ${ANON_KEY} never eats the start of ${ANON_KEY_ASYMMETRIC}.
for name in sorted(values, key=len, reverse=True):
    text = text.replace("${" + name + "}", values[name])
# mpdash change: a copy of the listener for the public unix socket on the
# container's own loopback, trusting exactly one hop (Caddy) and not appending to XFF.
lines = text.splitlines()
assert lines[0] == "resources:"
copy = []
swap = {
    "    name: supabase": "    name: mpdash_public",
    "        address: 0.0.0.0": "        address: 127.0.0.1",
    "        port_value: 8000": "        port_value: 8001",
    "              stat_prefix: ingress_http": "              stat_prefix: mpdash_public_http",
}
done = set()
for line in lines[1:]:
    if line in swap and line not in done:
        done.add(line)
        copy.append(swap[line])
    elif line == "              use_remote_address: true" and "xff" not in done:
        done.add("xff")
        copy += [line, "              xff_num_trusted_hops: 1", "              skip_xff_append: true"]
    else:
        copy.append(line)
assert len(done) == 5, done
dst.write_text(text + "\n".join(copy) + "\n")
PY
if [ -f "$tmp/etc/lds.yaml" ] && cmp -s "$tmp/expected.yaml" "$tmp/etc/lds.yaml"; then
  ok "lds.yaml equals the template with literal replacements plus the public listener mpdash_public (127.0.0.1:8001, 1 trusted hop, no XFF append)"
else
  bad "lds.yaml differs from the expected render"
  diff "$tmp/expected.yaml" "$tmp/etc/lds.yaml" 2>&1 | head -20 || true
fi
mode="$(stat -c '%a' "$tmp/etc/lds.yaml" 2>/dev/null || stat -f '%Lp' "$tmp/etc/lds.yaml" 2>/dev/null || echo none)"
[ "$mode" = "600" ] && ok "lds.yaml mode 600" || bad "lds.yaml mode $mode, want 600"

# F5: the internal :8000 listener trusts no hop; the unix socket reaches only the public
# listener 127.0.0.1:8001 (envoy.yaml static tcp_proxy), never :8000.
n_trust="$(grep -c '^              xff_num_trusted_hops: 1$' "$tmp/etc/lds.yaml" 2>/dev/null || true)"
first_trust="$(grep -n 'xff_num_trusted_hops' "$tmp/etc/lds.yaml" 2>/dev/null | head -1 | cut -d: -f1 || true)"
public_at="$(grep -n '^    name: mpdash_public$' "$tmp/etc/lds.yaml" 2>/dev/null | cut -d: -f1 || true)"
[ "$n_trust" = "1" ] && [ -n "$public_at" ] && [ "${first_trust:-0}" -gt "$public_at" ] \
  && ok "only the public listener trusts one hop; :8000 trusts none" || bad "trusted hops: count '$n_trust', first at '${first_trust:-}', mpdash_public at '${public_at:-}'"
gw_port="$(awk '/name: mpdash_gw_http$/ {c = 1} c && /port_value:/ {print $2; exit}' "$envoy_dir/envoy.yaml")"
[ "$gw_port" = "8001" ] && ok "unix socket listener proxies to the public listener :8001" || bad "socket tcp_proxy goes to port '$gw_port', want 8001"
# The entrypoint fails closed when the template changed and the copy cannot be made.
sed 's/^              use_remote_address: true$/              use_remote_address: false/' "$envoy_dir/lds.template.yaml" >"$tmp/etc/lds.template.yaml"
if PATH="$tmp/shim:$PATH" sh "$tmp/entrypoint.sh" >"$tmp/out2.log" 2>&1; then
  bad "entrypoint started envoy although the public listener could not be generated"
else
  ok "entrypoint stops when the public listener cannot be generated"
fi
cp "$envoy_dir/lds.template.yaml" "$tmp/etc/lds.template.yaml"

# Access log: no query string (one-time link token in /verify?token=...) and no Referer.
fmt="$(grep -h 'inline_string:' "$envoy_dir/lds.template.yaml")"
if [ -n "$fmt" ] && ! grep -qiE 'REFERER|:PATH\)|ORIGINAL-PATH|PATH\(WQ' <<<"$fmt" && grep -q 'PATH(NQ' <<<"$fmt"; then
  ok "access log: path without query, no Referer"
else
  bad "access log format logs the query string or Referer: $fmt"
fi

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "test-envoy-entrypoint: PASS"
else
  echo "test-envoy-entrypoint: FAIL ($failures)"
  exit 1
fi
