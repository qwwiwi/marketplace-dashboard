#!/usr/bin/env bash
# Change a demo install (MPDASH_DEMO=1) over to real marketplace data. Demo and real data never
# share a database, so the demo database is put aside whole and up.sh starts an empty one:
#   0. STOP before any change: not a demo, unrecorded containers, and what the source of the data needs:
#      MPDASH_OZON_SOURCE=api – the keys of the enabled marketplaces;
#      ingest (--outbox DIR, or the lines of stack.env) – no key, but a directory of a collector that the
#      worker can read and that holds no trial data (outbox-check.py);
#      directories on two disks; not enough memory or disk for the up.sh that follows;
#   1. the source and the directory are written to stack.env; the demo has no worker and ignores them;
#   2. the containers of this instance are removed (recorded ones; Caddy, firewall, domains, secrets
#      and the other instances stay). STOP if Docker does not answer or still has one of the project;
#   3. data/db, data/db-config, the dumps in backups/ and the access lists of stack.env (a copy) go to
#      demo-<time>/ in the same root. Nothing is deleted;
#   4. last of all the record says MPDASH_DEMO=0. Interrupted before that, the install is still a
#      demo and no worker can start: run the script again (up.sh refuses until then).
# Accounts, access lists and API keys of the demo stay in the old database: create them again
# (docs/demo-to-ingest.md). The way back: return-to-demo.sh.
#
# Usage: sudo deploy/shared/leave-demo.sh [--outbox DIR], then up.sh
#   --outbox DIR: Ozon data from the directory of a collector (docs/ozon-ingest.md)
set -euo pipefail
# The caller's stdin may be the rest of a block of commands (ssh HOST bash -s): nothing here may read it.
exec </dev/null

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

case "$#:${1:-}" in
  0:) ;;
  2:--outbox) ;;
  *) echo "usage: $0 [--outbox DIR]" >&2; exit 2 ;;
esac
[ "$(id -u)" = "0" ] || die "run as root"
[ -z "$MPDASH_MARKETPLACES_ERROR" ] || die "$MPDASH_MARKETPLACES_ERROR. Nothing changed"
take_lock
adopt_pending
switch_pending leave-demo.sh
# Read under the lock: another run may have finished a moment ago.
if [ "$(instance_setting "$MPDASH_ROOT" MPDASH_DEMO)" != 1 ]; then
  if [ -f "$MPDASH_SWITCHING" ]; then
    rm -f "$MPDASH_SWITCHING"
    log "the run that was cut off had finished: instance '$MPDASH_INSTANCE' is not a demo any more; next: $MPDASH_SHARED_DIR/up.sh"
    exit 0
  fi
  die "instance '$MPDASH_INSTANCE' is not a demo – nothing changed"
fi
if [ $# -eq 2 ]; then MPDASH_OZON_SOURCE=ingest MPDASH_OUTBOX_HOST_DIR="$2"; fi
check_ozon_source
[ -z "$MPDASH_SOURCE_ERROR" ] || die "$MPDASH_SOURCE_ERROR. Nothing changed"
if [ "$MPDASH_INGEST" = 1 ]; then
  batches="$(python3 -I "$MPDASH_SHARED_DIR/outbox-check.py" "$MPDASH_OUTBOX_HOST_DIR" "$MPDASH_OUTBOX_GID")" \
    || die "${batches:-the check of $MPDASH_OUTBOX_HOST_DIR failed}. Nothing changed"
  [ "$batches" != 0 ] || log "WARNING: no data in $MPDASH_OUTBOX_HOST_DIR yet – the cabinet will be empty until the collector sends some"
else
  for f in ${MPDASH_MARKET_SECRETS[@]+"${MPDASH_MARKET_SECRETS[@]}"}; do
    if [ ! -s "$MPDASH_SECRETS_DIR/$f" ] || [ -L "$MPDASH_SECRETS_DIR/$f" ]; then
      die "$MPDASH_SECRETS_DIR/$f missing or empty – put the marketplace keys there first (docs/deploy-shared.md, step 3). Nothing changed"
    fi
  done
fi
foreign="$(foreign_resources)"
[ -z "$foreign" ] || die "labelled '$MPDASH_PROJECT' but not recorded by up.sh: $(tr '\n' ' ' <<<"$foreign")– not ours, nothing changed"
one_disk "$MPDASH_DATA_DIR/db" "$MPDASH_DATA_DIR/db-config" "$MPDASH_DATA_DIR" "$MPDASH_BACKUP_DIR"
# no_room – what the preflight of the next up.sh would refuse, as it will run: real data needs memory for the
# worker too, and the demo gives back only what it really uses.
no_room() (
  ok() { :; }
  warn() { :; }
  bad() { echo "$*; "; }
  # shellcheck disable=SC2034 # read by check_capacity
  images_tar="" archive_kb=0
  MPDASH_DEMO=0
  settle_memory
  check_capacity "$(own_usage_mb)"
)
# After a cut the demo is down already: the repeat has to finish, up.sh checks again.
if [ ! -f "$MPDASH_SWITCHING" ]; then
  short="$(no_room | tr '\n' ' ')"
  [ -z "$short" ] || die "not enough free memory or disk for real data on this server: ${short}see docs/demo-to-ingest.md, step 1. Nothing changed, the demo goes on"
fi

if [ "$MPDASH_INGEST" = 1 ]; then
  set_env_lines <<<"MPDASH_OZON_SOURCE=ingest
MPDASH_OUTBOX_HOST_DIR=$MPDASH_OUTBOX_HOST_DIR"
  log "source of the Ozon data recorded: $MPDASH_OUTBOX_HOST_DIR ($batches batches, readable for the group $MPDASH_OUTBOX_GID)"
fi
umask 077
begin_switch "script leave-demo.sh"
remove_containers
aside="$(find "$MPDASH_ROOT" -maxdepth 1 -type d -name 'demo-*' -newer "$MPDASH_STATE_DIR/instance" | sort | tail -n 1)"
aside="${aside:-$MPDASH_ROOT/demo-$(date -u +%Y%m%dT%H%M%SZ)}"
put_aside "$aside"
MPDASH_DEMO=0
write_instance
rm -f "$MPDASH_SWITCHING"
log "demo database, its configuration, dumps and access lists are in $aside (delete it by hand when nobody needs it; the way back, $MPDASH_SHARED_DIR/return-to-demo.sh, needs it)"
log "instance '$MPDASH_INSTANCE' is no longer a demo; next: unset MPDASH_DEMO (if this shell has it), then $MPDASH_SHARED_DIR/up.sh – it starts an empty database and the worker"
log "then create the accounts and access lists again (docs/demo-to-ingest.md); MPDASH_MCP_ALLOWED_USERS in stack.env still names the demo accounts"
