#!/usr/bin/env bash
# Rollback of the user part of mpdash's M1 deployment. Run as mpdash
# BEFORE deploy/root/rollback.sh:
#   1. the backup timer AND a running backup service are stopped (a running pg_dump would
#      keep the stack busy and write to the backup dir);
#   2. DOCKER_CONTEXT is unset and only this user's rootless socket is used (lib.sh guard);
#   3. compose down with the explicit project name `mpdash` and `--profile admin` (meta and
#      studio too), never `-v`: the volumes with the database stay;
#   4. the user units this deployment copied are removed only if they still equal the repo
#      copies; the rootless Docker service is stopped and disabled.
#
# Usage: deploy/scripts/rollback-user.sh
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_mpdash_user
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

log "1/4 backup timer and service"
systemctl --user disable --now mpdash-backup.timer 2>/dev/null || true
systemctl --user stop mpdash-backup.service 2>/dev/null || true
if systemctl --user is-active --quiet mpdash-backup.service; then die "mpdash-backup.service still active – not stopping the stack under it"; fi

log "2/4 own rootless daemon only"
unset DOCKER_CONTEXT
require_rootless_docker

log "3/4 compose down, project mpdash, volumes kept"
compose --project-name mpdash --profile admin down

log "4/4 user units"
for u in mpdash-backup.service mpdash-backup.timer; do
  if [ -f "$units/$u" ]; then
    if [ "$(sha256_file "$units/$u")" = "$(sha256_file "$MPDASH_DEPLOY_DIR/systemd/user/$u")" ]; then
      rm -f "$units/$u"
    else
      log "kept $units/$u: differs from the repo copy (not ours any more)"
    fi
  fi
done
systemctl --user daemon-reload
systemctl --user disable --now docker
log "user part rolled back; volumes kept; now deploy/root/rollback.sh as root"
