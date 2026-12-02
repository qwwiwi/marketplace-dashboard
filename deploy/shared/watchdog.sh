#!/usr/bin/env bash
# Disk watchdog of the shared host (cron, every 5 min; /etc/cron.d/mpdash-watchdog from up.sh).
# Stops ingestion – the `worker` container recorded as ours – when /srv/mpdash holds more than
# MPDASH_WATCHDOG_MAX_ROOT_GB (20) GiB or the partition of /srv/mpdash or of the docker root has
# less than MPDASH_WATCHDOG_MIN_FREE_GB (25) GiB free. Writes the reason to the stop flag (up.sh
# refuses to start while it exists); never restarts anything by itself. Log: state/watchdog.log
# (kept under 1 MiB).
set -euo pipefail

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

wlog="$MPDASH_STATE_DIR/watchdog.log"
note() {
  echo "$(date -u +%FT%TZ) $*" >>"$wlog"
  if [ "$(wc -c <"$wlog")" -gt 1048576 ]; then tail -n 200 "$wlog" >"$wlog.tmp" && mv "$wlog.tmp" "$wlog"; fi
}
[ -d "$MPDASH_STATE_DIR" ] || exit 0
# The deploy lock of up.sh / rollback.sh / caddy-add.sh, non-blocking: during a deploy step this
# tick is skipped. up.sh runs this script itself under its lock (MPDASH_LOCK_HELD=1) after it
# started the worker, then reads the stop flag again.
if [ "${MPDASH_LOCK_HELD:-0}" != 1 ]; then
  exec 9>>"$MPDASH_LOCK_FILE"
  if ! flock -n 9; then note "deploy lock $MPDASH_LOCK_FILE held – tick skipped"; exit 0; fi
fi

# Host isolation lost (mpdash-fw.service failed at boot, rules flushed by iptables-restore / ufw):
# every running container recorded as ours is stopped – unisolated they could reach the other
# services. Only once mpdash-fw was installed (its record exists).
if [ -f "$MPDASH_FW_RECORD" ]; then
  fw="$("$MPDASH_SHARED_DIR/mpdash-fw.sh" status 2>&1 || true)"
  if [ "${fw%% *}" != active ]; then
    [ -e "$MPDASH_WATCHDOG_FLAG" ] || printf 'mpdash-fw is not active (%s) – containers stopped\n' "$fw" >"$MPDASH_WATCHDOG_FLAG"
    for id in $(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$MPDASH_PROJECT"); do
      if [ -f "$MPDASH_OWNED_FILE" ] && grep -qxF "container $id" "$MPDASH_OWNED_FILE"; then
        docker stop -t 30 "$id" >/dev/null && note "STOP $id: mpdash-fw $fw"
      else
        note "container $id not recorded as ours – not stopped (mpdash-fw $fw)"
      fi
    done
    note "isolation: mpdash-fw $fw"
    exit 0
  fi
fi

used_gb=$(( $(du -sxk "$MPDASH_ROOT" | awk '{print $1}') / 1048576 ))
reason=""
[ "$used_gb" -le "$MPDASH_WATCHDOG_MAX_ROOT_GB" ] || reason="$MPDASH_ROOT holds ${used_gb} GiB > ${MPDASH_WATCHDOG_MAX_ROOT_GB} GiB"
for p in "$MPDASH_ROOT" "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"; do
  [ -e "$p" ] || continue
  gb="$(free_gb "$p")"
  [ "$gb" -ge "$MPDASH_WATCHDOG_MIN_FREE_GB" ] || reason="${reason:+$reason; }free on $p: ${gb} GiB < ${MPDASH_WATCHDOG_MIN_FREE_GB} GiB"
done
[ -n "$reason" ] || exit 0

[ -e "$MPDASH_WATCHDOG_FLAG" ] || printf '%s\n' "$reason" >"$MPDASH_WATCHDOG_FLAG"
ids="$(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$MPDASH_PROJECT" --filter "label=com.docker.compose.service=worker")"
for id in $ids; do
  # Only a container recorded by up.sh is ours to stop.
  if [ -f "$MPDASH_OWNED_FILE" ] && grep -qxF "container $id" "$MPDASH_OWNED_FILE"; then
    docker stop -t 30 "$id" >/dev/null && note "STOP worker $id: $reason"
  else
    note "worker $id not recorded as ours – not stopped ($reason)"
  fi
done
note "limit: $reason"
