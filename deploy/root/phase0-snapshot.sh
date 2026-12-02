#!/usr/bin/env bash
# Phase 0 of docs/deploy-rootless.md: the state "before", root, read-only.
# Writes /root/mpdash-m1/before/* (700) and checks every stop condition of the plan. Every
# STOP is listed; the script exits 1 if there is at least one – it never "echoes and goes
# on". A command that cannot record its part (ss, systemctl) is a STOP as well.
#
# Usage: deploy/root/phase0-snapshot.sh
set -euo pipefail

# shellcheck source=deploy/root/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_root

b="$MPDASH_M1_DIR/before"
install -d -m 700 -- "$MPDASH_M1_DIR"
absent "$b"
mkdir -m 700 -- "$b"
cd "$b"
stops=()
rec() { local f="$1"; shift; "$@" >"$f" 2>&1 || stops+=("could not record $f: $*"); }

# Host resources (the reserve of the neighbour is computed from these).
nproc >nproc.txt
free -m >free.txt
grep -E '^(MemTotal|SwapTotal):' /proc/meminfo >meminfo.txt
rec df.txt df -hT / /home /var/lib /srv
rec lsblk.txt lsblk -no NAME,MAJ:MIN,TYPE,MOUNTPOINT
findmnt -rno TARGET,SOURCE,MAJ:MIN,FSTYPE,OPTIONS -T /var/lib >var-lib-fs.txt
findmnt -rno TARGET,SOURCE,MAJ:MIN,FSTYPE,OPTIONS -T /srv >srv-fs.txt
# Services, listeners (compared with the snapshot of phase 4), Caddy.
rec services.txt systemctl list-units --type=service --state=running --no-pager --no-legend --plain
rec ss.txt ss -H -lntup
rec caddy-unit.txt systemctl show caddy -p User,MainPID,SupplementaryGroups,RestrictAddressFamilies,ProtectSystem,InaccessiblePaths,ReadOnlyPaths,ExecReload
rec caddy-pid.txt systemctl show caddy -p MainPID -p ExecMainStartTimestamp
cp -a /etc/caddy/Caddyfile Caddyfile.orig
ls -la /etc/caddy/sites/ >caddy-sites.ls 2>&1 || true
find /etc/caddy -type f -exec sha256sum {} + >caddy.sha256
grep -nE 'import|admin|log' /etc/caddy/Caddyfile >caddy-import-admin-log.txt || true
grep -rn 'mpdash' /etc/caddy/ >caddy-mpdash.txt 2>&1 || true
# The user and its access.
rec id.txt id mpdash
getfacl -p /var/run/docker.sock >docker-sock.acl 2>&1 || true
grep mpdash /etc/subuid /etc/subgid >subids.txt || true
dpkg-query -W -f='${Version}\n' docker-ce >docker-ce.version
ps -u "$MPDASH_UID" -o pid=,etime=,cmd= >user-ps.txt || true
ls -1 /var/lib/systemd/linger/ >linger.txt 2>/dev/null || true
rec slice-before.txt systemctl show "user-$MPDASH_UID.slice" -p MemoryMax,MemoryHigh,MemorySwapMax,CPUQuotaPerSecUSec,CPUWeight,IOWeight,TasksMax
aa-status --enabled 2>/dev/null && echo "apparmor: on" >apparmor.txt || echo "apparmor: off" >apparmor.txt
command -v setfacl getfacl nft >tools.txt || true
# neighbour units (names from the owner / the host): their dirs and users for preflight.sh.
if [ -n "${MPDASH_NB_UNITS:-}" ]; then
  # shellcheck disable=SC2086  # a list of unit names
  rec neighbour-paths.txt systemctl show -p Id,WorkingDirectory,User,ControlGroup $MPDASH_NB_UNITS
else
  stops+=("MPDASH_NB_UNITS (neighbour unit names) not set – its paths and cgroup are not recorded")
fi

# --- Stop conditions ----------------------------------------------------------------------
if [ "$(cat nproc.txt)" -lt 4 ]; then stops+=("nproc < 4: half of the cores does not fit compose.yml"); fi
if id -nG mpdash | grep -qwE 'docker|sudo|adm|wheel|lxd|disk|systemd-journal'; then stops+=("mpdash is in a privileged group (id.txt)"); fi
if grep -q mpdash docker-sock.acl; then stops+=("the ACL of /var/run/docker.sock names mpdash"); fi
if [ -s user-ps.txt ]; then stops+=("mpdash has processes (user-ps.txt): restarting user@$MPDASH_UID would kill them"); fi
if grep -E 'users:\(\("caddy"' ss.txt | grep -qvE ':(80|443) '; then stops+=("Caddy listens on a TCP port other than 80/443 (admin API on TCP?)"); fi
if ! grep -qE '^ExecReload=.*caddy reload' caddy-unit.txt; then stops+=("ExecReload of caddy.service is not 'caddy reload' – no safe reload"); fi
if ! grep -qx 'User=caddy' caddy-unit.txt; then stops+=("Caddy does not run as user caddy"); fi
if grep -q '^InaccessiblePaths=.*/srv' caddy-unit.txt; then stops+=("/srv is inaccessible to Caddy"); fi
if [ -s caddy-mpdash.txt ]; then stops+=("mpdash already appears in /etc/caddy (caddy-mpdash.txt)"); fi
if [ -e /etc/caddy/sites/mpdash.caddy ] || [ -L /etc/caddy/sites/mpdash.caddy ]; then stops+=("/etc/caddy/sites/mpdash.caddy exists"); fi
for p in "/etc/systemd/system/user@$MPDASH_UID.service.d" "/etc/systemd/system.control/user-$MPDASH_UID.slice.d" \
         "/etc/systemd/system/srv-mpdash\\x2ddata.mount" /etc/systemd/system/mpdash-m1-egress.service /etc/mpdash-m1 \
         /var/lib/mpdash-m1 /srv/mpdash-data "$MPDASH_GW_PUBLIC_DIR" "$MPDASH_GW_PRIVATE_DIR" /usr/sbin/policy-rc.d; do
  if [ -e "$p" ] || [ -L "$p" ]; then stops+=("$p already exists – not ours, the deployment must not write or remove it"); fi
done
if ! grep -q setfacl tools.txt || ! grep -q getfacl tools.txt; then stops+=("setfacl/getfacl missing (package acl)"); fi
if grep -q noacl srv-fs.txt; then stops+=("/srv is mounted with noacl"); fi
if [ "$(stat -c '%u %a' /srv)" != "0 755" ]; then stops+=("/srv is not root:root 755"); fi

echo "snapshot: $b"
if [ "${#stops[@]}" -gt 0 ]; then
  printf 'СТОП: %s\n' "${stops[@]}" >&2
  printf '%s\n' "${stops[@]}" >stops.txt
  exit 1
fi
say "phase 0 OK: no stop condition"
