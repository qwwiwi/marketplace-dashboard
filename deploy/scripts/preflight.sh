#!/usr/bin/env bash
# Mandatory checks before mpdash's stack starts on the shared server. Run as
# mpdash after rootless Docker is installed (docs/deploy-rootless.md, phase 2);
# bootstrap.sh runs it first and stops on any FAIL. Read-only, prints PASS/FAIL per check.
#
# The user must NOT reach: the system Docker daemon (root on the host), the Caddy admin
# API (it would rewrite every vhost), files of neighbour or of other users. The stack must
# run on this user's own rootless daemon inside a slice with working cgroup limits.
#
#   MPDASH_FOREIGN_PATHS       colon-separated paths that must be unreadable (neighbour
#                            dirs recorded in phase 0); /root and every other home dir
#                            under MPDASH_HOMES_ROOT (default /home) are always checked
#   MPDASH_CADDY_ADMIN         space-separated host:port or unix socket paths of the Caddy
#                            admin API (default 127.0.0.1:2019 localhost:2019)
#   MPDASH_SYSTEM_DOCKER_SOCKS space-separated (default /var/run/docker.sock /run/docker.sock)
#   MPDASH_CGROUP_ROOT         default /sys/fs/cgroup
#   MPDASH_DATA_DIR            mount point of the fixed-size data volume (default /srv/mpdash-data)
#   MPDASH_GW_PRIVATE_DIR      Envoy's socket dir (default /srv/mpdash-gw-private), MPDASH_GW_PUBLIC_DIR
#                            Caddy's (default /srv/mpdash-gw), MPDASH_GW_PUBLIC_UID its owner (0),
#                            MPDASH_CADDY_USER (caddy), MPDASH_GW_PARENT_UID owner of their parent (0)
#   MPDASH_FOREIGN_PORTS, MPDASH_HOST_PROBE_ADDRS  neighbour ports / private addresses (phase 0)
# `cond && pass ... || fail ...` is intended: pass() only echoes and always returns 0.
# shellcheck disable=SC2015
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

failures=0
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; failures=$((failures + 1)); }

uid="$(id -u)"
[ "$uid" -ne 0 ] || die "do not run as root"
[ "$(id -un)" = "$MPDASH_USER" ] && pass "running as $MPDASH_USER" || fail "running as $(id -un), not $MPDASH_USER"

# --- Privileged groups ------------------------------------------------------------------
priv=""
for g in $(id -nG); do
  case "$g" in docker | sudo | admin | wheel | root | lxd | incus-admin | adm | systemd-journal | disk) priv="$priv $g" ;; esac
done
[ -z "$priv" ] && pass "no privileged groups" || fail "privileged group$(for g in $priv; do printf ' group %s' "$g"; done) (docker = root on the host)"

# --- System Docker daemon: no access at all (test -r/-w uses access(2), so ACLs count) ---
for sock in ${MPDASH_SYSTEM_DOCKER_SOCKS:-/var/run/docker.sock /run/docker.sock}; do
  if [ -e "$sock" ] && { [ -r "$sock" ] || [ -w "$sock" ]; }; then
    fail "system docker socket $sock is accessible to $(id -un)"
  else
    pass "system docker socket $sock not accessible"
  fi
done

# --- Caddy admin API: unauthenticated, it can rewrite every site on the host -------------
for addr in ${MPDASH_CADDY_ADMIN:-127.0.0.1:2019 localhost:2019}; do
  if [[ "$addr" == /* ]]; then
    if [ -S "$addr" ] && [ -w "$addr" ]; then fail "Caddy admin socket $addr is writable"; else pass "Caddy admin socket $addr not writable"; fi
  else
    host="${addr%:*}"
    port="${addr##*:}"
    if (exec 3<>"/dev/tcp/$host/$port") 2>/dev/null; then
      fail "Caddy admin API reachable at $addr (admin off or a socket only root can use)"
    else
      pass "Caddy admin API not reachable at $addr"
    fi
  fi
done

# --- Files of the neighbour and of other users ---------------------------------------------
foreign=(/root)
for h in "${MPDASH_HOMES_ROOT:-/home}"/*; do
  [ -d "$h" ] || continue
  [ "$(cd "$h" 2>/dev/null && pwd -P || echo "$h")" = "$(cd "$MPDASH_HOME" 2>/dev/null && pwd -P || echo "$MPDASH_HOME")" ] && continue
  foreign+=("$h")
done
IFS=':' read -r -a extra <<<"${MPDASH_FOREIGN_PATHS:-}"
# The neighbour dirs recorded in phase 0 are mandatory: without them only /home is checked.
[ -n "${MPDASH_FOREIGN_PATHS:-}" ] && pass "MPDASH_FOREIGN_PATHS set (${#extra[@]} neighbour paths)" \
  || fail "MPDASH_FOREIGN_PATHS is empty – set the neighbour paths recorded in phase 0"
for f in ${extra[@]+"${extra[@]}"}; do
  # A typo in MPDASH_FOREIGN_PATHS must not turn into a silently skipped check.
  [ -z "$f" ] || [ -e "$f" ] || fail "foreign path $f does not exist (typo in MPDASH_FOREIGN_PATHS?)"
done
foreign+=(${extra[@]+"${extra[@]}"})
for f in "${foreign[@]}"; do
  [ -n "$f" ] && [ -e "$f" ] || continue
  if [ -r "$f" ] || { [ -d "$f" ] && [ -x "$f" ]; }; then
    fail "foreign path $f is readable or searchable by $(id -un)"
  else
    pass "foreign path $f closed"
  fi
done

# --- Own rootless daemon ----------------------------------------------------------------
# DOCKER_CONTEXT overrides DOCKER_HOST in the Docker CLI: it must be unset. docker itself
# is called only after both checks pass, so a foreign daemon is never contacted.
sock="${DOCKER_HOST:-}"
want="unix://${XDG_RUNTIME_DIR:-/run/user/$uid}/docker.sock"
docker_ok=1
if [ -z "${DOCKER_CONTEXT:-}" ]; then
  pass "DOCKER_CONTEXT unset"
else
  fail "DOCKER_CONTEXT='$DOCKER_CONTEXT' overrides DOCKER_HOST – unset it"
  docker_ok=0
fi
if [ "$sock" = "$want" ] && [ -S "${sock#unix://}" ] && [ -O "${sock#unix://}" ]; then
  pass "DOCKER_HOST is this user's rootless socket"
else
  fail "DOCKER_HOST='${sock:-unset}', want $want (a socket owned by $(id -un))"
  docker_ok=0
fi
if [ "$docker_ok" -ne 1 ]; then
  fail "docker not queried: DOCKER_HOST/DOCKER_CONTEXT do not pin the rootless socket"
elif command -v docker >/dev/null 2>&1 \
  && info="$(docker info --format '{{json .SecurityOptions}} {{.CgroupDriver}} {{.CgroupVersion}} {{.DockerRootDir}}' 2>/dev/null)"; then
  read -r d_opts d_driver d_cgv d_root <<<"$info"
  [[ "$d_opts" == *rootless* ]] && pass "docker daemon is rootless" || fail "docker daemon is not rootless"
  [ "$d_driver $d_cgv" = "systemd 2" ] && pass "docker: cgroup driver systemd, cgroup v2" || fail "docker cgroup: '$d_driver $d_cgv', want systemd 2"
  [[ "${d_root:-}/" == "$MPDASH_DATA_DIR/"?* ]] && pass "DockerRootDir $d_root on the data volume" \
    || fail "DockerRootDir '${d_root:-}' not under $MPDASH_DATA_DIR (data-root in ~/.config/docker/daemon.json)"
else
  fail "docker daemon unreachable (rootless Docker installed and started?)"
fi

# --- Gateway socket: the only way from Caddy to api-gw (no TCP port at all) -------------
# Envoy creates gw.sock in the PRIVATE dir (this user, 0700; the default ACL
# gives the new socket u:caddy:rw- and nothing to the group). Caddy connects through the
# PUBLIC dir (root, 0700 + u:caddy:rx; stat shows 750 = the ACL mask), where root publishes
# a hard link of the socket after checking it (deploy/root/publish-gw-socket.sh). This user
# cannot write the public dir, so it cannot swap the name Caddy opens for another socket.
# ACLs are compared numerically (getfacl -cpn); a failing getfacl is a FAIL.
caddy_uid=""
if command -v getent >/dev/null 2>&1 && caddy_line="$(getent passwd "$MPDASH_CADDY_USER")" && [ -n "$caddy_line" ]; then
  caddy_uid="$(cut -d: -f3 <<<"$caddy_line")"
  pass "user $MPDASH_CADDY_USER is uid $caddy_uid"
else
  fail "user $MPDASH_CADDY_USER not found (getent passwd) – gateway ACLs cannot be checked"
fi
gw_dir_check() {  # gw_dir_check NAME DIR OWNER_UID MODE EXPECTED_ACL_FUNC
  local name="$1" dir="$2" want_uid="$3" want_mode="$4" acl_func="$5" meta d_uid d_mode got=""
  if [ -L "$dir" ]; then
    fail "$name gateway dir $dir is not a plain directory (symlink)"; return
  elif [ ! -d "$dir" ] || ! meta="$(path_meta "$dir")"; then
    fail "$name gateway dir $dir missing (phase 1, step gateway)"; return
  fi
  read -r d_uid _ d_mode <<<"$meta"
  [ "$d_uid" = "$want_uid" ] && pass "$name gateway dir $dir owned by uid $want_uid" \
    || fail "$name gateway dir $dir owned by uid $d_uid, want $want_uid"
  [ "$d_mode" = "$want_mode" ] && pass "$name gateway dir $dir mode $want_mode" \
    || fail "$name gateway dir $dir mode $d_mode, want $want_mode"
  if [ -n "$caddy_uid" ] && got="$(acl_of "$dir")" && [ "$got" = "$("$acl_func" "$caddy_uid")" ]; then
    pass "$name gateway dir $dir ACL exactly as phase 1 sets it (getfacl -cpn)"
  else
    fail "$name gateway dir $dir ACL '${got//$'\n'/,}', want '$("$acl_func" "${caddy_uid:-?}" | tr '\n' ',')'"
  fi
}
gw_dir_check private "$MPDASH_GW_PRIVATE_DIR" "$uid" 700 gw_private_acl
gw_dir_check public "$MPDASH_GW_PUBLIC_DIR" "${MPDASH_GW_PUBLIC_UID:-0}" 750 gw_public_acl
d_priv="$(dev_of "$MPDASH_GW_PRIVATE_DIR" || true)"
d_pub="$(dev_of "$MPDASH_GW_PUBLIC_DIR" || true)"
[ -n "$d_priv" ] && [ "$d_priv" = "$d_pub" ] && pass "both gateway dirs on one file system (hard link possible)" \
  || fail "gateway dirs on different file systems ('$d_priv' vs '$d_pub') – the socket cannot be hard-linked"
for gw_parent in "$(dirname "$MPDASH_GW_PRIVATE_DIR")" "$(dirname "$MPDASH_GW_PUBLIC_DIR")"; do
  if gp_meta="$(path_meta "$gw_parent")" && read -r gp_uid _ gp_mode <<<"$gp_meta" \
    && [ "$gp_uid" = "${MPDASH_GW_PARENT_UID:-0}" ] && [ $((8#$gp_mode & 8#022)) -eq 0 ] && [ ! -L "$gw_parent" ]; then
    pass "parent $gw_parent of the gateway dirs owned by uid ${MPDASH_GW_PARENT_UID:-0}, not writable by others"
  else
    fail "parent $gw_parent of the gateway dirs: '${gp_meta:-unreadable}', want owner uid ${MPDASH_GW_PARENT_UID:-0} and no group/other write"
  fi
done

# Rootless network: slirp4netns with host loopback disabled, so containers cannot reach
# services bound to the host's 127.0.0.1 (healthcheck.sh probes 10.0.2.2, slirp's host).
rlk="$(pgrep -a -u "$uid" rootlesskit 2>/dev/null | head -1 || true)"
if [[ "$rlk" == *--net=slirp4netns* ]] && [[ "$rlk" == *--disable-host-loopback* ]]; then
  pass "rootlesskit: slirp4netns, host loopback disabled"
else
  fail "rootlesskit args '${rlk:-not running}', want --net=slirp4netns --disable-host-loopback"
fi

# --- neighbour private listeners: unreachable from this UID, BEFORE the stack starts -----
# The compose network is internal (no route out of the containers at all), and
# this UID itself (dockerd, slirp4netns, the scripts) must not reach the private listeners
# of neighbour recorded in phase 0 (ss.txt): 127.0.0.1 plus MPDASH_HOST_PROBE_ADDRS, ports
# MPDASH_FOREIGN_PORTS. A reachable listener needs the egress rule of phase 1 first. A probe
# that does not work is a FAIL, never "no access" (positive/negative control first).
compose_file="${MPDASH_COMPOSE_FILE:-$MPDASH_DEPLOY_DIR/compose.yml}"
if awk '/^networks:$/ {n = 1; next} /^[^ #]/ {n = 0} n && /^  default:$/ {d = 1; next} n && /^  [^ ]/ {d = 0}
        n && d && /^    internal: true$/ {ok = 1} END {exit !ok}' "$compose_file" 2>/dev/null; then
  pass "compose network default is internal (no outbound access from containers)"
else
  fail "compose network default in $compose_file is not internal (networks.default.internal: true)"
fi
ctl="$(tcp_probe_control)"
if [ "$ctl" = "control:ok" ]; then
  pass "TCP probe control: an own listener is seen open, then refused"
else
  fail "TCP probe does not work ('$ctl') – reachability of neighbour cannot be checked"
fi
for var in MPDASH_FOREIGN_PORTS MPDASH_HOST_PROBE_ADDRS; do
  if [ -n "${!var:-}" ]; then pass "$var set"; else fail "$var is empty – set it from phase 0 (ss.txt: neighbour ports / private addresses)"; fi
done
if [ "$ctl" = "control:ok" ]; then
  for addr in 127.0.0.1 ${MPDASH_HOST_PROBE_ADDRS:-}; do
    for port in ${MPDASH_FOREIGN_PORTS:-}; do
      r="$(tcp_probe "$addr" "$port")"
      case "$r" in
        open) fail "neighbour listener $addr:$port reachable from uid $uid – isolate this UID first (phase 1, egress rule)" ;;
        closed:*) pass "$addr:$port not reachable from uid $uid (${r#closed:})" ;;
        *) fail "probe of $addr:$port failed ($r) – not a proof of no access" ;;
      esac
    done
  done
fi

# --- Slice limits really in force (phase 1: set-property, delegation) --------------------
# --- Hard disk ceiling: Docker data and backups on their own fixed-size file system ----
# Rootless volumes belong to subuids, so no user quota covers them; a separate volume does.
# Decided by the real mount of each path (findmnt: mount point, source device,
# MAJ:MIN), not by a path prefix – the data dir must be the mount point of a loop image,
# and DockerRootDir and MPDASH_BACKUP_DIR must resolve to that very mount.
mnt_of() { findmnt -rno TARGET,SOURCE,MAJ:MIN -T "$1" 2>/dev/null | head -1; }
data_m="$(mnt_of "$MPDASH_DATA_DIR" || true)"
root_m="$(mnt_of / || true)"
read -r d_target d_source d_mm <<<"${data_m:-- - -}"
if [ "$d_target" = "$MPDASH_DATA_DIR" ] && [[ "$d_source" =~ ^/dev/loop[0-9]+$ ]] && [ "$d_mm" != "$(cut -d' ' -f3 <<<"$root_m")" ]; then
  pass "$MPDASH_DATA_DIR is its own mounted loop volume ($d_source, $d_mm)"
else
  fail "$MPDASH_DATA_DIR is not a separate mounted volume ('${data_m:-none}', / is '${root_m:-none}')"
fi
for p in "DockerRootDir:${d_root:-}" "MPDASH_BACKUP_DIR:$MPDASH_BACKUP_DIR"; do
  name="${p%%:*}"; path="${p#*:}"
  if [ -n "$path" ] && [ -n "$data_m" ] && [ "$(mnt_of "$path" || true)" = "$data_m" ]; then
    pass "$name $path on the data volume (mount $d_target, $d_mm)"
  else
    fail "$name '${path}' not on the data volume (its mount: '$( [ -n "$path" ] && mnt_of "$path" || true)')"
  fi
done
# The user manager starts only with the data volume mounted (phase 1: RequiresMountsFor).
rmf="$(systemctl show "user@$uid.service" -p RequiresMountsFor --value 2>/dev/null || true)"
[[ " $rmf " == *" $MPDASH_DATA_DIR "* ]] && pass "user@$uid.service RequiresMountsFor=$MPDASH_DATA_DIR" \
  || fail "user@$uid.service RequiresMountsFor '$rmf' lacks $MPDASH_DATA_DIR (phase 1 drop-in mpdash-data.conf)"

cg="${MPDASH_CGROUP_ROOT:-/sys/fs/cgroup}/user.slice/user-$uid.slice"
read_cg() { cat "$cg/$1" 2>/dev/null || echo missing; }
mem="$(read_cg memory.max)"
[[ "$mem" =~ ^[0-9]+$ ]] && [ "$mem" -le 4294967296 ] && pass "memory.max $mem (<= 4G)" || fail "memory.max '$mem', want <= 4294967296"
# CPU quota at most half of the cores (phase 1: CPUQuota=nproc*50%), tasks at most 2048.
ncpu="${MPDASH_NPROC:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc)}"
cpu="$(read_cg cpu.max)"
# (ncpu is matched first: every =~ overwrites BASH_REMATCH)
if [[ "$ncpu" =~ ^[0-9]+$ ]] && [[ "$cpu" =~ ^([0-9]+)\ ([0-9]+)$ ]] \
  && [ $((BASH_REMATCH[1] * 2)) -le $((BASH_REMATCH[2] * ncpu)) ]; then
  pass "cpu.max '$cpu' (<= half of $ncpu cores)"
else
  fail "cpu.max '$cpu', want a quota of at most half of $ncpu cores"
fi
pids="$(read_cg pids.max)"
[[ "$pids" =~ ^[0-9]+$ ]] && [ "$pids" -le 2048 ] && pass "pids.max $pids (<= 2048)" || fail "pids.max '$pids', want <= 2048"
cw="$(read_cg cpu.weight)"
[[ "$cw" =~ ^[0-9]+$ ]] && [ "$cw" -le 50 ] && pass "cpu.weight $cw (<= 50)" || fail "cpu.weight '$cw', want <= 50"
# Hard I/O ceiling: numeric rbps, wbps, riops and wiops for EXACTLY the devices
# mpdash's I/O goes through – the loop device of the data volume and the whole disk under the
# file system of the image dir (where the loop file lives, shared with the neighbour). A cap on
# some other device is no cap. Where the kernel charges loop I/O is checked on a stand.
whole_disk() {  # MAJ:MIN of the whole disk of a partition (as systemd resolves it), else itself
  local sys="${MPDASH_SYSFS:-/sys}"
  if [ -e "$sys/dev/block/$1/partition" ]; then cat "$sys/dev/block/$1/../dev"; else echo "$1"; fi
}
iomax="$(read_cg io.max)"
img_mm="$(findmnt -rno MAJ:MIN -T "${MPDASH_IMAGE_DIR:-/var/lib/mpdash-m1}" 2>/dev/null | head -1 || true)"
disk_mm=""
[ -n "$img_mm" ] && disk_mm="$(whole_disk "$img_mm" 2>/dev/null || true)"
for dev in "data volume:${d_mm:-}" "disk under ${MPDASH_IMAGE_DIR:-/var/lib/mpdash-m1}:$disk_mm"; do
  what="${dev%%:*}"; mm="${dev#*:}"
  line="$(grep -E "^${mm:-none} " <<<"$iomax" || true)"
  if [[ "$mm" =~ ^[0-9]+:[0-9]+$ ]] && [[ "$line" =~ ^[0-9]+:[0-9]+\ rbps=[0-9]+\ wbps=[0-9]+\ riops=[0-9]+\ wiops=[0-9]+$ ]]; then
    pass "io.max caps the $what ($line)"
  else
    fail "io.max has no numeric rbps/wbps/riops/wiops for the $what ${mm:-unknown} (io.max: ${iomax//$'\n'/; })"
  fi
done
swap="$(read_cg memory.swap.max)"
[ "$swap" = "0" ] && pass "memory.swap.max 0 (the slice never swaps)" || fail "memory.swap.max '$swap', want 0 (MemorySwapMax=0)"
iow="$(read_cg io.weight)"
[[ "$iow" =~ ^default\ ([0-9]+) ]] && [ "${BASH_REMATCH[1]}" -le 50 ] && pass "io.weight '$iow' (<= 50)" || fail "io.weight '$iow', want default <= 50"
ctl="$(cat "$cg/user@$uid.service/cgroup.controllers" 2>/dev/null || echo missing)"
missing_ctl=""
for c in cpu io memory pids; do [[ " $ctl " == *" $c "* ]] || missing_ctl="$missing_ctl $c"; done
[ -z "$missing_ctl" ] && pass "controllers delegated to user@$uid.service: $ctl" || fail "controllers not delegated:$missing_ctl (have: $ctl)"

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "PREFLIGHT: PASS"
else
  echo "PREFLIGHT: FAIL ($failures) – stop, report to the owner"
  exit 1
fi
