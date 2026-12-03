# shellcheck shell=bash
# Variables below are used by the scripts that source this file.
# shellcheck disable=SC2034
# Common settings of the shared-host variant (docs/deploy-shared.md). Sourced, not run.
# Every path is overridable from the environment, so tests run on a fake root.

MPDASH_SHARED_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MPDASH_REPO_DIR="$(cd "$MPDASH_SHARED_DIR/../.." && pwd)"

log() { echo "[$(date -u +%H:%M:%S)] $*" >&2; }
die() { log "STOP: $*"; exit 1; }

# --- which install on this host -------------------------------------------------------------
# MPDASH_INSTANCE (default mpdash, the install without a name) and MPDASH_PORT_BASE (default 18300)
# decide every name: for shop2 the root is /srv/mpdash-shop2, the project mpdash-shop2, the bridges
# br-shop2-*, the chain MPDASH-FW-SHOP2 and so on (docs/deploy-shared.md, «Вторая установка»).
# They are given once, to the first up.sh, which keeps them in <root>/state/instance and stack.env;
# MPDASH_DEMO=1 (an install without marketplace keys and worker) and MPDASH_MARKETPLACES (wb,ozon, ozon
# or wb) likewise.
MPDASH_SRV_DIR="${MPDASH_SRV_DIR:-/srv}"
MPDASH_SYSTEMD_DIR="${MPDASH_SYSTEMD_DIR:-/etc/systemd/system}"
MPDASH_CRON_DIR="${MPDASH_CRON_DIR:-/etc/cron.d}"
MPDASH_LOCK_DIR="${MPDASH_LOCK_DIR:-/run/lock}"
MPDASH_SYS_NET="${MPDASH_SYS_NET:-/sys/class/net}"

# valid_instance NAME – the name reaches root commands, file names, an iptables chain and an
# interface name: at most 8 characters, so that br-NAME-int fits into the 15 of Linux. No hyphen: the
# names of two instances must not run into each other. mpd*: too close to br-mpd-* of the install
# without a name; gw: /srv/mpdash-gw belongs to the rootless variant.
valid_instance() {
  local LC_ALL=C
  [ "$1" = mpdash ] || { [[ "$1" =~ ^[a-z][a-z0-9]{0,7}$ ]] && [[ "$1" != mpd* ]] && [ "$1" != gw ]; }
}
# valid_port_base N – N..N+3 are unprivileged TCP ports.
valid_port_base() {
  local LC_ALL=C
  [[ "$1" =~ ^[1-9][0-9]{3,4}$ ]] && [ "$1" -ge 1024 ] && [ "$1" -le 65532 ]
}
instance_root() { if [ "$1" = mpdash ]; then echo "$MPDASH_SRV_DIR/mpdash"; else echo "$MPDASH_SRV_DIR/mpdash-$1"; fi; }
# installed_instances – names of the installs on this host (their state directory exists).
installed_instances() {
  local d n
  for d in "$MPDASH_SRV_DIR"/mpdash "$MPDASH_SRV_DIR"/mpdash-*; do
    [ -d "$d/state" ] || continue
    n="${d##*/}"; n="${n#mpdash-}"
    if valid_instance "$n" && [ "$(instance_root "$n")" = "$d" ]; then echo "$n"; fi
  done
}
other_instances() { installed_instances | grep -vxF "$MPDASH_INSTANCE" || true; }
# instance_setting ROOT KEY – KEY recorded by up.sh: state/instance, else the copy in stack.env.
instance_setting() {
  local f line
  for f in "$1/state/instance" "$1/secrets/stack.env"; do
    if [ -f "$f" ] && line="$(grep -m1 "^$2=" "$f")"; then printf '%s\n' "${line#*=}"; return 0; fi
  done
}
# instance_port_base NAME – its recorded port base; an install without a record has 18300.
instance_port_base() { local b; b="$(instance_setting "$(instance_root "$1")" MPDASH_PORT_BASE)"; echo "${b:-18300}"; }

# scripts_owner – the instance this code directory serves: the one whose firewall unit names it (the
# install without a name runs these scripts, a named one has the line `# Code: DIR`), else the one in
# whose root the scripts lie, if it is installed.
scripts_owner() {
  local f n
  for f in "$MPDASH_SYSTEMD_DIR"/mpdash-fw.service "$MPDASH_SYSTEMD_DIR"/mpdash-fw-*.service; do
    if [ -f "$f" ] && grep -qxF -e "ExecStart=$MPDASH_SHARED_DIR/mpdash-fw.sh apply" -e "# Code: $MPDASH_SHARED_DIR" "$f"; then
      n="${f##*/mpdash-fw}"; n="${n%.service}"; n="${n#-}"
      echo "${n:-mpdash}"
      return 0
    fi
  done
  n="$(scripts_place)"
  if [ -n "$n" ] && [ -d "$(instance_root "$n")/state" ]; then echo "$n"; fi
}
# scripts_place – NAME if the scripts lie in /srv/mpdash-NAME/..., mpdash for /srv/mpdash/...
scripts_place() {
  local n
  case "$MPDASH_SHARED_DIR" in
    "$MPDASH_SRV_DIR"/mpdash/*) echo mpdash ;;
    "$MPDASH_SRV_DIR"/mpdash-*/*)
      n="${MPDASH_SHARED_DIR#"$MPDASH_SRV_DIR"/mpdash-}"; n="${n%%/*}"
      if valid_instance "$n" && [ "$n" != mpdash ]; then echo "$n"; fi ;;
  esac
}

# resolve_instance – sets MPDASH_INSTANCE, or stops: a script outside every install never chooses one.
resolve_instance() {
  local owner place all
  if [ -n "${MPDASH_INSTANCE:-}" ]; then
    valid_instance "$MPDASH_INSTANCE" || die "MPDASH_INSTANCE: a name of 1-8 lower-case letters and digits, a letter first, not mpd... and not gw (bridge names have 15 characters in Linux). Nothing changed"
  fi
  owner="$(scripts_owner)" place="$(scripts_place)"
  if [ -n "${MPDASH_INSTANCE:-}" ]; then
    [ -z "$owner" ] || [ "$owner" = "$MPDASH_INSTANCE" ] \
      || die "the scripts in $MPDASH_SHARED_DIR belong to instance '$owner', MPDASH_INSTANCE is '$MPDASH_INSTANCE': every instance has its own copy of the code – use $(instance_root "$MPDASH_INSTANCE")/src/deploy/shared, or unset MPDASH_INSTANCE. Nothing changed"
    return 0
  fi
  if [ -n "${MPDASH_ROOT:-}" ]; then
    MPDASH_INSTANCE="$(instance_setting "$MPDASH_ROOT" MPDASH_INSTANCE)"
    MPDASH_INSTANCE="${MPDASH_INSTANCE:-mpdash}"
    owner="${owner:-$place}"
    [ -z "$owner" ] || [ "$owner" = "$MPDASH_INSTANCE" ] \
      || die "the scripts in $MPDASH_SHARED_DIR belong to instance '$owner', MPDASH_ROOT=$MPDASH_ROOT is instance '$MPDASH_INSTANCE' – unset MPDASH_ROOT. Nothing changed"
  elif [ -n "$owner" ]; then
    MPDASH_INSTANCE="$owner"
  else
    [ -z "$place" ] || [ "$place" = mpdash ] \
      || die "$(instance_root "$place") is not installed yet. First start: export MPDASH_INSTANCE=$place MPDASH_PORT_BASE=18310 (four free ports from there), then up.sh. Nothing changed"
    all="$(installed_instances)"
    if [ -z "$place" ] && [ -n "$all" ]; then
      die "the scripts in $MPDASH_SHARED_DIR belong to no install, and this host has: $(tr '\n' ' ' <<<"$all")– say which one, MPDASH_INSTANCE=NAME (the install without a name: MPDASH_INSTANCE=mpdash), or use the scripts in its own directory. Nothing changed"
    fi
    MPDASH_INSTANCE=mpdash
  fi
  valid_instance "$MPDASH_INSTANCE" || die "the recorded MPDASH_INSTANCE is not a valid name – repair state/instance"
}
resolve_instance

# A named instance takes every path from its name: a variable of another install left in the shell
# must not lead it to foreign data. (The install without a name keeps its overridable paths.)
if [ "$MPDASH_INSTANCE" != mpdash ]; then
  [ "${MPDASH_ROOT:-$(instance_root "$MPDASH_INSTANCE")}" = "$(instance_root "$MPDASH_INSTANCE")" ] \
    || die "MPDASH_ROOT is $MPDASH_ROOT, instance '$MPDASH_INSTANCE' lives in $(instance_root "$MPDASH_INSTANCE") – unset MPDASH_ROOT. Nothing changed"
  unset MPDASH_ROOT MPDASH_DATA_DIR MPDASH_SECRETS_DIR MPDASH_STATE_DIR MPDASH_ENV_FILE MPDASH_IMAGES_DIR MPDASH_BACKUP_DIR \
    MPDASH_COMPOSE_FILE MPDASH_LOCK_FILE MPDASH_CRON_FILE MPDASH_FW_UNIT MPDASH_FW_DROPIN
  MPDASH_SUFFIX="-$MPDASH_INSTANCE"
else
  MPDASH_SUFFIX=""
fi
MPDASH_PROJECT="mpdash$MPDASH_SUFFIX"
MPDASH_ROOT="${MPDASH_ROOT:-$(instance_root "$MPDASH_INSTANCE")}"
MPDASH_DATA_DIR="${MPDASH_DATA_DIR:-$MPDASH_ROOT/data}"
MPDASH_SECRETS_DIR="${MPDASH_SECRETS_DIR:-$MPDASH_ROOT/secrets}"
MPDASH_STATE_DIR="${MPDASH_STATE_DIR:-$MPDASH_ROOT/state}"
MPDASH_ENV_FILE="${MPDASH_ENV_FILE:-$MPDASH_SECRETS_DIR/stack.env}"
MPDASH_COMPOSE_FILE="${MPDASH_COMPOSE_FILE:-$MPDASH_SHARED_DIR/compose.yml}"
MPDASH_CADDYFILE="${MPDASH_CADDYFILE:-/etc/caddy/Caddyfile}"
MPDASH_CADDY_SITE_SRC="${MPDASH_CADDY_SITE_SRC:-$MPDASH_SHARED_DIR/caddy/mpdash.caddy}"
MPDASH_CADDY_SITE_NAME="mpdash$MPDASH_SUFFIX.caddy"
MPDASH_PROC_MEMINFO="${MPDASH_PROC_MEMINFO:-/proc/meminfo}"
MPDASH_PROC_MOUNTINFO="${MPDASH_PROC_MOUNTINFO:-/proc/self/mountinfo}"

# settle_choice – port base and demo mode: the recorded choice; another one in the environment is refused.
settle_choice() {
  local rec base demo
  rec="$(instance_setting "$MPDASH_ROOT" MPDASH_INSTANCE)"
  [ -z "$rec" ] || [ "$rec" = "$MPDASH_INSTANCE" ] || die "$MPDASH_ROOT holds the record of instance '$rec', not '$MPDASH_INSTANCE' (a copied directory?). Nothing changed"
  base="$(instance_setting "$MPDASH_ROOT" MPDASH_PORT_BASE)"
  # An install of a version without this setting has no record.
  if [ -z "$base" ] && [ "$MPDASH_INSTANCE" = mpdash ] && [ -s "$MPDASH_ENV_FILE" ]; then base=18300; fi
  [ -z "${MPDASH_PORT_BASE:-}" ] || valid_port_base "$MPDASH_PORT_BASE" || die "MPDASH_PORT_BASE: a number from 1024 to 65532, the first of four ports. Nothing changed"
  if [ -n "$base" ]; then
    valid_port_base "$base" || die "MPDASH_PORT_BASE recorded in $MPDASH_STATE_DIR/instance is not a port – repair the file. Nothing changed"
    [ "${MPDASH_PORT_BASE:-$base}" = "$base" ] || die "instance '$MPDASH_INSTANCE' uses ports from $base, MPDASH_PORT_BASE is $MPDASH_PORT_BASE: an installed instance keeps its ports. Nothing changed"
    MPDASH_PORT_BASE="$base"
  elif [ -z "${MPDASH_PORT_BASE:-}" ]; then
    [ "$MPDASH_INSTANCE" = mpdash ] || die "first start of instance '$MPDASH_INSTANCE': MPDASH_PORT_BASE is needed, for example MPDASH_PORT_BASE=18310 (four free ports from there). Nothing changed"
    MPDASH_PORT_BASE=18300
  fi
  # An install is a demo or not for ever; only leave-demo.sh changes over. A variable left in the shell
  # must not: the recorded choice wins, a different one is refused.
  demo="$(instance_setting "$MPDASH_ROOT" MPDASH_DEMO)"
  case "${MPDASH_DEMO:-}" in "" | 0 | 1) ;; *) die "MPDASH_DEMO must be 1 or 0. Nothing changed" ;; esac
  case "$demo" in "" | 0 | 1) ;; *) die "MPDASH_DEMO recorded in $MPDASH_STATE_DIR/instance must be 1 or 0 – repair the file. Nothing changed" ;; esac
  if { [ -n "$demo" ] || db_exists; } && [ "${MPDASH_DEMO:-${demo:-0}}" != "${demo:-0}" ]; then
    if [ "${demo:-0}" = 1 ]; then die "instance '$MPDASH_INSTANCE' is the demo, real data never goes into its database, and MPDASH_DEMO=$MPDASH_DEMO in this shell says otherwise. First: unset MPDASH_DEMO. To change over to real data, then: $MPDASH_SHARED_DIR/leave-demo.sh. Nothing changed"; fi
    die "instance '$MPDASH_INSTANCE' is for real data, it never becomes a demo, and MPDASH_DEMO=$MPDASH_DEMO in this shell says otherwise. First: unset MPDASH_DEMO. A demo is another instance (docs/deploy-shared.md). Nothing changed"
  fi
  MPDASH_DEMO="${MPDASH_DEMO:-${demo:-0}}"
}
# db_exists – the data dir already holds a cluster (an update, not a first start).
db_exists() { [ -f "$MPDASH_DATA_DIR/db/PG_VERSION" ]; }
settle_choice

# marketplace_list VALUE – wb,ozon | ozon | wb; nothing for a value the services refuse.
marketplace_list() {
  case "$(tr -d '[:space:]' <<<"$1")" in
    wb,ozon | ozon,wb) echo wb,ozon ;;
    ozon) echo ozon ;;
    wb) echo wb ;;
  esac
}
# settle_marketplaces – MPDASH_MARKETPLACES: the list in stack.env (no line: both); at the first start the
# one of the environment, of a run that was cut off, or of env.example. MPDASH_DEPLOYED_MARKETPLACES: the
# list the services run with, recorded by up.sh in state/instance (no record: both).
# A broken list must not keep the watchdog or rollback.sh from working: it only sets
# MPDASH_MARKETPLACES_ERROR, and the scripts that start containers stop on it.
settle_marketplaces() {
  local key=MPDASH_MARKETPLACES given="${MPDASH_MARKETPLACES-}" is_given="${MPDASH_MARKETPLACES+1}" value from="this shell" line list
  MPDASH_MARKETPLACES_ERROR=""
  if [ -s "$MPDASH_ENV_FILE" ]; then
    from="$MPDASH_ENV_FILE" value=wb,ozon
    if line="$(grep -m1 "^$key=" "$MPDASH_ENV_FILE")"; then value="${line#*=}"; fi
    if [ -n "$is_given" ] && [ "$(marketplace_list "$given")" != "$(marketplace_list "$value")" ]; then
      MPDASH_MARKETPLACES_ERROR="$key is '$given' in this shell and '$value' in $MPDASH_ENV_FILE. First: unset $key. To change the list: that line in stack.env, then $MPDASH_SHARED_DIR/up.sh"
    fi
  elif [ -n "$is_given" ]; then value="$given"
  else
    value="$(instance_setting "$MPDASH_ROOT" "$key")" from="$MPDASH_STATE_DIR/instance"
    if [ -z "$value" ]; then from="$MPDASH_SHARED_DIR/env.example" value="$(grep -m1 "^$key=" "$MPDASH_SHARED_DIR/env.example" | cut -d= -f2- || true)"; fi
  fi
  list="$(marketplace_list "$value")"
  if [ -z "$list" ] && [ -z "$MPDASH_MARKETPLACES_ERROR" ]; then
    MPDASH_MARKETPLACES_ERROR="$key is '$value' in $from; use wb,ozon (both), ozon or wb, without quotes"
  fi
  MPDASH_MARKETPLACES="${list:-$value}" MPDASH_DEPLOYED_MARKETPLACES="${list:-$value}"
  if [ -s "$MPDASH_ENV_FILE" ]; then
    MPDASH_DEPLOYED_MARKETPLACES="$(grep -m1 "^$key=" "$MPDASH_STATE_DIR/instance" 2>/dev/null | cut -d= -f2- || true)"
    MPDASH_DEPLOYED_MARKETPLACES="${MPDASH_DEPLOYED_MARKETPLACES:-wb,ozon}"
  fi
}
# marketplaces_pending – one line if the services do not run with the list of stack.env yet.
marketplaces_pending() {
  case "$MPDASH_DEPLOYED_MARKETPLACES" in
    "$MPDASH_MARKETPLACES") ;;
    changing) echo "a change of the marketplaces is not finished, the services may have different lists – run $MPDASH_SHARED_DIR/up.sh, it recreates all of them" ;;
    *) echo "the services run with the marketplaces '$MPDASH_DEPLOYED_MARKETPLACES', $MPDASH_ENV_FILE says '$MPDASH_MARKETPLACES' – run $MPDASH_SHARED_DIR/up.sh, it recreates every service that reads the list" ;;
  esac
}
has_marketplace() { case "$MPDASH_MARKETPLACES" in wb | ozon) [ "$MPDASH_MARKETPLACES" = "$1" ] ;; esac; }
settle_marketplaces

# settle_ozon_source – MPDASH_OZON_SOURCE (docs/ozon-ingest.md): api = the worker asks Ozon itself (the
# default), ingest = it reads a directory that a collector on the seller's computer fills. From stack.env;
# at the first start from the environment. A wrong setting goes into MPDASH_MARKETPLACES_ERROR: the
# scripts that start containers stop on it, the watchdog and rollback.sh go on with compose.yml alone.
MPDASH_INGEST=0
settle_ozon_source() {
  local key given="${MPDASH_OZON_SOURCE-}" error=""
  if [ -s "$MPDASH_ENV_FILE" ]; then
    for key in MPDASH_OZON_SOURCE MPDASH_OUTBOX_HOST_DIR MPDASH_OZON_ACCOUNT_KEY; do
      printf -v "$key" '%s' "$(grep -m1 "^$key=" "$MPDASH_ENV_FILE" | cut -d= -f2- || true)"
    done
    if [ -n "$given" ] && [ "$given" != "${MPDASH_OZON_SOURCE:-api}" ]; then
      error="MPDASH_OZON_SOURCE is '$given' in this shell and '${MPDASH_OZON_SOURCE:-api}' in $MPDASH_ENV_FILE. First: unset MPDASH_OZON_SOURCE. To change the source: that line in stack.env, then $MPDASH_SHARED_DIR/up.sh (a demo: $MPDASH_SHARED_DIR/leave-demo.sh --outbox DIR)"
    fi
  fi
  MPDASH_OZON_SOURCE="${MPDASH_OZON_SOURCE:-api}" MPDASH_OUTBOX_HOST_DIR="${MPDASH_OUTBOX_HOST_DIR:-}" MPDASH_OZON_ACCOUNT_KEY="${MPDASH_OZON_ACCOUNT_KEY:-ozon-main}"
  # The demo has no worker; leave-demo.sh checks before it changes over.
  if [ "$MPDASH_DEMO" = 0 ] && [ -z "$error" ]; then check_ozon_source; error="$MPDASH_SOURCE_ERROR"; fi
  MPDASH_MARKETPLACES_ERROR="${MPDASH_MARKETPLACES_ERROR:-$error}"
}
# check_ozon_source – MPDASH_INGEST=1 and MPDASH_OUTBOX_GID if the settings are those of a working ingest,
# else MPDASH_SOURCE_ERROR.
check_ozon_source() {
  local error="" mode
  MPDASH_OUTBOX_GID=""
  if [ "$MPDASH_OZON_SOURCE" != api ]; then
    if [ "$MPDASH_OZON_SOURCE" != ingest ]; then error="MPDASH_OZON_SOURCE is '$MPDASH_OZON_SOURCE'; use api (the worker asks Ozon) or ingest (a collector brings the data)"
    elif [ "$MPDASH_MARKETPLACES" != ozon ]; then error="MPDASH_OZON_SOURCE=ingest needs MPDASH_MARKETPLACES=ozon: the worker has no way out to another marketplace"
    elif ! [[ "$MPDASH_OUTBOX_HOST_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || [ ! -d "$MPDASH_OUTBOX_HOST_DIR" ]; then
      error="MPDASH_OUTBOX_HOST_DIR is '$MPDASH_OUTBOX_HOST_DIR'; it must be the full path of the existing directory with the collected data (letters, digits, . _ - /)"
    elif ! [[ "$MPDASH_OZON_ACCOUNT_KEY" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then error="MPDASH_OZON_ACCOUNT_KEY: 1-64 letters, digits, . _ -"
    else
      # shellcheck disable=SC2012
      read -r mode MPDASH_OUTBOX_GID < <(ls -ldn "$MPDASH_OUTBOX_HOST_DIR/" | awk '{print $1, $4}')
      if [ "$MPDASH_OUTBOX_GID" = 0 ] || [[ "$mode" != ????r?[xs]* ]]; then
        error="the directory $MPDASH_OUTBOX_HOST_DIR must belong to a group of its own that may read it (docs/ozon-ingest.md): now it is $mode, group $MPDASH_OUTBOX_GID"
      else MPDASH_INGEST=1
      fi
    fi
  fi
  MPDASH_SOURCE_ERROR="$error"
}
settle_ozon_source
# The scripts this one starts (mpdash-fw.sh, preflight.sh, watchdog.sh, smoke.sh) act on the same install.
# MPDASH_MARKETPLACES also because compose prefers the environment to stack.env.
export MPDASH_INSTANCE MPDASH_PORT_BASE MPDASH_DEMO MPDASH_MARKETPLACES

# Host ports, 127.0.0.1 only: api-gw (auth), api, mcp, web (deploy/shared/compose.yml).
MPDASH_PORT_GW="$MPDASH_PORT_BASE" MPDASH_PORT_API=$((MPDASH_PORT_BASE + 1)) MPDASH_PORT_MCP=$((MPDASH_PORT_BASE + 2)) MPDASH_PORT_WEB=$((MPDASH_PORT_BASE + 3))
MPDASH_PORTS=("$MPDASH_PORT_GW" "$MPDASH_PORT_API" "$MPDASH_PORT_MCP" "$MPDASH_PORT_WEB")
# Free space on the partitions of /srv/mpdash and the docker root before anything is copied.
MPDASH_MIN_DISK_GB="${MPDASH_MIN_DISK_GB:-30}"
# Limits of the stack total 5088 MiB (without the worker of a demo 3552); keep at least 2 GiB more for
# the other services.
MPDASH_MIN_MEM_GIVEN="${MPDASH_MIN_MEM_MB:-}"
settle_memory() {
  MPDASH_STACK_MEM_MB=5088
  if [ "$MPDASH_DEMO" = 1 ]; then MPDASH_STACK_MEM_MB=3552; fi
  MPDASH_MIN_MEM_MB="${MPDASH_MIN_MEM_GIVEN:-$((MPDASH_STACK_MEM_MB + 2048))}"
}
settle_memory
MPDASH_MIN_CPUS="${MPDASH_MIN_CPUS:-4}"
# Long-running services of compose.yml that up.sh starts together; mcp is added when enabled,
# the bot starts after them and on its own (up.sh, bot-up.sh).
MPDASH_CORE_SERVICES=(db auth rest api-gw worker api web)
if [ "$MPDASH_DEMO" = 1 ]; then MPDASH_CORE_SERVICES=(db auth rest api-gw api web); fi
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
# Provided by the owner (copied keys, never generated here); none for a marketplace the install does not have.
MPDASH_MARKET_SECRETS=()
if has_marketplace wb; then MPDASH_MARKET_SECRETS+=(wildberries-api.key); fi
if has_marketplace ozon && [ "$MPDASH_OZON_SOURCE" != ingest ]; then MPDASH_MARKET_SECRETS+=(ozon-seller-api.env ozon-performance-api.env); fi
MPDASH_OWNER_SECRETS=(${MPDASH_MARKET_SECRETS[@]+"${MPDASH_MARKET_SECRETS[@]}"} telegram-bot.token)
if [ "$MPDASH_DEMO" = 1 ]; then MPDASH_OWNER_SECRETS=(telegram-bot.token); fi

# path_meta PATH – "uid mode" (GNU stat on the host; tests put a shim first in PATH).
path_meta() { stat -c '%u %a' "$1"; }

# free_gb PATH – free space of the file system of PATH, whole GiB.
free_gb() { df -Pk "$1" | awk 'NR == 2 {print int($4 / 1048576)}'; }

# instance_env – the choice and what compose.yml takes from it, as KEY=VALUE lines for stack.env
# and state/instance. Nothing for the install without a name on its usual ports with both marketplaces:
# its files stay as they always were.
instance_env() {
  if [ "$MPDASH_INSTANCE" = mpdash ] && [ "$MPDASH_PORT_BASE" = 18300 ] && [ "$MPDASH_DEMO" = 0 ] && [ "$MPDASH_MARKETPLACES" = wb,ozon ] \
     && [ -z "$(instance_setting "$MPDASH_ROOT" MPDASH_INSTANCE)" ]; then return 0; fi
  printf '%s\n' "MPDASH_INSTANCE=$MPDASH_INSTANCE" "MPDASH_PORT_BASE=$MPDASH_PORT_BASE" "MPDASH_DEMO=$MPDASH_DEMO" "MPDASH_PROJECT=$MPDASH_PROJECT" \
    "MPDASH_PORT_GW=$MPDASH_PORT_GW" "MPDASH_PORT_API=$MPDASH_PORT_API" "MPDASH_PORT_MCP=$MPDASH_PORT_MCP" "MPDASH_PORT_WEB=$MPDASH_PORT_WEB" \
    "MPDASH_BRIDGE_INT=${MPDASH_BRIDGES[0]}" "MPDASH_BRIDGE_EDGE=${MPDASH_BRIDGES[1]}" "MPDASH_BRIDGE_EGRESS=${MPDASH_BRIDGES[2]}"
  # 0 in the demo: compose makes no worker container, whoever runs it and with whatever names.
  echo "MPDASH_WORKER_REPLICAS=$((1 - MPDASH_DEMO))"
  # Key files of the worker; compose mounts /dev/null for a marketplace the install does not have.
  if has_marketplace wb; then echo "MPDASH_FILE_WB_KEY=$MPDASH_SECRETS_DIR/wildberries-api.key"; else echo "MPDASH_FILE_WB_KEY=/dev/null"; fi
  if has_marketplace ozon && [ "$MPDASH_OZON_SOURCE" != ingest ]; then printf '%s\n' "MPDASH_FILE_OZON_SELLER=$MPDASH_SECRETS_DIR/ozon-seller-api.env" "MPDASH_FILE_OZON_PERF=$MPDASH_SECRETS_DIR/ozon-performance-api.env"
  else printf '%s\n' "MPDASH_FILE_OZON_SELLER=/dev/null" "MPDASH_FILE_OZON_PERF=/dev/null"; fi
  if [ "$MPDASH_INGEST" = 1 ]; then printf '%s\n' "MPDASH_OZON_SOURCE=ingest" "MPDASH_OUTBOX_HOST_DIR=$MPDASH_OUTBOX_HOST_DIR" "MPDASH_OUTBOX_GID=$MPDASH_OUTBOX_GID" "MPDASH_OZON_ACCOUNT_KEY=$MPDASH_OZON_ACCOUNT_KEY"; fi
  if [ "$MPDASH_INSTANCE" != mpdash ]; then printf '%s\n' "MPDASH_DATA_DIR=$MPDASH_DATA_DIR" "MPDASH_SECRETS_DIR=$MPDASH_SECRETS_DIR"; fi
}
# write_instance – state/instance, what later scripts read (up.sh, leave-demo.sh).
write_instance() {
  local f="$MPDASH_STATE_DIR/instance"
  if [ -z "$(instance_env)" ]; then return 0; fi
  printf '%s\n' "MPDASH_INSTANCE=$MPDASH_INSTANCE" "MPDASH_PORT_BASE=$MPDASH_PORT_BASE" "MPDASH_DEMO=$MPDASH_DEMO" \
    "MPDASH_MARKETPLACES=$MPDASH_DEPLOYED_MARKETPLACES" >"$f.tmp"
  chmod 600 "$f.tmp"
  put_in_place "$f.tmp" "$f"
}

# put_in_place TMP DEST – rename that survives a power cut: the content is on disk before the name, the
# name before anything that relies on it (without the fsyncs stack.env can come back as zero bytes).
put_in_place() {
  sync_path "$1"
  mv "$1" "$2"
  sync_path "$(dirname "$2")"
}
# env_lines GREP-ARGS... – lines of stack.env. "No such line" (grep 1) is fine, a read or write error (2) is not.
env_lines() { grep "$@" "$MPDASH_ENV_FILE" || [ $? -eq 1 ]; }
# set_env KEY VALUE – replace one line of stack.env (atomic, 0600). It holds the passwords: a copy that is
# not whole never takes its place.
set_env() {
  local tmp
  tmp="$(mktemp "$MPDASH_SECRETS_DIR/.stack.env.XXXXXX")" || die "cannot write to $MPDASH_SECRETS_DIR – $MPDASH_ENV_FILE stays as it was"
  { env_lines -v "^$1=" >"$tmp" && printf '%s=%s\n' "$1" "$2" >>"$tmp" && chmod 600 "$tmp"; } \
    || { rm -f "$tmp"; die "cannot make a whole new $MPDASH_ENV_FILE (is the disk full or broken?) – the old one stays as it was. Repair that, then run the same command again"; }
  put_in_place "$tmp" "$MPDASH_ENV_FILE"
}
# set_env_lines – the KEY=VALUE lines of stdin into stack.env, only what is not there yet.
set_env_lines() {
  local pair
  while IFS= read -r pair; do
    grep -qxF "$pair" "$MPDASH_ENV_FILE" || set_env "${pair%%=*}" "${pair#*=}"
  done
}

# --- from the demo to real data and back (leave-demo.sh, return-to-demo.sh) --------------------------
# state/switching exists from the first change to the last one: "script NAME", for the way back also
# "demo DIR" and "real DIR". Databases are half moved then, so up.sh waits for the script to be repeated.
MPDASH_SWITCHING="$MPDASH_STATE_DIR/switching"
switching() { if [ -f "$MPDASH_SWITCHING" ]; then sed -n "s/^$1 //p" "$MPDASH_SWITCHING"; fi; }
# switch_pending SCRIPT – stops if a switch was cut off, unless SCRIPT, the caller, is the one that finishes it.
switch_pending() {
  local s
  s="$(switching script)"
  [ -z "$s" ] || [ "$s" = "$1" ] || die "$s was cut off, the databases are half moved – run $MPDASH_SHARED_DIR/$s again, it goes on. Nothing changed"
}
# begin_switch LINE... – the file above, whole or not at all.
begin_switch() {
  printf '%s\n' "$@" >"$MPDASH_SWITCHING.tmp"
  put_in_place "$MPDASH_SWITCHING.tmp" "$MPDASH_SWITCHING"
}
# one_disk PATH... – stops unless every PATH that exists can be renamed into MPDASH_ROOT and back: the same
# disk, and no mount of its own on the way. Between two disks mv copies, and a copy that is cut off is half a
# database.
one_disk() {
  local p disk
  disk="$(stat -c %d "$MPDASH_ROOT")"
  for p in "$@"; do
    [ -e "$p" ] || continue
    if [ "$(stat -c %d "$p")" != "$disk" ] || ! awk -v p="$(realpath "$p")" -v r="$(realpath "$MPDASH_ROOT")" '
        function under(a, b) { return b == "/" || index(a "/", b "/") == 1 }
        under(p, $5) && length($5) >= length(mp) { mp = $5 }
        under(r, $5) && length($5) >= length(mr) { mr = $5 }
        $5 != p && under($5, p) { inner = 1 }
        END { exit (mp != mr || inner) }' "$MPDASH_PROC_MOUNTINFO"; then
      die "$p is on another disk than $MPDASH_ROOT, or is mounted separately. The databases can only change places within one disk. Move $p to the disk of $MPDASH_ROOT, then run the same command again. Nothing changed"
    fi
  done
}
# move_dir SRC DEST – a rename that is on disk before the next step.
move_dir() {
  mv "$1" "$2"
  sync_path "$(dirname "$1")"
  sync_path "$(dirname "$2")"
}
# move_files SRC DEST – the files of the directory SRC into the directory DEST, likewise.
move_files() {
  local f
  if [ ! -d "$1" ]; then return 0; fi
  find "$1" -maxdepth 1 -type f | while IFS= read -r f; do mv "$f" "$2/"; done
  sync_path "$1"
  sync_path "$2"
}
# container_there ID – Docker has this container. Stops if Docker does not say: silence is not a "no".
container_there() {
  local out
  if out="$(docker inspect --format '{{.Name}}' "$1" 2>&1)"; then return 0; fi
  grep -qi 'no such' <<<"$out" || die "docker does not say whether container $1 still exists ($out) – the databases stay where they are. Check it with: docker ps. Then run the same command again"
  return 1
}
# remove_containers – the recorded containers of this install: they hold files of the database open. Their
# networks stay for up.sh. Returns only if Docker has no container of the project at all. One that this
# install did not record is somebody else's: neither removed nor recorded.
remove_containers() {
  local kind id left
  if [ -f "$MPDASH_OWNED_FILE" ]; then
    while read -r kind id; do
      if [ "$kind" = container ] && container_there "$id"; then
        docker stop -t 60 "$id" >/dev/null
        docker rm -f "$id" >/dev/null
      fi
    done <"$MPDASH_OWNED_FILE"
  fi
  left="$(project_containers)"
  [ -z "$left" ] || die "there are containers labelled '$MPDASH_PROJECT' that up.sh did not start: $(tr '\n' ' ' <<<"$left")– the databases stay where they are. Remove these containers (docker ps -a shows them), then run the same command again"
  if [ -f "$MPDASH_OWNED_FILE" ]; then
    awk '$1 != "container"' "$MPDASH_OWNED_FILE" >"$MPDASH_OWNED_FILE.tmp"
    chmod 600 "$MPDASH_OWNED_FILE.tmp"
    put_in_place "$MPDASH_OWNED_FILE.tmp" "$MPDASH_OWNED_FILE"
  fi
  log "containers of $MPDASH_PROJECT removed"
}
# Who may enter: these lines name accounts of one database, so they are kept with it.
MPDASH_ACCESS_KEYS='MPDASH_MCP_ALLOWED_USERS|MPDASH_BOT_ALLOWED_TG_IDS|MPDASH_BOT_ADMIN_TG_IDS'
# put_aside DIR – the database, its configuration, its dumps and its access lists go from their places to
# DIR. A repeat moves what is left.
put_aside() {
  local d
  mkdir -p "$1/backups"
  sync_path "$1"
  sync_path "$(dirname "$1")"
  if [ ! -e "$1/access.env" ]; then
    env_lines -E "^($MPDASH_ACCESS_KEYS)=" >"$1/access.env.tmp" \
      || { rm -f "$1/access.env.tmp"; die "cannot copy the access lists of $MPDASH_ENV_FILE to $1 (is the disk full or broken?) – the databases stay where they are. Repair that, then run the same command again"; }
    put_in_place "$1/access.env.tmp" "$1/access.env"
  fi
  for d in db db-config; do
    if [ -d "$MPDASH_DATA_DIR/$d" ] && [ -n "$(ls -A "$MPDASH_DATA_DIR/$d")" ]; then
      [ ! -e "$1/$d" ] || die "$1/$d exists already – move it away by hand, then run this again"
      move_dir "$MPDASH_DATA_DIR/$d" "$1/$d"
    fi
  done
  move_files "$MPDASH_BACKUP_DIR" "$1/backups"
  # An unfinished migration belonged to this database.
  rm -f "$MPDASH_STATE_DIR/migrate-incomplete"
  [ ! -e "$MPDASH_DATA_DIR/db/PG_VERSION" ] || die "$MPDASH_DATA_DIR/db still holds a database – run this again"
}

# The settings of the instance go in through the environment too: compose prefers it to the env file.
compose() {
  local line vars=() files=(-f "$MPDASH_COMPOSE_FILE")
  if [ "$MPDASH_INGEST" = 1 ]; then files+=(-f "$MPDASH_SHARED_DIR/compose.ingest.yml"); fi
  while IFS= read -r line; do vars+=("$line"); done < <(instance_env)
  env ${vars[@]+"${vars[@]}"} docker compose -p "$MPDASH_PROJECT" "${files[@]}" --env-file "$MPDASH_ENV_FILE" "$@"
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
# (the file in git carries mpdash.example.com, so it can be validated and tested as is), and the
# ports and names of the instance: snippets are global in Caddy, two sites cannot both define them.
render_caddy_site() {
  local web mcp
  web="$(env_value MPDASH_WEB_DOMAIN)" || return 1
  mcp="$(env_value MPDASH_MCP_DOMAIN)" || return 1
  (require_domains "$web" "$mcp") || return 1
  sed -E -e "s/1830([0-3])/@PORT\1@/g" -e "s/@PORT0@/$MPDASH_PORT_GW/g" -e "s/@PORT1@/$MPDASH_PORT_API/g" \
    -e "s/@PORT2@/$MPDASH_PORT_MCP/g" -e "s/@PORT3@/$MPDASH_PORT_WEB/g" \
    -e "s/mpdash(-edge\.secret|\.caddy)/mpdash$MPDASH_SUFFIX\1/g" -e "s/mpdash_(logs|fwd)/mpdash${MPDASH_SUFFIX/-/_}_\1/g" \
    -e "s/project \`mpdash\`/project \`$MPDASH_PROJECT\`/g" \
    -e "s/mpdash-mcp\.example\.com/@MCP@/g" -e "s/mpdash\.example\.com/$web/g" -e "s/@MCP@/$mcp/g" "$MPDASH_CADDY_SITE_SRC" >"$1"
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

# caddy_import_present – the main Caddyfile imports the directory our files go to.
caddy_import_present() { caddy_top_imports | grep -qxF "$MPDASH_CADDY_SITES_DIR/*.caddy"; }
# caddy_import_recorded RECORD – the line in the Caddyfile is the one this record is about: the file still
# begins with the backup and our line below it (sites may have been added after that).
caddy_import_recorded() {
  local backup marker
  [ -f "$1" ] && read -r _ _ backup marker <"$1" || return 1
  [ "$marker" = import-added-by-us ] && [ -f "$backup" ] || return 1
  cmp -s -n "$(caddyfile_with_import "$backup" /dev/stdout | wc -c)" <(caddyfile_with_import "$backup" /dev/stdout) "$MPDASH_CADDYFILE"
}
# caddy_import_foreign – the line is there and none of our installs added it: another stack's line.
caddy_import_foreign() {
  local o
  caddy_import_present || return 1
  while IFS= read -r o; do
    if [ -n "$o" ] && caddy_import_recorded "$(instance_root "$o")/state/caddy-import"; then return 1; fi
  done < <(installed_instances)
  ! caddy_import_recorded "$MPDASH_STATE_DIR/caddy-import"
}
# other_caddy_site – a file of another install or stack under the import line, if any.
other_caddy_site() {
  local f
  for f in "$MPDASH_CADDY_SITES_DIR"/*.caddy; do
    if [ -f "$f" ] && [ "$f" != "$MPDASH_CADDY_TARGET" ]; then echo "$f"; return 0; fi
  done
}
# caddy_route_lost – prints why our sites are not served any more and returns 0; returns 1 while all
# is well or caddy-add.sh has not run. The line may belong to another stack, whose rollback takes it out.
caddy_route_lost() {
  local d live
  { [ -f "$MPDASH_STATE_DIR/caddy-installed" ] && [ ! -f "$MPDASH_STATE_DIR/caddy-pending" ]; } || return 1
  [ -f "$MPDASH_CADDY_TARGET" ] || { echo "$MPDASH_CADDY_TARGET is gone, our sites are not served – put it back: $MPDASH_SHARED_DIR/caddy-add.sh"; return 0; }
  if ! caddy_import_present; then
    echo "the line '$MPDASH_CADDY_IMPORT_LINE' is gone from $MPDASH_CADDYFILE, our sites are not served – put it back: $MPDASH_SHARED_DIR/caddy-add.sh --add-import"
    return 0
  fi
  live="$(curl -sf --max-time 10 "$MPDASH_CADDY_ADMIN/config/")" || { echo "the running Caddy does not answer on $MPDASH_CADDY_ADMIN"; return 0; }
  # The sites of the installed file: a new domain in stack.env comes with the next caddy-add.sh.
  for d in $(caddy_site_hosts "$MPDASH_CADDY_TARGET" | sed 's|^https://||'); do
    if ! grep -qF "\"$d\"" <<<"$live"; then
      echo "the running Caddy has no site $d (the files are there: was Caddy reloaded or changed by another stack?) – check: $MPDASH_SHARED_DIR/smoke.sh --caddy, then systemctl reload caddy"
      return 0
    fi
  done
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

MPDASH_LOCK_FILE="${MPDASH_LOCK_FILE:-$MPDASH_LOCK_DIR/mpdash$MPDASH_SUFFIX-deploy.lock}"
MPDASH_CADDY_USER="${MPDASH_CADDY_USER:-caddy}"
MPDASH_CADDY_ADMIN="${MPDASH_CADDY_ADMIN:-http://localhost:2019}"
MPDASH_CADDY_SITES_DIR="${MPDASH_CADDY_SITES_DIR:-$(dirname "$MPDASH_CADDYFILE")/sites}"
MPDASH_CADDY_TARGET="$MPDASH_CADDY_SITES_DIR/$MPDASH_CADDY_SITE_NAME"
MPDASH_CADDY_SECRET="$MPDASH_CADDY_SITES_DIR/mpdash$MPDASH_SUFFIX-edge.secret"
# The single line caddy-add.sh may append to the main Caddyfile.
MPDASH_CADDY_IMPORT_LINE="import $MPDASH_CADDY_SITES_DIR/*.caddy"
MPDASH_OWNED_FILE="$MPDASH_STATE_DIR/docker-owned"
MPDASH_IMAGES_DIR="${MPDASH_IMAGES_DIR:-$MPDASH_ROOT/images}"
MPDASH_BACKUP_DIR="${MPDASH_BACKUP_DIR:-$MPDASH_ROOT/backups}"
MPDASH_CRON_FILE="${MPDASH_CRON_FILE:-$MPDASH_CRON_DIR/mpdash-watchdog$MPDASH_SUFFIX}"
MPDASH_WATCHDOG_FLAG="$MPDASH_STATE_DIR/watchdog.stopped"
# Watchdog limits: mpdash's own data, free space left for the other services.
MPDASH_WATCHDOG_MAX_ROOT_GB="${MPDASH_WATCHDOG_MAX_ROOT_GB:-20}"
MPDASH_WATCHDOG_MIN_FREE_GB="${MPDASH_WATCHDOG_MIN_FREE_GB:-25}"

# take_lock – one up / upgrade / rollback at a time (fd 9 stays open until the script ends).
take_lock() {
  exec 9>>"$MPDASH_LOCK_FILE"
  flock -n 9 || die "another up.sh / rollback.sh / caddy-add.sh or a watchdog tick holds $MPDASH_LOCK_FILE – wait for it"
}

# take_caddy_lock – one change of the host's Caddy at a time: the instances share it, each has its
# own deploy lock.
take_caddy_lock() {
  exec 7>>"$MPDASH_LOCK_DIR/mpdash-caddy.lock"
  flock -n 7 || die "another instance is changing Caddy right now (lock $MPDASH_LOCK_DIR/mpdash-caddy.lock) – wait for it. Nothing changed"
}
# host_lock / host_unlock – short steps that look at the other instances (who has which ports,
# which image is still needed) and then write: two installs at once take turns.
host_lock() {
  exec 8>>"$MPDASH_LOCK_DIR/mpdash-host.lock"
  flock -w 300 8 || die "another instance holds $MPDASH_LOCK_DIR/mpdash-host.lock for 5 minutes – wait for its up.sh, then rerun"
}
host_unlock() { exec 8>&-; }

# token_value FILE – a token as the services read it: no white space around it, no byte order mark.
token_value() { if [ -f "$1" ]; then LC_ALL=C tr -cd '!-~' <"$1"; fi; }
# bot_token_conflict – one line if another install has our bot token: in its file, or in the copy its
# web app runs with (two pollers of one bot stop each other). Callers hold host_lock. Prints no token.
bot_token_conflict() {
  local o root f own have
  own="$(token_value "$MPDASH_SECRETS_DIR/telegram-bot.token")"
  [ -n "$own" ] || return 0
  while IFS= read -r o; do
    [ -n "$o" ] || continue
    root="$(instance_root "$o")"
    for f in telegram-bot.token web-telegram-bot.token; do
      have="$(token_value "$root/secrets/$f")"
      if [ "$own" = "$have" ]; then
        echo "the bot token in $MPDASH_SECRETS_DIR/telegram-bot.token is the one of instance '$o': each instance needs its own bot"
        break
      fi
    done
  done < <(other_instances)
}
# instance_conflicts WEB MCP – one line per thing another install on this host already has: ports, a
# domain, the bot token. WEB / MCP may be empty.
instance_conflicts() {
  local o root base d have key
  while IFS= read -r o; do
    [ -n "$o" ] || continue
    root="$(instance_root "$o")" base="$(instance_port_base "$o")"
    if valid_port_base "$base" && [ "$MPDASH_PORT_BASE" -le $((base + 3)) ] && [ "$base" -le $((MPDASH_PORT_BASE + 3)) ]; then
      echo "ports $MPDASH_PORT_BASE-$((MPDASH_PORT_BASE + 3)) overlap $base-$((base + 3)) of instance '$o' ($root)"
    fi
    [ -f "$root/secrets/stack.env" ] || continue
    for key in MPDASH_WEB_DOMAIN MPDASH_MCP_DOMAIN; do
      have="$(grep -m1 "^$key=" "$root/secrets/stack.env" | cut -d= -f2- || true)"
      for d in "$@"; do
        if [ -n "$d" ] && [ "$d" = "$have" ]; then echo "domain $d is already used by instance '$o' ($root)"; fi
      done
    done
  done < <(other_instances)
  bot_token_conflict
}
# tag_used_by TAG – another install that runs mpdash-app:TAG, if any.
tag_used_by() {
  local o
  while IFS= read -r o; do
    if [ -n "$o" ] && grep -qxF "MPDASH_APP_TAG=$1" "$(instance_root "$o")/secrets/stack.env" 2>/dev/null; then echo "$o"; return 0; fi
  done < <(other_instances)
}
# image_recorded_by ID – another install that recorded the image in its images-owned, if any.
image_recorded_by() {
  local o
  while IFS= read -r o; do
    if [ -n "$o" ] && grep -qxF "$1" "$(instance_root "$o")/state/images-owned" 2>/dev/null; then echo "$o"; return 0; fi
  done < <(other_instances)
}

# cron_check – the cron daemon runs (the disk watchdog is a file in /etc/cron.d); dies otherwise.
cron_check() {
  local state
  state="$(systemctl is-active cron 2>/dev/null || true)"
  [ "$state" = active ] || die "cron is '${state:-unknown}', expected active – the disk watchdog ($MPDASH_CRON_FILE) would never run; $1"
}

# check_capacity [FREED_MB] – memory and disk for the next up.sh, as lines of the caller's ok / warn / bad.
# FREED_MB: what a stop of our running containers gives back; without it their limits count (an update).
# The caller sets images_tar and archive_kb (see preflight.sh).
# shellcheck disable=SC2154 # those two
check_capacity() {
  local others avail_kb avail_mb running_mem id row own_running_mb need_mb foreign_mem second own_mb sum_mb parts p mb nolimit total_mb
  local min_disk_gb have_gb need_gb probe droot pair where part kb size_kb left_gb
  others="$(other_instances | tr '\n' ' ')"
  avail_kb="$(awk '/^MemAvailable:/ {print $2}' "$MPDASH_PROC_MEMINFO" 2>/dev/null || true)"
  avail_mb=$(( ${avail_kb:-0} / 1024 ))
  # Every running container: "project MiB name"; no project = "-", no limit = 0.
  running_mem="$(for id in $(docker ps -q --no-trunc 2>/dev/null || true); do
    row="$(docker inspect --format '{{.HostConfig.Memory}} {{.Name}} {{index .Config.Labels "com.docker.compose.project"}}' "$id" 2>/dev/null || true)"
    awk 'NF {sub(/^\//, "", $2); print ($3 == "" ? "-" : $3), int($1 / 1048576), $2}' <<<"$row"
  done)"
  # An update: what our own running containers may use is already taken out of MemAvailable.
  own_running_mb="${1:-$(awk -v p="$MPDASH_PROJECT" '$1 == p {n += $2} END {print n + 0}' <<<"$running_mem")}"
  need_mb=$((MPDASH_MIN_MEM_MB - own_running_mb))
  if [ "$need_mb" -lt 0 ]; then need_mb=0; fi
  if [ "$avail_mb" -ge "$need_mb" ]; then
    ok "MemAvailable ${avail_mb} MiB (stack limit $MPDASH_STACK_MEM_MB MiB, need ${need_mb})"
  else
    bad "MemAvailable ${avail_mb} MiB < ${need_mb} MiB – the stack would squeeze the other services"
  fi
  # The first start next to another install or any other Docker project: what they use now says little
  # about what they may use, so the limits of all together must fit into the memory of the host.
  # A switch between demo and real data removes the containers and keeps the recorded networks: the up.sh
  # after it is an update. rollback.sh empties the record.
  foreign_mem="$(awk -v p="$MPDASH_PROJECT" 'NF && $1 != p' <<<"$running_mem")"
  second=0
  if [ -n "$others$foreign_mem" ] && [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$MPDASH_PROJECT" 2>/dev/null || true)" ] \
     && ! grep -qs '^network ' "$MPDASH_OWNED_FILE"; then second=1; fi
  if [ "$second" -eq 1 ]; then
    own_mb="$(awk -v demo="$MPDASH_DEMO" '/^  [a-z-]+:$/ {svc = $1} $1 == "mem_limit:" && svc != "migrate:" && !(demo == 1 && svc == "worker:") {sub(/m$/, "", $2); n += $2} END {print n + 0}' "$MPDASH_COMPOSE_FILE")"
    sum_mb="$own_mb" parts="$MPDASH_PROJECT $own_mb"
    while read -r p mb; do
      if [ -n "$p" ]; then sum_mb=$((sum_mb + mb)) parts="$parts, ${p/#-/containers without a project} $mb"; fi
    done < <(awk 'NF {mb[$1] += $2} END {for (p in mb) print p, mb[p]}' <<<"$foreign_mem" | sort)
    nolimit="$(awk 'NF && $2 == 0 {print $3}' <<<"$foreign_mem" | tr '\n' ' ')"
    if [ -n "$nolimit" ]; then warn "containers without a memory limit, not in the sum below: $nolimit"; fi
    total_mb=$(( $(awk '/^MemTotal:/ {print $2}' "$MPDASH_PROC_MEMINFO" 2>/dev/null || echo 0) / 1024 ))
    # 2 GiB for the system and the other services, as in MPDASH_MIN_MEM_MB.
    if [ "$total_mb" -ge $((sum_mb + 2048)) ]; then ok "memory limits of all Docker projects: ${sum_mb} of ${total_mb} MiB ($parts)"
    else bad "memory limits of all Docker projects together: ${sum_mb} MiB + 2048 for the host > ${total_mb} MiB ($parts) – a bigger server, or this install elsewhere"; fi
  fi
  # Disk: this instance may grow to its own watchdog limit without pushing the host below the free space
  # at which the watchdogs of the other installs stop their workers. What it holds already (a start
  # after a rollback) is not needed twice.
  min_disk_gb="$MPDASH_MIN_DISK_GB"
  if [ "$second" -eq 1 ]; then
    have_gb=$(( $(du -sxk "$MPDASH_ROOT" 2>/dev/null | awk '{print $1}' || true) / 1048576 ))
    need_gb=$((MPDASH_WATCHDOG_MAX_ROOT_GB + MPDASH_WATCHDOG_MIN_FREE_GB - have_gb))
    if [ "$min_disk_gb" -lt "$need_gb" ]; then min_disk_gb="$need_gb"; fi
  fi
  # Real partitions of /srv/mpdash and of the docker root, checked BEFORE the archive is copied:
  # the archive (in /srv/mpdash/images) and the loaded image (docker root) both count.
  probe="$MPDASH_ROOT"
  while [ ! -e "$probe" ]; do probe="$(dirname "$probe")"; done
  droot="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
  if [ ! -e "$droot" ]; then bad "cannot read DockerRootDir"; droot=""; fi
  for pair in "srv:$probe" "docker:$droot"; do
    where="${pair#*:}"
    [ -n "$where" ] || continue
    part="$(df -Pk "$where" | awk 'NR == 2 {print $1 " on " $6}')"
    kb="$(df -Pk "$where" | awk 'NR == 2 {print $4}')"
    if [ -n "$images_tar" ] && [ -f "$images_tar" ]; then size_kb=0; else size_kb="$archive_kb"; fi
    left_gb=$(( (kb - size_kb) / 1048576 ))
    if [ "$left_gb" -ge "$min_disk_gb" ]; then ok "free on $where ($part): ${left_gb} GiB after the archive (min $min_disk_gb)"; else bad "free on $where ($part): ${left_gb} GiB after the archive < ${min_disk_gb} GiB – do not copy it"; fi
  done
  [ ! -e "$MPDASH_WATCHDOG_FLAG" ] || bad "disk watchdog stop flag $MPDASH_WATCHDOG_FLAG: $(cat "$MPDASH_WATCHDOG_FLAG")"
}

# own_usage_mb – what the running containers of this install use now, MiB; 0 if Docker does not say.
own_usage_mb() {
  local ids
  ids="$(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$MPDASH_PROJECT" 2>/dev/null | tr '\n' ' ')" || ids=""
  if [ -z "$ids" ]; then echo 0; return 0; fi
  # shellcheck disable=SC2086 # one id per word
  { docker stats --no-stream --format '{{.MemUsage}}' $ids 2>/dev/null || true; } | awk '
    { u = $1; gsub(/[0-9.]/, "", u); sum += ($1 + 0) * (u == "GiB" ? 1024 : u == "MiB" ? 1 : u == "KiB" ? 1 / 1024 : 0) }
    END { print int(sum) }'
}

sha256_file() { sha256sum "$1" | awk '{print $1}'; }

# file_ours FILE RECORD – FILE is the one a script of ours wrote (its sha256 is a line of RECORD).
file_ours() { [ -f "$1" ] && [ -f "$2" ] && grep -qxF "$(sha256_file "$1")" "$2"; }
# temp_next_to PATH – a new, empty file of its own in the directory of PATH, for a rename over PATH.
temp_next_to() { mktemp "$(dirname "$1")/.$(basename "$1").XXXXXX"; }
# drop_temps PATH – such files of killed runs.
drop_temps() { rm -f -- "$(dirname "$1")/.$(basename "$1")".??????; }
# publish_file SRC DEST RECORD – put SRC at DEST (0644). Killed at any point, DEST is the old or the
# new file, whole, and RECORD knows both: the next run goes on instead of calling it foreign.
publish_file() {
  local tmp
  drop_temps "$2"
  tmp="$(temp_next_to "$2")" || die "cannot write next to $2"
  { { if file_ours "$2" "$3"; then sha256_file "$2"; fi; sha256_file "$1"; } >"$3.tmp" && mv -f "$3.tmp" "$3" \
      && cp "$1" "$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$2" \
      && sha256_file "$2" >"$3.tmp" && mv -f "$3.tmp" "$3"; } || die "cannot write $2"
  rm -f "$1"
}

# project_containers – ids of all containers labelled as this project. Stops if Docker cannot list them: an
# unknown list is never an empty one.
project_containers() {
  docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$MPDASH_PROJECT" \
    || die "docker cannot list the containers of $MPDASH_PROJECT – is Docker running? Check it with: docker ps. Then run the same command again"
}
# mpdash_resources – "container ID" / "network ID" of everything labelled as project mpdash.
mpdash_resources() {
  local containers networks
  containers="$(project_containers)" || return 1
  networks="$(mpdash_network_ids)" || die "docker cannot list the networks of $MPDASH_PROJECT – check it with: docker network ls. Then run the same command again"
  awk 'NF {print "container " $1}' <<<"$containers"
  awk 'NF {print "network " $1}' <<<"$networks"
}
# state/docker-pending – a script of ours is creating containers and has not recorded them yet. It
# is made after the check that nothing unrecorded exists, under the deploy lock.
begin_docker() { : >"$MPDASH_OWNED_FILE.pending"; trap 'record_resources' EXIT; }
# adopt_pending – after take_lock: record what a killed run left. The label of the project alone is no
# proof, a foreign project may have the same name: new containers must come from our compose directory,
# new networks have one of our bridges. Anything else is foreign to the checks that follow.
adopt_pending() {
  local kind id from tmp="$MPDASH_OWNED_FILE.tmp"
  [ -f "$MPDASH_OWNED_FILE.pending" ] || return 0
  mpdash_resources | sort -u | while read -r kind id; do
    if [ -f "$MPDASH_OWNED_FILE" ] && grep -qxF "$kind $id" "$MPDASH_OWNED_FILE"; then echo "$kind $id"; continue; fi
    if [ "$kind" = container ]; then
      from="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$id" 2>/dev/null || true)"
      if [ -n "$from" ] && [ "$from" -ef "$(dirname "$MPDASH_COMPOSE_FILE")" ]; then echo "$kind $id"; fi
    elif ! unisolated_networks | grep -q "^$id "; then echo "$kind $id"
    fi
  done >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$MPDASH_OWNED_FILE"
  rm -f "$MPDASH_OWNED_FILE.pending"
  log "containers of an interrupted run recorded"
}
# foreign_resources – labelled resources this deployment did not record (not ours: never touched).
foreign_resources() {
  local kind id
  [ ! -f "$MPDASH_OWNED_FILE.pending" ] || return 0
  mpdash_resources | while read -r kind id; do
    if [ -f "$MPDASH_OWNED_FILE" ] && grep -qxF "$kind $id" "$MPDASH_OWNED_FILE"; then continue; fi
    echo "$kind $id"
  done
}
# record_resources – the state file lists exactly the labelled resources that exist now.
record_resources() {
  local tmp="$MPDASH_OWNED_FILE.tmp"
  mpdash_resources | sort -u >"$tmp" || return 1
  chmod 600 "$tmp"
  mv "$tmp" "$MPDASH_OWNED_FILE"
  rm -f "$MPDASH_OWNED_FILE.pending"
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

# Fixed bridge names of the compose networks (compose.yml driver_opts; at most 15 characters in Linux:
# valid_instance). mpdash-fw matches exactly these three: a pattern like br-NAME-+ would also catch the
# bridge of a foreign project with a similar name.
if [ "$MPDASH_INSTANCE" = mpdash ]; then
  MPDASH_BRIDGES=(br-mpd-int br-mpd-edge br-mpd-egress)
  MPDASH_BRIDGE_GLOB="br-mpd*"   # in messages
else
  MPDASH_BRIDGES=("br-$MPDASH_INSTANCE-int" "br-$MPDASH_INSTANCE-edg" "br-$MPDASH_INSTANCE-egr")
  MPDASH_BRIDGE_GLOB="br-$MPDASH_INSTANCE-*"
fi
MPDASH_FW_CHAIN="MPDASH-FW$(tr '[:lower:]' '[:upper:]' <<<"$MPDASH_SUFFIX")"
# The usual VPN interface (Tailscale; the rule does nothing without it): new connections from mpdash's bridges routed out of it are dropped too.
MPDASH_FW_TAILNET_IF="tailscale0"
MPDASH_FW_UNIT_NAME="mpdash-fw$MPDASH_SUFFIX.service"
MPDASH_FW_UNIT="${MPDASH_FW_UNIT:-$MPDASH_SYSTEMD_DIR/$MPDASH_FW_UNIT_NAME}"
MPDASH_FW_RECORD="$MPDASH_STATE_DIR/fw-installed"
MPDASH_FW_UNIT_RECORD="$MPDASH_STATE_DIR/fw-unit-installed"
# docker.service drop-in: Requires= / After=mpdash-fw.service – Docker (meant to run only mpdash)
# does not start unless mpdash-fw succeeded (fail-closed boot order).
# Only for the install without a name: a named one shares Docker with the others, so Docker must
# start without it. Its unit has OnFailure= instead: a unit that stops its containers.
MPDASH_FW_DROPIN="${MPDASH_FW_DROPIN:-$MPDASH_SYSTEMD_DIR/docker.service.d/mpdash-fw$MPDASH_SUFFIX.conf}"
MPDASH_FW_DROPIN_RECORD="$MPDASH_STATE_DIR/fw-dropin-installed"
MPDASH_FW_FAILED_NAME="mpdash-fw$MPDASH_SUFFIX-failed.service"
MPDASH_FW_FAILED_UNIT="$MPDASH_SYSTEMD_DIR/$MPDASH_FW_FAILED_NAME"
MPDASH_FW_FAILED_RECORD="$MPDASH_STATE_DIR/fw-failed-installed"
# The rules of a named instance as a script of their own next to the unit: at boot they need neither
# the code directory nor /srv (mpdash-fw.sh).
MPDASH_FW_SCRIPT="$MPDASH_SYSTEMD_DIR/mpdash-fw$MPDASH_SUFFIX.sh"
MPDASH_FW_SCRIPT_RECORD="$MPDASH_STATE_DIR/fw-script-installed"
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
