#!/usr/bin/env bash
# The SQL of scripts/demo-seed.ts (docs/demo-data.md) from stdin into the database of a demo install.
# The deploy lock is held from the check that this is the demo to the end of the SQL: leave-demo.sh cannot
# put an empty real database in its place meanwhile. STOP before the database is opened: nothing came
# over the line, another script works on the install, a switch was cut off, not a demo, unrecorded containers.
#
# Usage: node scripts/demo-seed.ts | ssh root@HOST /srv/mpdash-NAME/src/deploy/shared/load-demo.sh
set -euo pipefail

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

if [ $# -ne 0 ] || [ -t 0 ]; then echo "usage: node scripts/demo-seed.ts | ssh root@HOST $0" >&2; exit 2; fi
[ "$(id -u)" = "0" ] || die "run as root"
# All of it first: a slow line must not hold the lock.
sql="$(mktemp "${TMPDIR:-/tmp}/mpdash-demo.XXXXXX")"
trap 'rm -f "$sql"' EXIT
cat >"$sql"
exec </dev/null
[ -s "$sql" ] || die "no SQL came from demo-seed.ts (its error is above, on your computer) – nothing changed"

take_lock
# Read under the lock: another run may have finished a moment ago.
[ "$(instance_setting "$MPDASH_ROOT" MPDASH_DEMO)" = 1 ] || die "not a demo install (MPDASH_DEMO=1), nothing changed"
switch_pending load-demo.sh
adopt_pending
foreign="$(foreign_resources)"
[ -z "$foreign" ] || die "labelled '$MPDASH_PROJECT' but not recorded by up.sh: $(tr '\n' ' ' <<<"$foreign")– not ours, nothing changed"
# shellcheck disable=SC2119 # the arguments of this script are not for it
psql_admin <"$sql"
log "done: the SQL ran in the database of the demo '$MPDASH_INSTANCE'"
