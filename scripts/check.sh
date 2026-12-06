#!/usr/bin/env bash
# Local checks before a push.
# Missing optional tools are reported as SKIP; any FAIL makes the exit code non-zero.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"
failures=0
# Wall time is kept per step and per check (a check ends with its pass/fail line; its time is what
# passed since the previous line) and listed at the end, slowest first: a slow run shows where.
step_name="" step_began=$SECONDS mark=$SECONDS timings=() slow_checks=()
end_step() {
  if [ -n "$step_name" ]; then timings+=("$((SECONDS - step_began))s  $step_name"); fi
  step_name=""
}
step() { end_step; step_name="$*"; step_began=$SECONDS; mark=$SECONDS; echo; echo "== $*"; }
took_s=0
took() {  # took LABEL – sets took_s to the seconds since the previous result line; 10 s or more is listed at the end
  took_s=$((SECONDS - mark))
  mark=$SECONDS
  if [ "$took_s" -ge 10 ]; then slow_checks+=("${took_s}s  $1"); fi
}
pass() { took "$*"; echo "PASS: $* (${took_s}s)"; }
fail() { took "$*"; echo "FAIL: $* (${took_s}s)"; failures=$((failures + 1)); }
skip() { echo "SKIP: $*"; }

shell_files=()
while IFS= read -r f; do
  shell_files+=("$f")
done < <(find deploy scripts .githooks -type f \( -name '*.sh' -o -path '.githooks/*' \) | sort)

step "bash -n"
syntax_ok=1
for f in "${shell_files[@]}"; do
  bash -n "$f" || { fail "bash -n $f"; syntax_ok=0; }
done
if [ "$syntax_ok" -eq 1 ]; then pass "syntax of ${#shell_files[@]} shell files"; fi

step "shellcheck"
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck -x -P SCRIPTDIR "${shell_files[@]}"; then pass "shellcheck"; else fail "shellcheck"; fi
else
  skip "shellcheck not installed"
fi

step "compose: no host ports, gateway on a unix socket, limits on every service"
compose=deploy/compose.yml
# Nothing of the stack listens on host TCP: any local process may connect to 127.0.0.1.
if grep -nE '^    (ports|network_mode):' "$compose"; then
  fail "a service publishes ports or uses another network mode"
else
  pass "no service publishes a port or leaves the compose network"
fi
# Two socket paths: Envoy's private dir /srv/mpdash-gw-private = /run/mpdash-gw in
# api-gw; Caddy's public dir /srv/mpdash-gw (root, hard link published by root).
envoy_yaml=deploy/supabase/volumes/api/envoy/envoy.yaml
gw_bad=""
if ! { grep -qE '^        source: /srv/mpdash-gw-private$' "$compose" && grep -qE '^        target: /run/mpdash-gw$' "$compose" \
       && grep -qE '^          create_host_path: false$' "$compose"; } || grep -qE '^        source: /srv/mpdash-gw$' "$compose"; then
  gw_bad="$gw_bad compose(bind /srv/mpdash-gw-private -> /run/mpdash-gw, create_host_path: false; never the public dir)"
fi
if ! { grep -qE '^          path: /run/mpdash-gw/gw\.sock$' "$envoy_yaml" && grep -qE '^          mode: 432$' "$envoy_yaml"; }; then
  gw_bad="$gw_bad envoy.yaml(listener /run/mpdash-gw/gw.sock, mode 432 = 0660)"
fi
if ! grep -qE '^[^#]*reverse_proxy @auth unix//srv/mpdash-gw/gw\.sock \{$' deploy/caddy/mpdash.caddy \
   || grep -nE '^[^#]*reverse_proxy[^#]*(127\.0\.0\.1|localhost|\[::1\]):' deploy/caddy/mpdash.caddy; then
  gw_bad="$gw_bad caddy(only reverse_proxy @auth unix//srv/mpdash-gw/gw.sock)"
fi
for f in deploy/scripts/lib.sh deploy/root/common.sh; do
  if ! { grep -qE '^MPDASH_GW_PRIVATE_DIR="\$\{MPDASH_GW_PRIVATE_DIR:-/srv/mpdash-gw-private\}"$' "$f" \
         && grep -qE '^MPDASH_GW_PUBLIC_DIR="\$\{MPDASH_GW_PUBLIC_DIR:-/srv/mpdash-gw\}"$' "$f"; }; then
    gw_bad="$gw_bad $f(MPDASH_GW_PRIVATE_DIR /srv/mpdash-gw-private, MPDASH_GW_PUBLIC_DIR /srv/mpdash-gw)"
  fi
done
if [ -z "$gw_bad" ]; then
  pass "gateway socket: Envoy in /srv/mpdash-gw-private, Caddy via /srv/mpdash-gw/gw.sock – compose, envoy, caddy, scripts agree"
else
  fail "gateway socket path:$gw_bad"
fi
# The only network is the internal default one (no route out of the containers).
if awk '/^networks:$/ {n = 1; next} /^[^ #]/ {n = 0} n && /^  [^ ]/ {nets++; d = ($0 == "  default:")}
        n && d && /^    internal: true$/ {ok = 1} END {exit !(ok && nets == 1)}' "$compose" \
   && ! awk '/^    networks:$/ {getline; if ($0 !~ /^      default:$/) bad = 1} END {exit !bad}' "$compose"; then
  pass "compose: one network, default, internal: true; services only on it"
else
  fail "compose: networks.default.internal: true missing, or another network is used"
fi
if grep -A30 '^  db:$' "$compose" | awk '/^  [a-z]/ && NR>1{exit} {print}' | grep -q '^    ports:'; then
  fail "db publishes a port"
else
  pass "db publishes no port"
fi
n_services="$(awk '/^services:/{s=1;next} /^[a-z]/{s=0} s && /^  [a-z][a-z0-9-]*:$/' "$compose" | wc -l | tr -d ' ')"
for key in mem_limit cpus pids_limit; do
  n="$(grep -c "^    ${key}:" "$compose")"
  if [ "$n" = "$n_services" ]; then pass "$key on all $n_services services"; else fail "$key on $n of $n_services services"; fi
done
n="$(grep -c '^      - "no-new-privileges:true"$' "$compose")"
if [ "$n" = "$n_services" ]; then pass "no-new-privileges on all $n_services services"; else fail "no-new-privileges on $n of $n_services services"; fi
# auth and rest must not hold the superuser password (separate service role passwords).
if grep -nE '^      (GOTRUE_DB_DATABASE_URL|PGRST_DB_URI):.*POSTGRES_PASSWORD' "$compose"; then
  fail "auth/rest connect with POSTGRES_PASSWORD"
else
  pass "auth/rest have their own DB passwords"
fi
if grep -q 'supabase/volumes/db/pg_hba.conf:/etc/postgresql/pg_hba.conf:ro' "$compose" \
  && awk '/^host +all +supabase_admin[, ]/ && $NF == "reject" {r = 1}
          /^host +all +all / && $4 !~ /^(127\.0\.0\.1\/32|::1\/128)$/ && !r {exit 1}
          END {exit !r}' \
       deploy/supabase/volumes/db/pg_hba.conf 2>/dev/null; then
  pass "pg_hba: supabase_admin rejected over the network before any network rule"
else
  fail "pg_hba: network login of supabase_admin not rejected (or file not mounted)"
fi
n_images="$(grep -cE '^    image: ' "$compose")"
n_pinned="$(grep -cE '^    image: [^ ]+@sha256:[0-9a-f]{64}$' "$compose")"
if [ "$n_images" -gt 0 ] && [ "$n_images" = "$n_pinned" ]; then
  pass "all $n_images images pinned by digest"
else
  fail "images pinned by digest: $n_pinned of $n_images"
fi
docker_runs="$(grep -nE '^[^#]*docker run ' deploy/scripts/*.sh || true)"
if [ -n "$docker_runs" ] && ! grep -v -- '--log-driver none' <<<"$docker_runs"; then
  pass "every docker run in deploy/scripts has --log-driver none"
else
  fail "docker run without --log-driver none (or none found)"
fi
if grep -qE '^MPDASH_NODE_IMAGE="node:[^"@]+@sha256:[0-9a-f]{64}"$' deploy/scripts/gen-secrets.sh \
  && ! grep -nE 'docker run .*[[:space:]]node:' deploy/scripts/*.sh; then
  pass "fallback node image pinned by digest"
else
  fail "node image in deploy/scripts/gen-secrets.sh not pinned by digest"
fi
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  if docker compose -f "$compose" --env-file deploy/.env.example config --quiet; then
    pass "docker compose config"
  else
    fail "docker compose config"
  fi
else
  skip "docker compose not available – compose config"
fi

step "vendored Supabase files match deploy/supabase/UPSTREAM.md"
upstream_ok=1
n_vendored=0
while IFS='|' read -r _ file _ _ here _; do
  file="$(tr -d ' `' <<<"$file")"
  here="$(tr -d ' `' <<<"$here")"
  [[ "$file" == volumes/* ]] || continue
  n_vendored=$((n_vendored + 1))
  got="$(shasum -a 256 "deploy/supabase/$file" 2>/dev/null | cut -d' ' -f1 || true)"
  if [ "$got" != "$here" ]; then fail "deploy/supabase/$file: sha256 $got, UPSTREAM.md says $here"; upstream_ok=0; fi
done <deploy/supabase/UPSTREAM.md
if [ "$upstream_ok" -eq 1 ] && [ "$n_vendored" -gt 0 ]; then pass "$n_vendored vendored files match their recorded sha256"; fi
[ "$n_vendored" -gt 0 ] || fail "no vendored files listed in UPSTREAM.md"

step "caddy"
# deploy/caddy/mpdash.caddy uses {client_ip} (Caddy >= 2.7) and is adapted and routed on Caddy 2.11.9
# (official release, pinned sha256, cached by deploy/shared/tests/caddy-pinned.sh), never on the caddy
# that happens to be installed: the packaged 2.6.2 fails these checks for reasons that are not route defects.
if caddy211="$(deploy/shared/tests/caddy-pinned.sh 2.11.9)"; then
  if "$caddy211" adapt --config deploy/caddy/mpdash.caddy --adapter caddyfile >/dev/null 2>&1; then
    pass "caddy 2.11.9 adapt"
  else
    fail "caddy 2.11.9 adapt"
  fi
  if "$caddy211" fmt deploy/caddy/mpdash.caddy | diff -q deploy/caddy/mpdash.caddy - >/dev/null; then
    pass "caddy 2.11.9 fmt"
  else
    fail "caddy fmt (run: caddy fmt --overwrite deploy/caddy/mpdash.caddy)"
  fi
  if MPDASH_CADDY_BIN="$caddy211" deploy/tests/test-caddy-routes.sh; then pass "caddy routes (caddy 2.11.9)"; else fail "caddy routes (caddy 2.11.9)"; fi
else
  fail "pinned Caddy 2.11.9 not available (deploy/shared/tests/caddy-pinned.sh 2.11.9) – deploy/caddy/mpdash.caddy untested on the version it is written for"
  caddy211=""
fi
if deploy/tests/test-caddy-version-guard.sh; then pass "test-caddy-version-guard (the route tests refuse another Caddy version and never take the caddy in PATH)"; else fail "test-caddy-version-guard"; fi
if deploy/tests/test-caddy-pinned.sh; then pass "test-caddy-pinned (cached Caddy binary is checked against its pinned sha256; a swapped executable is refetched)"; else fail "test-caddy-pinned"; fi
if deploy/tests/test-free-ports.sh; then pass "test-free-ports (test ports: bind-probed, below the ephemeral range, one picker for all tests)"; else fail "test-free-ports"; fi

step "shared-host variant deploy/shared: compose rules, scripts on a fake host, Caddy routes"
if deploy/shared/tests/test-compose-static.sh; then pass "test-compose-static"; else fail "test-compose-static"; fi
if deploy/shared/tests/test-shared-scripts.sh; then pass "test-shared-scripts"; else fail "test-shared-scripts"; fi
if deploy/shared/tests/test-default-identical.sh; then pass "test-default-identical (an install without MPDASH_INSTANCE keeps every name, port and file)"; else fail "test-default-identical"; fi
if deploy/shared/tests/test-instances.sh; then pass "test-instances (second install on one host, demo)"; else fail "test-instances"; fi
if deploy/shared/tests/test-marketplaces.sh; then pass "test-marketplaces (MPDASH_MARKETPLACES: keys, checks, one list for all services)"; else fail "test-marketplaces"; fi
if deploy/shared/tests/test-ozon-ingest.sh; then pass "test-ozon-ingest (MPDASH_OZON_SOURCE=ingest: no keys, no way out, read-only outbox)"; else fail "test-ozon-ingest"; fi
if deploy/shared/tests/test-demo-to-ingest.sh; then pass "test-demo-to-ingest (a live demo goes over to collected data and back)"; else fail "test-demo-to-ingest"; fi
if deploy/shared/tests/test-switch-safety.sh; then pass "test-switch-safety (the switch demo <-> real data while something goes wrong)"; else fail "test-switch-safety"; fi
if deploy/shared/tests/test-install-safety.sh; then pass "test-install-safety (foreign projects on the host, killed installs, boot without the code)"; else fail "test-install-safety"; fi
# Ubuntu 24.04 packages Caddy 2.6.2: mpdash.caddy is adapted and routed on exactly that version
# (official release, pinned sha256, cached by deploy/shared/tests/caddy-pinned.sh).
if caddy262="$(deploy/shared/tests/caddy-pinned.sh)"; then
  mpdash_site_tmp="$(mktemp -d)"
  cp deploy/shared/caddy/mpdash.caddy "$mpdash_site_tmp/mpdash.caddy"
  printf 'header_up X-Mpdash-Edge check\n' >"$mpdash_site_tmp/mpdash-edge.secret"
  if "$caddy262" adapt --config "$mpdash_site_tmp/mpdash.caddy" --adapter caddyfile >/dev/null 2>&1 \
     && "$caddy262" fmt "$mpdash_site_tmp/mpdash.caddy" | diff -q "$mpdash_site_tmp/mpdash.caddy" - >/dev/null; then
    pass "mpdash.caddy: caddy 2.6.2 adapt and fmt"
  else
    fail "mpdash.caddy: caddy 2.6.2 adapt / fmt"
  fi
  # Two instances under one Caddyfile, as caddy-add.sh renders them: no snippet or site twice.
  mkdir -p "$mpdash_site_tmp/srv/mpdash-shop2/secrets" "$mpdash_site_tmp/sites"
  printf 'MPDASH_WEB_DOMAIN=shop2.example.com\nMPDASH_MCP_DOMAIN=shop2-mcp.example.com\n' >"$mpdash_site_tmp/srv/mpdash-shop2/secrets/stack.env"
  mv "$mpdash_site_tmp/mpdash.caddy" "$mpdash_site_tmp/mpdash-edge.secret" "$mpdash_site_tmp/sites/"
  printf 'header_up X-Mpdash-Edge check2\n' >"$mpdash_site_tmp/sites/mpdash-shop2-edge.secret"
  printf 'import sites/*.caddy\n' >"$mpdash_site_tmp/Caddyfile"
  # shellcheck disable=SC2016  # expanded by the inner bash
  if MPDASH_SRV_DIR="$mpdash_site_tmp/srv" MPDASH_SYSTEMD_DIR="$mpdash_site_tmp" MPDASH_INSTANCE=shop2 MPDASH_PORT_BASE=18310 \
       bash -c 'source deploy/shared/lib.sh && render_caddy_site "$1"' _ "$mpdash_site_tmp/sites/mpdash-shop2.caddy" \
     && "$caddy262" adapt --config "$mpdash_site_tmp/Caddyfile" --adapter caddyfile >"$mpdash_site_tmp/two.json" 2>/dev/null \
     && grep -q '127.0.0.1:18313' "$mpdash_site_tmp/two.json" && grep -q '127.0.0.1:18303' "$mpdash_site_tmp/two.json"; then
    pass "two instances in one Caddyfile: caddy 2.6.2 adapt"
  else
    fail "two instances in one Caddyfile: caddy 2.6.2 adapt"
  fi
  rm -rf "$mpdash_site_tmp"
  if MPDASH_CADDY_BIN="$caddy262" deploy/shared/tests/test-mpdash-caddy-routes.sh; then pass "test-mpdash-caddy-routes (caddy 2.6.2)"; else fail "test-mpdash-caddy-routes (caddy 2.6.2)"; fi
else
  fail "pinned Caddy 2.6.2 not available (deploy/shared/tests/caddy-pinned.sh) – mpdash.caddy untested on the packaged version"
fi
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  if MPDASH_APP_TAG=check docker compose -f deploy/shared/compose.yml --env-file deploy/shared/env.example config --quiet \
     && MPDASH_APP_TAG=check MPDASH_OUTBOX_GID=1 MPDASH_OUTBOX_HOST_DIR=/tmp docker compose -f deploy/shared/compose.yml -f deploy/shared/compose.ingest.yml --env-file deploy/shared/env.example config --quiet; then
    pass "docker compose config (deploy/shared)"
  else
    fail "docker compose config (deploy/shared)"
  fi
else
  skip "docker compose not available – deploy/shared compose config"
fi

step "envoy entrypoint: no secrets in argv, access log without query"
if deploy/tests/test-envoy-entrypoint.sh; then pass "test-envoy-entrypoint"; else fail "test-envoy-entrypoint"; fi

step "preflight: host isolation checks"
if deploy/tests/test-preflight.sh; then pass "test-preflight"; else fail "test-preflight"; fi

step "docker guard and restore drill container (fake docker CLI)"
if deploy/tests/test-docker-scripts.sh; then pass "test-docker-scripts"; else fail "test-docker-scripts"; fi

step "root scripts: gateway socket publication, phase scripts (fake root)"
# phase3-caddy.sh is checked against a live Caddy 2.11 (admin endpoint answers), so the test gets the pinned one.
if [ -n "$caddy211" ]; then
  if MPDASH_CADDY_BIN="$caddy211" deploy/tests/test-root-scripts.sh; then pass "test-root-scripts (caddy 2.11.9)"; else fail "test-root-scripts"; fi
else
  fail "test-root-scripts: pinned Caddy 2.11.9 not available"
fi

step "deploy plan: root procedure invariants"
if deploy/tests/test-deploy-doc.sh; then pass "test-deploy-doc"; else fail "test-deploy-doc"; fi

step "database integration test"
if deploy/tests/test-db-local.sh; then pass "test-db-local"; else fail "test-db-local"; fi

step "worker: typecheck and integration tests (recorded WB responses, temporary Postgres 17)"
if command -v node >/dev/null 2>&1; then
  worker_ok=1
  if [ ! -d apps/worker/node_modules ]; then
    echo "npm ci in apps/worker"
    npm ci --prefix apps/worker --no-audit --no-fund >/dev/null || { fail "npm ci apps/worker"; worker_ok=0; }
  fi
  # The worker type-checks packages/queries, whose zod comes from the root workspaces: on a fresh
  # checkout the later root `npm ci` is too late ("Cannot find module 'zod'").
  if [ ! -d node_modules ]; then
    echo "npm ci (root workspaces: packages/queries needs zod for the worker typecheck)"
    npm ci --no-audit --no-fund >/dev/null || { fail "npm ci (root workspaces)"; worker_ok=0; }
  fi
  if [ "$worker_ok" -eq 1 ]; then
    if (cd apps/worker && ./node_modules/.bin/tsc --noEmit -p .); then pass "worker typecheck (strict)"; else fail "worker typecheck"; fi
    if (cd apps/worker && ./node_modules/.bin/vitest run); then pass "worker tests"; else fail "worker tests"; fi
  fi
else
  skip "node not installed – worker checks"
fi

step "local live run script (temporary cluster, WB replaced by a 401 stub, no network)"
if command -v node >/dev/null 2>&1; then
  if scripts/tests/test-local-live-run.sh; then pass "test-local-live-run"; else fail "test-local-live-run"; fi
else
  skip "node not installed – local live run"
fi

step "upstream port script (temporary repositories, no network)"
if command -v node >/dev/null 2>&1; then
  if scripts/tests/test-upstream-port.sh; then pass "test-upstream-port"; else fail "test-upstream-port"; fi
else
  skip "node not installed – upstream port script"
fi

step "queries + REST API: typecheck, openapi.yaml = generation, integration tests (temporary Postgres 17)"
if command -v node >/dev/null 2>&1; then
  api_ok=1
  if [ ! -d node_modules ]; then
    echo "npm ci (workspaces packages/queries, apps/api, apps/mcp)"
    npm ci --no-audit --no-fund >/dev/null || { fail "npm ci (root workspaces)"; api_ok=0; }
  fi
  if [ "$api_ok" -eq 1 ]; then
    if ./node_modules/.bin/tsc --noEmit -p packages/queries/tsconfig.json; then pass "queries typecheck (strict)"; else fail "queries typecheck"; fi
    if ./node_modules/.bin/tsc --noEmit -p apps/api/tsconfig.json; then pass "api typecheck (strict)"; else fail "api typecheck"; fi
    if node apps/api/src/gen-openapi.ts --check; then
      pass "docs/rest-api/openapi.yaml matches the generation"
    else
      fail "docs/rest-api/openapi.yaml differs (run: npm run openapi --workspace @mpdash/api)"
    fi
    if (cd apps/api && ../../node_modules/.bin/vitest run); then pass "api tests"; else fail "api tests"; fi
  fi
else
  skip "node not installed – queries and api checks"
fi

step "MCP server: typecheck, integration tests (OAuth checks, tools, SDK client, eval answers; temporary Postgres 17)"
if command -v node >/dev/null 2>&1; then
  if [ -d node_modules ]; then
    if ./node_modules/.bin/tsc --noEmit -p apps/mcp/tsconfig.json; then pass "mcp typecheck (strict)"; else fail "mcp typecheck"; fi
    if (cd apps/mcp && ../../node_modules/.bin/vitest run); then pass "mcp tests"; else fail "mcp tests"; fi
  else
    fail "node_modules missing (npm ci failed above)"
  fi
else
  skip "node not installed – mcp checks"
fi

step "Telegram bot: typecheck, tests with a fake Bot API (no network)"
if command -v node >/dev/null 2>&1 && [ -d node_modules ]; then
  # A node_modules from before apps/bot has no workspace link: npm ci once more.
  if [ ! -e node_modules/@mpdash/bot ]; then
    npm ci --no-audit --no-fund >/dev/null || fail "npm ci (root workspaces)"
  fi
  if ./node_modules/.bin/tsc --noEmit -p apps/bot/tsconfig.json; then pass "bot typecheck (strict)"; else fail "bot typecheck"; fi
  if (cd apps/bot && ../../node_modules/.bin/vitest run); then pass "bot tests"; else fail "bot tests"; fi
else
  fail "node or node_modules missing – bot checks"
fi

step "CLI mpdash: typecheck, unit tests (stand-in cabinet), apps/web/src/lib/cli-source.ts = build of src/mpdash.ts"
if command -v node >/dev/null 2>&1 && [ -d node_modules ]; then
  if ./node_modules/.bin/tsc --noEmit -p apps/cli/tsconfig.json; then pass "cli typecheck (strict)"; else fail "cli typecheck"; fi
  if node apps/cli/build.ts --check; then pass "apps/web/src/lib/cli-source.ts matches the build"; else fail "cli-source.ts differs (run: node apps/cli/build.ts)"; fi
  if (cd apps/cli && ../../node_modules/.bin/vitest run); then pass "cli tests"; else fail "cli tests"; fi
else
  fail "node or node_modules missing – cli checks"
fi

step "web: typecheck, integration tests (auth gate, consent, summary = REST), build, bundle without secrets, e2e"
if command -v node >/dev/null 2>&1 && [ -d node_modules ]; then
  if ./node_modules/.bin/tsc --noEmit -p apps/web/tsconfig.json; then pass "web typecheck (strict)"; else fail "web typecheck"; fi
  if (cd apps/web && ../../node_modules/.bin/vitest run); then pass "web tests"; else fail "web tests"; fi
  if NEXT_TELEMETRY_DISABLED=1 npm run build --workspace @mpdash/web >/dev/null 2>&1; then
    pass "web build (next build, standalone)"
    static=apps/web/.next/static
    # The browser bundle has no server config, keys, DB names, auth client or source maps.
    leaks="$(grep -rlE 'MPDASH_|service_role|PRIVATE KEY|mpdash_app|mpdash_read|GoTrueClient|api-gw|sb-mpdash-auth-token' "$static" || true)"
    maps="$(find "$static" -name '*.map' | head -5)"
    if [ -z "$leaks" ] && [ -z "$maps" ]; then
      pass "browser bundle: no secrets, server config, auth client or source maps"
    else
      fail "browser bundle leaks: ${leaks} ${maps}"
    fi
    if (cd apps/web && node -e "import('@playwright/test').then((p) => process.exit(require('node:fs').existsSync(p.chromium.executablePath()) ? 0 : 1)).catch(() => process.exit(1))"); then
      if node apps/web/e2e/run.ts; then pass "web e2e (login -> summary -> product, consent allowed / not allowed)"; else fail "web e2e"; fi
    else
      skip "Playwright Chromium not installed – web e2e (npx playwright install chromium)"
    fi
  else
    fail "web build"
  fi
else
  skip "node or node_modules missing – web checks"
fi

step "secrets"
if command -v gitleaks >/dev/null 2>&1; then
  if gitleaks detect --no-banner --redact --source .; then pass "gitleaks"; else fail "gitleaks"; fi
else
  skip "gitleaks not installed"
fi
tracked_env="$(git ls-files | grep -E '(^|/)\.env$|\.key$|\.pem$|(^|/)secrets/' || true)"
if [ -z "$tracked_env" ]; then pass "no .env/.key/.pem/secrets/ tracked"; else fail "tracked secret-like files: $tracked_env"; fi

end_step
echo
echo "== time per step, slowest first (total ${SECONDS}s)"
printf '%s\n' "${timings[@]}" | sort -rn | head -12 || true
if [ "${#slow_checks[@]}" -gt 0 ]; then
  echo "== checks of 10 s or more, slowest first"
  printf '%s\n' "${slow_checks[@]}" | sort -rn | head -20 || true
fi
echo
if [ "$failures" -eq 0 ]; then
  echo "check.sh: PASS"
else
  echo "check.sh: FAIL ($failures)"
  exit 1
fi
