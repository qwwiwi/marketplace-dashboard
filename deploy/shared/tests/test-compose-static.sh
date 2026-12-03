#!/usr/bin/env bash
# Static rules of deploy/shared/compose.yml (no Docker needed): per service limits, logs,
# restart policy, no-new-privileges, cap_drop, read-only root fs, image pinning; nothing
# privileged / host-wide; ports only on 127.0.0.1; db and auth only on the internal network;
# totals ≤ 3 CPU and ≤ 5 GiB; every network has a fixed bridge name of lib.sh MPDASH_BRIDGES
# (mpdash-fw.sh matches exactly these; a network with a generated br-<id> name would not be isolated).
#
# Usage: deploy/shared/tests/test-compose-static.sh [compose.yml]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
f="${1:-$here/../compose.yml}"
[ -f "$f" ] || { echo "FAIL: $f missing"; exit 1; }
# Ports and bridges are variables for a second install; the rules are checked on their defaults.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
sed -E 's/\$\{MPDASH_(PORT|BRIDGE)_[A-Z]+:-([^}]*)\}/\2/' "$f" >"$tmp/compose.yml"
f="$tmp/compose.yml"

awk '
function fail(msg) { print "FAIL - " msg; bad = 1 }
function finish(   k) {
  if (svc == "") return
  for (k in need) if (!(svc SUBSEP k in has)) fail(svc ": no " k)
  if (!((svc SUBSEP "restart") in val)) fail(svc ": no restart")
  else if (svc == "migrate") { if (val[svc, "restart"] != "\"no\"") fail("migrate: restart must be \"no\"") }
  else if (val[svc, "restart"] != "unless-stopped") fail(svc ": restart " val[svc, "restart"])
  if (svc != "db" && !((svc SUBSEP "cap_drop") in val && val[svc, "cap_drop"] == "[ALL]")) fail(svc ": cap_drop [ALL] missing")
  if (svc != "db" && svc != "api-gw" && val[svc, "read_only"] != "true") fail(svc ": read_only: true missing")
  if (val[svc, "mem_limit"] != val[svc, "memswap_limit"]) fail(svc ": memswap_limit != mem_limit")
  img = val[svc, "image"]
  if (img ~ /^mpdash-app:\$\{MPDASH_APP_TAG\}$/) { if (val[svc, "pull_policy"] != "never") fail(svc ": mpdash-app without pull_policy: never") }
  else if (img !~ /^[a-z0-9\/._-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/) fail(svc ": image not pinned by digest: " img)
  m = val[svc, "mem_limit"]; sub(/m$/, "", m); mem += m
  cpu += val[svc, "cpus"]
  n++
}
BEGIN { split("mem_limit memswap_limit cpus pids_limit logging security_opt nnp", a, " "); for (i in a) need[a[i]] = 1 }
/^[[:space:]]*#/ { next }
/^services:$/ { in_s = 1; next }
/^[a-z]/ { if (in_s) finish(); in_s = 0; svc = ""; top = $1 }
top == "networks:" && /^  internal:$/ { want_internal = 1; next }
want_internal && /^    internal: true$/ { internal_ok = 1 }
!in_s { next }
/^  [a-z][a-z0-9-]*:$/ { finish(); svc = substr($1, 1, length($1) - 1); netblock = 0; next }
svc == "" { next }
/privileged|network_mode: *"?host|pid: *"?host|ipc: *"?host|docker\.sock|cap_add|devices:|userns_mode/ { fail(svc ": forbidden: " $0) }
/^    [a-z_]+:/ {
  key = $1; sub(/:$/, "", key); v = $0; sub(/^    [a-z_]+:[ ]*/, "", v)
  has[svc, key] = 1; val[svc, key] = v
  netblock = (key == "networks"); portblock = (key == "ports")
  next
}
/no-new-privileges:true/ { has[svc, "nnp"] = 1 }
portblock && /^      - / { if ($0 !~ /^      - "127\.0\.0\.1:[0-9]+:[0-9]+"$/) fail(svc ": port not on 127.0.0.1: " $0); ports++ }
netblock && /^      (- )?[a-z]+:?/ { nn = $0; gsub(/[ :-]|\{\}/, "", nn); nets[svc] = nets[svc] " " nn }
END {
  finish()
  if (!internal_ok) fail("networks.internal.internal: true missing")
  if (nets["db"] != " internal") fail("db must be only on the internal network, has:" nets["db"])
  if (nets["auth"] != " internal") fail("auth must be only on the internal network, has:" nets["auth"])
  if (ports != 4) fail("expected 4 published ports (api-gw, api, mcp, web), found " ports)
  if (cpu > 3.0001) fail(sprintf("total cpus %.2f > 3", cpu))
  if (mem > 5120) fail("total mem_limit " mem " MiB > 5120")
  if (!bad) printf "ok   - %d services: limits, logs, restart, nnp, cap_drop, read-only, images, ports, networks; total %.2f CPU, %d MiB\n", n, cpu, mem
  exit bad
}' "$f"

# Bridge names: "network bridge" pairs of the networks block; must equal lib.sh MPDASH_BRIDGES,
# each ≤ 15 characters (IFNAMSIZ).
pairs="$(awk '/^networks:$/ {n = 1; next} /^[^ #]/ {n = 0}
  n && /^  [a-z][a-z0-9_-]*:/ {net = $1; sub(/:.*/, "", net); names[net] = "-"; order[++k] = net}
  n && /^      com\.docker\.network\.bridge\.name:/ {names[net] = $2}
  END {for (i = 1; i <= k; i++) print order[i], names[order[i]]}' "$f")"
# shellcheck disable=SC2016  # expanded by the inner bash
want="$(MPDASH_SRV_DIR="$tmp" MPDASH_SYSTEMD_DIR="$tmp" bash -c 'source "$1"; printf "%s\n" "${MPDASH_BRIDGES[@]}"' _ "$here/../lib.sh" | sort)"
got="$(awk '{print $2}' <<<"$pairs" | sort)"
if [ -n "$pairs" ] && [ "$got" = "$want" ] && [ -z "$(awk 'length($2) > 15' <<<"$pairs")" ]; then
  echo "ok   - networks with fixed bridge names: $(tr '\n' ' ' <<<"$pairs")"
else
  echo "FAIL - every network needs com.docker.network.bridge.name out of lib.sh MPDASH_BRIDGES ($(tr '\n' ' ' <<<"$want")), ≤ 15 chars; has: $(tr '\n' ' ' <<<"$pairs")"
  exit 1
fi
