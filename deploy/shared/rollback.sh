#!/usr/bin/env bash
# Roll back the shared-host variant. Touches only what is recorded as mpdash's:
#   1. Caddy: removes mpdash.caddy and mpdash-edge.secret only if their sha256 is the one
#      caddy-add.sh recorded; removes the import line only if we added it and the Caddyfile
#      is exactly backup + that line. The running config must equal the Caddyfile first; it
#      is saved, then validate (as caddy), `systemctl reload caddy`, sites checked before /
#      after; on a failed reload the files are put back;
#      The import line stays while another file (another instance, another site) is under it; its
#      record stays too, so a later run takes the line out;
#   2. containers and networks recorded in /srv/mpdash/state/docker-owned (still labelled as
#      project mpdash) – `compose down` only when no unrecorded `mpdash` resource exists;
#   2b. host isolation (mpdash-fw.sh remove), after the containers are gone: the MPDASH-FW chains and
#      their jumps only if they are exactly the ones recorded in state/fw-installed, the unit
#      mpdash-fw.service and the drop-in docker.service.d/mpdash-fw.conf only if their sha256 is
#      ours (drop-in first; disable, delete, daemon-reload); a foreign drop-in keeps the unit too;
#   3. the cron file of the disk watchdog, only if its sha256 is ours;
#   4. data in /srv/mpdash is NEVER deleted here (docs/deploy-shared.md, «Удаление данных»).
#
# Usage: sudo deploy/shared/rollback.sh [--keep-caddy]
set -euo pipefail
# The caller's stdin may be the rest of a block of commands (ssh HOST bash -s): nothing here may read it.
exec </dev/null

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

keep_caddy=0
while [ $# -gt 0 ]; do
  case "$1" in
    --keep-caddy) keep_caddy=1 ;;
    --with-data) echo "--with-data was removed: rollback never deletes data (docs/deploy-shared.md)" >&2; exit 2 ;;
    *) echo "usage: $0 [--keep-caddy]" >&2; exit 2 ;;
  esac
  shift
done

[ "$(id -u)" = "0" ] || die "run as root"
[ -d "$MPDASH_STATE_DIR" ] || die "$MPDASH_STATE_DIR missing – nothing recorded, nothing to roll back"
take_lock
if [ "$keep_caddy" -eq 0 ] && [ -f "$MPDASH_STATE_DIR/caddy-pending" ]; then
  die "caddy-add.sh was interrupted and Caddy is half changed – first run $MPDASH_SHARED_DIR/caddy-add.sh again (it finishes or undoes that run), then rollback.sh. Nothing changed"
fi
adopt_pending
rc=0

# --- 1. Caddy -------------------------------------------------------------------------------
remove_caddy() {
  local installed="$MPDASH_STATE_DIR/caddy-installed" import_rec="$MPDASH_STATE_DIR/caddy-import"
  local recs import_in_use="" files=() h p urls=() u before live saved_dir bak_sha new_sha marker backup="" expected="" restore_from=""
  if [ -f "$installed" ]; then
    recs="$(cat "$installed")"
    while read -r h p; do
      [ "$h" = dir ] && continue
      [ -e "$p" ] || continue
      if [ -L "$p" ] || ! grep -qxF "$(sha256_file "$p") $p" <<<"$recs"; then
        log "Caddy: $p changed since our install (sha256) – Caddy left as is, check by hand"
        rc=1; return 0
      fi
      # caddy-add.sh may have recorded two versions of one file.
      case " ${files[*]-} " in *" $p "*) ;; *) files+=("$p") ;; esac
    done <<<"$recs"
  fi
  # A line of another stack is not ours to take out; only the note about it goes, with our files.
  if [ -f "$import_rec" ]; then
    read -r bak_sha new_sha backup marker <"$import_rec"
    if [ "$marker" != import-added-by-us ] || [ ! -f "$backup" ] || [ "$(sha256_file "$backup")" != "$bak_sha" ]; then
      log "Caddy: rollback record $import_rec or its backup is not intact – Caddy left as is, check by hand"
      rc=1; return 0
    fi
    # The Caddyfile is restored from the backup only if it is exactly backup + our line.
    # Fixed name (overwritten by every run), so early returns below leave no stray temp files.
    expected="$MPDASH_STATE_DIR/Caddyfile.mpdash-expected"
    caddyfile_with_import "$backup" "$expected"
    import_in_use="$(other_caddy_site)"
    if [ -n "$import_in_use" ]; then
      log "Caddy: the import line stays in $MPDASH_CADDYFILE, $import_in_use needs it (run rollback.sh again after it is gone)"
      rm -f "$expected"
    elif cmp -s "$MPDASH_CADDYFILE" "$expected" && [ "$(sha256_file "$expected")" = "$new_sha" ]; then
      restore_from="$backup"
    elif cmp -s "$MPDASH_CADDYFILE" "$backup"; then
      log "Caddy: the import line is not in $MPDASH_CADDYFILE (never written or already removed) – Caddyfile not touched"
    else
      rm -f "$expected"
      log "Caddy: $MPDASH_CADDYFILE is not exactly backup + our import line any more – Caddy left as is, check by hand"
      rc=1; return 0
    fi
  fi
  if [ "${#files[@]}" -eq 0 ] && [ -z "$restore_from" ]; then
    rm -f "$installed" "$expected" "$MPDASH_STATE_DIR/caddy-import-foreign"
    [ -n "$import_in_use" ] || rm -f "$import_rec"
    log "Caddy: nothing of mpdash in place"
    return 0
  fi
  # Caddy problems never stop the teardown below: report, set rc, return.
  if ! caddy_validate; then log "Caddy: the CURRENT config does not validate – Caddy left as is"; rc=1; return 0; fi
  if ! caddy_live_matches_file; then
    log "Caddy: the RUNNING config differs from $MPDASH_CADDYFILE – a reload would drop it; Caddy left as is"
    rc=1; return 0
  fi
  live="$MPDASH_STATE_DIR/caddy-live.rollback-before.json"
  caddy_live_save "$live" || { log "Caddy: cannot save the running config – Caddy left as is"; rc=1; return 0; }
  while IFS= read -r u; do urls+=("$u"); done < <(existing_site_urls)
  before="$MPDASH_STATE_DIR/caddy-status.rollback-before"
  : >"$before"
  if [ "${#urls[@]}" -gt 0 ]; then snapshot_status "$before" "${urls[@]}"; fi

  saved_dir="$(mktemp -d "$MPDASH_STATE_DIR/rollback-caddy.XXXXXX")"
  for p in ${files[@]+"${files[@]}"}; do cp -p "$p" "$saved_dir/$(basename "$p")"; done
  restore_caddy() {
    for p in ${files[@]+"${files[@]}"}; do cp -p "$saved_dir/$(basename "$p")" "$p"; done
    if [ -n "$restore_from" ]; then caddyfile_replace "$expected" || log "Caddy: putting back $MPDASH_CADDYFILE failed – check by hand"; fi
  }
  for p in ${files[@]+"${files[@]}"}; do rm -f "$p"; done
  # Atomically (temp file in /etc/caddy, owner / mode / ACL / xattrs kept, fsync, rename).
  if [ -n "$restore_from" ] && ! caddyfile_replace "$restore_from"; then
    restore_caddy
    log "Caddy: restoring $MPDASH_CADDYFILE from $restore_from failed – files restored, no reload; check by hand"
    rc=1; return 0
  fi
  if ! caddy_validate; then
    restore_caddy
    log "Caddy: config without mpdash does not validate – files restored, no reload; check by hand"
    rc=1; return 0
  fi
  if ! caddy_reload; then
    restore_caddy
    log "Caddy: systemctl reload failed – files restored, Caddy keeps its previous config (saved: $live)"
    rc=1; return 0
  fi
  log "Caddy: mpdash's files removed, reloaded (previous running config: $live)"
  local diff_out
  if diff_out="$(compare_status "$before")"; then
    # The records go only now: until the recheck passed they name what is ours.
    rm -f "$installed" "$expected" "$MPDASH_STATE_DIR/caddy-import-foreign"
    [ -n "$import_in_use" ] || rm -f "$import_rec"
    log "Caddy: existing sites unchanged"
  else
    log "Caddy: existing sites CHANGED after the reload – state records kept; check by hand (restore: POST /load of $live):"
    printf '%s\n' "$diff_out" >&2
    rc=1
  fi
}
if [ "$keep_caddy" -eq 0 ]; then take_caddy_lock; remove_caddy; else log "Caddy: kept (--keep-caddy)"; fi

# --- 2. containers and networks of project mpdash, only the recorded ones ------------------------
foreign="$(foreign_resources)"
if [ -z "$foreign" ] && [ -f "$MPDASH_ENV_FILE" ] && [ -f "$MPDASH_OWNED_FILE" ]; then
  compose --profile mcp --profile ops down --remove-orphans --timeout 30 || log "compose down failed – removing the recorded ids"
elif [ -n "$foreign" ]; then
  log "labelled '$MPDASH_PROJECT' but NOT recorded by up.sh (left alone, no compose down):"
  printf '  %s\n' "$foreign" >&2
  rc=1
fi
if [ -f "$MPDASH_OWNED_FILE" ]; then
  current="$(mpdash_resources)"
  while read -r kind id; do
    { [ -n "$id" ] && grep -qxF "$kind $id" <<<"$current"; } || continue
    case "$kind" in
      container) docker rm -f "$id" >/dev/null ;;
      network) docker network rm "$id" >/dev/null ;;
    esac
  done <"$MPDASH_OWNED_FILE"
  left="$(mpdash_resources | grep -xF -f "$MPDASH_OWNED_FILE" || true)"
  [ -z "$left" ] || die "recorded resources of project $MPDASH_PROJECT are still there: $left"
  : >"$MPDASH_OWNED_FILE"
  log "compose project $MPDASH_PROJECT: recorded containers and networks removed"
else
  log "no $MPDASH_OWNED_FILE – no container or network is known as ours, none removed"
fi

# --- 2b. host isolation: only after mpdash's containers are gone, only the recorded rules -----------
if [ -n "$foreign" ]; then
  log "mpdash-fw: kept – unrecorded '$MPDASH_PROJECT' resources still exist (see above)"
elif ! "$MPDASH_SHARED_DIR/mpdash-fw.sh" remove; then
  rc=1
fi

# --- 3. watchdog cron file --------------------------------------------------------------------
if [ -f "$MPDASH_CRON_FILE" ]; then
  if file_ours "$MPDASH_CRON_FILE" "$MPDASH_STATE_DIR/cron-installed"; then
    rm -f "$MPDASH_CRON_FILE" "$MPDASH_STATE_DIR/cron-installed"
    drop_temps "$MPDASH_CRON_FILE"
    log "watchdog cron file removed"
  else
    log "$MPDASH_CRON_FILE is not the file up.sh wrote – left alone"
    rc=1
  fi
fi

# --- 4. data ----------------------------------------------------------------------------------
log "data kept in $MPDASH_ROOT (database, secrets, backups); deleting it is a separate manual step"
exit "$rc"
