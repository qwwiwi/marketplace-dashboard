#!/usr/bin/env bash
# Docker Compose V2 for root on the shared host WITHOUT apt: reuse `docker compose` if it is
# already there; otherwise copy the pinned release binary to /root/.docker/cli-plugins
# (root's own CLI plugin dir – nothing for other users, the daemon is not touched).
# The sha256 is the one GitHub publishes next to the release binary (read 2026-11-28).
#
# Usage: sudo -i deploy/shared/compose-plugin.sh [--file /path/docker-compose-linux-x86_64]
#   --file: a binary copied to the host by hand (no download on the host).
set -euo pipefail

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

COMPOSE_VERSION="v2.40.3"
COMPOSE_SHA256="dba9d98e1ba5bfe11d88c99b9bd32fc4a0624a30fafe68eea34d61a3e42fd372"
COMPOSE_URL="https://github.com/docker/compose/releases/download/$COMPOSE_VERSION/docker-compose-linux-x86_64"
plugin_dir="${MPDASH_CLI_PLUGIN_DIR:-/root/.docker/cli-plugins}"

src=""
case "${1:-}" in
  "") ;;
  --file) src="${2:-}"; [ -f "$src" ] || die "no file $src" ;;
  *) echo "usage: $0 [--file BINARY]" >&2; exit 2 ;;
esac

if v="$(docker compose version --short 2>/dev/null)" && [ -n "$v" ]; then
  log "docker compose $v already present – reused, nothing installed"
  exit 0
fi
[ "$(id -u)" = "0" ] || die "run as root"
[ "$(uname -m)" = "x86_64" ] || die "pinned binary is for x86_64, host is $(uname -m)"
[ "${HOME:-}" = "/root" ] || die "HOME is '${HOME:-}', not /root: run with sudo -i so docker finds /root/.docker/cli-plugins"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if [ -z "$src" ]; then
  log "download $COMPOSE_URL"
  curl -fsSL --max-time 120 -o "$tmp/docker-compose" "$COMPOSE_URL"
else
  cp "$src" "$tmp/docker-compose"
fi
got="$(sha256sum "$tmp/docker-compose" | awk '{print $1}')"
[ "$got" = "$COMPOSE_SHA256" ] || die "sha256 mismatch: got $got, want $COMPOSE_SHA256 – not installed"

mkdir -p "$plugin_dir"
chmod 700 "$(dirname "$plugin_dir")"
install -m 0755 "$tmp/docker-compose" "$plugin_dir/docker-compose"
v="$(docker compose version --short 2>/dev/null)" || die "installed $plugin_dir/docker-compose but 'docker compose' does not see it"
log "docker compose $v installed to $plugin_dir (sha256 ok)"
