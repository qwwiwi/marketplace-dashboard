#!/usr/bin/env bash
# Routing test of deploy/shared/caddy/mpdash.caddy with a local Caddy: both vhosts over plain
# HTTP on a random port, upstreams (api-gw, api, mcp, web) replaced by stub sites that
# answer with their name only when the edge secret header is right. Checks what is closed
# (404) and where the rest goes.
#
# Usage: [MPDASH_CADDY_BIN=/path/caddy] deploy/shared/tests/test-mpdash-caddy-routes.sh
#   check.sh passes the version of Ubuntu 24.04 (2.6.2, tests/caddy-pinned.sh); without MPDASH_CADDY_BIN
#   the test fetches that pinned release itself (cached in MPDASH_TOOLS_CACHE) or fails, and never
#   takes the caddy found in PATH: the host runs Caddy instances of its own. The test starts its own
#   Caddy (`admin off`, own XDG dirs, ports from tests/lib-free-ports.sh).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
snippet="$here/../caddy/mpdash.caddy"
if [ -n "${MPDASH_CADDY_BIN:-}" ]; then
  caddy="$MPDASH_CADDY_BIN"
  command -v "$caddy" >/dev/null 2>&1 || { echo "FAIL: MPDASH_CADDY_BIN=$caddy is not an executable caddy"; exit 1; }
else
  caddy="$("$here/caddy-pinned.sh" 2.6.2)" \
    || { echo "FAIL: pinned Caddy 2.6.2 not available (deploy/shared/tests/caddy-pinned.sh) – no fallback to the caddy in PATH"; exit 1; }
fi
command -v curl >/dev/null 2>&1 || { echo "SKIP: curl not installed"; exit 0; }
echo "caddy: $("$caddy" version | cut -d' ' -f1) ($caddy)"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-shared-caddy.XXXXXX")"
# shellcheck source=../../tests/lib-free-ports.sh
source "$here/../../tests/lib-free-ports.sh"
base="$(free_port_base 5)"
site=$base gw=$((base + 1)) api=$((base + 2)) mcp=$((base + 3)) web=$((base + 4))
edge="edgetest$RANDOM$RANDOM$RANDOM"
pid=""
cleanup() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

# stub PORT NAME [EXTRA] – upstream stub: "noedge" 403 without the right X-Mpdash-Edge.
stub() {
  printf '\nhttp://:%s {\n\t@noedge not header X-Mpdash-Edge %s\n\trespond @noedge "noedge" 403\n%s\trespond "%s" 200\n}\n' \
    "$1" "$edge" "${3:-}" "$2"
}
{
  printf '{\n\tadmin off\n\tauto_https off\n}\n\n'
  sed -e "s|^mpdash.example.com {|http://mpdash.example.com:${site} {|" \
      -e "s|^mpdash-mcp.example.com {|http://mpdash-mcp.example.com:${site} {|" \
      -e "s|127.0.0.1:18300|127.0.0.1:${gw}|g" -e "s|127.0.0.1:18301|127.0.0.1:${api}|g" \
      -e "s|127.0.0.1:18302|127.0.0.1:${mcp}|g" -e "s|127.0.0.1:18303|127.0.0.1:${web}|g" \
      "$snippet"
  stub "$gw" gw "$(printf '\trespond /auth/v1/hdr "{header.X-Forwarded-For}|{header.X-Forwarded-Host}|{header.X-Real-Ip}" 200')
"
  stub "$api" api
  stub "$mcp" mcp "$(printf '\trespond /hdr "{header.X-Forwarded-For}|{header.X-Forwarded-Host}" 200')
"
  stub "$web" web
} >"$tmp/Caddyfile"
# The edge secret file sits next to the file that imports it (relative import, as in sites/).
printf 'header_up X-Mpdash-Edge %s\n' "$edge" >"$tmp/mpdash-edge.secret"
if grep -vE '^[[:space:]]*#' "$tmp/Caddyfile" | grep -qE '127\.0\.0\.1:1830'; then echo "FAIL: an upstream was not rewritten"; exit 1; fi

XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/config" "$caddy" run --config "$tmp/Caddyfile" --adapter caddyfile >"$tmp/caddy.log" 2>&1 &
pid=$!
for _ in $(seq 1 50); do
  curl -s -o /dev/null "http://127.0.0.1:$web/" && break
  sleep 0.1
done
kill -0 "$pid" 2>/dev/null || { echo "FAIL: caddy did not start"; cat "$tmp/caddy.log"; exit 1; }

failures=0
app=mpdash.example.com
m=mpdash-mcp.example.com
json=application/json
# check NAME HOST METHOD PATH CODE [BODY] [CONTENT_TYPE] [DATA] [EXTRA_HEADER]
check() {
  local name="$1" host="$2" method="$3" path="$4" code="$5" body="${6:-}" ctype="${7:-}" data="${8:-}" extra="${9:-}" out got_code got_body
  local args=(-s -X "$method" -H "Host: $host" -w '\n%{http_code}')
  [ -z "$ctype" ] || args+=(-H "Content-Type: $ctype")
  [ -z "$data" ] || args+=(--data-binary "$data")
  [ -z "$extra" ] || args+=(-H "$extra")
  out="$(curl "${args[@]}" "http://127.0.0.1:${site}${path}")"
  got_code="${out##*$'\n'}"
  got_body="${out%$'\n'*}"
  if [ "$got_code" = "$code" ] && { [ -z "$body" ] || [ "$got_body" = "$body" ]; }; then
    echo "ok   - $name"
  else
    echo "FAIL - $name ($method $path -> $got_code '$got_body', want $code${body:+ $body})"
    failures=$((failures + 1))
  fi
}

check "PostgREST closed"               "$app" GET  /rest/v1/                                 404
check "meta closed"                    "$app" GET  /pg/tables                                404
check "auth health -> gw"              "$app" GET  /auth/v1/health                           200 gw
check "JWKS -> gw"                     "$app" GET  /auth/v1/.well-known/jwks.json            200 gw
check "refresh token (JSON) -> gw"     "$app" POST "/auth/v1/token?grant_type=refresh_token" 200 gw "$json" '{"refresh_token":"x"}'
check "PKCE token (JSON) -> gw"        "$app" POST "/auth/v1/token?grant_type=pkce"          200 gw "$json" '{}'
check "password grant closed"          "$app" POST "/auth/v1/token?grant_type=password"      404 "" "$json" '{}'
check "password grant in a form body"  "$app" POST "/auth/v1/token?grant_type=refresh_token" 404 "" "application/x-www-form-urlencoded" "grant_type=password"
check "repeated grant_type"            "$app" POST "/auth/v1/token?grant_type=refresh_token&grant_type=password" 404 "" "$json" '{}'
check "repeated grant_type, encoded"   "$app" POST "/auth/v1/token?grant_type=refresh_token&grant%5Ftype=password" 404 "" "$json" '{}'
check "password first, refresh second" "$app" POST "/auth/v1/token?grant_type=password&grant_type=refresh_token" 404 "" "$json" '{}'
check "grant_type plus other param"    "$app" POST "/auth/v1/token?grant_type=pkce&x=1"     404 "" "$json" '{}'
check "token without grant_type"       "$app" POST /auth/v1/token                            404 "" "$json" '{}'
check "signup closed"                  "$app" POST /auth/v1/signup                           404
check "OTP closed"                     "$app" POST /auth/v1/otp                              404
check "recover closed"                 "$app" POST /auth/v1/recover                          404
check "admin API closed"               "$app" GET  /auth/v1/admin/users                      404
check "admin OAuth clients closed"     "$app" GET  /auth/v1/admin/oauth/clients              404
check "user write closed"              "$app" PUT  /auth/v1/user                             404
check "user read -> gw"                "$app" GET  /auth/v1/user                             200 gw
check "OAuth metadata RFC 8414 -> gw"  "$app" GET  /.well-known/oauth-authorization-server/auth/v1 200 gw
check "OAuth metadata (auth) -> gw"    "$app" GET  /auth/v1/.well-known/oauth-authorization-server 200 gw
check "OIDC config (auth) -> gw"       "$app" GET  /auth/v1/.well-known/openid-configuration 200 gw
check "OAuth metadata POST closed"     "$app" POST /auth/v1/.well-known/oauth-authorization-server 404
check "OAuth authorize -> gw"          "$app" GET  "/auth/v1/oauth/authorize?client_id=x"    200 gw
check "OAuth authorize POST closed"    "$app" POST /auth/v1/oauth/authorize                  404
check "OAuth token -> gw"              "$app" POST /auth/v1/oauth/token                      200 gw "application/x-www-form-urlencoded" "grant_type=authorization_code"
check "OAuth token GET closed"         "$app" GET  /auth/v1/oauth/token                      404
check "consent API closed"             "$app" GET  /auth/v1/oauth/authorizations/abc         404
check "consent POST closed"            "$app" POST /auth/v1/oauth/authorizations/abc/consent 404
check "consent list closed"            "$app" GET  /auth/v1/oauth/authorizations             404
check "DCR closed"                     "$app" POST /auth/v1/oauth/clients/register           404
check "userinfo closed"                "$app" GET  /auth/v1/oauth/userinfo                   404
check "user grants closed"             "$app" GET  /auth/v1/user/oauth/grants                404
check "REST API -> api"                "$app" GET  /api/v1/summary                           200 api
check "API docs -> api"                "$app" GET  /api/docs                                 200 api
check "web root -> web"                "$app" GET  /                                         200 web
check "web page -> web"                "$app" GET  /products                                 200 web
check "consent page -> web"            "$app" GET  "/oauth/consent?authorization_id=x"       200 web
check "other well-known -> web"        "$app" GET  /.well-known/openid-configuration         200 web
form=application/x-www-form-urlencoded
check "device code POST -> web"        "$app" POST /oauth/device/code                        200 web "$form" "client_id=mpdash-cli"
check "device code GET refused"        "$app" GET  /oauth/device/code                        405
check "token PUT refused"              "$app" PUT  /oauth/token                              405
check "revoke POST -> web"             "$app" POST /oauth/revoke                             200 web "$form" "token=x"
b4096="$(head -c 4096 /dev/zero | tr '\0' 'a')"
b4097="$(head -c 4097 /dev/zero | tr '\0' 'a')"
b20k="$(head -c 20000 /dev/zero | tr '\0' 'a')"
check "device code body = 4096 B -> web" "$app" POST /oauth/device/code                      200 web "$form" "$b4096"
check "device code body 4097 B refused" "$app" POST /oauth/device/code                       413 "" "$form" "$b4097"
check "token body 20 KB refused"       "$app" POST /oauth/token                              413 "" "$form" "$b20k"
check "chunked body 20 KB refused"     "$app" POST /oauth/token                              413 "" "$form" "$b20k" "Transfer-Encoding: chunked"
check "device page GET -> web"         "$app" GET  "/device?code=123456"                     200 web
check "XFF: one client IP, host set"   "$app" GET  /auth/v1/hdr                              200 "127.0.0.1|mpdash.example.com|" "" "" "X-Forwarded-For: 198.51.100.66"
check "client X-Mpdash-Edge replaced"    "$app" GET  /api/v1/summary                           200 api "" "" "X-Mpdash-Edge: forged"
check "edge secret to web"             "$app" GET  /                                         200 web "" "" "X-Mpdash-Edge: forged"
check "MCP -> mcp"                     "$m"   POST /mcp                                      200 mcp "$json" '{}'
check "MCP PRM -> mcp"                 "$m"   GET  /.well-known/oauth-protected-resource/mcp 200 mcp
check "MCP PRM root -> mcp"            "$m"   GET  /.well-known/oauth-protected-resource     200 mcp
check "MCP host: unknown path closed"  "$m"   GET  /hdr                                      404
check "MCP host: auth not proxied"     "$m"   GET  /auth/v1/health                           404
check "MCP host: other path"           "$m"   GET  /                                         404
check "MCP host: PostgREST"            "$m"   GET  /rest/v1/                                 404
big="$(head -c 70000 /dev/zero | tr '\0' 'a')"
check "MCP body > 64 KB refused"       "$m"   POST /mcp                                      413 "" "$json" "$big"
edge64="$(head -c 64000 /dev/zero | tr '\0' 'a')"
check "MCP body = 64000 B -> mcp"      "$m"   POST /mcp                                      200 mcp "$json" "$edge64"

echo
if [ "$failures" -eq 0 ]; then echo "test-mpdash-caddy-routes: PASS"; else echo "test-mpdash-caddy-routes: FAIL ($failures)"; exit 1; fi
