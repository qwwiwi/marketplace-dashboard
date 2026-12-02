#!/usr/bin/env bash
# Inner part of restore-test.sh: runs INSIDE the throwaway scratch environment (a one-shot
# db-image container on the server, a local temp dir in tests), never against the live
# cluster. Reads a custom-format dump on stdin, restores mpdash's schemas into a fresh
# cluster and compares row counts with the COPY blocks of the dump.
#
#   DRILL_DIR         private work dir (created 700, files 600)
#   DRILL_SOCKET_DIR  private dir for the unix socket (default DRILL_DIR); a short path,
#                     since a socket path is limited to about 100 bytes
# The scratch cluster has no TCP listener at all (listen_addresses ''), its socket lives
# in a 700 dir of this user, and it accepts only peer authentication of this OS user: no
# other local user can connect, even on the machine that holds the age key.
#
# The archive's SQL (defaults, CHECK constraints, triggers, index expressions) runs during
# the restore, and the owner of the file does not prove where it came from. So the
# superuser only creates the scratch database, the roles and the schemas; pg_restore and
# every check after it connect directly as mpdash_drill (LOGIN NOSUPERUSER, peer map
# `drill`). There is no superuser session underneath: RESET ROLE / SET SESSION
# AUTHORIZATION in the archive cannot get superuser rights back.
# Errors of pg_restore go to a private file; the shared output gets a fixed FAIL line.
# Not meant to be run by hand: use deploy/scripts/restore-test.sh.
set -euo pipefail
export LC_ALL=C LANG=C
umask 077

d="${DRILL_DIR:?DRILL_DIR is required}"
mkdir -p "$d"
chmod 700 "$d"
sock="${DRILL_SOCKET_DIR:-$d}"
[ -d "$sock" ] || { echo "FAIL: restore drill – socket dir $sock missing"; exit 1; }
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
[ "$(mode_of "$sock")" = "700" ] || { echo "FAIL: restore drill – socket dir $sock is not 700"; exit 1; }
cat >"$d/in.dump"

su="$(id -un)"
drill_role=mpdash_drill
initdb -D "$d/pg" -U "$su" --auth-local=peer --auth-host=reject --locale=C -E UTF8 >/dev/null
# Peer only: this OS user may log in as itself (superuser, setup) or as mpdash_drill.
printf 'drill %s %s\ndrill %s %s\n' "$su" "$su" "$su" "$drill_role" >"$d/pg/pg_ident.conf"
printf 'local all all peer map=drill\nhost all all 0.0.0.0/0 reject\nhost all all ::/0 reject\n' >"$d/pg/pg_hba.conf"
port=5432
pg_ctl -D "$d/pg" -l "$d/pg.log" -w \
  -o "-p $port -c listen_addresses='' -k $sock -c unix_socket_permissions=0700 -c fsync=off -c wal_level=minimal -c max_wal_senders=0 -c archive_mode=off -c max_wal_size=64MB -c min_wal_size=32MB -c autovacuum=off" start >/dev/null \
  || { echo "FAIL: restore drill – scratch cluster did not start"; exit 1; }
trap 'pg_ctl -D "$d/pg" -m immediate stop >/dev/null 2>&1 || true' EXIT

# Superuser: setup only, never after the archive's SQL has run.
q_su() { psql -X -q -v ON_ERROR_STOP=1 -h "$sock" -p "$port" -U "$su" "$@"; }
# Everything that touches restored objects: a session of mpdash_drill from the start.
q_drill() { psql -X -q -v ON_ERROR_STOP=1 -h "$sock" -p "$port" -U "$drill_role" "$@"; }

# Self-check of the isolation above, from the running server's own view.
iso="$(q_su -d postgres -At -c "
  select current_setting('listen_addresses') = ''
     and not exists (select 1 from pg_hba_file_rules where auth_method not in ('peer', 'reject'));")"
if [ "$iso" = "t" ]; then
  echo "PASS: scratch cluster – no TCP listener, socket dir 700, peer auth only"
else
  echo "FAIL: scratch cluster is reachable over TCP or accepts other authentication"
  exit 1
fi

schemas=(raw core mart ops app)
schema_args=()
for s in "${schemas[@]}"; do schema_args+=(--schema "$s"); done

# Expected rows per table: the data section as SQL, one COPY line per row (COPY text
# format escapes newlines inside values), streamed – no copy of the data on disk.
# Offline: no database connection, nothing of the archive runs here.
pg_restore --data-only "${schema_args[@]}" -f - "$d/in.dump" 2>"$d/list.err" \
  | awk '
      !incopy && /^COPY / { name = $2; n = 0; incopy = 1; next }
      incopy && $0 == "\\." { print name "=" n; incopy = 0; next }
      incopy { n++ }
    ' | tr -d '"' | sort >"$d/expected.counts" \
  || { echo "FAIL: restore drill – dump is not readable"; exit 1; }

q_su -d postgres -c "create role $drill_role login nosuperuser nocreatedb nocreaterole noreplication nobypassrls"
q_su -d postgres -c "create database drill owner $drill_role"
# Roles the restored objects refer to (policies); grants are skipped (--no-acl).
for r in mpdash_owner mpdash_sync mpdash_app mpdash_read; do q_su -d postgres -c "create role $r nologin nosuperuser"; done
for s in "${schemas[@]}"; do q_su -d drill -c "create schema $s authorization $drill_role"; done
q_su -d drill -At -c "select rolsuper from pg_roles where rolname = '$drill_role'" | grep -qx f \
  || { echo "FAIL: restore drill – $drill_role is a superuser"; exit 1; }

# --no-owner: every object belongs to mpdash_drill, an ALTER ... OWNER TO in the archive
# cannot fail the drill. WAL is minimal and small (above): the tmpfs holds data, not WAL.
pg_restore --exit-on-error --no-acl --no-owner -h "$sock" -p "$port" -U "$drill_role" -d drill \
  "${schema_args[@]}" "$d/in.dump" >"$d/restore.out" 2>"$d/restore.err" \
  || { echo "FAIL: restore drill – pg_restore failed"; exit 1; }

q_drill -d drill -At -c "
  select n.nspname || '.' || c.relname || '=' ||
         (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('raw', 'core', 'mart', 'ops', 'app') and c.relkind in ('r', 'p')
  order by 1;" 2>"$d/count.err" | sort >"$d/restored.counts" \
  || { echo "FAIL: restore drill – row count query failed"; exit 1; }

tables="$(wc -l <"$d/expected.counts" | tr -d ' ')"
rows="$(awk -F= '{s += $2} END {print s + 0}' "$d/expected.counts")"
if [ "$tables" -gt 0 ] && cmp -s "$d/expected.counts" "$d/restored.counts"; then
  echo "PASS: restore drill – $tables tables, $rows rows, counts equal to the dump"
else
  echo "FAIL: restore drill – restored row counts differ from the dump, or no tables"
  diff "$d/expected.counts" "$d/restored.counts" || true
  exit 1
fi
