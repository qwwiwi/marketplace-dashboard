#!/usr/bin/env bash
# An install without MPDASH_INSTANCE / MPDASH_PORT_BASE keeps every name, port and file: the
# artifacts of a first start on a fake host are compared byte for byte with golden/, which was
# written by the scripts as they were before instances existed (commit af36156). Three wanted changes since:
# fw-rules names the three bridges in full (br-mpd+ also caught a foreign br-mpd...), compose.txt has
# `deploy: replicas: 1` at the worker (0 in a demo), and MPDASH_MARKETPLACES is in compose.txt and stack.env:
#   compose.txt   compose.yml rendered with the generated stack.env (comments dropped)
#   mpdash.caddy, edge.secret   the files in /etc/caddy/sites
#   mpdash-fw.service, mpdash-fw.conf, fw-rules, mpdash-watchdog   unit, drop-in, firewall, cron
#   stack.env     the generated settings (fixed fake secrets)
#   files         every file of the install and in /etc; lib-vars: names and paths of lib.sh
#
# Usage: deploy/shared/tests/test-default-identical.sh [--update]
#   --update rewrites golden/ – only for a change of the default install that is wanted.
set -euo pipefail
# shellcheck source=deploy/shared/tests/fake-host.sh
source "$(dirname "${BASH_SOURCE[0]}")/fake-host.sh"

got="$tmp/got"
mkdir -p "$got"
norm() { sed -e "s|$srv|/srv|g" -e "s|$etc|/etc|g" -e "s|$tmp/lock|/run/lock|g"; }

# The names lib.sh itself chooses, nothing overridden but the directories of the fake host.
new_host
put_code mpdash
# shellcheck disable=SC2016
bash -c 'set -euo pipefail
  source "$1"
  for v in MPDASH_PROJECT MPDASH_ROOT MPDASH_DATA_DIR MPDASH_SECRETS_DIR MPDASH_STATE_DIR MPDASH_ENV_FILE MPDASH_IMAGES_DIR MPDASH_BACKUP_DIR \
    MPDASH_CADDY_SITE_NAME MPDASH_CADDY_TARGET MPDASH_CADDY_SECRET MPDASH_CADDY_IMPORT_LINE MPDASH_LOCK_FILE MPDASH_CRON_FILE MPDASH_WATCHDOG_FLAG \
    MPDASH_OWNED_FILE MPDASH_FW_CHAIN MPDASH_FW_UNIT MPDASH_FW_DROPIN; do echo "$v=${!v}"; done
  echo "MPDASH_PORTS=${MPDASH_PORTS[*]}"; echo "MPDASH_BRIDGES=${MPDASH_BRIDGES[*]}"
  echo "MPDASH_CORE_SERVICES=${MPDASH_CORE_SERVICES[*]}"; echo "MPDASH_OWNER_SECRETS=${MPDASH_OWNER_SECRETS[*]}"' _ "$srv/mpdash/src/deploy/shared/lib.sh" | norm >"$got/lib-vars"

# The paths are given here, so that the scripts of any version run on the fake host.
export MPDASH_ROOT="$srv/mpdash" MPDASH_FW_UNIT="$etc/systemd/system/mpdash-fw.service" MPDASH_CRON_FILE="$etc/cron.d/mpdash-watchdog"
export MPDASH_FW_DROPIN="$etc/systemd/system/docker.service.d/mpdash-fw.conf" MPDASH_LOCK_FILE="$tmp/lock/mpdash-deploy.lock"
must first_up mpdash
must run mpdash caddy-add.sh --add-import
must run mpdash smoke.sh --caddy

python3 -I "$here/render-compose.py" "$repo/deploy/shared/compose.yml" "$srv/mpdash/secrets/stack.env" >"$got/compose.txt"
norm <"$srv/mpdash/secrets/stack.env" >"$got/stack.env"
cp "$etc/caddy/sites/mpdash.caddy" "$got/mpdash.caddy"
cp "$etc/caddy/sites/mpdash-edge.secret" "$got/edge.secret"
norm <"$MPDASH_FW_UNIT" >"$got/mpdash-fw.service"
norm <"$MPDASH_FW_DROPIN" >"$got/mpdash-fw.conf"
norm <"$MPDASH_CRON_FILE" >"$got/mpdash-watchdog"
for fam in iptables ip6tables; do for t in filter mangle; do "$fam" -t "$t" -S; done; done >"$got/fw-rules"
(cd "$tmp" && find srv etc -type f ! -path 'srv/mpdash/src/*' | sed -E 's/\.[0-9]{8}T[0-9]{6}Z$/.<time>/' | LC_ALL=C sort) >"$got/files"

if [ "${1:-}" = --update ]; then
  mkdir -p "$here/golden"
  cp "$got"/* "$here/golden/"
  echo "golden/ rewritten"
fi
for f in lib-vars compose.txt stack.env mpdash.caddy edge.secret mpdash-fw.service mpdash-fw.conf mpdash-watchdog fw-rules files; do
  if cmp -s "$here/golden/$f" "$got/$f"; then ok "default install: $f is byte-identical to the one before instances"
  else bad "default install: $f differs"; diff "$here/golden/$f" "$got/$f" || true; fi
done
finish test-default-identical
