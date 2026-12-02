# shellcheck shell=bash
# Variables below are used by the scripts that source this file.
# shellcheck disable=SC2034
# Common settings of the shared-host variant (docs/deploy-shared.md). Sourced, not run.
# Every path is overridable from the environment, so tests run on a fake root.

MPDASH_SHARED_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MPDASH_REPO_DIR="$(cd "$MPDASH_SHARED_DIR/../.." && pwd)"
MPDASH_PROJECT="mpdash"
MPDASH_ROOT="${MPDASH_ROOT:-/srv/mpdash}"
MPDASH_DATA_DIR="${MPDASH_DATA_DIR:-$MPDASH_ROOT/data}"
MPDASH_SECRETS_DIR="${MPDASH_SECRETS_DIR:-$MPDASH_ROOT/secrets}"
MPDASH_STATE_DIR="${MPDASH_STATE_DIR:-$MPDASH_ROOT/state}"
MPDASH_ENV_FILE="${MPDASH_ENV_FILE:-$MPDASH_SECRETS_DIR/stack.env}"
MPDASH_COMPOSE_FILE="${MPDASH_COMPOSE_FILE:-$MPDASH_SHARED_DIR/compose.yml}"
MPDASH_CADDYFILE="${MPDASH_CADDYFILE:-/etc/caddy/Caddyfile}"
MPDASH_CADDY_SITE_SRC="${MPDASH_CADDY_SITE_SRC:-$MPDASH_SHARED_DIR/caddy/mpdash.caddy}"
MPDASH_CADDY_SITE_NAME="mpdash.caddy"
MPDASH_PROC_MEMINFO="${MPDASH_PROC_MEMINFO:-/proc/meminfo}"
# Host ports, 127.0.0.1 only: api-gw (auth), api, mcp, web (deploy/shared/compose.yml).
MPDASH_PORTS=(18300 18301 18302 18303)
# Free space on the partitions of /srv/mpdash and the docker root before anything is copied.
MPDASH_MIN_DISK_GB="${MPDASH_MIN_DISK_GB:-30}"
# Limits of the stack total 4064 MiB; keep at least 2 GiB more for the other services.
MPDASH_MIN_MEM_MB="${MPDASH_MIN_MEM_MB:-6144}"
MPDASH_MIN_CPUS="${MPDASH_MIN_CPUS:-4}"
# Long-running services of compose.yml that up.sh starts together; mcp is added when enabled,
# the bot starts after them and on its own (up.sh, bot-up.sh).
MPDASH_CORE_SERVICES=(db auth rest api-gw worker api web)
# Longest wait for a healthy bot: a crash loop must not hang the deploy.
MPDASH_BOT_WAIT_SECONDS="${MPDASH_BOT_WAIT_SECONDS:-180}"
# Login roles with a password file each; the reading service's uid owns the file.
MPDASH_LOGIN_ROLES=(mpdash_sync mpdash_app mpdash_read mpdash_mcp)

# secret file -> owner uid (compose bind-mounts the file with this owner and mode 0600).
mpdash_secret_uid() {
  case "$1" in
    db-supabase_admin.password | db-mpdash_sync.password | wildberries-api.key | ozon-seller-api.env | ozon-performance-api.env) echo 10001 ;;
    db-mpdash_read.password) echo 10002 ;;
    db-mpdash_mcp.password | mcp-log.key) echo 10003 ;;
    db-mpdash_app.password | web-anon.key | web-service-role.key | web-telegram-bot.token) echo 10004 ;;
    telegram-bot.token) echo 10005 ;;
    stack.env) echo 0 ;;
    *) return 1 ;;
  esac
}
# web-service-role.key (SERVICE_ROLE_KEY of stack.env) and web-telegram-bot.token (a copy of the
# owner's telegram-bot.token): the web app's login by Telegram (docs/web/README.md).
MPDASH_SECRET_FILES=(stack.env db-supabase_admin.password db-mpdash_sync.password db-mpdash_read.password
  db-mpdash_app.password db-mpdash_mcp.password mcp-log.key web-anon.key web-service-role.key web-telegram-bot.token)
# Provided by the owner (copied keys, never generated here).
MPDASH_OWNER_SECRETS=(wildberries-api.key ozon-seller-api.env ozon-performance-api.env telegram-bot.token)

log() { echo "[$(date -u +%H:%M:%S)] $*" >&2; }
die() { log "STOP: $*"; exit 1; }

# path_meta PATH – "uid mode" (GNU stat on the host; tests put a shim first in PATH).
path_meta() { stat -c '%u %a' "$1"; }

# free_gb PATH – free space of the file system of PATH, whole GiB.
free_gb() { df -Pk "$1" | awk 'NR == 2 {print int($4 / 1048576)}'; }

compose() {
  docker compose -p "$MPDASH_PROJECT" -f "$MPDASH_COMPOSE_FILE" --env-file "$MPDASH_ENV_FILE" "$@"
}

# env_value KEY – value from stack.env (never printed by callers).
env_value() {
  local line
  [ -f "$MPDASH_ENV_FILE" ] || die "env file missing: $MPDASH_ENV_FILE"
  line="$(grep -m1 "^${1}=" "$MPDASH_ENV_FILE")" || die "$1 not found in $MPDASH_ENV_FILE"
  printf '%s\n' "${line#*=}"
}

# valid_domain NAME – a lower-case host name with a dot and a top level that is not a number.
valid_domain() {
  [ "${#1}" -le 253 ] && [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$ ]]
}

# require_domains WEB MCP – stop unless both are own, different host names.
require_domains() {
  valid_domain "$1" || die "MPDASH_WEB_DOMAIN is not a domain: pass --web-domain cabinet.example.com (no https://, lower case)"
  valid_domain "$2" || die "MPDASH_MCP_DOMAIN is not a domain: pass --mcp-domain mcp.example.com (no https://, lower case)"
  [ "$1" != "$2" ] || die "--web-domain and --mcp-domain must be two different host names"
}

# render_caddy_site DEST – the vhosts of MPDASH_CADDY_SITE_SRC with the domains of stack.env
# (the file in git carries mpdash.example.com, so it can be validated and tested as is).
render_caddy_site() {
  local web mcp
  web="$(env_value MPDASH_WEB_DOMAIN)" || return 1
  mcp="$(env_value MPDASH_MCP_DOMAIN)" || return 1
  (require_domains "$web" "$mcp") || return 1
  sed -e "s/mpdash-mcp\.example\.com/@MCP@/g" -e "s/mpdash\.example\.com/$web/g" -e "s/@MCP@/$mcp/g" "$MPDASH_CADDY_SITE_SRC" >"$1"
}

psql_admin() {
  compose exec -T db psql -X -q -v ON_ERROR_STOP=1 -h localhost -U supabase_admin -d postgres "$@"
}

# scram_verifier – SCRAM-SHA-256 verifier of the password on stdin (same as deploy/scripts/lib.sh).
scram_verifier() {
  command -v python3 >/dev/null 2>&1 || die "python3 is needed to compute SCRAM verifiers"
  python3 -I -c '
import base64, hashlib, hmac, os, sys
pw = sys.stdin.buffer.read()
salt, it = os.urandom(16), 4096
salted = hashlib.pbkdf2_hmac("sha256", pw, salt, it)
client_key = hmac.new(salted, b"Client Key", "sha256").digest()
server_key = hmac.new(salted, b"Server Key", "sha256").digest()
b64 = lambda b: base64.b64encode(b).decode()
print("SCRAM-SHA-256$%d:%s$%s:%s" % (it, b64(salt), b64(hashlib.sha256(client_key).digest()), b64(server_key)))
'
}

# --- Caddy helpers (caddy-add.sh, rollback.sh) -----------------------------------------

caddy_dir() { dirname "$MPDASH_CADDYFILE"; }

# caddy_site_hosts FILE... – site addresses of the given Caddyfiles, one per line, as URLs
# for curl. Skips snippets `(name)`, the global options block, wildcards and unix addresses; a
# port-only site (`:80` of the package's default Caddyfile) is asked as localhost. mpdash's own
# vhosts are in mpdash.caddy, which caddy_imported_files leaves out.
caddy_site_hosts() {
  awk '
    /^[[:space:]]*#/ { next }
    {
      line = $0
      sub(/[[:space:]]+#.*$/, "", line)
      if (depth == 0 && line ~ /\{[[:space:]]*$/ && line !~ /^[[:space:]]*\{/ && line !~ /^[[:space:]]*\(/) {
        addr = line
        sub(/\{[[:space:]]*$/, "", addr)
        gsub(/,/, " ", addr)
        n = split(addr, a, /[[:space:]]+/)
        for (i = 1; i <= n; i++) if (a[i] != "") print a[i]
      }
      o = gsub(/\{/, "{", line); c = gsub(/\}/, "}", line)
      depth += o - c
    }' "$@" | awk '
      /\*/ || /^unix\// { next }
      /^:[0-9]+$/ { print ($0 == ":443" ? "https" : "http") "://localhost" $0; next }
      /^:/ { next }
      /^https?:\/\// { print; next }
      { print "https://" $0 }' | sort -u
}

# caddy_imported_files – files the main Caddyfile imports (globs expanded), except ours.
caddy_imported_files() {
  local dir pat f
  dir="$(caddy_dir)"
  while IFS= read -r pat; do
    [[ "$pat" = /* ]] || pat="$dir/$pat"
    for f in $pat; do
      [ -f "$f" ] && [ "$(basename "$f")" != "$MPDASH_CADDY_SITE_NAME" ] && printf '%s\n' "$f"
    done
  done < <(caddy_top_imports)
  return 0
}

# caddy_top_imports – arguments of top-level `import FILE` lines of the main Caddyfile
# (brace depth 0, exactly one argument); imports inside a site block are snippets, not sites.
caddy_top_imports() {
  awk '
    /^[[:space:]]*#/ { next }
    {
      line = $0
      sub(/[[:space:]]+#.*$/, "", line)
      n = split(line, w, /[[:space:]]+/)
      if (w[1] == "") { for (i = 1; i < n; i++) w[i] = w[i + 1]; n-- }
      if (depth == 0 && w[1] == "import" && n == 2) print w[2]
      o = gsub(/\{/, "{", line); c = gsub(/\}/, "}", line)
      depth += o - c
    }' "$MPDASH_CADDYFILE"
}

# existing_site_urls – URLs of the sites Caddy serves now (main Caddyfile + imports, not ours).
existing_site_urls() {
  local files=("$MPDASH_CADDYFILE") f
  while IFS= read -r f; do files+=("$f"); done < <(caddy_imported_files)
  caddy_site_hosts "${files[@]}"
}

# caddy_import_target – where mpdash.caddy must go so that an existing import line picks it
# up: prints the path and returns 0, or returns 1 (no suitable import line).
caddy_import_target() {
  local dir pat target
  dir="$(caddy_dir)"
  while IFS= read -r pat; do
    [[ "$pat" = /* ]] || pat="$dir/$pat"
    target="$(dirname "$pat")/$MPDASH_CADDY_SITE_NAME"
    # shellcheck disable=SC2053  # the pattern is meant as a glob here
    if [[ "$target" == $pat ]] && [ -d "$(dirname "$pat")" ]; then
      printf '%s\n' "$target"
      return 0
    fi
  done < <(caddy_top_imports)
  return 1
}

# status_of URL – HTTP status of URL via the local Caddy (000 = no answer).
status_of() {
  local url="$1" hostport host port
  hostport="${url#*://}"; hostport="${hostport%%/*}"
  host="${hostport%%:*}"
  port="${hostport#*:}"
  if [ "$port" = "$hostport" ]; then
    case "$url" in http://*) port=80 ;; *) port=443 ;; esac
  fi
  # -k: a site with an internal or mismatching certificate still shows its real status.
  curl -s -k -g -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$host:$port:127.0.0.1" "$url" || true
}

# snapshot_status OUT URL... – "URL CODE" lines.
snapshot_status() {
  local out="$1" url
  shift
  : >"$out"
  for url in "$@"; do
    printf '%s %s\n' "$url" "$(status_of "$url")" >>"$out"
  done
}

# compare_status BEFORE – re-checks every URL (3 tries, 2 s apart) until its code equals the
# one in BEFORE; prints the differing lines and returns 1 if any URL still differs.
compare_status() {
  local before="$1" url code now try bad=0
  while read -r url code; do
    [ -n "$url" ] || continue
    now=""
    for try in 1 2 3; do
      now="$(status_of "$url")"
      [ "$now" = "$code" ] && break
      [ "$try" -lt 3 ] && sleep "${MPDASH_RECHECK_SLEEP:-2}"
    done
    if [ "$now" != "$code" ]; then
      echo "  $url: before $code, after $now"
      bad=1
    fi
  done <"$before"
  return "$bad"
}

# --- shared-host safety helpers -------------------------------------------------------

MPDASH_LOCK_FILE="${MPDASH_LOCK_FILE:-/run/lock/mpdash-deploy.lock}"
MPDASH_CADDY_USER="${MPDASH_CADDY_USER:-caddy}"
MPDASH_CADDY_ADMIN="${MPDASH_CADDY_ADMIN:-http://localhost:2019}"
MPDASH_CADDY_SITES_DIR="${MPDASH_CADDY_SITES_DIR:-$(dirname "$MPDASH_CADDYFILE")/sites}"
MPDASH_CADDY_TARGET="$MPDASH_CADDY_SITES_DIR/$MPDASH_CADDY_SITE_NAME"
MPDASH_CADDY_SECRET="$MPDASH_CADDY_SITES_DIR/mpdash-edge.secret"
# The single line caddy-add.sh may append to the main Caddyfile.
MPDASH_CADDY_IMPORT_LINE="import $MPDASH_CADDY_SITES_DIR/*.caddy"
MPDASH_OWNED_FILE="$MPDASH_STATE_DIR/docker-owned"
MPDASH_IMAGES_DIR="${MPDASH_IMAGES_DIR:-$MPDASH_ROOT/images}"
MPDASH_BACKUP_DIR="${MPDASH_BACKUP_DIR:-$MPDASH_ROOT/backups}"
MPDASH_CRON_FILE="${MPDASH_CRON_FILE:-/etc/cron.d/mpdash-watchdog}"
MPDASH_WATCHDOG_FLAG="$MPDASH_STATE_DIR/watchdog.stopped"
# Watchdog limits: mpdash's own data, free space left for the other services.
MPDASH_WATCHDOG_MAX_ROOT_GB="${MPDASH_WATCHDOG_MAX_ROOT_GB:-20}"
MPDASH_WATCHDOG_MIN_FREE_GB="${MPDASH_WATCHDOG_MIN_FREE_GB:-25}"

# take_lock – one up / upgrade / rollback at a time (fd 9 stays open until the script ends).
take_lock() {
  exec 9>>"$MPDASH_LOCK_FILE"
  flock -n 9 || die "another up.sh / rollback.sh / caddy-add.sh or a watchdog tick holds $MPDASH_LOCK_FILE – wait for it"
}

# cron_check – the cron daemon runs (the disk watchdog is a file in /etc/cron.d); dies otherwise.
cron_check() {
  local state
  state="$(systemctl is-active cron 2>/dev/null || true)"
  [ "$state" = active ] || die "cron is '${state:-unknown}', expected active – the disk watchdog ($MPDASH_CRON_FILE) would never run; $1"
}

sha256_file() { sha256sum "$1" | awk '{print $1}'; }

# db_exists – the data dir already holds a cluster (an update, not a first start).
db_exists() { [ -f "$MPDASH_DATA_DIR/db/PG_VERSION" ]; }

# mpdash_resources – "container ID" / "network ID" of everything labelled as project mpdash.
mpdash_resources() {
  local label="label=com.docker.compose.project=$MPDASH_PROJECT"
  docker ps -aq --no-trunc --filter "$label" | awk 'NF {print "container " $1}'
  docker network ls -q --no-trunc --filter "$label" | awk 'NF {print "network " $1}'
}
# foreign_resources – labelled resources this deployment did not record (not ours: never touched).
foreign_resources() {
  local kind id
  mpdash_resources | while read -r kind id; do
    if [ -f "$MPDASH_OWNED_FILE" ] && grep -qxF "$kind $id" "$MPDASH_OWNED_FILE"; then continue; fi
    echo "$kind $id"
  done
}
# record_resources – the state file lists exactly the labelled resources that exist now.
record_resources() {
  local tmp="$MPDASH_OWNED_FILE.tmp"
  mpdash_resources | sort -u >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$MPDASH_OWNED_FILE"
}

# as_caddy CMD... – run as the Caddy service user (its HOME), like the systemd unit does.
as_caddy() {
  local home
  home="$(getent passwd "$MPDASH_CADDY_USER" | cut -d: -f6)"
  [ -n "$home" ] || { log "no user $MPDASH_CADDY_USER"; return 1; }
  runuser -u "$MPDASH_CADDY_USER" -- env HOME="$home" "$@"
}
caddy_validate() { as_caddy caddy validate --config "$MPDASH_CADDYFILE" --adapter caddyfile >/dev/null 2>&1; }
caddy_reload() { systemctl reload caddy; }

# json_equal A B – same JSON value (key order and whitespace ignored).
json_equal() {
  python3 -I -c 'import json, sys
a, b = (json.load(open(p)) for p in sys.argv[1:3])
sys.exit(0 if a == b else 1)' "$1" "$2"
}
# caddy_live_save OUT – the running config of Caddy (admin API) into OUT (0600).
caddy_live_save() {
  ( umask 077; curl -sf --max-time 10 "$MPDASH_CADDY_ADMIN/config/" >"$1" )
}
# caddy_live_matches_file – the running config equals the adapted Caddyfile on disk; a
# reload must not silently drop changes made through the admin API. The temp files live in a
# private mktemp dir outside /srv/mpdash: preflight runs before up.sh creates the state dir.
caddy_live_matches_file() {
  local dir rc=0
  dir="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-caddy.XXXXXX")" || return 1
  if ! caddy_live_save "$dir/live.json" \
     || ! as_caddy caddy adapt --config "$MPDASH_CADDYFILE" --adapter caddyfile >"$dir/adapted.json" 2>/dev/null \
     || ! json_equal "$dir/live.json" "$dir/adapted.json"; then
    rc=1
  fi
  rm -f "$dir/live.json" "$dir/adapted.json"
  rmdir "$dir"
  return "$rc"
}
# caddy_live_restore JSON – load a saved running config back (POST /load).
caddy_live_restore() {
  curl -sf --max-time 30 -X POST -H 'Content-Type: application/json' --data-binary "@$1" "$MPDASH_CADDY_ADMIN/load" >/dev/null
}

# sync_path PATH – fsync of a file or a directory (GNU coreutils sync with an argument).
sync_path() { sync "$1"; }
# caddyfile_with_import SRC OUT – OUT = SRC + the one import line (what --add-import writes).
caddyfile_with_import() { { cat "$1"; printf '\n%s\n' "$MPDASH_CADDY_IMPORT_LINE"; } >"$2"; }
# caddyfile_replace SRC – replace the main Caddyfile by the content of SRC, never in place: a temp
# copy of the current file in the same directory (cp -a: owner, mode, ACL, xattrs), content
# rewritten, fsync, rename over the Caddyfile, fsync of the directory. Returns 1 with the old
# Caddyfile untouched if any step before the rename fails.
caddyfile_replace() {
  local tmp
  tmp="$(mktemp "$(caddy_dir)/.Caddyfile.mpdash.XXXXXX")" || return 1
  if cp -a "$MPDASH_CADDYFILE" "$tmp" && [ "$(path_meta "$tmp")" = "$(path_meta "$MPDASH_CADDYFILE")" ] \
     && cat "$1" >"$tmp" && sync_path "$tmp" && mv -f "$tmp" "$MPDASH_CADDYFILE"; then
    sync_path "$(caddy_dir)" || log "fsync of $(caddy_dir) failed (the rename is done)"
    return 0
  fi
  rm -f "$tmp"
  return 1
}

# --- host isolation of mpdash's containers (mpdash-fw.sh, docs/deploy-shared.md) -------------------

# Fixed bridge names of the compose networks (compose.yml driver_opts); mpdash-fw matches br-mpd+.
MPDASH_BRIDGES=(br-mpd-int br-mpd-edge br-mpd-egress)
MPDASH_FW_CHAIN=MPDASH-FW
MPDASH_FW_IFACE="br-mpd+"
# The usual VPN interface (Tailscale; the rule does nothing without it): new connections from mpdash's bridges routed out of it are dropped too.
MPDASH_FW_TAILNET_IF="tailscale0"
MPDASH_FW_UNIT="${MPDASH_FW_UNIT:-/etc/systemd/system/mpdash-fw.service}"
MPDASH_FW_RECORD="$MPDASH_STATE_DIR/fw-installed"
MPDASH_FW_UNIT_RECORD="$MPDASH_STATE_DIR/fw-unit-installed"
# docker.service drop-in: Requires= / After=mpdash-fw.service – Docker (meant to run only mpdash)
# does not start unless mpdash-fw succeeded (fail-closed boot order).
MPDASH_FW_DROPIN="${MPDASH_FW_DROPIN:-/etc/systemd/system/docker.service.d/mpdash-fw.conf}"
MPDASH_FW_DROPIN_RECORD="$MPDASH_STATE_DIR/fw-dropin-installed"
# IPv6 rules only where the kernel has IPv6 at all.
MPDASH_FW_IPV6_PROC="${MPDASH_FW_IPV6_PROC:-/proc/net/if_inet6}"

# host_listeners – TCP listen addresses of the host with the `%iface` suffix dropped
# (systemd-resolved: 127.0.0.53%lo:53 -> 127.0.0.53:53; [fd7a::1]%tailscale0:80 -> [fd7a::1]:80).
# Returns 1 if ss fails (an unknown list is never an empty one).
host_listeners() {
  local out
  out="$(ss -Htln 2>/dev/null)" || return 1
  awk '{a = $4; sub(/%[^:]*:/, ":", a); print a}' <<<"$out"
}
# nonloopback_listeners – the same without 127.0.0.0/8 and ::1; returns 1 if ss fails.
nonloopback_listeners() {
  local all
  all="$(host_listeners)" || return 1
  grep -vE '^(127\.[0-9.]+|\[::1\]|::1):[0-9]+$' <<<"$all" || true
}

# mpdash_network_ids – ids of the networks labelled as project mpdash.
mpdash_network_ids() { docker network ls -q --no-trunc --filter "label=com.docker.compose.project=$MPDASH_PROJECT" | awk 'NF'; }
# unisolated_networks – "ID BRIDGE" of every mpdash network whose bridge is not one of MPDASH_BRIDGES
# (mpdash-fw would not see it: e.g. a network created before the bridge names were fixed).
unisolated_networks() {
  local id br
  mpdash_network_ids | while read -r id; do
    br="$(docker network inspect --format '{{index .Options "com.docker.network.bridge.name"}}' "$id" 2>/dev/null || true)"
    case " ${MPDASH_BRIDGES[*]} " in *" $br "*) ;; *) echo "$id ${br:-none}" ;; esac
  done
}
