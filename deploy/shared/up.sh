#!/usr/bin/env bash
# Bring up (or update) the compose project `mpdash` on the system Docker daemon. Idempotent:
# existing dirs, secrets and data are kept, only owners / modes are corrected.
#   0. one run at a time (flock); STOP before any change on: `mpdash` containers / networks not
#      recorded by an earlier run, a missing stack.env next to an existing database, the
#      disk watchdog's stop flag, cron not active;
#   1. preflight.sh (read-only) must PASS;
#   2. docker compose: reused if present, else compose-plugin.sh (pinned file copy);
#   3. /srv/mpdash (root 0700): data/db, data/db-config, secrets, state, images, backups;
#      host isolation mpdash-fw.sh install (MPDASH-FW rules for br-mpd*, mpdash-fw.service, drop-in
#      docker.service.d/mpdash-fw.conf: docker.service requires mpdash-fw.service) – before any
#      container starts; STOP in step 0 if MPDASH-FW, the unit or the drop-in exist and are not ours;
#   4. secrets generated on the host, never printed; each file 0600, owned by its reader;
#   5. app image: tar sha256 checked, the tar must name exactly mpdash-app:<tag>, `docker load`
#      must report exactly that, its id is recorded in state/images-owned; upstream images
#      pulled; db-config seeded once from the image;
#   6. db up -> existing database: the running services listed (STOP if that fails, before any
#      stop) and stopped, pg_dump, trial restore into mpdash_restore_check with equal row
#      counts in our schemas -> `worker migrate` (a STOP up to here starts the stopped
#      services of the previous version again, but only on an unchanged migration ledger: after a
#      part of the files they stay stopped and the next commands are printed) -> role passwords ->
#      all up; mcp stopped and removed when disabled; ids of the project recorded; stop flag read again (worker stopped);
#   7. retention (app images only by recorded id, last 2 archives / dumps), disk watchdog cron
#      file (cron must be active);
#   8. the bot on its own (bounded wait, after the watchdog), then smoke.sh.
# A second install on the host: MPDASH_INSTANCE=NAME MPDASH_PORT_BASE=PORT for the first run, then
# remembered (lib.sh); MPDASH_DEMO=1 = no marketplace keys, no worker; MPDASH_MARKETPLACES=ozon (or wb) =
# only that marketplace and its keys. A later change of the list: the line in stack.env, then this script –
# it recreates every service that reads it, and bot-up.sh refuses until then. Nothing here restarts or stops
# docker.service: mpdash-fw.sh runs daemon-reload, enable and start of its own oneshot unit.
# Caddy is a separate step (caddy-add.sh), after this one passed.
#
# Usage: sudo deploy/shared/up.sh [--images /srv/mpdash/images/mpdash-app-<tag>.tar]
#          [--web-domain cabinet.example.com --mcp-domain mcp.example.com]
#   The domains are needed once: they are kept in stack.env (MPDASH_WEB_DOMAIN, MPDASH_MCP_DOMAIN).
set -euo pipefail
# The caller's stdin may be the rest of a block of commands (ssh HOST bash -s): nothing here may read it.
exec </dev/null

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

images_tar="" web_domain="" mcp_domain=""
while [ $# -gt 0 ]; do
  case "$1" in
    --images) images_tar="${2:-}"; shift 2 ;;
    --web-domain) web_domain="${2:-}"; shift 2 ;;
    --mcp-domain) mcp_domain="${2:-}"; shift 2 ;;
    *) echo "usage: $0 [--images TAR] [--web-domain HOST --mcp-domain HOST]" >&2; exit 2 ;;
  esac
done
pre_args=()
[ -z "$images_tar" ] || pre_args=(--images "$images_tar")

[ "$(id -u)" = "0" ] || die "run as root"
[ -z "$MPDASH_MARKETPLACES_ERROR" ] || die "$MPDASH_MARKETPLACES_ERROR. Nothing changed"
take_lock
adopt_pending
switch_pending up.sh

# --- 0. refusals before anything changes ---------------------------------------------------------
foreign="$(foreign_resources)"
[ -z "$foreign" ] || die "labelled '$MPDASH_PROJECT' but not recorded by up.sh: $(tr '\n' ' ' <<<"$foreign")– not ours, nothing changed"
if db_exists && [ ! -s "$MPDASH_ENV_FILE" ]; then
  die "database in $MPDASH_DATA_DIR/db exists but $MPDASH_ENV_FILE is missing or empty – restore it; new keys would lock the data out. Nothing changed"
fi
# Domains: from the arguments, else from stack.env of an earlier run.
if [ -s "$MPDASH_ENV_FILE" ]; then
  [ -n "$web_domain" ] || web_domain="$(grep -m1 '^MPDASH_WEB_DOMAIN=' "$MPDASH_ENV_FILE" | cut -d= -f2- || true)"
  [ -n "$mcp_domain" ] || mcp_domain="$(grep -m1 '^MPDASH_MCP_DOMAIN=' "$MPDASH_ENV_FILE" | cut -d= -f2- || true)"
fi
require_domains "$web_domain" "$mcp_domain"
[ ! -e "$MPDASH_WATCHDOG_FLAG" ] || die "the watchdog stopped this install: $(cat "$MPDASH_WATCHDOG_FLAG"). Repair that cause, remove $MPDASH_WATCHDOG_FLAG, then run up.sh again. Nothing changed"
cron_check "nothing changed"
# Until the directories, the record and our copy of the bot token below exist: of two installs at once
# the second sees the first.
host_lock
conflicts="$(instance_conflicts "$web_domain" "$mcp_domain")"
[ -z "$conflicts" ] || die "$conflicts – nothing changed"
fw="$("$MPDASH_SHARED_DIR/mpdash-fw.sh" status 2>&1)" || die "mpdash-fw: $fw – nothing changed"
unisolated="$(unisolated_networks)"
[ -z "$unisolated" ] || die "networks of project $MPDASH_PROJECT not on a $MPDASH_BRIDGE_GLOB bridge (created before the fixed bridge names): $(tr '\n' ' ' <<<"$unisolated")– mpdash-fw would not cover them; rollback.sh, then up.sh. Nothing changed"

# --- 1. preflight -----------------------------------------------------------------------------
"${MPDASH_PREFLIGHT:-$MPDASH_SHARED_DIR/preflight.sh}" ${pre_args[@]+"${pre_args[@]}"} || die "preflight failed – nothing changed"

# --- 2. compose plugin ------------------------------------------------------------------------
if ! docker compose version >/dev/null 2>&1; then
  "$MPDASH_SHARED_DIR/compose-plugin.sh"
fi

# --- 3. directories -------------------------------------------------------------------------
umask 077
for d in "$MPDASH_ROOT" "$MPDASH_DATA_DIR" "$MPDASH_DATA_DIR/db" "$MPDASH_DATA_DIR/db-config" "$MPDASH_SECRETS_DIR" "$MPDASH_STATE_DIR" "$MPDASH_IMAGES_DIR" "$MPDASH_BACKUP_DIR"; do
  [ -L "$d" ] && die "$d is a symlink"
  if [ ! -d "$d" ]; then mkdir -m 700 "$d"; log "created $d"; fi
done
for d in "$MPDASH_ROOT" "$MPDASH_SECRETS_DIR" "$MPDASH_STATE_DIR" "$MPDASH_IMAGES_DIR" "$MPDASH_BACKUP_DIR"; do chown 0:0 "$d"; chmod 700 "$d"; done
# put_secret NAME – fix owner / mode of an existing secret file.
put_secret() {
  local p="$MPDASH_SECRETS_DIR/$1" uid
  uid="$(mpdash_secret_uid "$1")"
  [ -L "$p" ] && die "$p is a symlink"
  chown "$uid:$uid" "$p"
  chmod 600 "$p"
}
# copied_secret NAME SOURCE – a copy of the owner's file SOURCE for another reader uid (one file
# cannot belong to two uids); kept in sync on every run.
copied_secret() {
  local p="$MPDASH_SECRETS_DIR/$1" src="$MPDASH_SECRETS_DIR/$2" tmp
  if ! { [ -s "$src" ] && [ ! -L "$src" ]; }; then die "owner secret $2 missing, empty or a symlink (docs/deploy-shared.md step 3)"; fi
  tmp="$(mktemp "$MPDASH_SECRETS_DIR/.$1.XXXXXX")"
  cat "$src" >"$tmp"
  if [ -f "$p" ] && cmp -s "$tmp" "$p"; then rm -f "$tmp"; else put_in_place "$tmp" "$p"; log "wrote $p"; fi
}
write_instance
# The web app's copy of the bot token says which bot this install runs, until the next up.sh.
copied_secret web-telegram-bot.token telegram-bot.token
put_secret web-telegram-bot.token
host_unlock

# --- 3b. host isolation before any container of the project starts ---------------------------
# MPDASH-FW in INPUT / PREROUTING for br-mpd* (IPv4, IPv6), recorded in state/fw-installed;
# mpdash-fw.service (hash in state/fw-unit-installed) puts it back at boot before docker.service;
# the docker.service drop-in (hash in state/fw-dropin-installed) keeps Docker down if it fails.
"$MPDASH_SHARED_DIR/mpdash-fw.sh" install
db_existed=0
if db_exists; then db_existed=1; fi

# --- 4. secrets ---------------------------------------------------------------------------
# new_secret NAME – random value, only if the file is missing or empty.
new_secret() {
  local p="$MPDASH_SECRETS_DIR/$1" tmp
  if [ -s "$p" ]; then return 0; fi
  tmp="$(mktemp "$MPDASH_SECRETS_DIR/.$1.XXXXXX")"
  openssl rand -hex 32 >"$tmp"
  put_in_place "$tmp" "$p"
  log "created $p"
}
# derived_secret NAME KEY – value of KEY from stack.env (kept in sync on every run).
derived_secret() {
  local p="$MPDASH_SECRETS_DIR/$1" tmp
  tmp="$(mktemp "$MPDASH_SECRETS_DIR/.$1.XXXXXX")"
  env_value "$2" >"$tmp"
  if [ -f "$p" ] && cmp -s "$tmp" "$p"; then rm -f "$tmp"; else put_in_place "$tmp" "$p"; log "wrote $p"; fi
}

if [ ! -s "$MPDASH_ENV_FILE" ]; then
  gen="$MPDASH_SECRETS_DIR/.generated.$$"
  tmp="$(mktemp "$MPDASH_SECRETS_DIR/.stack.env.XXXXXX")"
  trap 'rm -f "$gen" "$tmp"' EXIT
  script="$MPDASH_REPO_DIR/deploy/scripts/gen-stack-secrets.cjs"
  if command -v node >/dev/null 2>&1 && [ "$(node -v | sed 's/^v//' | cut -d. -f1)" -ge 16 ]; then
    node - "$gen" <"$script"
  else
    # Same pinned image as deploy/scripts/gen-secrets.sh; no network, no log, read-only.
    docker run --rm -i --network none --log-driver none --read-only --cap-drop ALL \
      --security-opt no-new-privileges:true -v "$MPDASH_SECRETS_DIR:/out" \
      "node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5" \
      node - "/out/$(basename "$gen")" <"$script"
  fi
  [ -s "$gen" ] || die "secret generator wrote nothing"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" =~ ^([A-Z0-9_]+)=GENERATED$ ]]; then
      key="${BASH_REMATCH[1]}"
      value="$(grep -m1 "^${key}=" "$gen" | cut -d= -f2- || true)"
      [ -n "$value" ] || die "generator returned no value for $key"
      printf '%s=%s\n' "$key" "$value" >>"$tmp"
    elif [[ "$line" = MPDASH_MARKETPLACES=* ]]; then
      echo "MPDASH_MARKETPLACES=$MPDASH_MARKETPLACES" >>"$tmp"
    else
      printf '%s\n' "$line" >>"$tmp"
    fi
  done <"$MPDASH_SHARED_DIR/env.example"
  chmod 600 "$tmp"
  put_in_place "$tmp" "$MPDASH_ENV_FILE"
  rm -f "$gen"
  trap - EXIT
  log "created $MPDASH_ENV_FILE (values not printed)"
fi

set_env_lines < <(printf '%s\n' "MPDASH_WEB_DOMAIN=$web_domain" "MPDASH_MCP_DOMAIN=$mcp_domain"; instance_env)
# App image tag from the tar name mpdash-app-<tag>.tar, kept in stack.env.
if [ -n "$images_tar" ]; then
  tag="$(basename "$images_tar")"
  [[ "$tag" =~ ^mpdash-app-([A-Za-z0-9._-]+)\.tar$ ]] || die "images tar must be named mpdash-app-<tag>.tar"
  set_env MPDASH_APP_TAG "${BASH_REMATCH[1]}"
fi
tag="$(env_value MPDASH_APP_TAG)"
if ! { [ "$tag" != "CHANGE_ME_BUILD_TAG" ] && [ -n "$tag" ]; }; then die "no app image tag: pass --images mpdash-app-<tag>.tar"; fi
# Edge secret: Caddy sends it (caddy-add.sh), api / mcp / web answer 404 without it.
if ! grep -qE '^MPDASH_EDGE_SECRET=[A-Za-z0-9]{32,}$' "$MPDASH_ENV_FILE"; then
  set_env MPDASH_EDGE_SECRET "$(openssl rand -hex 32)"
  log "MPDASH_EDGE_SECRET written to $MPDASH_ENV_FILE (value not printed)"
fi

for role in "${MPDASH_LOGIN_ROLES[@]}"; do new_secret "db-$role.password"; done
new_secret mcp-log.key
derived_secret db-supabase_admin.password POSTGRES_PASSWORD
derived_secret web-anon.key ANON_KEY
# Login by Telegram in the web app: GoTrue admin key (and the bot token, step 3).
derived_secret web-service-role.key SERVICE_ROLE_KEY
for f in "${MPDASH_SECRET_FILES[@]}" "${MPDASH_OWNER_SECRETS[@]}"; do
  [ -s "$MPDASH_SECRETS_DIR/$f" ] || die "secret $f missing"
  put_secret "$f"
done
log "secrets: ${#MPDASH_SECRET_FILES[@]} generated + ${#MPDASH_OWNER_SECRETS[@]} owner files, 0600, owners set"

# --- 5. images ----------------------------------------------------------------------------
host_lock
if [ -n "$images_tar" ]; then
  want="$(awk '{print $1; exit}' "$images_tar.sha256")"
  got="$(sha256_file "$images_tar")"
  if ! { [ -n "$want" ] && [ "$want" = "$got" ]; }; then die "sha256 of $images_tar does not match $images_tar.sha256"; fi
  # Only the expected image: manifest.json (and the OCI index, if any) must name exactly
  # mpdash-app:<tag>, and `docker image load` must report exactly that.
  python3 -I "$MPDASH_SHARED_DIR/image-tar-check.py" "$images_tar" "mpdash-app:$tag" \
    || die "$images_tar does not hold exactly mpdash-app:$tag – not loaded"
  # A tag is one commit. Loading it again would move the tag of an instance that runs it to another id.
  used_by="$(tag_used_by "$tag")"
  if [ -n "$used_by" ] && docker image inspect "mpdash-app:$tag" >/dev/null 2>&1; then
    log "mpdash-app:$tag is loaded and used by instance '$used_by' – the same image is used, nothing loaded"
  else
    out="$(docker image load -i "$images_tar")"
    { [ "$(grep -c . <<<"$out")" = 1 ] && grep -qxF "Loaded image: mpdash-app:$tag" <<<"$out"; } \
      || die "docker image load reported '$out', want exactly 'Loaded image: mpdash-app:$tag'"
    log "loaded $images_tar (sha256 ok, only mpdash-app:$tag)"
  fi
fi
docker image inspect "mpdash-app:$tag" >/dev/null 2>&1 || die "image mpdash-app:$tag not loaded"
# Image ids this script loaded, oldest first: the only images retention may ever remove.
images_owned="$MPDASH_STATE_DIR/images-owned"
cur_id="$(docker image inspect --format '{{.Id}}' "mpdash-app:$tag")"
if [ -n "$images_tar" ]; then
  { if [ -f "$images_owned" ]; then grep -vxF "$cur_id" "$images_owned" || true; fi; echo "$cur_id"; } >"$images_owned.tmp"
  mv -f "$images_owned.tmp" "$images_owned"
fi
host_unlock
compose pull --quiet db auth rest api-gw

# db-config = the image's /etc/postgresql-custom: postgresql.conf includes its files and
# pgsodium writes its key there (supabase/postgres 17.6.1.136 Dockerfile-17). An empty bind
# would hide them, so it is seeded once from the image, owners and modes kept.
cfg="$MPDASH_DATA_DIR/db-config"
if [ -z "$(ls -A "$cfg")" ]; then
  db_image="$(awk '$1 == "image:" && $2 ~ /^supabase\/postgres:/ {print $2; exit}' "$MPDASH_COMPOSE_FILE")"
  [ -n "$db_image" ] || die "no supabase/postgres image in $MPDASH_COMPOSE_FILE"
  # Into a directory of its own and then renamed: a killed copy must not pass for a seeded one.
  rm -rf -- "$cfg.new"
  mkdir -m 700 "$cfg.new"
  docker run --rm --network none --log-driver none --entrypoint tar "$db_image" -C /etc/postgresql-custom -cf - . \
    | tar -C "$cfg.new" --numeric-owner -xpf -
  if ! { [ -f "$cfg.new/supautils.conf" ] && [ -f "$cfg.new/read-replica.conf" ] && [ -d "$cfg.new/conf.d" ]; }; then die "seeding $cfg from $db_image failed (supautils.conf / read-replica.conf / conf.d missing)"; fi
  rmdir "$cfg"
  mv "$cfg.new" "$cfg"
  log "seeded $cfg from $db_image"
fi

# --- 6. database, backup, migrations, role passwords, everything --------------------------------
# From here the project has containers and networks: record their ids on any exit.
begin_docker
compose up -d --wait db

# psql_on DB ARGS... – psql as supabase_admin on database DB of the db container, no stdin.
psql_on() { compose exec -T db psql -X -q -v ON_ERROR_STOP=1 -h localhost -U supabase_admin -d "$1" "${@:2}" </dev/null; }
# row_counts DB – "schema.table count" of every table in our schemas, sorted (exact count(*)).
row_counts() {
  psql_on "$1" -At -c "select format('%s.%s %s', n.nspname, c.relname,
      (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p') and n.nspname in ('raw', 'core', 'mart', 'app', 'ops') order by 1"
}
MPDASH_RESTORE_DB=mpdash_restore_check
scratch_drop() { psql_on postgres -c "drop database if exists $MPDASH_RESTORE_DB with (force)"; }

# new_dump_name – a dump path nobody uses: the UTC second, then _02, _03 … while a dump or a part of
# one with that name exists. Creating NAME.part reserves it. The names sort by age (LC_ALL=C).
new_dump_name() {
  local base n f
  base="$MPDASH_BACKUP_DIR/pre-migrate-$(date -u +%Y%m%dT%H%M%SZ)" || return 1
  for n in "" _0{2..9} _{10..99}; do
    f="$base$n.dump"
    if [ ! -e "$f" ] && ( set -o noclobber; : >"$f.part" ) 2>/dev/null; then printf '%s\n' "$f"; return 0; fi
  done
  return 1
}

# backup_db – verified pg_dump before migrations touch an existing database: the dump is restored
# into the scratch database mpdash_restore_check (same container) and the row counts of every
# table in raw / core / mart / app / ops must equal the live ones; the scratch database is dropped after.
backup_db() {
  local f part list db_kb free_kb old keep live scratch errs
  db_kb="$(du -sk "$MPDASH_DATA_DIR/db" | awk '{print $1}')"
  free_kb="$(df -Pk "$MPDASH_BACKUP_DIR" | awk 'NR == 2 {print $4}')"
  # The dump and the scratch copy of the database, each at most the size of the cluster.
  [ "$free_kb" -gt $(( 2 * db_kb + MPDASH_WATCHDOG_MIN_FREE_GB * 1048576 )) ] \
    || die "not enough space for a dump and a scratch restore of the database (2 × ${db_kb} KiB) – migrations NOT run"
  f="$(new_dump_name)" || die "cannot create a new dump file in $MPDASH_BACKUP_DIR – migrations NOT run"
  part="$f.part" list="$f.list" live="$f.counts-live" scratch="$f.counts-restored" errs="$f.restore-errors"
  compose exec -T db pg_dump -h localhost -U supabase_admin -d postgres -Fc >"$part" || die "pg_dump failed – migrations NOT run"
  [ -s "$part" ] || die "pg_dump wrote nothing – migrations NOT run"
  compose exec -T db pg_restore --list <"$part" >"$list" || die "the dump does not read back (pg_restore --list) – migrations NOT run"
  [ "$(grep -cv '^;' "$list" || true)" -gt 0 ] || die "the dump lists no objects – migrations NOT run"
  rm -f "$list"
  # Trial restore. Errors on Supabase objects that cannot be recreated in a second database
  # (event triggers, extensions bound to postgres) are expected; the row counts decide.
  scratch_drop || die "cannot drop an old $MPDASH_RESTORE_DB – migrations NOT run"
  psql_on postgres -c "create database $MPDASH_RESTORE_DB" || die "cannot create $MPDASH_RESTORE_DB – migrations NOT run"
  if ! compose exec -T db pg_restore -h localhost -U supabase_admin -d "$MPDASH_RESTORE_DB" <"$part" 2>"$errs"; then
    log "trial restore: pg_restore reported $(grep -c 'error:' "$errs" || true) errors (kept in $errs); row counts decide"
  fi
  row_counts postgres >"$live" || { scratch_drop || true; die "cannot count the rows of the live database – migrations NOT run"; }
  row_counts "$MPDASH_RESTORE_DB" >"$scratch" || { scratch_drop || true; die "cannot count the rows of $MPDASH_RESTORE_DB – migrations NOT run"; }
  scratch_drop || log "drop of $MPDASH_RESTORE_DB failed – drop it by hand: drop database $MPDASH_RESTORE_DB"
  if [ ! -s "$live" ] || ! cmp -s "$live" "$scratch"; then
    log "trial restore differs from the live database (raw / core / mart / app / ops, '<' live, '>' restored):"
    diff "$live" "$scratch" | grep '^[<>]' >&2 || true
    rm -f "$part"
    die "the dump does not restore to the same rows – migrations NOT run; nothing migrated, the live database is unchanged"
  fi
  log "trial restore into $MPDASH_RESTORE_DB: $(grep -c . "$live") tables in raw / core / mart / app / ops, same row counts; scratch dropped"
  rm -f "$live" "$scratch"
  [ -s "$errs" ] || rm -f "$errs"
  # ln, not mv: an existing dump is never replaced.
  ln "$part" "$f" || die "cannot publish the dump as $f – migrations NOT run"
  rm -f "$part"
  sha256sum "$f" >"$f.sha256"
  run_dump="$f"
  # The dump of this run stays, and that of an incomplete migration until the migrations are through.
  keep="$(incomplete dump)"
  find "$MPDASH_BACKUP_DIR" -maxdepth 1 -type f -name 'pre-migrate-*.dump' | LC_ALL=C sort -r | tail -n +3 | while IFS= read -r old; do
    if [ "$old" = "$keep" ] || [ "$old" = "$f" ]; then continue; fi
    rm -f -- "$old" "$old.sha256" "$old.restore-errors"
  done
  log "backup: $f (verified by a trial restore; restore: docs/deploy-shared.md)"
}
# ledger – "version sha256" of every applied migration file (ops.schema_migration); nothing for a
# database without the table; fails if it cannot be read.
ledger() {
  local has
  has="$(psql_on postgres -At -c "select to_regclass('ops.schema_migration') is not null")" || return 1
  case "$has" in
    t) psql_on postgres -At -c "select version || ' ' || checksum from ops.schema_migration order by 1" ;;
    f) : ;;
    *) return 1 ;;
  esac
}
# no_migration_yet – the ledger has no entry AND none of our schemas has a table. Both queries must
# answer: if one fails, the database counts as one with data.
no_migration_yet() {
  local applied tables
  applied="$(ledger)" && [ -z "$applied" ] && tables="$(row_counts postgres)" && [ -z "$tables" ]
}
# state/migrate-incomplete – an earlier run changed the database and did not finish: the dump made
# before it, the services it stopped and the ledger they ran on ("key value" lines).
MPDASH_INCOMPLETE="$MPDASH_STATE_DIR/migrate-incomplete"
incomplete() { if [ -f "$MPDASH_INCOMPLETE" ]; then sed -n "s/^$1 //p" "$MPDASH_INCOMPLETE"; fi; }
ledger_line() { tr '\n' '|' <<<"$ledger_before"; }

# restart_previous – on a STOP in the dump gate or in `worker migrate` the services of the previous
# version that ran before the deploy start again instead of staying stopped. A migration file is
# one transaction, but the files before the failed one stay applied: the previous version starts
# only if the ledger is the one it ran on, else hold_stopped.
previous_running="" run_dump="" ledger_before="" migrating=0
default_services="worker api web"
if [ "$MPDASH_DEMO" = 1 ]; then default_services="api web"; fi   # compose has no worker to start
migrate_out="$MPDASH_STATE_DIR/migrate.log"
restart_previous() {
  local after="" applied="" failed="" v
  if [ "$migrating" -eq 1 ]; then
    if ! after="$(ledger)"; then
      hold_stopped "the migration ledger cannot be read after the failure – which files were applied is unknown"
      return 0
    fi
    applied="$(comm -13 <(sort <<<"$ledger_before") <(sort <<<"$after") | awk 'NF {print $1}' | tr '\n' ' ')"
    # The last file the worker started that is not in the ledger.
    v="$(sed -nE 's/.*"event":"migrate\.apply","version":"([0-9a-z_.]+)".*/\1/p' "$migrate_out" | tail -n 1)" || v=""
    if [ -n "$v" ] && ! grep -qF "$v " <<<"$after"; then failed="$v"; fi
    if [ "$after" != "$ledger_before" ]; then
      hold_stopped "the database is CHANGED: a part of the migrations is applied" "${applied% }" "$failed"
      return 0
    fi
    log "migrations: ledger unchanged, nothing applied; failed: ${failed:-unknown, see the output above}"
  fi
  if [ -f "$MPDASH_INCOMPLETE" ]; then
    hold_stopped "an earlier run applied a part of the migrations and they are still not complete" "" "$failed"
    return 0
  fi
  [ -n "$previous_running" ] || return 0
  # shellcheck disable=SC2086 # one service name per word
  if compose --profile mcp start $previous_running; then
    log "migrations not applied – services of the previous version started again: $previous_running"
  else
    log "restart of the previous version failed – start them by hand: compose --profile mcp start $previous_running"
  fi
}
# hold_stopped REASON [APPLIED FAILED] – worker, api, mcp and web read the changed tables: they stay
# stopped. Records the dump to go back to (the first one, not that of a rerun), prints what to do.
hold_stopped() {
  local dump services dc
  if [ ! -f "$MPDASH_INCOMPLETE" ]; then
    printf 'dump %s\nservices %s\nledger %s\n' "$run_dump" "${previous_running% }" "$(ledger_line)" >"$MPDASH_INCOMPLETE" \
      || log "cannot write $MPDASH_INCOMPLETE – keep $run_dump by hand"
  fi
  dump="$(incomplete dump)" services="$(incomplete services)"
  dump="${dump:-$run_dump}" services="${services:-$default_services}"
  dc="docker compose -p $MPDASH_PROJECT -f $MPDASH_COMPOSE_FILE --env-file $MPDASH_ENV_FILE"
  log "$1"
  [ -z "${2:-}" ] || log "applied: $2"
  [ -z "${3:-}" ] || log "failed: $3"
  log "$services of the previous version stay stopped: they must not run on this database"
  cat >&2 <<NEXT
Next, one of the two (docs/deploy-shared.md, step 12):
 1. Repair the cause (the error is above and in $migrate_out) and rerun; applied files are skipped:
      $MPDASH_SHARED_DIR/up.sh${images_tar:+ --images $images_tar}
 2. Go back to the previous version: restore the dump made before the migrations, then start the
    stopped services. The whole restore is one transaction and begins only when its SQL is
    complete: on any error the database stays as it is now and nothing starts; repeat the command
    after the repair. Changes made after the dump are lost.
      { echo 'begin; drop schema if exists raw, core, mart, app, ops cascade;' \\
          && $dc exec -T db pg_restore --clean --if-exists -f - <$dump && echo "commit; select 'restore complete';"; } >$dump.sql \\
        && tail -n 9 $dump.sql | grep -q '^-- PostgreSQL database dump complete' \\
        && $dc --profile mcp stop worker api mcp web auth rest \\
        && $dc exec -T db psql -X -q -v ON_ERROR_STOP=1 -h localhost -U supabase_admin -d postgres -f - <$dump.sql | grep -q 'restore complete' \\
        && rm $dump.sql $MPDASH_INCOMPLETE \\
        && $dc --profile mcp start auth rest $services
NEXT
}
if [ "$db_existed" -eq 1 ] && no_migration_yet; then
  log "no migration applied yet (a first start that was cut off) – nothing to back up, it goes on"
  db_existed=0
fi
if [ "$db_existed" -eq 1 ]; then
  # The writers of the previous version stop first: the live row counts must stay those of the
  # dump until the trial restore is compared (they start again with `compose up` below).
  # Without this list a later STOP could not start them again: no list, nothing is stopped.
  previous_running="$(compose --profile mcp ps --services --status running worker api mcp web | awk 'NF' | tr '\n' ' ')" \
    || die "cannot list the running services (compose ps) – nothing stopped, migrations NOT run; check docker, then rerun"
  trap 'restart_previous; record_resources' EXIT
  compose --profile mcp stop worker api mcp web
  log "worker, api, mcp, web of the previous version stopped for the dump (on a STOP they start again if no migration was applied)"
  ledger_before="$(ledger)" || die "cannot read the migration ledger (ops.schema_migration) – migrations NOT run"
  # The operator restored the dump: the database is the one of the previous version again.
  if [ -f "$MPDASH_INCOMPLETE" ] && [ "$(incomplete ledger)" = "$(ledger_line)" ]; then rm -f "$MPDASH_INCOMPLETE"; fi
  backup_db
  : >"$migrate_out"
  migrating=1
fi
compose run --rm -T migrate | tee "$migrate_out"
# Migrations applied: the previous version must not start on the new schema.
previous_running="" migrating=0
trap 'record_resources' EXIT
rm -f "$MPDASH_INCOMPLETE"
log "migrations applied (worker migrate)"
# `aud` of MCP tokens (migration 0021) = MPDASH_MCP_RESOURCE of the mcp service in compose.yml.
psql_admin -v resource="https://$mcp_domain/mcp" <<'SQL'
insert into app.mcp_config (resource) values (:'resource')
on conflict (only_row) do update set resource = excluded.resource;
SQL

check_pw() { [[ "$2" =~ ^[A-Za-z0-9]+$ ]] || die "unexpected characters in the password of $1"; }
verifier() {
  local v
  v="$(printf '%s' "$2" | scram_verifier)" || die "cannot compute the SCRAM verifier of $1"
  [[ "$v" =~ ^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$ ]] || die "bad SCRAM verifier for $1"
  printf '%s\n' "$v"
}
# The whole script is built first, so a failing verifier stops before psql runs
# (a substitution inside printf would not stop the script, and '' would clear a password).
sql="set local log_statement = 'none';
set local pgaudit.log = 'none';
set local pg_stat_statements.track_utility = off;
set local log_min_error_statement = panic;"
for role in "${MPDASH_LOGIN_ROLES[@]}"; do
  pw="$(<"$MPDASH_SECRETS_DIR/db-$role.password")"
  check_pw "$role" "$pw"
  v="$(verifier "$role" "$pw")"
  sql="$sql
alter role $role with login password '$v';"
done
for pair in supabase_auth_admin:AUTH_ADMIN_DB_PASSWORD authenticator:AUTHENTICATOR_DB_PASSWORD; do
  role="${pair%%:*}"
  pw="$(env_value "${pair#*:}")"
  check_pw "$role" "$pw"
  v="$(verifier "$role" "$pw")"
  sql="$sql
alter role $role with password '$v';"
done
printf '%s\n' "$sql" | psql_admin -1 -f -
unset sql pw v
log "role passwords set: ${MPDASH_LOGIN_ROLES[*]} supabase_auth_admin authenticator"

profiles=()
services=("${MPDASH_CORE_SERVICES[@]}")
if [ -n "$(env_value MPDASH_MCP_ALLOWED_USERS)" ]; then
  profiles=(--profile mcp)
  services+=(mcp)
else
  # A container of a disabled profile keeps running with the old allow list: remove it.
  compose --profile mcp rm --stop --force mcp
  log "MPDASH_MCP_ALLOWED_USERS empty – mcp stopped and removed (docs/deploy-shared.md step 9)"
fi
if [ "$MPDASH_DEMO" = 1 ]; then
  # Compose makes none (MPDASH_WORKER_REPLICAS=0); one that is there all the same would write marketplace
  # data into the demo database.
  compose rm --stop --force worker
  log "demo: no worker, no marketplace keys (real data: leave-demo.sh)"
fi
# state/instance says which marketplaces the services run with; while they are recreated with another
# list, the bot last: none (marketplaces_pending).
if [ -n "$(marketplaces_pending)" ]; then MPDASH_DEPLOYED_MARKETPLACES=changing; write_instance; fi
compose ${profiles[@]+"${profiles[@]}"} up -d --wait --remove-orphans "${services[@]}"
log "compose project $MPDASH_PROJECT up"
record_resources
unisolated="$(unisolated_networks)"
if [ -n "$unisolated" ]; then
  compose --profile mcp stop || log "compose stop failed – stop the project by hand NOW"
  die "networks not on a $MPDASH_BRIDGE_GLOB bridge: $(tr '\n' ' ' <<<"$unisolated")– mpdash-fw does not cover them; project stopped"
fi
trap - EXIT
log "recorded $(grep -c . "$MPDASH_OWNED_FILE" || true) containers / networks in $MPDASH_OWNED_FILE"
# The cron watchdog skips its ticks while this run holds the lock: one check now, under the lock
# (it stops the recorded worker and writes the flag itself), then the stop flag is read again.
MPDASH_LOCK_HELD=1 "$MPDASH_SHARED_DIR/watchdog.sh" || log "disk watchdog check failed to run – see $MPDASH_STATE_DIR/watchdog.log"
if [ -e "$MPDASH_WATCHDOG_FLAG" ]; then
  compose stop worker || die "the disk watchdog stop flag appeared during this run and 'compose stop worker' failed – stop the worker by hand NOW"
  die "the disk watchdog stop flag appeared during this run ($(cat "$MPDASH_WATCHDOG_FLAG")) – worker stopped again; free space, remove $MPDASH_WATCHDOG_FLAG, rerun"
fi

# --- 7. retention, disk watchdog, smoke ------------------------------------------------------
# Images: only ids recorded in images-owned (never by tag); the current one and the newest other
# recorded one stay. `docker image rm ID` without -f refuses an id that has other tags or is in use.
# An image another instance recorded is left to that one.
host_lock
if [ -f "$images_owned" ]; then
  prev_id="$(grep -vxF "$cur_id" "$images_owned" | tail -n 1 || true)"
  : >"$images_owned.tmp"
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    if [ "$id" = "$cur_id" ] || [ "$id" = "$prev_id" ]; then echo "$id" >>"$images_owned.tmp"; continue; fi
    if ! docker image inspect "$id" >/dev/null 2>&1; then log "recorded image $id no longer exists – forgotten"; continue; fi
    used_by="$(image_recorded_by "$id")"
    if [ -n "$used_by" ]; then log "old image $id is also recorded by instance '$used_by' – left to it"; continue; fi
    if docker image rm "$id" >/dev/null 2>&1; then log "removed old image $id"; else log "image $id in use or tagged elsewhere – kept"; echo "$id" >>"$images_owned.tmp"; fi
  done <"$images_owned"
  mv -f "$images_owned.tmp" "$images_owned"
fi
host_unlock
# Archives in /srv/mpdash/images: the two newest.
find "$MPDASH_IMAGES_DIR" -maxdepth 1 -type f -name 'mpdash-app-*.tar' -exec ls -t {} + 2>/dev/null | tail -n +3 | while IFS= read -r old; do
  rm -f -- "$old" "$old.sha256"
  log "removed old archive $old"
done

cron_new="$MPDASH_STATE_DIR/cron.new"
# cron starts with an empty environment; the file of the install without a name stays as it was.
cron_instance=""
if [ "$MPDASH_INSTANCE" != mpdash ]; then cron_instance=$'\n'"MPDASH_INSTANCE=$MPDASH_INSTANCE"; fi
cat >"$cron_new" <<CRON
# mpdash disk watchdog (deploy/shared/watchdog.sh): stops the worker when $(instance_root "$MPDASH_INSTANCE") holds more
# than ${MPDASH_WATCHDOG_MAX_ROOT_GB} GiB or the host has less than ${MPDASH_WATCHDOG_MIN_FREE_GB} GiB free. Written by up.sh, removed by rollback.sh.
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
HOME=/root$cron_instance
*/5 * * * * root $MPDASH_SHARED_DIR/watchdog.sh >/dev/null 2>&1
CRON
if [ -e "$MPDASH_CRON_FILE" ] && ! file_ours "$MPDASH_CRON_FILE" "$MPDASH_STATE_DIR/cron-installed"; then
  rm -f "$cron_new"
  die "$MPDASH_CRON_FILE exists and is not ours – watchdog NOT installed (the stack is up; check by hand)"
fi
cron_check "watchdog NOT installed (the stack is up; start cron by hand, then rerun)"
if cmp -s "$cron_new" "$MPDASH_CRON_FILE"; then
  rm -f "$cron_new"
else
  publish_file "$cron_new" "$MPDASH_CRON_FILE" "$MPDASH_STATE_DIR/cron-installed"
  log "watchdog cron file written: $MPDASH_CRON_FILE"
fi

# The bot starts last: its health depends on Telegram (token, network, a second poller), and its
# failure must not leave the stack without the disk watchdog. smoke.sh then reports it.
begin_docker
if compose up -d --wait --wait-timeout "$MPDASH_BOT_WAIT_SECONDS" bot; then
  MPDASH_DEPLOYED_MARKETPLACES="$MPDASH_MARKETPLACES"
  write_instance
else
  # bot-up.sh refuses while a change of the marketplaces is not finished.
  next=bot-up.sh
  if [ -n "$(marketplaces_pending)" ]; then next="$MPDASH_SHARED_DIR/up.sh"; fi
  log "bot did not become healthy – the rest of the stack is up; docs/deploy-shared.md, «Бот», then $next"
fi
record_resources
trap - EXIT

"${MPDASH_SMOKE:-$MPDASH_SHARED_DIR/smoke.sh}"
