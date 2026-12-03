#!/usr/bin/env bash
# Smoke test of the compose project `mpdash` (read-only; no data written):
#   - every expected service running, healthy where it has a healthcheck;
#   - limits of the running containers: total ≤ 3 CPU and ≤ 5 GiB, each container has a
#     memory / CPU / pids limit, none privileged, none on the host network;
#   - host isolation: mpdash-fw active, docker.service requires mpdash-fw.service (drop-in), every
#     network on a br-mpd* bridge; from worker, api and bot a TCP connect to each non-loopback
#     listener of the host must fail (timeout, refused, unreachable – any other result, an empty
#     target list or a listener list ss cannot give is a FAIL); the worker still reaches the API
#     hosts of the enabled marketplaces on 443 (a demo has no worker: no marketplace is asked);
#   - published ports only on 127.0.0.1;
#   - direct HTTP on the loopback ports; with --caddy also through the local Caddy (TLS, SNI
#     of the real hosts resolved to 127.0.0.1): routes open / closed as in mpdash.caddy.
#
# Usage: sudo deploy/shared/smoke.sh [--caddy]
set -euo pipefail
# The caller's stdin may be the rest of a block of commands (ssh HOST bash -s): nothing here may read it.
exec </dev/null

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

via_caddy=0
case "${1:-}" in
  "") ;;
  --caddy) via_caddy=1 ;;
  *) echo "usage: $0 [--caddy]" >&2; exit 2 ;;
esac

fails=0
ok() { echo "OK    $*"; }
bad() { echo "FAIL  $*"; fails=$((fails + 1)); }

services=("${MPDASH_CORE_SERVICES[@]}" bot)
probe_from=(worker api bot)
if [ "$MPDASH_DEMO" = 1 ]; then probe_from=(api bot); fi
mcp_on=0
if [ -n "$(env_value MPDASH_MCP_ALLOWED_USERS)" ]; then services+=(mcp); mcp_on=1; fi

# --- marketplaces: a valid list, and the one the services run with -----------------------------
pending="${MPDASH_MARKETPLACES_ERROR:-$(marketplaces_pending)}"
if [ -z "$pending" ]; then ok "marketplaces: $MPDASH_MARKETPLACES"; else bad "$pending"; fi

# --- containers ---------------------------------------------------------------------------
ps_out="$(compose ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null || true)"
for s in "${services[@]}"; do
  line="$(awk -v s="$s" '$1 == s' <<<"$ps_out")"
  state="$(awk '{print $2}' <<<"$line")"
  health="$(awk '{print $3}' <<<"$line")"
  if [ "$state" = "running" ] && { [ -z "$health" ] || [ "$health" = "healthy" ]; }; then
    ok "$s running${health:+, $health}"
  else
    bad "$s: state '${state:-absent}' health '${health:-}'"
  fi
done

if [ "$MPDASH_DEMO" = 1 ]; then
  if grep -q '^worker ' <<<"$ps_out"; then bad "worker runs in the demo – it would write marketplace data into the demo database; stop and remove it, then $MPDASH_SHARED_DIR/leave-demo.sh for real data"
  else ok "demo: no worker, no marketplace data (MPDASH_DEMO=1)"; fi
fi

# --- limits and isolation of the running containers ------------------------------------------
ids="$(docker ps -q --filter "label=com.docker.compose.project=$MPDASH_PROJECT")"
if [ -n "$ids" ]; then
  # shellcheck disable=SC2086  # ids are one word each
  limits="$(docker inspect --format '{{.Name}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}}' $ids)"
  if awk '
      { cpu += $2; mem += $3
        if ($2 == 0 || $3 == 0 || $4 == "<nil>" || $4 == "0" || $4 == "-1") { print "  no limit: " $1; bad = 1 }
        if ($5 != "false") { print "  privileged: " $1; bad = 1 }
        if ($6 == "host") { print "  host network: " $1; bad = 1 } }
      END {
        printf "  total: %.2f CPU, %d MiB\n", cpu / 1e9, mem / 1048576
        if (cpu > 3e9 || mem > 5 * 1073741824) { print "  over the budget of 3 CPU / 5 GiB"; bad = 1 }
        exit bad }' <<<"$limits"; then
    ok "limits: every container capped, total within 3 CPU / 5 GiB, none privileged or on the host network"
  else
    bad "limits / isolation (lines above)"
  fi
else
  bad "no running container of project $MPDASH_PROJECT"
fi

# --- host isolation (mpdash-fw) ---------------------------------------------------------------
fw="$("$MPDASH_SHARED_DIR/mpdash-fw.sh" status 2>&1 || true)"
if [ "${fw%% *}" = active ]; then ok "mpdash-fw: ${fw#* }"; else bad "mpdash-fw: $fw – mpdash's containers are not isolated from the host's services"; fi
if boot="$("$MPDASH_SHARED_DIR/mpdash-fw.sh" boot 2>&1)"; then ok "mpdash-fw boot: ${boot#* }"; else bad "mpdash-fw boot: $boot"; fi
unisolated="$(unisolated_networks)"
if [ -z "$unisolated" ]; then ok "every network of $MPDASH_PROJECT on a $MPDASH_BRIDGE_GLOB bridge"; else bad "networks not on a $MPDASH_BRIDGE_GLOB bridge (mpdash-fw does not cover them): $(tr '\n' ' ' <<<"$unisolated")"; fi
# TCP probe inside a container: one line "open TARGET" or "closed(REASON) TARGET" per HOST:PORT argument.
probe='const net = require("net"); const ts = process.argv.slice(1); let left = ts.length; if (!left) process.exit(0); for (const t of ts) { const i = t.lastIndexOf(":"); const host = t.slice(0, i).replace(/^\[|\]$/g, ""); let seen = false; const s = net.connect({ host, port: Number(t.slice(i + 1)), timeout: 3000 }); const done = (r) => { if (seen) return; seen = true; console.log(r + " " + t); s.destroy(); if (--left === 0) process.exit(0); }; s.on("connect", () => done("open")); s.on("timeout", () => done("closed(timeout)")); s.on("error", (e) => done("closed(" + e.code + ")")); }'
# Every non-loopback listener of the host; a wildcard one (0.0.0.0, *, [::]) through the gateway
# address of each mpdash bridge (the host's address a container reaches first). Fail-closed: an
# unknown listener list, no gateway for a wildcard listener or no target at all is a FAIL.
iso_ok=1
listeners="$(nonloopback_listeners)" || { bad "isolation: cannot list the host's listeners (ss -Htln failed) – nothing probed"; iso_ok=0; }
gws=""
net_ids="$(mpdash_network_ids)" || { bad "isolation: docker network ls failed – no bridge gateway known"; iso_ok=0; }
while read -r id; do
  [ -n "$id" ] || continue
  if g="$(docker network inspect --format '{{range .IPAM.Config}}{{.Gateway}} {{end}}' "$id" 2>/dev/null)"; then gws="$gws $g"; else bad "isolation: docker network inspect $id failed"; iso_ok=0; fi
done <<<"$net_ids"
gws="$(tr ' ' '\n' <<<"$gws" | awk 'NF' | sort -u)"
targets=()
wild=()
while IFS= read -r l; do
  [ -n "$l" ] || continue
  case "${l%:*}" in
    0.0.0.0 | '*' | '[::]' | ::) wild+=("$l"); for gw in $gws; do targets+=("$gw:${l##*:}"); done ;;
    *) targets+=("$l") ;;
  esac
done <<<"$listeners"
if [ "${#wild[@]}" -gt 0 ] && [ -z "$gws" ]; then
  bad "isolation: no gateway address of the mpdash networks – wildcard listeners ${wild[*]} not probed"; iso_ok=0
fi
if [ "${#targets[@]}" -gt 0 ]; then
  sorted=()
  while IFS= read -r t; do sorted+=("$t"); done < <(printf '%s\n' "${targets[@]}" | sort -u)
  targets=("${sorted[@]}")
fi
if [ "$iso_ok" -eq 0 ]; then
  : # FAIL above: an incomplete target list never yields an OK
elif [ "${#targets[@]}" -eq 0 ]; then
  bad "isolation: no non-loopback listener of the host to probe – an isolation check without a target proves nothing"
else
  # worker: bridges br-mpd-int + br-mpd-egress; api: br-mpd-int + br-mpd-edge;
  # bot: br-mpd-egress only.
  for svc in "${probe_from[@]}"; do
    out="$(compose exec -T "$svc" node -e "$probe" "${targets[@]}" 2>&1)" || { bad "isolation: probe in $svc did not run: $(tail -n 1 <<<"$out")"; continue; }
    open="$(awk '$1 == "open" {print $2}' <<<"$out")"
    # Blocked = timeout or refused / unreachable; anything else (EACCES, a crash, a stray line) is no proof.
    closed="$(grep -cE '^closed\((timeout|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\) ' <<<"$out" || true)"
    other="$(grep -vE '^(open|closed\((timeout|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\)) ' <<<"$out" || true)"
    if [ -n "$open" ]; then
      bad "isolation: $svc reaches host listeners $(tr '\n' ' ' <<<"$open")– mpdash-fw does not hold"
    elif [ -n "$other" ]; then
      bad "isolation: probe in $svc: unexpected result $(tr '\n' ' ' <<<"$other")– not counted as blocked"
    elif [ "$closed" -ne "${#targets[@]}" ]; then
      bad "isolation: probe in $svc answered $closed of ${#targets[@]} targets: $(tr '\n' ' ' <<<"$out")"
    else
      ok "isolation: from $svc no host listener answers (${targets[*]})"
    fi
  done
fi
# A worker that reads the data of a collector (docs/ozon-ingest.md) has no way out, and reads the directory.
if [ "$MPDASH_INGEST" = 1 ]; then
  out="$(compose exec -T worker node -e "$probe" api-seller.ozon.ru:443 1.1.1.1:443 2>&1 || true)"
  if [ "$(grep -c '^closed(' <<<"$out" || true)" -eq 2 ]; then ok "worker: no way out, the data comes from the collector"; else bad "worker: it must have no way out: $(tr '\n' ' ' <<<"$out")"; fi
  out="$(compose exec -T worker node -e 'const fs = require("fs"); try { const f = fs.readdirSync("/outbox").find((n) => n.endsWith(".json")); if (f) fs.closeSync(fs.openSync("/outbox/" + f)); console.log(f ? "read" : "empty"); } catch (e) { console.log("denied(" + e.code + ")"); }' 2>&1 || true)"
  case "$out" in
    read) ok "worker reads the outbox $MPDASH_OUTBOX_HOST_DIR" ;;
    empty) ok "worker reads the outbox $MPDASH_OUTBOX_HOST_DIR, no data in it yet" ;;
    *) bad "worker cannot read the outbox $MPDASH_OUTBOX_HOST_DIR: $out (its group must be able to read the files)" ;;
  esac
# The worker still reaches the internet (TCP 443 of the API hosts of its marketplaces; DNS included).
elif [ "$MPDASH_DEMO" = 0 ]; then
  hosts=() names=""
  if has_marketplace wb; then hosts+=(content-api.wildberries.ru:443); names=WB; fi
  if has_marketplace ozon; then hosts+=(api-seller.ozon.ru:443); names="${names:+$names and }Ozon"; fi
  out="$(compose exec -T worker node -e "$probe" "${hosts[@]}" 2>&1 || true)"
  if [ "$(grep -c '^open ' <<<"$out" || true)" -eq "${#hosts[@]}" ]; then ok "worker egress: TCP 443 to $names"; else bad "worker egress: $(tr '\n' ' ' <<<"$out")"; fi
fi

# --- ports ----------------------------------------------------------------------------------
for port in "${MPDASH_PORTS[@]}"; do
  if [ "$port" = "$MPDASH_PORT_MCP" ] && [ "$mcp_on" -eq 0 ]; then
    # mcp disabled: nothing may listen there (a kept container would serve the old allow list).
    if ss -Htln 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$port\$"; then bad "mcp disabled but port $port is open"; else ok "mcp disabled, port $port closed"; fi
    continue
  fi
  addrs="$(ss -Htln 2>/dev/null | awk '{print $4}' | grep -E "[:.]${port}\$" || true)"
  if [ "$addrs" = "127.0.0.1:${port}" ]; then ok "port $port only on 127.0.0.1"; else bad "port $port listeners: '$(tr '\n' ' ' <<<"$addrs")'"; fi
done

# --- the shared Caddy, once caddy-add.sh has run -------------------------------------------------
if [ -f "$MPDASH_STATE_DIR/caddy-installed" ]; then
  if lost="$(caddy_route_lost)"; then bad "caddy: $lost"; else ok "caddy: the import line and our sites are in place"; fi
fi

# --- HTTP -----------------------------------------------------------------------------------
# want NAME EXPECTED_CODES URL [curl args...] – EXPECTED_CODES like "200" or "303|307".
want() {
  local name="$1" codes="$2" url="$3" code
  shift 3
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@" "$url" || true)"
  if [[ "$code" =~ ^($codes)$ ]]; then ok "$name: $code"; else bad "$name: $code, want $codes ($url)"; fi
}

hdr="$(mktemp "$MPDASH_STATE_DIR/.smoke-hdr.XXXXXX")"
trap 'rm -f "$hdr"' EXIT
# The gateway key goes to curl from a 0600 file, never through argv.
printf 'apikey: %s\n' "$(env_value ANON_KEY)" >"$hdr"
# Direct calls stand in for Caddy, so they carry the edge header too (0600 file, not argv).
edge="$(mktemp "$MPDASH_STATE_DIR/.smoke-edge.XXXXXX")"
trap 'rm -f "$hdr" "$edge"' EXIT
printf 'X-Mpdash-Edge: %s\n' "$(env_value MPDASH_EDGE_SECRET)" >"$edge"

want "api-gw -> GoTrue health" 200 "http://127.0.0.1:$MPDASH_PORT_GW/auth/v1/health" -H "@$hdr"
want "api without the edge header -> 404" 404 http://127.0.0.1:$MPDASH_PORT_API/api/v1/summary
want "web without the edge header -> 404" 404 http://127.0.0.1:$MPDASH_PORT_WEB/login
want "api answers without a key" "401|403" http://127.0.0.1:$MPDASH_PORT_API/api/v1/summary -H "@$edge"
want "web login page" 200 http://127.0.0.1:$MPDASH_PORT_WEB/login -H "@$edge"
want "web without session -> login" "303|307|308" http://127.0.0.1:$MPDASH_PORT_WEB/ -H "@$edge"
if [ "$mcp_on" -eq 1 ]; then
  want "mcp without the edge header -> 404" 404 http://127.0.0.1:$MPDASH_PORT_MCP/mcp -X POST
  want "mcp without token -> 401" 401 http://127.0.0.1:$MPDASH_PORT_MCP/mcp -X POST -H "@$edge"
  want "mcp PRM" 200 http://127.0.0.1:$MPDASH_PORT_MCP/.well-known/oauth-protected-resource/mcp -H "@$edge"
fi

if [ "$via_caddy" -eq 1 ]; then
  web_domain="$(env_value MPDASH_WEB_DOMAIN)"; mcp_domain="$(env_value MPDASH_MCP_DOMAIN)"
  require_domains "$web_domain" "$mcp_domain"
  app="https://$web_domain"
  mcp="https://$mcp_domain"
  r=(--resolve "$web_domain:443:127.0.0.1" --resolve "$mcp_domain:443:127.0.0.1")
  want "caddy: auth health" 200 "$app/auth/v1/health" "${r[@]}" -H "@$hdr"
  want "caddy: PostgREST closed" 404 "$app/rest/v1/" "${r[@]}"
  want "caddy: signup closed" 404 "$app/auth/v1/signup" "${r[@]}" -X POST
  want "caddy: password grant closed" 404 "$app/auth/v1/token?grant_type=password" "${r[@]}" -X POST
  want "caddy: consent API closed" 404 "$app/auth/v1/oauth/authorizations/x" "${r[@]}"
  want "caddy: DCR closed" 404 "$app/auth/v1/oauth/clients/register" "${r[@]}" -X POST
  want "caddy: OAuth metadata" 200 "$app/.well-known/oauth-authorization-server/auth/v1" "${r[@]}"
  want "caddy: web login ($web_domain)" 200 "$app/login" "${r[@]}"
  want "caddy: api docs or 401" "200|401" "$app/api/docs" "${r[@]}"
  if [ "$mcp_on" -eq 1 ]; then
    want "caddy: mcp without token -> 401" 401 "$mcp/mcp" "${r[@]}" -X POST
    want "caddy: mcp PRM" 200 "$mcp/.well-known/oauth-protected-resource/mcp" "${r[@]}"
  fi
  want "caddy: mcp host, other path" 404 "$mcp/" "${r[@]}"
fi

echo
if [ "$fails" -eq 0 ]; then echo "smoke: PASS"; else echo "smoke: FAIL ($fails)"; exit 1; fi
