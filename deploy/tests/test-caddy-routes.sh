#!/usr/bin/env bash
# Routing test of deploy/caddy/mpdash.caddy with a local Caddy: the two vhosts are served
# over plain HTTP on a random port, the upstreams (api-gw, web, api) are stub sites that
# answer with their own name. Checks what is blocked (404) and where the rest goes.
#
# The routes use {client_ip} (Caddy >= 2.7) and are routed on Caddy 2.11: on the packaged
# 2.6.2 the placeholder stays literal, the logs are not filtered and a repeated grant_type
# gets through. So the test stops on any other minor version instead of reporting those as
# route defects.
#
# Usage: [MPDASH_CADDY_BIN=/path/caddy] deploy/tests/test-caddy-routes.sh
#   check.sh passes the pinned release (deploy/shared/tests/caddy-pinned.sh 2.11.9). Without
#   MPDASH_CADDY_BIN the test fetches that same pinned release itself (cached in
#   MPDASH_TOOLS_CACHE) or fails; it never takes the caddy found in PATH, because a host runs a
#   Caddy of its own (packaged 2.6.2, staging instances) that is not the version under test.
#   The test starts its own Caddy with `admin off`, its own XDG dirs and ports from
#   lib-free-ports.sh, so it neither touches nor collides with the Caddy instances of the host.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
snippet="${CADDY_SNIPPET:-$here/../caddy/mpdash.caddy}"
required_minor="2.11"
if [ -n "${MPDASH_CADDY_BIN:-}" ]; then
  caddy="$MPDASH_CADDY_BIN"
  command -v "$caddy" >/dev/null 2>&1 || { echo "FAIL: MPDASH_CADDY_BIN=$caddy is not an executable caddy"; exit 1; }
else
  caddy="$("$here/../shared/tests/caddy-pinned.sh" 2.11.9)" \
    || { echo "FAIL: pinned Caddy 2.11.9 not available (deploy/shared/tests/caddy-pinned.sh 2.11.9) – no fallback to the caddy in PATH"; exit 1; }
fi
found="$("$caddy" version | cut -d' ' -f1)"
case "$found" in
  "v$required_minor".*) echo "caddy: $found ($caddy)" ;;
  *) echo "FAIL: needs Caddy $required_minor.x, found $found ($caddy) – deploy/shared/tests/caddy-pinned.sh 2.11.9 downloads the pinned release"; exit 1 ;;
esac
command -v curl >/dev/null 2>&1 || { echo "SKIP: curl not installed"; exit 0; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-caddytest.XXXXXX")"
# shellcheck source=lib-free-ports.sh
source "$here/lib-free-ports.sh"
# The block covers every port the test binds: site, web and api (base, base+2, base+3) and the
# second Caddy of F6 on base+5 (test-free-ports.sh holds only that port to check it).
base="$(free_port_base 6)"
site_port=$base web_port=$((base + 2)) api_port=$((base + 3))
# api-gw is reached only over its unix socket (deploy/compose.yml); the stub listens on one.
gw_sock="$tmp/gw.sock"
caddy_pid=""
cleanup() {
  if [ -n "$caddy_pid" ]; then kill "$caddy_pid" 2>/dev/null || true; wait "$caddy_pid" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

{
  printf '{\n\tadmin off\n\tauto_https off\n}\n\n'
  sed -e "s|^mpdash.example.com {|http://mpdash.example.com:${site_port} {|" \
      -e "s|^mpdash-mcp.example.com {|http://mpdash-mcp.example.com:${site_port} {|" \
      -e "s|unix//srv/mpdash-gw/gw.sock|unix/${gw_sock}|g" \
      -e "s|127.0.0.1:18100|127.0.0.1:${web_port}|g" \
      -e "s|127.0.0.1:18200|127.0.0.1:${api_port}|g" \
      "$snippet"
  # Stubs match any Host: reverse_proxy forwards the original Host header.
  # /auth/v1/mpdash-headers echoes the forwarding headers api-gw receives.
  printf '\nhttp:// {\n\tbind unix/%s\n\trespond /auth/v1/mpdash-headers "{header.X-Forwarded-For}|{header.X-Forwarded-Proto}|{header.X-Forwarded-Host}|{header.Sb-Forwarded-For}|{header.X-Real-Ip}|{header.Forwarded}" 200\n\trespond "gw" 200\n}\n' "$gw_sock"
  printf 'http://:%s {\n\trespond "web" 200\n}\n' "$web_port"
  printf 'http://:%s {\n\trespond "api" 200\n}\n' "$api_port"
} >"$tmp/Caddyfile"

grep -vE '^[[:space:]]*#' "$tmp/Caddyfile" | grep -qE "127\.0\.0\.1:18|/srv/mpdash-gw" && { echo "FAIL: an upstream was not rewritten"; exit 1; }

XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/config" \
  "$caddy" run --config "$tmp/Caddyfile" --adapter caddyfile >"$tmp/caddy.log" 2>&1 &
caddy_pid=$!
for _ in $(seq 1 50); do
  curl -s -o /dev/null --unix-socket "$gw_sock" http://localhost/ && break
  sleep 0.1
done
if ! kill -0 "$caddy_pid" 2>/dev/null; then
  echo "FAIL: caddy did not start"
  cat "$tmp/caddy.log"
  exit 1
fi

failures=0
# check NAME HOST METHOD PATH EXPECTED_CODE [EXPECTED_BODY] [CONTENT_TYPE] [REQUEST_BODY]
check() {
  local name="$1" host="$2" method="$3" path="$4" code="$5" body="${6:-}" ctype="${7:-}" data="${8:-}" got_code got_body
  local args=(-s -X "$method" -H "Host: $host" -w '\n%{http_code}')
  if [ -n "$ctype" ]; then args+=(-H "Content-Type: $ctype"); fi
  if [ -n "$data" ]; then args+=(--data-raw "$data"); fi
  got_body="$(curl "${args[@]}" "http://127.0.0.1:${site_port}${path}" || true)"
  got_code="${got_body##*$'\n'}"
  got_body="${got_body%$'\n'*}"
  if [ "$got_code" = "$code" ] && { [ -z "$body" ] || [ "$got_body" = "$body" ]; }; then
    echo "ok   - $name ($method $path -> $got_code${body:+ $got_body})"
  else
    echo "FAIL - $name ($method $path -> $got_code '$got_body', want $code${body:+ $body})"
    failures=$((failures + 1))
  fi
}

app=mpdash.example.com
mcp=mpdash-mcp.example.com
json=application/json
form=application/x-www-form-urlencoded
check "PostgREST closed"            "$app" GET  /rest/v1/                                404
check "PostgREST closed (no slash)" "$app" GET  /rest/v1                                 404
check "PostgREST table closed"      "$app" GET  /rest/v1/anything?select=*               404
check "meta closed"                 "$app" GET  /pg/tables                               404
check "graphql closed"              "$app" POST /graphql/v1                              404
check "storage closed"              "$app" GET  /storage/v1/object                       404
check "auth health -> api-gw"       "$app" GET  /auth/v1/health                          200 gw
check "one-time link verify -> gw"  "$app" GET  "/auth/v1/verify?token=x&type=magiclink" 200 gw
check "refresh token (JSON) -> gw"  "$app" POST "/auth/v1/token?grant_type=refresh_token" 200 gw "$json" '{"refresh_token":"x"}'
check "PKCE exchange (JSON) -> gw"  "$app" POST "/auth/v1/token?grant_type=pkce"         200 gw "$json; charset=utf-8" '{"auth_code":"x"}'
check "JWKS -> gw"                  "$app" GET  /auth/v1/.well-known/jwks.json           200 gw
check "user read -> gw"             "$app" GET  /auth/v1/user                            200 gw
check "signup closed"               "$app" POST /auth/v1/signup                          404
check "OTP closed"                  "$app" POST /auth/v1/otp                             404
check "magic link closed"           "$app" POST /auth/v1/magiclink                       404
check "recover closed"              "$app" POST /auth/v1/recover                         404
check "invite closed"               "$app" POST /auth/v1/invite                          404
check "resend closed"               "$app" POST /auth/v1/resend                          404
check "admin API closed"            "$app" GET  /auth/v1/admin/users                     404
check "password grant closed"       "$app" POST "/auth/v1/token?grant_type=password"     404
check "password grant, slash"       "$app" POST "/auth/v1/token/?grant_type=password"    404
# GoTrue reads grant_type with FormValue: a form body overrides the query string.
check "password grant in a form body"   "$app" POST "/auth/v1/token?grant_type=refresh_token" 404 "" "$form" "grant_type=password&email=a@b.c&password=x"
check "password grant in a multipart body" "$app" POST "/auth/v1/token?grant_type=refresh_token" 404 "" "multipart/form-data; boundary=x" "--x--"
check "token without content type"     "$app" POST "/auth/v1/token?grant_type=refresh_token" 404
check "id_token grant closed"           "$app" POST "/auth/v1/token?grant_type=id_token"      404 "" "$json" '{}'
check "set password closed"         "$app" PUT  /auth/v1/user                            404
check "set password, slash"         "$app" PUT  /auth/v1/user/                           404
check "user PATCH closed"           "$app" PATCH /auth/v1/user                           404
check "user POST closed"            "$app" POST /auth/v1/user                            404
check "user identities write closed" "$app" DELETE /auth/v1/user/identities/x           404
check "MFA factors closed"          "$app" POST /auth/v1/factors                         404
# OAuth 2.1 server is off until M3 (OAUTH_SERVER_ENABLED=false) and closed here as well.
check "OAuth DCR closed"            "$app" POST /auth/v1/oauth/clients/register          404
check "OAuth authorize closed"      "$app" GET  /auth/v1/oauth/authorize                 404
check "OAuth token closed"          "$app" POST /auth/v1/oauth/token                     404
check "OAuth metadata closed"       "$app" GET  /.well-known/oauth-authorization-server/auth/v1 404
check "auth OAuth metadata closed"  "$app" GET  /auth/v1/.well-known/oauth-authorization-server 404
# web (M4) and api (M3) do not exist yet: nothing is proxied to their free loopback ports.
check "OIDC config not proxied"     "$app" GET  /.well-known/openid-configuration        503
check "REST API not yet (M3)"       "$app" GET  /api/v1/summary                          503
check "web not yet (M4)"            "$app" GET  /                                        503
check "web page not yet (M4)"       "$app" GET  /products                                503
check "MCP not yet (M3)"            "$mcp" POST /mcp                                     503
check "MCP PRM not yet (M3)"        "$mcp" GET  /.well-known/oauth-protected-resource/mcp 503
check "MCP host: PostgREST closed"  "$mcp" GET  /rest/v1/                                404
check "MCP host: PostgREST table"   "$mcp" GET  /rest/v1/anything?select=*               404
check "MCP host: PostgREST no slash" "$mcp" GET /rest/v1                                 404
check "MCP host: meta closed"       "$mcp" GET  /pg/tables                               404
check "MCP host: auth not proxied"  "$mcp" POST "/auth/v1/token?grant_type=password"     404

# Bypass attempts on the token endpoint.
check "password, repeated grant_type"  "$app" POST "/auth/v1/token?grant_type=refresh_token&grant_type=password" 404 "" "$json" '{}'
check "form type, other letter case"   "$app" POST "/auth/v1/token?grant_type=refresh_token" 404 "" "Application/X-WWW-Form-Urlencoded" "grant_type=password"
check "grant_type in other case"       "$app" POST "/auth/v1/token?grant_type=Password"      404 "" "$json" '{}'
# Two Content-Type headers: Go uses the first one (form), a naive matcher the second (JSON).
two_ct="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Host: $app" \
  -H "Content-Type: $form" -H "Content-Type: $json" --data-raw 'grant_type=password' \
  "http://127.0.0.1:${site_port}/auth/v1/token?grant_type=refresh_token" || true)"
if [ "$two_ct" = "404" ]; then
  echo "ok   - two Content-Type headers, form first (POST /auth/v1/token -> 404)"
else
  echo "FAIL - two Content-Type headers, form first -> $two_ct, want 404"
  failures=$((failures + 1))
fi

# No upstream on the free loopback ports of web/api: any local user could bind them.
if grep -nE '^[^#]*reverse_proxy[^#]*127\.0\.0\.1:18(1|2)00' "$snippet"; then
  echo "FAIL - reverse_proxy to 18100/18200 before web/api exist"
  failures=$((failures + 1))
else
  echo "ok   - no reverse_proxy to 18100/18200"
fi

# api-gw only over the unix socket: any free loopback TCP port could be bound by any local
# user (Caddy would then send auth traffic to that user's process).
tcp_upstreams="$(grep -nE '^[^#]*reverse_proxy' "$snippet" | grep -vE 'reverse_proxy @auth unix//srv/mpdash-gw/gw\.sock \{$' || true)"
if [ -z "$tcp_upstreams" ] && grep -qE '^[^#]*reverse_proxy @auth unix//srv/mpdash-gw/gw\.sock \{$' "$snippet"; then
  echo "ok   - api-gw upstream is the unix socket /srv/mpdash-gw/gw.sock, no TCP upstream"
else
  echo "FAIL - upstreams other than unix//srv/mpdash-gw/gw.sock: ${tcp_upstreams:-none, socket upstream missing}"
  failures=$((failures + 1))
fi

# F5: api-gw (and GoTrue behind it) sees exactly one client IP in X-Forwarded-For, the
# canonical proto/host, and none of the spoofable client headers.
fwd="$(curl -s -H "Host: $app" -H 'X-Forwarded-For: 198.51.100.66, 7.7.7.7' -H 'Sb-Forwarded-For: 198.51.100.66' \
  -H 'X-Forwarded-Proto: http' -H 'X-Forwarded-Host: evil.invalid' -H 'X-Real-IP: 198.51.100.66' -H 'Forwarded: for=198.51.100.66' \
  "http://127.0.0.1:${site_port}/auth/v1/mpdash-headers" || true)"
if [ "$fwd" = "127.0.0.1|https|mpdash.example.com|||" ]; then
  echo "ok   - forwarding headers to api-gw: XFF = client IP only, proto https, canonical host, spoofed headers dropped"
else
  echo "FAIL - forwarding headers to api-gw: '$fwd', want '127.0.0.1|https|mpdash.example.com|||'"
  failures=$((failures + 1))
fi

# F6: a token of a one-time link never reaches Caddy's logs (access or runtime), neither
# in the query string, nor in Referer / apikey, also when the gateway socket is unavailable.
tok="mpdash-logcheck-$RANDOM$RANDOM$RANDOM"
log_req() {  # log_req PORT
  curl -s -o /dev/null -w '%{http_code}' -H "Host: $app" -H "Referer: https://elsewhere.invalid/?token=$tok" \
    -H "apikey: $tok" "http://127.0.0.1:$1/auth/v1/verify?token=$tok&type=magiclink" || true
}
c_ok="$(log_req "$site_port")"
# Socket unavailable: a second Caddy with the same snippet and a gateway socket that does
# not exist (the first one keeps its upstream connection alive, so a removed file would
# not show the error path).
down_port=$((base + 5))
{
  printf '{\n\tadmin off\n\tauto_https off\n}\n\n'
  sed -e "s|^mpdash.example.com {|http://mpdash.example.com:${down_port} {|" \
      -e "s|^mpdash-mcp.example.com {|http://mpdash-mcp.example.com:${down_port} {|" \
      -e "s|unix//srv/mpdash-gw/gw.sock|unix/${tmp}/missing.sock|g" "$snippet"
} >"$tmp/Caddyfile.down"
XDG_DATA_HOME="$tmp/data-down" XDG_CONFIG_HOME="$tmp/config-down" \
  "$caddy" run --config "$tmp/Caddyfile.down" --adapter caddyfile >"$tmp/caddy-down.log" 2>&1 &
down_pid=$!
for _ in $(seq 1 50); do
  curl -s -o /dev/null -H "Host: $app" "http://127.0.0.1:${down_port}/" && break
  sleep 0.1
done
c_down="$(log_req "$down_port")"
sleep 0.5
kill "$down_pid" 2>/dev/null || true; wait "$down_pid" 2>/dev/null || true
n_tok="$(cat "$tmp/caddy.log" "$tmp/caddy-down.log" | grep -c -- "$tok" || true)"
n_access="$(cat "$tmp/caddy.log" "$tmp/caddy-down.log" | grep -c '"uri":"/auth/v1/verify"' || true)"
if [ "$c_ok" = "200" ] && [ "$c_down" = "502" ] && [ "$n_tok" = "0" ] && [ "${n_access:-0}" -ge 2 ]; then
  echo "ok   - token not in Caddy logs (200 and 502 with the socket gone); access log keeps the path without query"
else
  echo "FAIL - Caddy logs: codes $c_ok/$c_down (want 200/502), token lines $n_tok (want 0), access lines $n_access (want >= 2)"
  failures=$((failures + 1))
fi

headers="$(curl -s -D - -o /dev/null -H "Host: $app" "http://127.0.0.1:${site_port}/auth/v1/health")"
if grep -qi '^strict-transport-security: max-age=31536000; includeSubDomains' <<<"$headers" \
   && grep -qi '^x-content-type-options: nosniff' <<<"$headers" \
   && ! grep -qi '^server:' <<<"$headers"; then
  echo "ok   - security headers present, Server header removed"
else
  echo "FAIL - security headers: $headers"
  failures=$((failures + 1))
fi

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "test-caddy-routes: PASS"
else
  echo "test-caddy-routes: FAIL ($failures)"
  exit 1
fi
