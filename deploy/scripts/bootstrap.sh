#!/usr/bin/env bash
# First start (and safe re-run) of mpdash's stack on the shared server.
# Run as user mpdash from the repo checkout (/home/mpdash/app):
#
#   deploy/scripts/bootstrap.sh
#
# Steps: preflight (host isolation, deploy/scripts/preflight.sh) -> checks -> secrets (600, never overwritten) -> compose pull/up of core services
# -> migrations -> role passwords -> healthcheck. Needs the one-time root setup from
# docs/deploy-rootless.md (rootless Docker, cgroup delegation, slice limits) done first.
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
scripts="$MPDASH_DEPLOY_DIR/scripts"

log "1/7 preflight and checks"
require_mpdash_user
"$scripts/preflight.sh"
require_rootless_docker
docker compose version >/dev/null 2>&1 || die "docker compose plugin missing"
[ "$MPDASH_DB_MODE" = "compose" ] || die "bootstrap runs only with MPDASH_DB_MODE=compose"

log "2/7 secrets in $MPDASH_SECRETS_DIR"
"$scripts/gen-secrets.sh"

log "3/7 compose config check"
compose config --quiet

log "4/7 pull and start: ${MPDASH_CORE_SERVICES[*]}"
# Pull and first start load the shared disk and CPU: under the neighbour latency guard
# (lib.sh nb_guard) – over MPDASH_NB_PSI_MAX only mpdash is stopped.
nb_guard compose pull "${MPDASH_CORE_SERVICES[@]}"
nb_guard compose up -d --wait --wait-timeout 300 "${MPDASH_CORE_SERVICES[@]}"

log "5/7 migrations and role passwords"
"$scripts/migrate.sh"
"$scripts/set-role-passwords.sh"

log "6/7 healthcheck"
"$scripts/healthcheck.sh"

# The first start of a clean volume is when the image sets the superuser password: no
# secret may be in any container log. Any match stops the deployment.
log "7/7 no secrets in the container logs"
"$scripts/check-logs.sh"
