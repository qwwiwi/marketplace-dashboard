#!/usr/bin/env bash
# Apply db/migrations/NNNN_*.sql in order, each in one transaction, as the DB superuser.
# Applied files are recorded in ops.schema_migration with their sha256; an applied file
# whose content changed stops the run (write a new migration instead).
#
# Usage: deploy/scripts/migrate.sh
#   MPDASH_MIGRATE_REAPPLY=1  apply every file again even if recorded (idempotency check).
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[ -d "$MPDASH_MIGRATIONS_DIR" ] || die "migrations dir missing: $MPDASH_MIGRATIONS_DIR"

ledger_exists() {
  local out
  out="$(echo "select to_regclass('ops.schema_migration') is not null;" | psql_admin -At)"
  [ "$out" = "t" ]
}

recorded_checksum() {
  echo "select checksum from ops.schema_migration where version = '$1';" | psql_admin -At
}

applied=0
skipped=0
files=()
while IFS= read -r f; do
  files+=("$f")
done < <(find "$MPDASH_MIGRATIONS_DIR" -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' | sort)
[ "${#files[@]}" -gt 0 ] || die "no migrations found in $MPDASH_MIGRATIONS_DIR"

for f in "${files[@]}"; do
  version="$(basename "$f")"
  # The name goes into SQL below, so allow only a strict pattern.
  [[ "$version" =~ ^[0-9]{4}_[a-z0-9_]+\.sql$ ]] || die "bad migration file name: $version"
  sum="$(sha256_file "$f")"

  recorded=""
  if ledger_exists; then
    recorded="$(recorded_checksum "$version")"
  fi
  if [ -n "$recorded" ] && [ "$recorded" != "$sum" ]; then
    die "$version was applied with checksum $recorded, file now has $sum – do not edit applied migrations"
  fi
  if [ -n "$recorded" ] && [ "${MPDASH_MIGRATE_REAPPLY:-0}" != "1" ]; then
    skipped=$((skipped + 1))
    continue
  fi

  log "apply $version"
  {
    cat "$f"
    printf '\n'
    printf "insert into ops.schema_migration (version, checksum) values ('%s', '%s') on conflict (version) do update set checksum = excluded.checksum, applied_at = now();\n" \
      "$version" "$sum"
  } | psql_admin -1 -f -
  applied=$((applied + 1))
done

log "migrations: applied $applied, already applied $skipped"
