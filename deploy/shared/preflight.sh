#!/usr/bin/env bash
# Read-only checks of the shared host before deploy/shared/up.sh. Changes nothing:
# no files, no daemon calls except reads (systemctl is-active, docker info / ps / image
# inspect, ss, df, iptables -S / -C, caddy validate of the CURRENT config, curl to the Caddy admin API).
# Prints OK / PLAN / WARN / FAIL lines and the plan; exits 1 on a FAIL.
#
# Usage: sudo deploy/shared/preflight.sh [--images mpdash-app-<tag>.tar | --archive-size BYTES]
#   --archive-size: run BEFORE copying the archive; its size counts against the free space.
set -euo pipefail
# The caller's stdin may be the rest of a block of commands (ssh HOST bash -s): nothing here may read it.
exec </dev/null

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

images_tar=""
archive_kb=0
while [ $# -gt 0 ]; do
  case "$1" in
    --images) images_tar="${2:-}"; shift 2 ;;
    --archive-size) [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "--archive-size needs bytes" >&2; exit 2; }; archive_kb=$(( $2 / 1024 )); shift 2 ;;
    *) echo "usage: $0 [--images TAR | --archive-size BYTES]" >&2; exit 2 ;;
  esac
done

fails=0
ok() { echo "OK    $*"; }
plan() { echo "PLAN  $*"; }
warn() { echo "WARN  $*"; }
bad() { echo "FAIL  $*"; fails=$((fails + 1)); }

echo "== preflight of the shared host for compose project '$MPDASH_PROJECT' (read-only)"
others="$(other_instances | tr '\n' ' ')"
if [ -n "$others" ]; then ok "instance '$MPDASH_INSTANCE' in $MPDASH_ROOT, next to: $others"; fi
if [ "$MPDASH_DEMO" = 1 ]; then ok "demo (MPDASH_DEMO=1): no worker, no marketplace keys"; fi
if [ -n "$MPDASH_MARKETPLACES_ERROR" ]; then bad "$MPDASH_MARKETPLACES_ERROR"
else
  ok "marketplaces: $MPDASH_MARKETPLACES (MPDASH_MARKETPLACES; another marketplace needs no key file)"
  pending="$(marketplaces_pending)"
  [ -z "$pending" ] || plan "$pending"
fi

# --- user and tools --------------------------------------------------------------------
if [ "$(id -u)" = "0" ]; then ok "running as root"; else bad "run as root (sudo): the system Docker daemon and /srv/mpdash are root-only"; fi
missing=""
for c in docker systemctl ss curl caddy python3 openssl df awk sha256sum flock runuser getent tar du; do
  command -v "$c" >/dev/null 2>&1 || missing="$missing $c"
done
if [ -z "$missing" ]; then ok "tools present"; else bad "missing tools:$missing (do NOT apt install them on this host – stop and ask)"; fi

# --- services of the host: only read their state ----------------------------------------
for unit in docker containerd caddy; do
  state="$(systemctl is-active "$unit" 2>/dev/null || true)"
  if [ "$state" = "active" ]; then ok "$unit is active"; else bad "$unit is '$state', expected active – do not start or restart it from here"; fi
done
if server="$(docker info --format '{{.ServerVersion}}' 2>/dev/null)" && [ -n "$server" ]; then
  ok "docker daemon answers (server $server)"
else
  bad "docker info failed – the system daemon does not answer"
fi
if cv="$(docker compose version --short 2>/dev/null)" && [ -n "$cv" ]; then
  ok "docker compose $cv present – reused, nothing installed"
else
  plan "docker compose missing – deploy/shared/compose-plugin.sh copies the pinned plugin to /root/.docker/cli-plugins (sha256 checked)"
fi

# --- capacity ---------------------------------------------------------------------------
cpus="$(nproc 2>/dev/null || echo 0)"
if [ "$cpus" -ge "$MPDASH_MIN_CPUS" ]; then ok "$cpus CPUs (stack limit 3.0)"; else bad "$cpus CPUs, need at least $MPDASH_MIN_CPUS"; fi
# shellcheck disable=SC2119 # the arguments of this script are not for it
check_capacity

# --- host isolation: mpdash-fw (deploy/shared/mpdash-fw.sh) and the listeners it keeps out of reach ----
# A container on a Docker bridge can open connections to every address of the host; mpdash-fw drops
# them for mpdash's bridges br-mpd*. up.sh installs it before any container starts.
fw_ok=0
if fw="$("$MPDASH_SHARED_DIR/mpdash-fw.sh" status 2>&1)"; then
  fw_ok=1
  case "${fw%% *}" in
    active) ok "mpdash-fw: ${fw#* }" ;;
    *) plan "mpdash-fw: ${fw#* } – up.sh puts $MPDASH_FW_CHAIN in INPUT / PREROUTING (iptables, ip6tables) and enables $MPDASH_FW_UNIT_NAME" ;;
  esac
else
  bad "mpdash-fw cannot be installed: $fw – stop and ask"
fi
# Boot order: docker.service requires mpdash-fw.service (drop-in), so a failed mpdash-fw at boot
# keeps Docker – and every mpdash container – down instead of up without isolation.
if boot="$("$MPDASH_SHARED_DIR/mpdash-fw.sh" boot 2>&1)"; then
  ok "mpdash-fw boot: ${boot#* }"
elif [ "$MPDASH_INSTANCE" != mpdash ]; then
  # A foreign file is a FAIL above; anything else is a first start or an interrupted one.
  plan "mpdash-fw boot: $boot – up.sh writes and enables it (before docker.service; Docker does not depend on it)"
elif [ "${boot%% *}" = absent ]; then
  plan "mpdash-fw boot: $boot – up.sh writes $MPDASH_FW_DROPIN (Requires= / After=mpdash-fw.service)"
elif [ "${boot%% *}" = notloaded ]; then
  plan "mpdash-fw boot: $boot – up.sh runs systemctl daemon-reload and checks again"
else
  bad "mpdash-fw boot: $boot – stop and ask"
fi
# Listener addresses without the %iface suffix (127.0.0.53%lo:53 of systemd-resolved is loopback).
ss_ok=1
listening="$(nonloopback_listeners)" || ss_ok=0
others="$(grep -vE '[:.](22|80|443)$' <<<"$listening" || true)"
if [ "$ss_ok" -eq 0 ]; then
  bad "cannot list the host's listeners (ss -Htln failed)"
elif [ -z "$listening" ]; then
  ok "no non-loopback listener"
elif [ "$fw_ok" -eq 1 ]; then
  ok "non-loopback listeners isolated from mpdash containers by mpdash-fw: $(tr '\n' ' ' <<<"$listening" | sed 's/ $//')"
elif [ -n "$others" ]; then
  bad "non-loopback listeners besides 22/80/443: $(tr '\n' ' ' <<<"$others")– containers could reach them and mpdash-fw cannot be installed; stop and ask"
fi

# --- ports: 127.0.0.1 listeners of the stack must be free or already ours ----------------
ours="$(docker ps --filter "label=com.docker.compose.project=$MPDASH_PROJECT" --format '{{.Ports}}' 2>/dev/null || true)"
listeners="$(ss -Htln 2>/dev/null | awk '{print $4}')"
# port_owner PORT – the container that publishes it, else the program that listens (ss -p, root only).
port_owner() {
  local who
  who="$(docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | grep -E ":$1->" | awk '{print "container " $1}' | tr '\n' ' ' || true)"
  [ -n "$who" ] || who="$(ss -Htlnp 2>/dev/null | awk -v p="[:.]$1\$" '$4 ~ p' | grep -oE 'users:.*' | sort -u | tr '\n' ' ' || true)"
  echo "${who:-owner unknown}"
}
for port in "${MPDASH_PORTS[@]}"; do
  if ! grep -qE "[:.]${port}\$" <<<"$listeners"; then
    ok "port $port free"
  elif grep -q "127.0.0.1:${port}->" <<<"$ours"; then
    ok "port $port held by project $MPDASH_PROJECT (update)"
  else
    bad "port $port is in use by something else ($(grep -E "[:.]${port}\$" <<<"$listeners" | tr '\n' ' ')): $(port_owner "$port")"
  fi
done
# What another install has, also while it is stopped.
web_domain="" mcp_domain=""
if [ -s "$MPDASH_ENV_FILE" ]; then
  web_domain="$(grep -m1 '^MPDASH_WEB_DOMAIN=' "$MPDASH_ENV_FILE" | cut -d= -f2- || true)"
  mcp_domain="$(grep -m1 '^MPDASH_MCP_DOMAIN=' "$MPDASH_ENV_FILE" | cut -d= -f2- || true)"
fi
while IFS= read -r c; do [ -z "$c" ] || bad "$c"; done < <(instance_conflicts "$web_domain" "$mcp_domain")

# --- names: containers, bridges, files -----------------------------------------------------
all_names="$(docker ps -a --format '{{.Names}} project={{.Label "com.docker.compose.project"}}' 2>/dev/null || true)"
for svc in "${MPDASH_CORE_SERVICES[@]}" mcp bot; do
  hit="$(awk -v n="$MPDASH_PROJECT-$svc-1" -v p="project=$MPDASH_PROJECT" '$1 == n && $2 != p {print $2}' <<<"$all_names")"
  [ -z "$hit" ] || bad "container name $MPDASH_PROJECT-$svc-1 is in use by something else ($hit)"
done
for br in "${MPDASH_BRIDGES[@]}"; do
  [ -e "$MPDASH_SYS_NET/$br" ] || continue
  owner="" ours_br=0
  for id in $(docker network ls -q --no-trunc 2>/dev/null || true); do
    read -r name have < <(docker network inspect --format '{{.Name}} {{index .Options "com.docker.network.bridge.name"}}' "$id" 2>/dev/null || true) || true
    [ "${have:-}" = "$br" ] || continue
    owner="$name"
    if mpdash_network_ids 2>/dev/null | grep -qxF "$id"; then ours_br=1; fi
  done
  [ "$ours_br" -eq 1 ] || bad "interface $br exists and is not a network of $MPDASH_PROJECT (owner: ${owner:-not a Docker network})"
done
if [ -e "$MPDASH_CRON_FILE" ] && ! file_ours "$MPDASH_CRON_FILE" "$MPDASH_STATE_DIR/cron-installed"; then
  bad "$MPDASH_CRON_FILE exists and is not the file up.sh wrote"
fi
for f in "$MPDASH_CADDY_TARGET" "$MPDASH_CADDY_SECRET"; do
  if [ -e "$f" ] && ! grep -qxF "$(sha256_file "$f") $f" "$MPDASH_STATE_DIR/caddy-installed" 2>/dev/null; then bad "$f exists and is not the file caddy-add.sh installed"; fi
done

# --- compose project state ----------------------------------------------------------------
foreign="$(foreign_resources 2>/dev/null || true)"
while read -r _ id; do
  [ -z "$id" ] || foreign="$foreign $(docker inspect --format '{{.Name}}' "$id" 2>/dev/null || true)"
done <<<"$foreign"
if [ -n "$foreign" ]; then bad "labelled '$MPDASH_PROJECT' but not recorded in $MPDASH_OWNED_FILE: $(tr '\n' ' ' <<<"$foreign")– not ours"; fi
if db_exists && [ ! -s "$MPDASH_ENV_FILE" ]; then bad "database exists but $MPDASH_ENV_FILE is missing or empty – restore it, never regenerate"; fi
n="$(docker ps -a --filter "label=com.docker.compose.project=$MPDASH_PROJECT" -q 2>/dev/null | wc -l | tr -d ' ')"
if [ "$n" -gt 0 ]; then plan "project $MPDASH_PROJECT exists ($n containers) – up.sh updates it in place"; else plan "project $MPDASH_PROJECT absent – first start"; fi

# --- /srv/mpdash ----------------------------------------------------------------------------
if [ ! -e "$MPDASH_ROOT" ]; then
  plan "create $MPDASH_ROOT (root 0700) with data/db, data/db-config, secrets, state"
elif [ -L "$MPDASH_ROOT" ] || [ ! -d "$MPDASH_ROOT" ]; then
  bad "$MPDASH_ROOT is not a plain directory"
elif [ "$(path_meta "$MPDASH_ROOT")" != "0 700" ]; then
  bad "$MPDASH_ROOT is '$(path_meta "$MPDASH_ROOT")' (uid mode), expected '0 700'"
else
  ok "$MPDASH_ROOT root 0700"
fi
if [ -d "$MPDASH_SECRETS_DIR" ]; then
  if [ "$(path_meta "$MPDASH_SECRETS_DIR")" = "0 700" ]; then ok "$MPDASH_SECRETS_DIR root 0700"; else bad "$MPDASH_SECRETS_DIR is '$(path_meta "$MPDASH_SECRETS_DIR")', expected '0 700'"; fi
  for f in "${MPDASH_SECRET_FILES[@]}" "${MPDASH_OWNER_SECRETS[@]}"; do
    p="$MPDASH_SECRETS_DIR/$f"
    [ -e "$p" ] || continue
    want="$(mpdash_secret_uid "$f") 600"
    if [ -L "$p" ] || [ ! -f "$p" ]; then
      bad "$p is not a plain file"
    elif [ "$(path_meta "$p")" != "$want" ]; then
      bad "$p is '$(path_meta "$p")', expected '$want'"
    fi
  done
fi
for f in "${MPDASH_OWNER_SECRETS[@]}"; do
  if [ -s "$MPDASH_SECRETS_DIR/$f" ]; then ok "owner secret $f present"; else bad "owner secret $f missing in $MPDASH_SECRETS_DIR (copy it there, 0600, uid $(mpdash_secret_uid "$f") – docs/deploy-shared.md step 3)"; fi
done
if [ -s "$MPDASH_ENV_FILE" ]; then ok "stack env present (kept)"; else plan "generate $MPDASH_ENV_FILE and role passwords (values never printed)"; fi

# --- app image ------------------------------------------------------------------------------
if [ -n "$images_tar" ]; then
  if [ -f "$images_tar" ] && [ -f "$images_tar.sha256" ]; then plan "load $images_tar after its sha256 check"; else bad "$images_tar or $images_tar.sha256 missing"; fi
elif [ -s "$MPDASH_ENV_FILE" ] && tag="$(grep -m1 '^MPDASH_APP_TAG=' "$MPDASH_ENV_FILE" | cut -d= -f2-)" && [ -n "$tag" ] \
     && docker image inspect "mpdash-app:$tag" >/dev/null 2>&1; then
  ok "image mpdash-app:$tag loaded"
elif [ "$archive_kb" -gt 0 ]; then
  plan "copy the archive ($(( archive_kb / 1024 )) MiB) to $MPDASH_IMAGES_DIR, then rerun preflight with --images"
else
  bad "no app image: pass --images mpdash-app-<tag>.tar (deploy/shared/build-images.sh)"
fi

# --- Caddy ----------------------------------------------------------------------------------
if [ -f "$MPDASH_CADDYFILE" ]; then
  ok "Caddyfile $MPDASH_CADDYFILE"
  if getent passwd "$MPDASH_CADDY_USER" >/dev/null 2>&1 && getent group "$MPDASH_CADDY_USER" >/dev/null 2>&1; then ok "user and group $MPDASH_CADDY_USER exist"; else bad "no user / group $MPDASH_CADDY_USER"; fi
  if caddy_validate; then ok "current Caddy config validates as $MPDASH_CADDY_USER"; else bad "current Caddy config does not validate as $MPDASH_CADDY_USER – fix that first, caddy-add.sh would not reload"; fi
  if caddy_live_matches_file 2>/dev/null; then ok "running Caddy config == adapted $MPDASH_CADDYFILE"
  elif [ -f "$MPDASH_STATE_DIR/caddy-pending" ]; then plan "Caddy: an interrupted caddy-add.sh – run it again, it finishes or undoes that run"
  else bad "running Caddy config differs from $MPDASH_CADDYFILE (or the admin API does not answer) – a reload would change the other sites"; fi
  if caddy_import_present; then
    plan "Caddy: put $MPDASH_CADDY_TARGET (line '$MPDASH_CADDY_IMPORT_LINE' present)"
    if caddy_import_foreign; then
      warn "Caddy: the line '$MPDASH_CADDY_IMPORT_LINE' in $MPDASH_CADDYFILE was added by another stack or by hand. Its rollback may take the line out, and our sites go with it. After any change of that stack run $MPDASH_SHARED_DIR/smoke.sh; if the line is gone: $MPDASH_SHARED_DIR/caddy-add.sh --add-import"
    fi
  else
    plan "Caddy: caddy-add.sh --add-import appends ONE line '$MPDASH_CADDY_IMPORT_LINE' (hash-checked backup in $MPDASH_STATE_DIR)"
  fi
  hosts=()
  while IFS= read -r h; do hosts+=("$h"); done < <(existing_site_urls)
  if [ "${#hosts[@]}" -gt 0 ]; then ok "existing Caddy sites to watch: ${hosts[*]}"; else bad "no existing site found in the Caddyfile – the before/after check would see nothing; on a new server keep the default ':80 { ... }' site of the Caddy package"; fi
else
  bad "Caddyfile $MPDASH_CADDYFILE missing"
fi
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://localhost:2019/config/ || true)"
if [ "$code" = "200" ]; then ok "Caddy admin API answers (systemctl reload uses it)"; else bad "Caddy admin API on localhost:2019 answers '$code' – reload would fail"; fi

echo
if [ "$fails" -eq 0 ]; then
  echo "preflight: PASS – follow the PLAN lines (docs/deploy-shared.md)"
else
  echo "preflight: FAIL ($fails) – do not continue"
  exit 1
fi
