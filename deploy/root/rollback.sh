#!/usr/bin/env bash
# Rollback of the root part of mpdash's M1 deployment. Root, AFTER
# deploy/scripts/rollback-user.sh ran as mpdash (no rootless daemon left).
#
#   1. the WHOLE journal (/root/mpdash-m1/journal.tsv) is verified before the first write:
#      every file still has its sha256, every dir is a dir, a socket link is a socket of
#      UID 1002, policy-rc.d is gone or still ours. Any mismatch -> stop, nothing changed;
#   2. Caddy: the undo is built in a copy and validated against the saved active config
#      (phase3-caddy.sh undo-check) before the first write; the reload needs the quiet
#      window (MPDASH_CADDY_WINDOW_OK=yes) – it drops proxied WebSockets;
#   3. then, in reverse journal order, only journaled objects are removed; a dir is removed
#      with rmdir (fails on anything foreign inside -> stop). Packages and subid ranges stay.
#   The data volume (image, mount unit, /srv/mpdash-data with the database and backups) stays
#   unless --with-data (a separate decision of the owner).
#
# Usage: deploy/root/rollback.sh [--with-data]
set -euo pipefail

# shellcheck source=deploy/root/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MPDASH_IMAGE_DIR="${MPDASH_IMAGE_DIR:-/var/lib/mpdash-m1}"
MPDASH_DATA_DIR="${MPDASH_DATA_DIR:-/srv/mpdash-data}"

require_root
load_config
[ -f "$MPDASH_JOURNAL" ] || stop "no journal $MPDASH_JOURNAL – nothing of this deployment is known"
# The verify pass reads a snapshot: the journal itself gets "rolledback" lines later.
snapshot="$(mktemp)"
trap 'rm -f "$snapshot"' EXIT
cp -- "$MPDASH_JOURNAL" "$snapshot"
removed_paths="$(awk -F'\t' '$1 == "removed" {print $2}' "$snapshot")"
with_data=0
[ "${1:-}" != "--with-data" ] || with_data=1

# Inside the data volume: these vanish with the image, never touched one by one.
inner() { [[ "$1" == "$MPDASH_DATA_DIR/"* ]]; }
# Part of the data volume: kept unless --with-data.
is_data() { [[ "$1" == "$MPDASH_IMAGE_DIR" || "$1" == "$MPDASH_IMAGE_DIR/"* || "$1" == "$MPDASH_DATA_DIR" || "$1" == *'srv-mpdash\x2ddata.mount' ]]; }
# done_after N PATH – a "rolledback" line for PATH comes after journal line N, so a
# re-created object (e.g. a second apply of phase 3) is not hidden by an older rollback.
done_after() { awk -F'\t' -v n="$1" -v p="$2" 'NR > n && $1 == "rolledback" && $2 == p {f = 1} END {exit !f}' "$MPDASH_JOURNAL"; }
# mpdash's part of Caddy still in place: a vhost or import entry not rolled back after it.
caddy_pending() {
  awk -F'\t' '($1 == "file" && $2 == "/etc/caddy/sites/mpdash.caddy") || $1 == "caddyfile-import" {last[$2] = NR}
              $1 == "rolledback" {rb[$2] = NR}
              END {for (p in last) if (!(p in rb) || rb[p] < last[p]) f = 1; exit !f}' "$MPDASH_JOURNAL"
}

# --- 0. The user part is done -------------------------------------------------------------
if pgrep -u "$MPDASH_UID" -f 'dockerd|rootlesskit|containerd' >/dev/null 2>&1; then
  stop "UID $MPDASH_UID still runs its Docker – run deploy/scripts/rollback-user.sh as $MPDASH_USER first"
fi

# --- 1. Verify the whole journal before any write -----------------------------------------
bad=()
n=0
while IFS=$'\t' read -r kind path detail; do
  n=$((n + 1))
  [ -n "$kind" ] || continue
  if done_after "$n" "$path" || inner "$path"; then continue; fi
  case "$kind" in
    file | dropin)
      if [ -L "$path" ] || [ ! -f "$path" ]; then bad+=("$path: journaled file missing or not a regular file")
      elif [ "$(sha256_of "$path")" != "$detail" ]; then bad+=("$path: changed since the deployment wrote it"); fi ;;
    dir) { [ -d "$path" ] && [ ! -L "$path" ]; } || bad+=("$path: journaled dir missing or a symlink") ;;
    image) { [ -f "$path" ] && [ ! -L "$path" ]; } || bad+=("$path: journaled image missing") ;;
    socket)
      if [ -e "$path" ] || [ -L "$path" ]; then
        [ "$(stat -c '%F %u' -- "$path")" = "socket $MPDASH_UID" ] || bad+=("$path: not a socket of UID $MPDASH_UID")
      fi ;;
    tempfile)
      if ! grep -qxF -- "$path" <<<"$removed_paths"; then
        if [ -e "$path" ] && [ "$(stat -c '%i' -- "$path"):$(sha256_of "$path")" != "$detail" ]; then bad+=("$path: not the file this deployment created"); fi
      fi ;;
    unit | acl | packages | subids | linger | apparmor | caddyfile-import | caddy-undone | removed | rolledback) ;;
    *) bad+=("unknown journal entry '$kind' for $path") ;;
  esac
done <"$snapshot"
if [ "${#bad[@]}" -gt 0 ]; then
  printf 'СТОП: %s\n' "${bad[@]}" >&2
  stop "journal does not match the host (${#bad[@]} entries) – nothing was changed, ask the owner"
fi
say "journal verified: $(grep -c . "$MPDASH_JOURNAL") entries match the host"

# --- 2. Caddy: undo checked in a copy before any write ------------------------------------
caddy_part=0
if caddy_pending; then
  caddy_part=1
  [ "${MPDASH_CADDY_WINDOW_OK:-}" = "yes" ] || stop "Caddy undo reloads Caddy (drops proxied WebSockets): set MPDASH_CADDY_WINDOW_OK=yes for the agreed window"
  "$here/phase3-caddy.sh" undo-check
fi

# --- 3. Remove what the journal lists, newest first ---------------------------------------
if [ "$caddy_part" -eq 1 ]; then "$here/phase3-caddy.sh" undo; fi
awk '{print NR "\t" $0}' "$MPDASH_JOURNAL" | tac | while IFS=$'\t' read -r n kind path detail; do
  [ -n "$kind" ] || continue
  if done_after "$n" "$path" || inner "$path"; then continue; fi
  if is_data "$path" && [ "$with_data" -ne 1 ]; then say "kept (data volume): $path"; continue; fi
  case "$kind" in
    unit) [ "$detail" != "enabled" ] || systemctl disable --now "$path" ;;
    socket) if [ -S "$path" ] && [ "$(stat -c '%u' -- "$path")" = "$MPDASH_UID" ]; then rm -f -- "$path"; fi ;;
    file | dropin)
      case "$path" in /etc/caddy/*) continue ;; esac   # done by phase3-caddy.sh undo
      [ "$(sha256_of "$path")" = "$detail" ] || stop "$path changed during the rollback"
      rm -f -- "$path" ;;
    tempfile) if [ -e "$path" ] && [ "$(stat -c '%i' -- "$path"):$(sha256_of "$path")" = "$detail" ]; then rm -f -- "$path"; fi ;;
    image) rm -f -- "$path" ;;
    dir)
      case "$path" in /etc/caddy/*) continue ;; esac
      # Envoy's own socket (UID 1002, not journaled) stays after compose down.
      if [ "$path" = "$MPDASH_GW_PRIVATE_DIR" ] && [ -S "$path/gw.sock" ] && [ ! -L "$path/gw.sock" ] \
         && [ "$(stat -c '%u' -- "$path/gw.sock")" = "$MPDASH_UID" ]; then rm -f -- "$path/gw.sock"; fi
      rmdir -- "$path" || stop "$path is not empty – something not ours is inside, ask the owner" ;;
    apparmor) apparmor_parser -R "/etc/apparmor.d/$path" ;;
    linger) loginctl disable-linger "$path" ;;
    packages | subids) say "kept: $kind $path ${detail} (removal may hit others – separate decision)"; continue ;;
    *) continue ;;
  esac
  journal_add rolledback "$path" "$kind"
  say "rolled back: $kind $path"
done
systemctl daemon-reload
say "rollback done; data volume $([ "$with_data" -eq 1 ] && echo removed || echo kept)"
