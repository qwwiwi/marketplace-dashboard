#!/usr/bin/env bash
# Create the stack env file and DB role passwords on the server. Never overwrites:
# existing files are kept, so re-running is safe. Prints no secret values.
#
#   $MPDASH_SECRETS_DIR (700)/supabase.env          – deploy/.env.example with GENERATED -> random
#   $MPDASH_SECRETS_DIR (700)/db-<role>.password     – mpdash_sync, mpdash_app, mpdash_read
#
# Needs openssl, and node >= 16 on the host or the rootless docker daemon. The generator
# writes straight into a new 600 file in the secrets dir and prints nothing; in the
# container fallback the Docker log is also off (--log-driver none). The fallback image is
# pinned by digest (multi-arch index of node:26-alpine on Docker Hub, read 2026-11-27);
# the tag is informational, Docker pulls by the digest. Bump both together.
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_not_root
command -v openssl >/dev/null 2>&1 || die "openssl is required"

MPDASH_NODE_IMAGE="node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5"

umask 077
mkdir -p "$MPDASH_SECRETS_DIR"
chmod 700 "$MPDASH_SECRETS_DIR"

# run_generator FILE – FILE must not exist; it is created with mode 600.
run_generator() {
  local out="$1" script="$MPDASH_DEPLOY_DIR/scripts/gen-stack-secrets.cjs" major
  if command -v node >/dev/null 2>&1; then
    major="$(node -v | sed 's/^v//' | cut -d. -f1)"
    if [ "$major" -ge 16 ]; then
      node - "$out" <"$script"
      return
    fi
  fi
  require_rootless_docker
  # Container root is this user (rootless), so the 700 secrets dir is writable for it.
  docker run --rm -i --network none --log-driver none --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true \
    -v "$MPDASH_SECRETS_DIR:/out" "$MPDASH_NODE_IMAGE" node - "/out/$(basename "$out")" <"$script"
}

# --- Role passwords -------------------------------------------------------------------
for role in "${MPDASH_LOGIN_ROLES[@]}"; do
  pwfile="$MPDASH_SECRETS_DIR/db-$role.password"
  if [ -s "$pwfile" ]; then
    log "keep existing $pwfile"
  else
    openssl rand -hex 32 >"$pwfile"
    chmod 600 "$pwfile"
    log "created $pwfile"
  fi
done

# --- Stack env file -------------------------------------------------------------------
template="$MPDASH_DEPLOY_DIR/.env.example"
[ -f "$template" ] || die "template missing: $template"

if [ -s "$MPDASH_ENV_FILE" ]; then
  # An env file from an older template would leave new secrets empty in compose.
  missing=""
  while IFS= read -r line; do
    if [[ "$line" =~ ^([A-Z0-9_]+)=GENERATED$ ]] && ! grep -q "^${BASH_REMATCH[1]}=." "$MPDASH_ENV_FILE"; then
      missing="$missing ${BASH_REMATCH[1]}"
    fi
  done <"$template"
  [ -z "$missing" ] || die "existing $MPDASH_ENV_FILE lacks:$missing – add them (openssl rand -hex 32) before the first start, never print them"
  log "keep existing $MPDASH_ENV_FILE"
  exit 0
fi

generated="$MPDASH_SECRETS_DIR/.generated.$$.$RANDOM"
tmp="$(mktemp "$MPDASH_SECRETS_DIR/.supabase.env.XXXXXX")"
trap 'rm -f "$tmp" "$generated"' EXIT
[ ! -e "$generated" ] || die "unexpected file $generated"
run_generator "$generated" || die "secret generation failed"
[ -s "$generated" ] || die "secret generator wrote nothing"

while IFS= read -r line || [ -n "$line" ]; do
  if [[ "$line" =~ ^([A-Z0-9_]+)=GENERATED$ ]]; then
    key="${BASH_REMATCH[1]}"
    value="$(grep -m1 "^${key}=" "$generated" | cut -d= -f2- || true)"
    [ -n "$value" ] || die "generator returned no value for $key"
    printf '%s=%s\n' "$key" "$value" >>"$tmp"
  else
    printf '%s\n' "$line" >>"$tmp"
  fi
done <"$template"

chmod 600 "$tmp"
mv "$tmp" "$MPDASH_ENV_FILE"
rm -f "$generated"
trap - EXIT
log "created $MPDASH_ENV_FILE (values not printed)"
