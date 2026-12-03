#!/usr/bin/env bash
# The way back from leave-demo.sh: the demo database that was put aside is in place again, the real one is
# put aside in its turn. Nothing is deleted:
#   0. STOP before any change: the install is the demo, no demo-<time>/ with a database (or more than one
#      and no --demo), unrecorded containers, directories on two disks;
#   1. the containers of this instance are removed (recorded ones; Caddy, firewall, domains, secrets and
#      the other instances stay). STOP if Docker does not answer or still has one of the project;
#   2. the real database, its configuration, dumps and access lists go to real-<time>/ in the same root;
#   3. stack.env and the record say MPDASH_DEMO=1: from here no worker can start;
#   4. only then the demo database, its configuration, dumps and access lists go back to their places.
# Interrupted at any point: run the script again, up.sh refuses until it has finished.
#
# Usage: sudo deploy/shared/return-to-demo.sh [--demo /srv/mpdash-NAME/demo-<time>], then up.sh
set -euo pipefail
# The caller's stdin may be the rest of a block of commands (ssh HOST bash -s): nothing here may read it.
exec </dev/null

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

case "$#:${1:-}" in
  0:) demo="" ;;
  2:--demo) demo="${2%/}" ;;
  *) echo "usage: $0 [--demo DIR]" >&2; exit 2 ;;
esac
[ "$(id -u)" = "0" ] || die "run as root"
# A broken source or outbox (MPDASH_MARKETPLACES_ERROR) is a reason to go back, not to stop.
take_lock
adopt_pending
switch_pending return-to-demo.sh
foreign="$(foreign_resources)"
[ -z "$foreign" ] || die "labelled '$MPDASH_PROJECT' but not recorded by up.sh: $(tr '\n' ' ' <<<"$foreign")– not ours, nothing changed"

umask 077
if [ -f "$MPDASH_SWITCHING" ]; then
  demo="$(switching demo)" real="$(switching real)"
  log "going on with the run that was cut off"
else
  [ "$(instance_setting "$MPDASH_ROOT" MPDASH_DEMO)" != 1 ] || die "instance '$MPDASH_INSTANCE' is the demo – nothing changed"
  if [ -z "$demo" ]; then
    demo="$(find "$MPDASH_ROOT" -mindepth 3 -maxdepth 3 -path "$MPDASH_ROOT/demo-*/db/PG_VERSION" | sed 's|/db/PG_VERSION$||' | sort)"
    [ -n "$demo" ] || die "no demo database in $MPDASH_ROOT/demo-* – there is nothing to go back to. Nothing changed"
    [ "$(wc -l <<<"$demo")" -eq 1 ] || die "more than one demo database: $(tr '\n' ' ' <<<"$demo")– say which one: $0 --demo DIR. Nothing changed"
  fi
  if [[ "$demo" != "$MPDASH_ROOT"/demo-* ]] || [ "$(dirname "$demo")" != "$MPDASH_ROOT" ] || [ ! -f "$demo/db/PG_VERSION" ]; then
    die "$demo is not a directory $MPDASH_ROOT/demo-<time> with a database (db/PG_VERSION). Nothing changed"
  fi
  real="$MPDASH_ROOT/real-$(date -u +%Y%m%dT%H%M%SZ)"
  [ ! -e "$real" ] || die "$real exists already – run this again. Nothing changed"
  one_disk "$MPDASH_DATA_DIR/db" "$MPDASH_DATA_DIR/db-config" "$MPDASH_DATA_DIR" "$MPDASH_BACKUP_DIR" "$demo"
  begin_switch "script return-to-demo.sh" "demo $demo" "real $real"
fi

remove_containers
if [ "$(instance_setting "$MPDASH_ROOT" MPDASH_DEMO)" != 1 ]; then
  put_aside "$real"
  MPDASH_DEMO=1 MPDASH_INGEST=0
  # stack.env first: also a plain `docker compose up` makes no worker for the demo database.
  set_env_lines < <(instance_env)
  write_instance
fi
if [ -f "$demo/access.env" ]; then set_env_lines <"$demo/access.env"; fi
for d in db-config db; do
  if [ -d "$demo/$d" ]; then
    # up.sh makes these directories; only an empty one gives way.
    if [ -d "$MPDASH_DATA_DIR/$d" ]; then rmdir "${MPDASH_DATA_DIR:?}/${d:?}" || die "$MPDASH_DATA_DIR/$d is not empty – move it away by hand, then run this again"; fi
    move_dir "$demo/$d" "$MPDASH_DATA_DIR/$d"
  fi
done
move_files "$demo/backups" "$MPDASH_BACKUP_DIR"
[ -f "$MPDASH_DATA_DIR/db/PG_VERSION" ] || die "$MPDASH_DATA_DIR/db holds no database – check $demo by hand; nothing was deleted"
rm -f "$demo/access.env"
for d in backups .; do
  if [ -d "$demo/$d" ]; then rmdir "${demo:?}/${d#.}" 2>/dev/null || log "$demo/${d#.} is not empty – left as it is"; fi
done
rm -f "$MPDASH_SWITCHING"
log "the real database, its configuration, dumps and access lists are in $real (delete it by hand when nobody needs it)"
log "instance '$MPDASH_INSTANCE' is the demo again; next: unset MPDASH_DEMO (if this shell has it), then $MPDASH_SHARED_DIR/up.sh"
