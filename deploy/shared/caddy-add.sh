#!/usr/bin/env bash
# Add mpdash's vhosts to the shared Caddy without touching other sites:
#   1. the current config must validate (as the caddy user) and the RUNNING config must equal
#      the adapted Caddyfile (else a reload would drop admin-API changes): stop otherwise;
#      the running JSON is saved to /srv/mpdash/state for POST /load; every existing site's
#      status code is recorded;
#   2. only two files of ours: /etc/caddy/sites/mpdash.caddy (0644, = git with the domains of
#      stack.env) and
#      /etc/caddy/sites/mpdash-edge.secret (0640 root:caddy, the edge header from stack.env). An
#      existing file is replaced only if its sha256 is the one recorded at our install;
#      symlinks are refused;
#   3. the only edit of the main Caddyfile, with --add-import: ONE appended line
#      `import /etc/caddy/sites/*.caddy`. First a backup and the rollback record
#      (/srv/mpdash/state/caddy-import: backup sha256, sha256 of backup + line, backup path,
#      "import-added-by-us"), then the new Caddyfile atomically: temp file in /etc/caddy (cp -a:
#      owner, mode, ACL, xattrs), fsync, rename;
#   4. validate as caddy, install hashes recorded, `systemctl reload caddy` (never restart);
#   5. every existing site is checked again; any change -> POST /load of the saved running
#      config, files restored (Caddyfile only if it is exactly backup + our line), validate,
#      second reload, sites checked again; the state records are dropped only when this
#      recheck passes.
#
# A run that was killed (power cut, kill -9) leaves state/caddy-pending: the next run first takes the
# files back to what they were, with a reload only if Caddy already runs them, and then starts anew.
# If Caddy already runs them and another install has put its site under our import line since, the line
# and its record stay (as in rollback.sh): that site is served all the time.
# An import line that another stack added is recorded as foreign (state/caddy-import-foreign) and never
# taken out by us; smoke.sh and the watchdog report when it or our sites have gone.
#
# Every instance on the host has its own two files (mpdash-NAME.caddy, mpdash-NAME-edge.secret) under
# the same import line; the sites of the other instances are watched like any other existing site.
# One change of Caddy at a time, whatever the instance (mpdash-caddy.lock).
#
# Usage: sudo deploy/shared/caddy-add.sh [--add-import]
# -E: the ERR trap below also fires for a failure inside a function (put_file, caddyfile_replace).
set -Eeuo pipefail
# The caller's stdin may be the rest of a block of commands (ssh HOST bash -s): nothing here may read it.
exec </dev/null

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

add_import=0
case "${1:-}" in
  "") ;;
  --add-import) add_import=1 ;;
  *) echo "usage: $0 [--add-import]" >&2; exit 2 ;;
esac

[ "$(id -u)" = "0" ] || die "run as root"
[ -f "$MPDASH_CADDY_SITE_SRC" ] || die "missing $MPDASH_CADDY_SITE_SRC"
if ! { [ -f "$MPDASH_CADDYFILE" ] && [ ! -L "$MPDASH_CADDYFILE" ]; }; then die "$MPDASH_CADDYFILE missing or a symlink"; fi
if ! { [ -d "$MPDASH_STATE_DIR" ] && [ ! -L "$MPDASH_STATE_DIR" ]; }; then die "$MPDASH_STATE_DIR missing – run up.sh first"; fi
take_lock
take_caddy_lock
for p in "$MPDASH_CADDY_SITES_DIR" "$MPDASH_CADDY_TARGET" "$MPDASH_CADDY_SECRET"; do
  [ ! -L "$p" ] || die "$p is a symlink – refusing to follow it"
done
installed="$MPDASH_STATE_DIR/caddy-installed"   # "<sha256> <path>" of our files
import_rec="$MPDASH_STATE_DIR/caddy-import"     # "<sha256 backup> <sha256 after edit> <backup>"
pending="$MPDASH_STATE_DIR/caddy-pending"       # "<need_import> <created_dir> <backup> <new Caddyfile>" of a run in progress

# ours_or_absent PATH – the file is missing or exactly what we installed.
ours_or_absent() {
  [ -e "$1" ] || return 0
  [ -f "$1" ] && [ -f "$installed" ] && grep -qxF "$(sha256_file "$1") $1" "$installed"
}
for p in "$MPDASH_CADDY_TARGET" "$MPDASH_CADDY_SECRET"; do
  ours_or_absent "$p" || die "$p exists but is not the file this script installed (sha256 differs or not recorded) – not touching it"
done

# put_file SRC DEST MODE GROUP – rename into place (never writes through a symlink).
put_file() {
  local tmp
  drop_temps "$2"
  tmp="$(temp_next_to "$2")"
  cp "$1" "$tmp"
  chown "root:$4" "$tmp"
  chmod "$3" "$tmp"
  mv -f "$tmp" "$2"
}
# revert_files – mpdash's files back to what they were before this run; the Caddyfile back to the
# backup (atomically) only if it is exactly backup + our line. Returns 1 if the Caddyfile is
# anything else or cannot be restored: then it is left as is, for a check by hand.
revert_files() {
  local p prev rc=0
  for p in "$MPDASH_CADDY_TARGET" "$MPDASH_CADDY_SECRET"; do
    prev="$MPDASH_STATE_DIR/$(basename "$p").prev"
    if [ -f "$prev" ]; then mv -f "$prev" "$p"; else rm -f "$p"; fi
  done
  drop_temps "$MPDASH_CADDY_TARGET"
  drop_temps "$MPDASH_CADDY_SECRET"
  if [ "$need_import" -eq 1 ]; then
    if [ -f "$new_caddyfile" ] && cmp -s "$MPDASH_CADDYFILE" "$new_caddyfile"; then
      caddyfile_replace "$backup" || { log "restoring $MPDASH_CADDYFILE from $backup failed – check by hand"; rc=1; }
    elif [ -f "$backup" ] && ! cmp -s "$MPDASH_CADDYFILE" "$backup"; then
      log "Caddyfile is neither the backup nor backup + our line – import line NOT removed, check by hand"
      rc=1
    fi
  fi
  if [ "$created_dir" -eq 1 ]; then rmdir "$MPDASH_CADDY_SITES_DIR" 2>/dev/null || true; fi
  log "reverted: mpdash's Caddy files$([ "$need_import" -eq 1 ] && echo " and the import line")"
  return "$rc"
}
# restore_install_record – caddy-installed as before this run (mpdash's files are back to that state).
restore_install_record() {
  if [ -f "$installed.prev" ]; then mv -f "$installed.prev" "$installed"; else rm -f "$installed"; fi
}
# drop_import_record – our Caddyfile edit is undone (or never happened): its record goes.
drop_import_record() {
  if [ "$need_import" -eq 1 ]; then rm -f "$import_rec"; fi
  rm -f "$new_caddyfile"
}
# undo – before any reload took effect: files back, caddy-installed back; caddy-import goes only
# if the Caddyfile is back too.
undo() {
  local ok=0
  if revert_files; then ok=1; fi
  restore_install_record
  if [ "$ok" -eq 1 ]; then drop_import_record; else log "state record kept: $import_rec"; fi
  rm -f "$pending"
}
record_install() {
  { printf '%s %s\n' "$(sha256_file "$MPDASH_CADDY_TARGET")" "$MPDASH_CADDY_TARGET"
    printf '%s %s\n' "$(sha256_file "$MPDASH_CADDY_SECRET")" "$MPDASH_CADDY_SECRET"
    [ "$created_dir" -eq 0 ] || printf 'dir %s\n' "$MPDASH_CADDY_SITES_DIR"
    if [ -f "$installed" ]; then awk '$1 == "dir"' "$installed"; fi
  } | sort -u >"$installed.tmp"
  mv "$installed.tmp" "$installed"
}

# note_import – whose import line it is, for rollback and for people.
note_import() {
  if caddy_import_foreign; then printf '%s\n' "$MPDASH_CADDY_IMPORT_LINE" >"$MPDASH_STATE_DIR/caddy-import-foreign"
  else rm -f "$MPDASH_STATE_DIR/caddy-import-foreign"; fi
}

if [ -f "$pending" ]; then
  read -r need_import created_dir backup new_caddyfile <"$pending"
  log "an interrupted run of caddy-add.sh – its files are taken back first"
  was_live=0
  if caddy_live_matches_file; then was_live=1; fi
  if [ "$was_live" -eq 1 ] && [ "$need_import" -eq 1 ] && caddy_import_recorded "$import_rec" && [ -n "$(other_caddy_site)" ]; then
    log "the import line stays in $MPDASH_CADDYFILE, $(other_caddy_site) needs it"
    need_import=0
    rm -f "$new_caddyfile"
  fi
  undo
  if [ "$was_live" -eq 1 ] && ! caddy_live_matches_file; then
    caddy_validate || die "the Caddy config without the interrupted change does not validate – not reloaded, check by hand"
    caddy_reload || die "systemctl reload caddy failed after the interrupted change was taken back – check by hand"
  fi
fi

caddy_validate || die "the CURRENT Caddy config does not validate as user $MPDASH_CADDY_USER – nothing changed, fix it first"
caddy_live_matches_file || die "the RUNNING Caddy config differs from $MPDASH_CADDYFILE (admin API changes?) – a reload would drop them; nothing changed"

urls=()
while IFS= read -r u; do urls+=("$u"); done < <(existing_site_urls)
[ "${#urls[@]}" -gt 0 ] || die "no existing site found in $MPDASH_CADDYFILE – refusing to change Caddy without a before/after check; on a new server keep the default ':80 { ... }' site of the Caddy package"

edge="$(env_value MPDASH_EDGE_SECRET)"
{ [ "${#edge}" -ge 32 ] && [ "${#edge}" -le 256 ] && [[ "$edge" =~ ^[A-Za-z0-9]+$ ]]; } || die "MPDASH_EDGE_SECRET in stack.env missing or malformed – run up.sh first"
new_site="$MPDASH_STATE_DIR/mpdash.caddy.new"
new_secret="$MPDASH_STATE_DIR/mpdash-edge.secret.new"
render_caddy_site "$new_site" || { rm -f "$new_site"; die "no valid MPDASH_WEB_DOMAIN / MPDASH_MCP_DOMAIN in stack.env – run up.sh with --web-domain and --mcp-domain first"; }
( umask 077; printf 'header_up X-Mpdash-Edge %s\n' "$edge" >"$new_secret" )
unset edge

need_import=0
if ! caddy_import_present; then
  [ "$add_import" -eq 1 ] || die "no line '$MPDASH_CADDY_IMPORT_LINE' in $MPDASH_CADDYFILE – rerun with --add-import (adds exactly that ONE line)"
  need_import=1
fi
if [ "$need_import" -eq 0 ] && [ -f "$MPDASH_CADDY_TARGET" ] && cmp -s "$new_site" "$MPDASH_CADDY_TARGET" \
   && [ -f "$MPDASH_CADDY_SECRET" ] && cmp -s "$new_secret" "$MPDASH_CADDY_SECRET"; then
  rm -f "$new_site" "$new_secret"
  note_import
  log "nothing to do: $MPDASH_CADDY_TARGET and the secret are identical and imported"
  exit 0
fi

before="$MPDASH_STATE_DIR/caddy-status.before"
snapshot_status "$before" "${urls[@]}"
log "existing sites before the change:"
sed 's/^/  /' "$before" >&2
if ! awk '$2 != "000" {found = 1} END {exit !found}' "$before"; then
  rm -f "$new_site" "$new_secret"
  die "no existing site answers through 127.0.0.1 (all 000) – the before/after check would be blind; nothing changed"
fi
live_before="$MPDASH_STATE_DIR/caddy-live.before.json"
caddy_live_save "$live_before" || die "cannot save the running Caddy config"
log "running Caddy config saved: $live_before (restore: POST $MPDASH_CADDY_ADMIN/load)"

ts="$(date -u +%Y%m%dT%H%M%SZ)"
backup="$MPDASH_STATE_DIR/Caddyfile.mpdash-bak.$ts"
new_caddyfile="$MPDASH_STATE_DIR/Caddyfile.mpdash-new.$ts"   # backup + our line
created_dir=0
for p in "$MPDASH_CADDY_TARGET" "$MPDASH_CADDY_SECRET"; do
  rm -f "$MPDASH_STATE_DIR/$(basename "$p").prev"
  if [ -f "$p" ]; then cp -p "$p" "$MPDASH_STATE_DIR/$(basename "$p").prev"; fi
done
# The install record as it was before this run, put back whenever this run is undone.
rm -f "$installed.prev"
if [ -f "$installed" ]; then cp -p "$installed" "$installed.prev"; fi
[ -d "$MPDASH_CADDY_SITES_DIR" ] || created_dir=1
printf '%s %s %s %s\n' "$need_import" "$created_dir" "$backup" "$new_caddyfile" >"$pending.tmp"
mv -f "$pending.tmp" "$pending"

# Any failure from here until the reload decision undoes this run (no reload happened).
trap 'undo; log "STOP: failed while installing – reverted, Caddy was NOT reloaded"; exit 1' ERR
trap 'undo; log "STOP: interrupted – reverted, Caddy was NOT reloaded"; exit 130' INT TERM
if [ "$need_import" -eq 1 ]; then
  cp -p "$MPDASH_CADDYFILE" "$backup"
  chmod 600 "$backup"
  cmp -s "$MPDASH_CADDYFILE" "$backup" || die "backup of the Caddyfile differs from the original – nothing changed"
  caddyfile_with_import "$backup" "$new_caddyfile"
  chmod 600 "$new_caddyfile"
  # The rollback record is on disk before the Caddyfile is touched: from here on the Caddyfile is
  # either the backup or backup + our line, and the record names the backup to compare with.
  printf '%s %s %s import-added-by-us\n' "$(sha256_file "$backup")" "$(sha256_file "$new_caddyfile")" "$backup" >"$import_rec.tmp"
  mv -f "$import_rec.tmp" "$import_rec"
  sync_path "$import_rec"
  log "backup of the Caddyfile: $backup (sha256 $(sha256_file "$backup")); rollback record: $import_rec"
fi
if [ "$created_dir" -eq 1 ]; then mkdir -m 755 "$MPDASH_CADDY_SITES_DIR"; fi
# Both versions are recorded while the files change: a file of a killed run is known as ours.
{ if [ -f "$installed" ]; then cat "$installed"; fi
  printf '%s %s\n' "$(sha256_file "$new_site")" "$MPDASH_CADDY_TARGET" "$(sha256_file "$new_secret")" "$MPDASH_CADDY_SECRET"; } | sort -u >"$installed.tmp"
mv -f "$installed.tmp" "$installed"
put_file "$new_site" "$MPDASH_CADDY_TARGET" 644 root
put_file "$new_secret" "$MPDASH_CADDY_SECRET" 640 "$MPDASH_CADDY_USER"
rm -f "$new_site" "$new_secret"
if [ "$need_import" -eq 1 ]; then caddyfile_replace "$new_caddyfile"; fi
trap - ERR INT TERM

if ! caddy_validate; then
  undo
  die "caddy validate (as $MPDASH_CADDY_USER) failed with $MPDASH_CADDY_SITE_NAME – reverted, Caddy was NOT reloaded"
fi
# Recorded before the reload: an interruption from here on leaves records that match the disk.
record_install
log "caddy validate: OK; reloading (systemctl reload caddy)"
if ! caddy_reload; then
  undo
  die "systemctl reload caddy failed – Caddy keeps its previous config; files reverted, no second reload"
fi

if diff_out="$(compare_status "$before")"; then
  rm -f "$installed.prev" "$new_caddyfile" "$pending"
  note_import
  log "existing sites unchanged after the reload; $MPDASH_CADDY_SITE_NAME is live at $MPDASH_CADDY_TARGET"
  exit 0
fi

# Regression: the saved running config first, then the files, validate, reload, recheck. The
# records always match the disk (caddy-installed follows mpdash's files back); caddy-import and its
# backup stay until the recheck passes, so rollback.sh still finds what is ours.
log "existing sites CHANGED after the reload:"
printf '%s\n' "$diff_out" >&2
caddy_live_restore "$live_before" || die "POST /load of the saved config failed – nothing reverted, state records kept; restore by hand NOW: curl -X POST -H 'Content-Type: application/json' --data-binary @$live_before $MPDASH_CADDY_ADMIN/load"
log "saved running config loaded back (POST /load)"
if ! revert_files; then
  restore_install_record
  die "after POST /load the Caddyfile could not be put back – mpdash's files reverted, state record $import_rec kept, check by hand"
fi
restore_install_record
rm -f "$pending"
caddy_validate || die "after the revert the config does not validate – Caddy runs the saved config (POST /load); state records kept, check by hand"
caddy_reload || die "after the revert systemctl reload caddy failed – Caddy runs the saved config (POST /load); state records kept, check by hand"
if diff_out="$(compare_status "$before")"; then
  drop_import_record
  log "after the revert every existing site answers as before"
  die "$MPDASH_CADDY_SITE_NAME was reverted automatically – see the lines above"
fi
log "after the revert some sites still differ (not caused by $MPDASH_CADDY_SITE_NAME?):"
printf '%s\n' "$diff_out" >&2
die "$MPDASH_CADDY_SITE_NAME was reverted, but sites still differ – state records kept in $MPDASH_STATE_DIR for rollback.sh / a check by hand"
