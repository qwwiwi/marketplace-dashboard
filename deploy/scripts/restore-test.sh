#!/usr/bin/env bash
# Restore drill: restore mpdash's schemas from a dump into a throwaway, SEPARATE Postgres
# cluster and check that every table came back with the row count recorded IN THE DUMP.
# Expected counts are streamed from the dump itself (COPY blocks of its data section), so
# the drill does not depend on the live database, which the worker keeps changing.
#
# The archive's SQL never runs in the live cluster:
#   compose mode (server) – a one-shot container of the db image: --network none, no
#     volumes, no capabilities, read-only rootfs, every write in a tmpfs capped by
#     MPDASH_RESTORE_MAX_MB, own memory/CPU/pids limits, a unique name, removed at exit;
#   direct mode (local tests, the machine with the age key) – a temporary cluster from
#     local binaries: no TCP listener, unix socket in a 700 dir, peer authentication only.
# Work files live in a private dir under $MPDASH_BACKUP_DIR (never the shared /tmp; only the
# empty 700 socket dir of direct mode is there) and are removed at exit; free space is
# checked first (MPDASH_MIN_FREE_MB reserve, lib.sh).
# Prints PASS/FAIL. The live database is at most read, for a fresh dump.
#
# Usage: deploy/scripts/restore-test.sh [dump-file]
#   dump-file – a custom-format dump: a regular file of this user, not a symlink, not
#   writable by group/others. Default: a fresh pg_dump of the live DB.
#   *.age – an encrypted copy, checked where the private key lives (never on the server):
#   MPDASH_AGE_IDENTITY=<key file of this user, mode 600 or stricter>. It is decrypted only
#   into the private work dir (700, file 600) and removed at exit (docs/deploy-rootless.md).
#   Direct mode runs the archive SQL on this machine (home dir, age key), so it takes a
#   file only with MPDASH_DRILL_TRUSTED_SHA256 = its confirmed sha256 (logged by backup.sh
#   where the backup was made); a fresh dump of the live DB needs no hash.
# User and Docker daemon are checked before any file operation.
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

case "$MPDASH_DB_MODE" in
  compose) require_mpdash_user; require_rootless_docker ;;
  direct) require_not_root ;;
  *) die "unknown MPDASH_DB_MODE=$MPDASH_DB_MODE" ;;
esac

umask 077
if [ -e "$MPDASH_BACKUP_DIR" ] || [ -L "$MPDASH_BACKUP_DIR" ]; then
  if ! { [ -d "$MPDASH_BACKUP_DIR" ] && [ ! -L "$MPDASH_BACKUP_DIR" ] && [ -O "$MPDASH_BACKUP_DIR" ]; }; then die "MPDASH_BACKUP_DIR must be a directory of $(id -un), not a symlink: $MPDASH_BACKUP_DIR"; fi
else
  mkdir -p "$MPDASH_BACKUP_DIR"
fi
chmod 700 "$MPDASH_BACKUP_DIR"
work="$(mktemp -d "$MPDASH_BACKUP_DIR/.restore.XXXXXX")"
container="mpdash-restore-$(date -u +%Y%m%dT%H%M%S)-$$-$RANDOM"
container_started=0
sockdir=""
cleanup() {
  local rc=$?
  if [ "$container_started" -eq 1 ]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  if [ -f "$work/scratch/pg/postmaster.pid" ]; then
    pg_ctl -D "$work/scratch/pg" -m immediate stop >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
  if [ -n "$sockdir" ]; then rm -rf "$sockdir"; fi
  exit "$rc"
}
trap cleanup EXIT

mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

if [ $# -ge 1 ]; then
  dump="$1"
  [ -e "$dump" ] || die "dump file not found: $dump"
  if ! { [ ! -L "$dump" ] && [ -f "$dump" ]; }; then die "dump must be a regular file, not a symlink: $dump"; fi
  [ -O "$dump" ] || die "dump is not owned by $(id -un): $dump"
  (( (8#$(mode_of "$dump") & 8#022) == 0 )) || die "dump is writable by group or others: $dump"
  if [ "$MPDASH_DB_MODE" = "direct" ]; then
    want_sha="${MPDASH_DRILL_TRUSTED_SHA256:-}"
    [[ "$want_sha" =~ ^[0-9a-f]{64}$ ]] \
      || die "direct mode: set MPDASH_DRILL_TRUSTED_SHA256 to the confirmed sha256 of $dump (backup.sh logs it on the server)"
    [ "$(sha256_file "$dump")" = "$want_sha" ] \
      || die "sha256 of $dump differs from MPDASH_DRILL_TRUSTED_SHA256 – not the confirmed archive"
  fi
  case "$dump" in
    *.age)
      id_file="${MPDASH_AGE_IDENTITY:-}"
      [ -n "$id_file" ] || die "encrypted dump: set MPDASH_AGE_IDENTITY to the age key where the private key lives (never on the server)"
      if ! { [ ! -L "$id_file" ] && [ -f "$id_file" ] && [ -O "$id_file" ]; }; then die "MPDASH_AGE_IDENTITY must be a regular file of $(id -un): $id_file"; fi
      (( (8#$(mode_of "$id_file") & 8#077) == 0 )) || die "age key is readable or writable by group or others: $id_file"
      command -v age >/dev/null 2>&1 || die "age not found in PATH"
      require_free_space "$MPDASH_BACKUP_DIR" "$(file_kb "$dump")" "restore drill (decrypt)"
      age -d -i "$id_file" -o "$work/in.dump" "$dump" || die "age could not decrypt $dump"
      dump="$work/in.dump"
      ;;
  esac
else
  # A fresh dump is about as large as the newest backup.
  newest="$(find "$MPDASH_BACKUP_DIR" -maxdepth 1 -type f \( -name 'mpdash-*.dump' -o -name 'mpdash-*.dump.age' \) | sort | tail -1)"
  require_free_space "$MPDASH_BACKUP_DIR" "$(file_kb "$newest")" "restore drill"
  dump="$work/live.dump"
  # shellcheck disable=SC2119
  pg_dump_db >"$dump"
fi
# The scratch cluster holds a copy of the dump plus the restored tables and indexes:
# about 4x the dump. Hard ceiling MPDASH_RESTORE_MAX_MB (default 512): in compose mode
# everything the drill writes lives in a tmpfs of exactly that size inside the container
# (rootfs read-only, no volumes, no log), so Docker storage on the shared disk gets no
# writes at all and the tmpfs counts against the container's memory limit.
cap_mb="${MPDASH_RESTORE_MAX_MB:-512}"
[[ "$cap_mb" =~ ^[0-9]+$ ]] || die "MPDASH_RESTORE_MAX_MB must be a number of MiB"
need_kb=$(( $(file_kb "$dump") * 4 ))
[ "$need_kb" -le $((cap_mb * 1024)) ] \
  || die "restore drill needs about ${need_kb} KiB, over MPDASH_RESTORE_MAX_MB=${cap_mb} – ask the owner before raising it"
require_free_space "$MPDASH_BACKUP_DIR" "$need_kb" "restore drill"

# The drill itself (restore-drill-scratch.sh) runs only inside the scratch environment.
drill_script="$(<"$MPDASH_DEPLOY_DIR/scripts/restore-drill-scratch.sh")"

log "restore drill in a separate scratch cluster ($MPDASH_DB_MODE mode)"
case "$MPDASH_DB_MODE" in
  compose)
    image="$(awk '/^  db:$/ {f = 1} f && /^    image:/ {print $2; exit}' "$MPDASH_DEPLOY_DIR/compose.yml")"
    [ -n "$image" ] || die "db image not found in compose.yml"
    container_started=1
    mem_mb=$((cap_mb + 512))
    docker run --rm -i --name "$container" --network none --log-driver none \
      --read-only --tmpfs "/drill:rw,size=${cap_mb}m,mode=1777" --tmpfs /tmp:rw,size=64m,mode=1777 \
      --memory "${mem_mb}m" --memory-swap "${mem_mb}m" --cpus 1 --pids-limit 256 \
      --cap-drop ALL --security-opt no-new-privileges:true \
      --user postgres --entrypoint bash -e DRILL_DIR=/drill/work \
      "$image" -c "$drill_script" <"$dump"
    ;;
  direct)
    # Socket path limit (about 100 bytes): a short private dir, 700 from mktemp, removed at exit.
    sockdir="$(mktemp -d /tmp/mpdash-drill.XXXXXX)"
    chmod 700 "$sockdir"
    DRILL_DIR="$work/scratch" DRILL_SOCKET_DIR="$sockdir" bash -c "$drill_script" <"$dump"
    ;;
  *) die "unknown MPDASH_DB_MODE=$MPDASH_DB_MODE" ;;
esac
