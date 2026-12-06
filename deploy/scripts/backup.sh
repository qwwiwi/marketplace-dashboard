#!/usr/bin/env bash
# Nightly pg_dump of the whole database (custom format) into $MPDASH_BACKUP_DIR (700),
# file names mpdash-YYYYmmddTHHMMSSZ.dump[.age] (600), newest $MPDASH_BACKUP_KEEP (default 7,
# one week of nightly runs) kept.
#
# Encryption (architecture 7.6, S9): if `age` and the public recipients file
# $MPDASH_SECRETS_DIR/backup-age-recipients.txt exist, the dump is encrypted and the plain
# file removed. The private age identity must NOT be on this server.
# Without them the script refuses, unless MPDASH_BACKUP_ALLOW_PLAIN=1. Default of
# deploy/systemd/user/mpdash-backup.service: it sets
# MPDASH_BACKUP_ALLOW_PLAIN=1, so plain dumps stay on the server in the 700 dir, with a
# WARN line; adding the recipients file switches to encrypted dumps with no other change.
#
# Disk: refuses to start when the disk would keep less than MPDASH_MIN_FREE_MB (default 5120)
# and fails after the run when the kept backups exceed MPDASH_BACKUP_MAX_MB (default 20480).
#
# Usage: deploy/scripts/backup.sh     (nightly: systemctl --user start mpdash-backup.service)
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

keep="${MPDASH_BACKUP_KEEP:-7}"
[[ "$keep" =~ ^[1-9][0-9]*$ ]] || die "MPDASH_BACKUP_KEEP must be a positive integer"
recipients="$MPDASH_SECRETS_DIR/backup-age-recipients.txt"

encrypt=0
if command -v age >/dev/null 2>&1 && [ -s "$recipients" ]; then
  encrypt=1
elif [ "${MPDASH_BACKUP_ALLOW_PLAIN:-0}" != "1" ]; then
  die "age or $recipients missing – refusing an unencrypted backup (MPDASH_BACKUP_ALLOW_PLAIN=1 overrides)"
fi

umask 077
mkdir -p "$MPDASH_BACKUP_DIR"
chmod 700 "$MPDASH_BACKUP_DIR"

ts="$(date -u +%Y%m%dT%H%M%SZ)"
out="$MPDASH_BACKUP_DIR/mpdash-$ts.dump"
partial="$out.partial"
enc_partial="$out.age.partial"
if ! { [ ! -e "$out" ] && [ ! -e "$out.age" ]; }; then die "backup $out already exists"; fi
trap 'rm -f "$partial" "$enc_partial"' EXIT

# Disk shared with the neighbour: the new dump (estimated by the newest one, twice while it
# is encrypted) must leave the reserve MPDASH_MIN_FREE_MB free.
newest="$(find "$MPDASH_BACKUP_DIR" -maxdepth 1 -type f \( -name 'mpdash-*.dump' -o -name 'mpdash-*.dump.age' \) | sort | tail -1)"
require_free_space "$MPDASH_BACKUP_DIR" $(( $(file_kb "$newest") * 2 )) "backup"

log "pg_dump -> $out"
# shellcheck disable=SC2119
pg_dump_db >"$partial"
[ -s "$partial" ] || die "empty dump"
# Integrity: the archive must have a readable table of contents.
pg_restore_db --list <"$partial" >/dev/null || die "dump is not a readable archive"

# Only a complete file ever gets a final name: encrypted -> .age.partial -> .age, and the
# plain partial is removed; a failing age leaves nothing but partials, removed at exit.
if [ "$encrypt" -eq 1 ]; then
  age -R "$recipients" -o "$enc_partial" "$partial" || die "age failed – no backup published"
  [ -s "$enc_partial" ] || die "age wrote an empty file – no backup published"
  mv "$enc_partial" "$out.age"
  rm -f "$partial"
  out="$out.age"
  log "encrypted with age -> $out"
else
  mv "$partial" "$out"
  echo "WARN: backup is NOT encrypted (MPDASH_BACKUP_ALLOW_PLAIN=1)" >&2
fi
trap - EXIT

# Rotation: names sort chronologically; delete everything but the newest $keep.
backups=()
while IFS= read -r f; do
  backups+=("$f")
done < <(find "$MPDASH_BACKUP_DIR" -maxdepth 1 -type f \( -name 'mpdash-*.dump' -o -name 'mpdash-*.dump.age' \) | sort)
excess=$(( ${#backups[@]} - keep ))
if [ "$excess" -gt 0 ]; then
  for ((i = 0; i < excess; i++)); do
    log "rotate: remove ${backups[$i]}"
    rm -f "${backups[$i]}"
  done
fi

# sha256 of the published file: a restore drill in direct mode (elsewhere) takes the archive
# only with this confirmed value (MPDASH_DRILL_TRUSTED_SHA256, restore-test.sh).
log "backup ok: $out ($(wc -c <"$out" | tr -d ' ') bytes, sha256 $(sha256_file "$out")), kept $(( ${#backups[@]} - (excess > 0 ? excess : 0) ))"

# Size guard (no disk quota for rootless volumes): the unit fails, visible in its status,
# when the kept backups outgrow MPDASH_BACKUP_MAX_MB (default 20480).
max_mb="${MPDASH_BACKUP_MAX_MB:-20480}"
[[ "$max_mb" =~ ^[0-9]+$ ]] || die "MPDASH_BACKUP_MAX_MB must be a number of MiB"
total_kb="$(du -sk "$MPDASH_BACKUP_DIR" | awk '{print $1}')"
[ "$total_kb" -le $((max_mb * 1024)) ] || die "backups take ${total_kb} KiB, over MPDASH_BACKUP_MAX_MB=${max_mb} – ask the owner before raising it"
