#!/usr/bin/env bash
# Shared helpers for mpdash's deploy scripts. Source it, do not run it.
#
# Two database modes:
#   compose (default, server) – psql runs inside the `db` container of deploy/compose.yml;
#   direct  (local tests)     – psql runs on this host against MPDASH_DIRECT_* (see deploy/tests).
set -euo pipefail

MPDASH_DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MPDASH_REPO_DIR="$(cd "$MPDASH_DEPLOY_DIR/.." && pwd)"
MPDASH_USER="${MPDASH_USER:-mpdash}"
MPDASH_HOME="${MPDASH_HOME:-/home/$MPDASH_USER}"
MPDASH_SECRETS_DIR="${MPDASH_SECRETS_DIR:-$MPDASH_HOME/.secrets/mpdash}"
MPDASH_ENV_FILE="${MPDASH_ENV_FILE:-$MPDASH_SECRETS_DIR/supabase.env}"
# Fixed-size file system for Docker data and backups (hard disk ceiling, phase 1).
MPDASH_DATA_DIR="${MPDASH_DATA_DIR:-/srv/mpdash-data}"
MPDASH_BACKUP_DIR="${MPDASH_BACKUP_DIR:-$MPDASH_DATA_DIR/backups}"
# Gateway socket (phase 1 root): Envoy creates gw.sock in the PRIVATE dir
# (mpdash 0700, default ACL d:u:caddy:rw- so the socket gets u:caddy:rw-); root
# publishes a hard link of it in the PUBLIC dir (root:root 0700 + ACL u:caddy:rx) that Caddy
# uses: /srv/mpdash-gw/gw.sock (deploy/root/publish-gw-socket.sh). mpdash cannot
# write the public dir, so it cannot swap the name Caddy connects to. Both on one file
# system (a hard link). Same paths in deploy/compose.yml, deploy/caddy/mpdash.caddy and
# deploy/root/common.sh (scripts/check.sh).
MPDASH_GW_PRIVATE_DIR="${MPDASH_GW_PRIVATE_DIR:-/srv/mpdash-gw-private}"
MPDASH_GW_PUBLIC_DIR="${MPDASH_GW_PUBLIC_DIR:-/srv/mpdash-gw}"
# shellcheck disable=SC2034  # used by healthcheck.sh
MPDASH_GW_SOCKET="$MPDASH_GW_PRIVATE_DIR/gw.sock"
MPDASH_CADDY_USER="${MPDASH_CADDY_USER:-caddy}"
MPDASH_MIGRATIONS_DIR="${MPDASH_MIGRATIONS_DIR:-$MPDASH_REPO_DIR/db/migrations}"
MPDASH_DB_MODE="${MPDASH_DB_MODE:-compose}"
MPDASH_DB_ADMIN_USER="${MPDASH_DB_ADMIN_USER:-supabase_admin}"
MPDASH_DB_NAME="${MPDASH_DB_NAME:-postgres}"
# Address the login roles use; in compose mode `db` resolves to the container's own
# network IP, so the connection goes over TCP and the password is really checked.
MPDASH_ROLE_HOST="${MPDASH_ROLE_HOST:-db}"
MPDASH_ROLE_PORT="${MPDASH_ROLE_PORT:-5432}"
# Core services (admin profile meta/studio is never started by scripts).
# Arrays below are used by the scripts that source this file.
# shellcheck disable=SC2034
MPDASH_CORE_SERVICES=(db auth rest api-gw)
# shellcheck disable=SC2034
MPDASH_LOGIN_ROLES=(mpdash_sync mpdash_app mpdash_read)

log() { echo "[$(date -u +%H:%M:%S)] $*" >&2; }
die() { log "ERROR: $*"; exit 1; }

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# "UID GROUP MODE" of PATH, not following a symlink; MODE in octal with the special bits
# (2750). GNU stat on the server, BSD stat on macOS, where the tests may run.
path_meta() {
  local out uid group mode
  out="$(stat -c '%u %G %a' -- "$1" 2>/dev/null || stat -f '%u %Sg %Mp%Lp' -- "$1" 2>/dev/null)" || return 1
  read -r uid group mode <<<"$out"
  [[ "$mode" =~ ^[0-7]+$ ]] || return 1
  printf '%s %s %o\n' "$uid" "$group" "$((8#$mode))"
}

# Device number of the file system that holds PATH (not following a symlink).
dev_of() {
  stat -c '%d' -- "$1" 2>/dev/null || stat -f '%d' -- "$1" 2>/dev/null
}

# acl_of PATH – numeric effective ACL (getfacl -cpn), one entry per line, no empty lines;
# fails if getfacl fails (no ACL proof is a failed check).
acl_of() {
  local out
  out="$(getfacl -cpn "$1" 2>/dev/null)" || return 1
  grep -v '^$' <<<"$out"
}

# Expected ACLs of the gateway; CADDY_UID is numeric.
gw_public_acl() { printf 'user::rwx\nuser:%s:r-x\ngroup::---\nmask::r-x\nother::---\n' "$1"; }
gw_private_acl() {
  printf 'user::rwx\ngroup::---\nother::---\ndefault:user::rwx\ndefault:user:%s:rw-\ndefault:group::---\ndefault:mask::rw-\ndefault:other::---\n' "$1"
}
gw_socket_acl() { printf 'user::rw-\nuser:%s:rw-\ngroup::---\nmask::rw-\nother::---\n' "$1"; }

# Free space in KiB on the file system that holds DIR.
free_kb() {
  df -Pk "$1" | awk 'NR == 2 {print $4}'
}

# require_free_space DIR NEED_KB WHAT – die unless the disk of DIR (shared with the neighbour)
# keeps the reserve MPDASH_MIN_FREE_MB (default 5120) after writing NEED_KB more.
require_free_space() {
  local dir="$1" need_kb="$2" what="$3" min_mb="${MPDASH_MIN_FREE_MB:-5120}" avail
  [[ "$min_mb" =~ ^[0-9]+$ ]] || die "MPDASH_MIN_FREE_MB must be a number of MiB"
  avail="$(free_kb "$dir")"
  [[ "$avail" =~ ^[0-9]+$ ]] || die "cannot read the free space of $dir"
  if [ "$avail" -lt $((need_kb + min_mb * 1024)) ]; then
    die "$what: not enough free space on $dir – ${avail} KiB free, need ${need_kb} KiB + reserve $((min_mb * 1024)) KiB (MPDASH_MIN_FREE_MB)"
  fi
}

# Size of a file in KiB (0 if it does not exist).
file_kb() {
  if [ -f "$1" ]; then echo $(( ($(wc -c <"$1") + 1023) / 1024 )); else echo 0; fi
}

# Value of KEY from the stack env file, without printing it anywhere.
env_value() {
  local key="$1"
  [ -f "$MPDASH_ENV_FILE" ] || die "env file missing: $MPDASH_ENV_FILE"
  local line
  line="$(grep -m1 "^${key}=" "$MPDASH_ENV_FILE")" || die "$key not found in $MPDASH_ENV_FILE"
  printf '%s\n' "${line#*=}"
}

require_not_root() {
  [ "$(id -u)" -ne 0 ] || die "do not run as root; run as $MPDASH_USER"
}

require_mpdash_user() {
  require_not_root
  [ "$(id -un)" = "$MPDASH_USER" ] || die "run as $MPDASH_USER (now: $(id -un))"
}

# Never talk to the system Docker daemon: it is shared with the neighbour. The only endpoint
# allowed is this user's rootless socket $XDG_RUNTIME_DIR/docker.sock. DOCKER_HOST is
# pinned to it (set when unset, any other value refused). DOCKER_CONTEXT overrides
# DOCKER_HOST in the Docker CLI, so a set DOCKER_CONTEXT is refused. All of this runs
# before the first docker call; then the daemon must report itself as rootless.
mpdash_docker_host() { echo "unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/docker.sock"; }
require_rootless_docker() {
  [ -z "${DOCKER_CONTEXT:-}" ] || die "DOCKER_CONTEXT=$DOCKER_CONTEXT is set – it overrides DOCKER_HOST; unset it (only the rootless socket is used)"
  unset DOCKER_CONTEXT
  local want
  want="$(mpdash_docker_host)"
  if [ -z "${DOCKER_HOST:-}" ]; then
    export DOCKER_HOST="$want"
  fi
  [ "$DOCKER_HOST" = "$want" ] || die "DOCKER_HOST must be $want (now: $DOCKER_HOST)"
  local sock="${want#unix://}"
  if ! { [ -S "$sock" ] && [ -O "$sock" ]; }; then die "DOCKER_HOST socket $sock is not a socket owned by $(id -un)"; fi
  command -v docker >/dev/null 2>&1 || die "docker not found in PATH"
  local opts
  opts="$(docker info --format '{{json .SecurityOptions}}' 2>/dev/null)" \
    || die "docker daemon unreachable (DOCKER_HOST=$DOCKER_HOST)"
  [[ "$opts" == *rootless* ]] || die "docker daemon is not rootless – refusing to use the system daemon"
}

MPDASH_ROOTLESS_CHECKED=0
compose() {
  [ -f "$MPDASH_ENV_FILE" ] || die "env file missing: $MPDASH_ENV_FILE"
  # Every script that reaches Docker goes through here: never the system daemon, never root.
  if [ "$MPDASH_ROOTLESS_CHECKED" -ne 1 ]; then
    require_not_root
    require_rootless_docker
    MPDASH_ROOTLESS_CHECKED=1
  fi
  docker compose \
    --project-directory "$MPDASH_DEPLOY_DIR" \
    -f "$MPDASH_DEPLOY_DIR/compose.yml" \
    --env-file "$MPDASH_ENV_FILE" \
    "$@"
}

# psql as the database superuser; SQL comes on stdin.
psql_admin() {
  case "$MPDASH_DB_MODE" in
    compose)
      compose exec -T db psql -X -q -v ON_ERROR_STOP=1 \
        -h localhost -U "$MPDASH_DB_ADMIN_USER" -d "$MPDASH_DB_NAME" "$@"
      ;;
    direct)
      psql -X -q -v ON_ERROR_STOP=1 \
        -h "$MPDASH_DIRECT_ADMIN_HOST" -p "$MPDASH_DIRECT_PORT" -U "$MPDASH_DB_ADMIN_USER" -d "$MPDASH_DB_NAME" "$@"
      ;;
    *) die "unknown MPDASH_DB_MODE=$MPDASH_DB_MODE" ;;
  esac
}

# psql as a mpdash login role with its own password; SQL comes on stdin.
# The password travels only inside psql's stdin (\connect conninfo): never in argv
# or the environment, so it does not show up in `ps` or `docker inspect`.
psql_role() {
  local role="$1"
  shift
  local pwfile="$MPDASH_SECRETS_DIR/db-$role.password"
  [ -f "$pwfile" ] || die "password file missing for $role"
  local pw
  pw="$(<"$pwfile")"
  [[ "$pw" =~ ^[A-Za-z0-9]+$ ]] || die "unexpected characters in password file of $role"
  {
    printf "\\\\connect 'host=%s port=%s dbname=%s user=%s password=%s'\n" \
      "$MPDASH_ROLE_HOST" "$MPDASH_ROLE_PORT" "$MPDASH_DB_NAME" "$role" "$pw"
    cat
  } | psql_admin "$@"
}

# scram_verifier – SCRAM-SHA-256 verifier (what Postgres stores in pg_authid) of the
# password on stdin, computed here on the client: the server never receives
# the password itself, so no log or statistics on the server side can hold it. The
# password goes to python3 through a pipe, never through argv or the environment.
# Passwords here are [A-Za-z0-9] only, so SASLprep leaves them unchanged.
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

# tcp_probe HOST PORT – TCP connect from this process (this UID), never fails itself; prints
#   open             a listener accepted the connection;
#   closed:<reason>  refused, timeout, unreachable or blocked by a firewall – no access;
#   error:<reason>   the probe itself did not work (bad address, no python3, ...).
# An error is never "no access": callers treat it as a failed check.
# tcp_probe_control – positive and negative control of the same code on a listener of its
# own: prints "control:ok" only if it sees `open` on it and `closed:refused` after close.
MPDASH_TCP_PROBE_PY='
import errno, socket, sys
CLOSED = {errno.ECONNREFUSED: "refused", errno.EHOSTUNREACH: "unreachable", errno.ENETUNREACH: "unreachable",
          errno.EACCES: "blocked", errno.EPERM: "blocked", errno.ETIMEDOUT: "timeout"}
def probe(host, port):
    try:
        fam, typ, proto, _, addr = socket.getaddrinfo(host, int(port), type=socket.SOCK_STREAM, flags=socket.AI_NUMERICHOST)[0]
    except (OSError, ValueError, OverflowError):
        return "error:bad address"
    s = socket.socket(fam, typ, proto)
    s.settimeout(2)
    try:
        s.connect(addr)
        return "open"
    except socket.timeout:
        return "closed:timeout"
    except OSError as e:
        if e.errno in CLOSED:
            return "closed:" + CLOSED[e.errno]
        return "error:" + errno.errorcode.get(e.errno, str(e.errno))
    finally:
        s.close()
if sys.argv[1] == "--control":
    srv = socket.socket(); srv.bind(("127.0.0.1", 0)); srv.listen(1)
    port = srv.getsockname()[1]
    seen_open = probe("127.0.0.1", port)
    srv.close()
    seen_closed = probe("127.0.0.1", port)
    print("control:ok" if (seen_open, seen_closed) == ("open", "closed:refused") else "control:bad %s %s" % (seen_open, seen_closed))
else:
    print(probe(sys.argv[1], sys.argv[2]))
'
tcp_probe() {
  python3 -I -c "$MPDASH_TCP_PROBE_PY" "$1" "$2" 2>/dev/null || echo "error:probe did not run"
}
tcp_probe_control() {
  python3 -I -c "$MPDASH_TCP_PROBE_PY" --control 2>/dev/null || echo "control:probe did not run"
}

# --- neighbour latency guard -------------------------------------------------
# nb_psi – the highest "some avg10" (% of time the neighbour's tasks stalled on CPU, I/O or
# memory over 10 s, kernel PSI) of the cgroup MPDASH_NB_CGROUP; fails if a file is unreadable.
nb_psi() {
  local cg="${MPDASH_NB_CGROUP:-}" r v max=0
  for r in cpu io memory; do
    v="$(awk '$1 == "some" {sub("avg10=", "", $2); print $2}' "$cg/$r.pressure" 2>/dev/null)" || return 1
    [[ "$v" =~ ^[0-9]+(\.[0-9]+)?$ ]] || return 1
    max="$(awk -v a="$max" -v b="$v" 'BEGIN {print (b > a) ? b : a}')"
  done
  echo "$max"
}
# nb_guard_kill PGID – stop a guarded step with everything it started (docker CLI and its
# compose plugin): TERM to its whole process group, KILL to what is left after
# MPDASH_GUARD_KILL_WAIT seconds (10). Returns once no process of the group is left.
nb_guard_kill() {
  local g="$1" n="${MPDASH_GUARD_KILL_WAIT:-10}" i
  [[ "$n" =~ ^[0-9]+$ ]] || n=10
  kill -TERM -- "-$g" 2>/dev/null || return 0
  for ((i = 0; i < n * 5; i++)); do
    kill -0 -- "-$g" 2>/dev/null || return 0
    sleep 0.2
  done
  log "GUARD: step still running ${n}s after TERM – KILL"
  kill -KILL -- "-$g" 2>/dev/null || return 0
  for ((i = 0; i < 25; i++)); do
    kill -0 -- "-$g" 2>/dev/null || return 0
    sleep 0.2
  done
  log "GUARD: processes of group $g still there after KILL"
}
# nb_guard CMD... – run a heavy mpdash step (image pull, first start, first backup) while
# watching neighbour. Above MPDASH_NB_PSI_MAX (decision of the owner), or when PSI cannot be
# read, the step is killed and only mpdash is stopped (its stack and backup service), never
# neighbour; then the guard fails. Without a readable PSI or a threshold, or with the neighbour
# already over the threshold, the step never starts.
nb_guard() {
  local max="${MPDASH_NB_PSI_MAX:-}" cur pid rc=0 tripped=""
  [[ "$max" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "MPDASH_NB_PSI_MAX (neighbour stall threshold, %) is not set"
  if [ -z "${MPDASH_NB_CGROUP:-}" ] || ! cur="$(nb_psi)"; then
    die "PSI of neighbour (MPDASH_NB_CGROUP='${MPDASH_NB_CGROUP:-}') unreadable – step not started"
  fi
  if awk -v c="$cur" -v m="$max" 'BEGIN {exit !(c > m)}'; then
    die "neighbour stall ${cur}% over MPDASH_NB_PSI_MAX=${max}% already – step not started"
  fi
  log "guard: neighbour stall ${cur}% (limit ${max}%), running: $*"
  # In its own group the step no longer gets the terminal's Ctrl-C: an interrupt or a stop
  # of this script takes the step down first (traps set before the start: no gap).
  pid=""
  trap '[ -z "${pid:-${!:-}}" ] || nb_guard_kill "${pid:-$!}"; exit 130' INT
  trap '[ -z "${pid:-${!:-}}" ] || nb_guard_kill "${pid:-$!}"; exit 143' TERM HUP
  # The step gets its own process group (job control on for this one job), so the guard
  # reaches every process of it: docker CLI -> compose plugin, which a TERM to the CLI alone
  # does not stop. stdin /dev/null, as an async job without job control has it;
  # SIGTTOU ignored, so a background group on a terminal is not stopped by its output or
  # terminal settings (a stopped step would keep the guard waiting forever).
  set -m
  { trap '' TTOU; "$@"; } </dev/null &
  pid=$!
  set +m
  while kill -0 "$pid" 2>/dev/null; do
    if ! cur="$(nb_psi)"; then
      tripped="PSI of neighbour unreadable"
    elif awk -v c="$cur" -v m="$max" 'BEGIN {exit !(c > m)}'; then
      tripped="neighbour stall ${cur}% over MPDASH_NB_PSI_MAX=${max}%"
    fi
    [ -z "$tripped" ] || break
    sleep "${MPDASH_GUARD_INTERVAL:-1}"
  done
  if [ -n "$tripped" ]; then
    nb_guard_kill "$pid"
    wait "$pid" 2>/dev/null || true
    trap - INT TERM HUP
    log "GUARD: $tripped – stopping mpdash only"
    systemctl --user stop mpdash-backup.service >/dev/null 2>&1 || true
    compose stop >/dev/null 2>&1 || true
    die "stopped by the neighbour guard: $tripped"
  fi
  wait "$pid" || rc=$?
  trap - INT TERM HUP
  return "$rc"
}

# Database-side pg_dump of the whole database in custom format to stdout.
pg_dump_db() {
  case "$MPDASH_DB_MODE" in
    compose)
      # nice: compression in pg_dump is the CPU-heavy part; neighbour shares the cores.
      compose exec -T db nice -n 10 pg_dump -h localhost -U "$MPDASH_DB_ADMIN_USER" -d "$MPDASH_DB_NAME" -Fc "$@"
      ;;
    direct)
      nice -n 10 pg_dump -h "$MPDASH_DIRECT_ADMIN_HOST" -p "$MPDASH_DIRECT_PORT" -U "$MPDASH_DB_ADMIN_USER" -d "$MPDASH_DB_NAME" -Fc "$@"
      ;;
    *) die "unknown MPDASH_DB_MODE=$MPDASH_DB_MODE" ;;
  esac
}

# pg_restore reading a custom-format dump on stdin.
pg_restore_db() {
  case "$MPDASH_DB_MODE" in
    compose)
      compose exec -T db pg_restore -h localhost -U "$MPDASH_DB_ADMIN_USER" "$@"
      ;;
    direct)
      pg_restore -h "$MPDASH_DIRECT_ADMIN_HOST" -p "$MPDASH_DIRECT_PORT" -U "$MPDASH_DB_ADMIN_USER" "$@"
      ;;
    *) die "unknown MPDASH_DB_MODE=$MPDASH_DB_MODE" ;;
  esac
}
