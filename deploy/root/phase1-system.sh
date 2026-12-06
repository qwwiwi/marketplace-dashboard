#!/usr/bin/env bash
# Phase 1 of docs/deploy-rootless.md: the system level, root, only with the owner's OK.
# One step per run, in the order of the plan; every step checks its preconditions first and
# stops (exit 1) on the first failed check, so it can be interrupted and resumed. What a
# step creates goes to the journal (common.sh) – rollback.sh removes only that.
#
# Usage: deploy/root/phase1-system.sh STEP     (in this order)
#   reserve       check the reserve of RAM, CPU and disk for neighbour (nothing is changed)
#   packages      rootless Docker packages; policy-rc.d 101 only if absent, removed only if ours
#   subids        subuid/subgid range for mpdash, no overlap
#   volume        fixed-size data volume /srv/mpdash-data (image, mount unit, RequiresMountsFor)
#   delegate      cgroup delegation drop-in for user@1002
#   limits        limits of user-1002.slice: memory, no swap, CPU, tasks, I/O per confirmed device
#   gateway       gateway socket dirs with ACLs
#   egress        nftables rule for UID 1002 (only if preflight needs it)
#   apparmor      rootlesskit profile, add-only (only if the installer asks for it)
#   linger        user services without a login
#   user-restart  restart user@1002 (no other processes of that UID)
# Values come from /root/mpdash-m1/config.env (decisions of the owner, common.sh load_config).
set -euo pipefail

# shellcheck source=deploy/root/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

MPDASH_IMAGE_DIR="${MPDASH_IMAGE_DIR:-/var/lib/mpdash-m1}"
MPDASH_DATA_DIR="${MPDASH_DATA_DIR:-/srv/mpdash-data}"
MPDASH_SYSTEMD_DIR="${MPDASH_SYSTEMD_DIR:-/etc/systemd/system}"
MPDASH_SLICE_DROPINS="${MPDASH_SLICE_DROPINS:-/etc/systemd/system.control/user-$MPDASH_UID.slice.d}"
MPDASH_CGROUP_ROOT="${MPDASH_CGROUP_ROOT:-/sys/fs/cgroup}"
MPDASH_MEM_MAX_MB=4096        # MemoryMax of user-1002.slice (compose.yml budget 2176 MiB)
mount_unit="srv-mpdash\\x2ddata.mount"   # systemd-escape -p --suffix=mount /srv/mpdash-data
img="$MPDASH_IMAGE_DIR/mpdash-data.img"

# Free KiB on the file system that holds PATH (or its nearest existing parent).
free_kb_of() {
  local p="$1"
  while [ ! -e "$p" ]; do p="$(dirname -- "$p")"; done
  df -Pk -- "$p" | awk 'NR == 2 {print $4}'
}
whole_disk() {  # as preflight.sh: whole disk of a partition, else the device itself
  local sys="${MPDASH_SYSFS:-/sys}"
  if [ -e "$sys/dev/block/$1/partition" ]; then cat "$sys/dev/block/$1/../dev"; else echo "$1"; fi
}
nearest() { local p="$1"; while [ ! -e "$p" ]; do p="$(dirname -- "$p")"; done; echo "$p"; }

step_reserve() {
  need MPDASH_NB_RESERVE_MEM_MB MPDASH_NB_RESERVE_CPUS MPDASH_NB_RESERVE_DISK_MB MPDASH_IMG_SIZE_MB
  local mem_mb ncpu avail_kb
  mem_mb="$(awk '$1 == "MemTotal:" {print int($2 / 1024)}' "${MPDASH_PROC_MEMINFO:-/proc/meminfo}")"
  ncpu="$(nproc)"
  if ! { [[ "$mem_mb" =~ ^[0-9]+$ ]] && [[ "$ncpu" =~ ^[0-9]+$ ]]; }; then stop "cannot read RAM / CPU count"; fi
  [ "$ncpu" -ge 4 ] || stop "$ncpu cores: half of them does not fit the limits of compose.yml"
  [ $((mem_mb - MPDASH_MEM_MAX_MB)) -ge "$MPDASH_NB_RESERVE_MEM_MB" ] \
    || stop "RAM ${mem_mb} MiB - mpdash MemoryMax ${MPDASH_MEM_MAX_MB} MiB < neighbour reserve ${MPDASH_NB_RESERVE_MEM_MB} MiB"
  # CPUQuota is half of the cores, so half stays outside mpdash.
  [ $((ncpu * 50)) -ge $((MPDASH_NB_RESERVE_CPUS * 100)) ] \
    || stop "$ncpu cores: the half outside mpdash's quota is below the neighbour reserve of $MPDASH_NB_RESERVE_CPUS"
  avail_kb="$(free_kb_of "$MPDASH_IMAGE_DIR")"
  [[ "$avail_kb" =~ ^[0-9]+$ ]] || stop "cannot read free space of $(nearest "$MPDASH_IMAGE_DIR")"
  [ $((avail_kb / 1024 - MPDASH_IMG_SIZE_MB)) -ge "$MPDASH_NB_RESERVE_DISK_MB" ] \
    || stop "free $((avail_kb / 1024)) MiB on $(nearest "$MPDASH_IMAGE_DIR") - image $MPDASH_IMG_SIZE_MB MiB < neighbour reserve $MPDASH_NB_RESERVE_DISK_MB MiB"
  say "reserve OK: RAM ${mem_mb} MiB (mpdash max ${MPDASH_MEM_MAX_MB}), $ncpu cores (mpdash half), disk $((avail_kb / 1024)) MiB free before a ${MPDASH_IMG_SIZE_MB} MiB image"
}

step_volume() {
  need MPDASH_IMG_SIZE_MB MPDASH_NB_RESERVE_DISK_MB
  step_reserve
  absent "$MPDASH_IMAGE_DIR"
  absent "$MPDASH_DATA_DIR"
  absent "$MPDASH_SYSTEMD_DIR/$mount_unit"
  # Free space on the very file system of the image, after its full size (fallocate
  # reserves all blocks at once), checked right before writing.
  local avail_kb
  avail_kb="$(free_kb_of "$MPDASH_IMAGE_DIR")"
  [ $((avail_kb / 1024 - MPDASH_IMG_SIZE_MB)) -ge "$MPDASH_NB_RESERVE_DISK_MB" ] || stop "not enough free space for the image"
  new_dir "$MPDASH_IMAGE_DIR" 700 root:root
  absent "$img"
  fallocate -l "${MPDASH_IMG_SIZE_MB}M" -- "$img"
  journal_add image "$img"
  mkfs.ext4 -q -m 0 -L mpdash-data -- "$img"
  new_dir "$MPDASH_DATA_DIR" 755 root:root
  local unit_tmp
  unit_tmp="$(mktemp)"
  printf '[Unit]\nDescription=mpdash data volume (fixed size)\nBefore=user@%s.service\n[Mount]\nWhat=%s\nWhere=%s\nType=ext4\nOptions=loop,nodev,nosuid\n[Install]\nWantedBy=multi-user.target\n' \
    "$MPDASH_UID" "$img" "$MPDASH_DATA_DIR" >"$unit_tmp"
  new_file "$unit_tmp" "$MPDASH_SYSTEMD_DIR/$mount_unit" 644
  rm -f -- "$unit_tmp"
  # user@1002 starts only with the volume mounted (drop-in from the checked stage copy).
  local dropdir="$MPDASH_SYSTEMD_DIR/user@$MPDASH_UID.service.d"
  [ -d "$dropdir" ] || new_dir "$dropdir" 755 root:root
  new_file "$MPDASH_STAGE_DIR/mpdash-data.conf" "$dropdir/mpdash-data.conf" 644
  systemctl daemon-reload
  systemctl enable --now "$mount_unit"
  journal_add unit "$mount_unit" enabled
  local src
  src="$(findmnt -rno SOURCE -T "$MPDASH_DATA_DIR")"
  if ! { [[ "$src" =~ ^/dev/loop[0-9]+$ ]] && [ "$(findmnt -rno TARGET -T "$MPDASH_DATA_DIR")" = "$MPDASH_DATA_DIR" ]; }; then stop "$MPDASH_DATA_DIR is not mounted from a loop device ($src)"; fi
  new_dir "$MPDASH_DATA_DIR/docker" 700 "$MPDASH_USER:$MPDASH_USER"
  new_dir "$MPDASH_DATA_DIR/backups" 700 "$MPDASH_USER:$MPDASH_USER"
  chown -- "$MPDASH_USER:$MPDASH_USER" "$MPDASH_DATA_DIR" && chmod 700 "$MPDASH_DATA_DIR"
  systemctl show "user@$MPDASH_UID.service" -p RequiresMountsFor --value | grep -qw -- "$MPDASH_DATA_DIR" \
    || stop "user@$MPDASH_UID.service does not require $MPDASH_DATA_DIR"
  say "volume OK: $img ${MPDASH_IMG_SIZE_MB} MiB on $src at $MPDASH_DATA_DIR"
}

step_limits() {
  need MPDASH_IO_DISK MPDASH_IO_RBPS MPDASH_IO_WBPS MPDASH_IO_RIOPS MPDASH_IO_WIOPS
  absent "$MPDASH_SLICE_DROPINS"   # nobody set limits of this slice before (phase 0 checked too)
  local disk_mm loop_mm q
  disk_mm="$(whole_disk "$(findmnt -rno MAJ:MIN -T "$MPDASH_IMAGE_DIR")")"
  [ "$disk_mm" = "$MPDASH_IO_DISK" ] || stop "disk under $MPDASH_IMAGE_DIR is $disk_mm, config.env says $MPDASH_IO_DISK – confirm the device"
  loop_mm="$(findmnt -rno MAJ:MIN -T "$MPDASH_DATA_DIR")"
  [[ "$loop_mm" =~ ^7:[0-9]+$ ]] || stop "data volume $MPDASH_DATA_DIR is not a loop device ($loop_mm) – step volume first"
  q=$(( $(nproc) * 50 ))
  local args=(MemoryMax=4G MemoryHigh=3584M MemorySwapMax=0 "CPUQuota=${q}%" CPUWeight=50 IOWeight=50 TasksMax=2048)
  local mm
  for mm in "$disk_mm" "$loop_mm"; do
    args+=("IOReadBandwidthMax=/dev/block/$mm $MPDASH_IO_RBPS" "IOWriteBandwidthMax=/dev/block/$mm $MPDASH_IO_WBPS"
           "IOReadIOPSMax=/dev/block/$mm $MPDASH_IO_RIOPS" "IOWriteIOPSMax=/dev/block/$mm $MPDASH_IO_WIOPS")
  done
  systemctl set-property "user-$MPDASH_UID.slice" "${args[@]}"
  journal_add dir "$MPDASH_SLICE_DROPINS"
  local f
  for f in "$MPDASH_SLICE_DROPINS"/*; do [ -f "$f" ] && journal_add dropin "$f" "$(sha256_of "$f")"; done
  # The slice is not active yet (UID 1002 has no processes before user-restart), so the
  # kernel values (io.max, memory.swap.max) are checked by io-cap-check.sh in user-restart
  # and before every start of user@1002 (ExecStartPre in mpdash-data.conf).
  say "limits set: io caps for $disk_mm (disk) and $loop_mm (data volume), no swap, CPUQuota ${q}% – kernel check in user-restart"
}

# --- packages (policy-rc.d only if absent, removed only if still ours) ---------
MPDASH_POLICY_RC="${MPDASH_POLICY_RC:-/usr/sbin/policy-rc.d}"
MPDASH_APT_PKGS=(uidmap dbus-user-session slirp4netns docker-ce-rootless-extras age acl nftables)
policy_rc_ours=""
# Removes policy-rc.d only when the file at that name is still the one this run created
# (same inode and sha256); anything else is reported and left alone.
policy_rc_cleanup() {
  [ -n "$policy_rc_ours" ] || return 0
  local now
  now="$(stat -c '%i' -- "$MPDASH_POLICY_RC" 2>/dev/null || true):$(sha256_of "$MPDASH_POLICY_RC" 2>/dev/null || true)"
  if [ "$now" = "$policy_rc_ours" ] && [ ! -L "$MPDASH_POLICY_RC" ]; then
    rm -f -- "$MPDASH_POLICY_RC" && journal_add removed "$MPDASH_POLICY_RC"
  else
    echo "СТОП: $MPDASH_POLICY_RC is not the file this run created ($now vs $policy_rc_ours) – left alone, ask the owner" >&2
    policy_rc_ours=""
    return 1
  fi
  policy_rc_ours=""
}
snap() {  # PID and start time of every running service and every system container
  systemctl list-units --type=service --state=running --no-legend --plain | awk '{print $1}' | sort \
    | xargs -r systemctl show -p Id,MainPID,ExecMainStartTimestampMonotonic
  docker ps -q | xargs -r docker inspect -f '{{.Name}} {{.State.Pid}} {{.State.StartedAt}}' | sort
}
step_packages() {
  local v sim pkg extra
  v="$(dpkg-query -W -f='${Version}' docker-ce)"
  [ "$v" = "$(cat "$MPDASH_M1_DIR/before/docker-ce.version")" ] || stop "docker-ce changed since phase 0"
  local spec=()
  for pkg in "${MPDASH_APT_PKGS[@]}"; do
    if [ "$pkg" = docker-ce-rootless-extras ]; then spec+=("$pkg=$v"); else spec+=("$pkg"); fi
  done
  sim="$MPDASH_M1_DIR/apt-sim.txt"
  apt-get -s install --no-upgrade --no-install-recommends "${spec[@]}" >"$sim"
  ! grep -q '^Remv' "$sim" || stop "apt would remove packages ($sim)"
  ! grep -qE '^Inst [^ ]+ \[' "$sim" || stop "apt would upgrade an installed package ($sim)"
  # New dependencies only if the owner confirmed them after reading apt-sim.txt.
  local deps_ok=()
  read -r -a deps_ok <<<"${MPDASH_APT_DEPS_OK:-}"
  extra="$(awk '$1 == "Inst" {print $2}' "$sim" | sort -u \
    | grep -vxF -f <(printf '%s\n' "${MPDASH_APT_PKGS[@]}" ${deps_ok[@]+"${deps_ok[@]}"}) || true)"
  [ -z "$extra" ] || stop "apt would install unconfirmed packages: $extra (MPDASH_APT_DEPS_OK in config.env after review)"
  absent "$MPDASH_POLICY_RC"
  snap >"$MPDASH_M1_DIR/pids-before-apt.txt"
  # 101 = "action forbidden" for invoke-rc.d: package scripts start or restart no service.
  local tmp
  tmp="$(mktemp "$(dirname -- "$MPDASH_POLICY_RC")/.policy-rc.d.XXXXXX")"
  printf '#!/bin/sh\nexit 101\n' >"$tmp"
  chmod 755 "$tmp"
  trap 'policy_rc_cleanup' EXIT
  trap 'policy_rc_cleanup; exit 130' INT TERM
  ln -P -T -- "$tmp" "$MPDASH_POLICY_RC" || { rm -f -- "$tmp"; stop "$MPDASH_POLICY_RC appeared meanwhile"; }
  rm -f -- "$tmp"
  policy_rc_ours="$(stat -c '%i' -- "$MPDASH_POLICY_RC"):$(sha256_of "$MPDASH_POLICY_RC")"
  journal_add tempfile "$MPDASH_POLICY_RC" "$policy_rc_ours"
  NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get install -y --no-upgrade --no-install-recommends "${spec[@]}"
  trap - EXIT INT TERM
  policy_rc_cleanup || stop "policy-rc.d changed during apt"
  journal_add packages "${MPDASH_APT_PKGS[*]}"
  snap >"$MPDASH_M1_DIR/pids-after-apt.txt"
  diff "$MPDASH_M1_DIR/pids-before-apt.txt" "$MPDASH_M1_DIR/pids-after-apt.txt" >/dev/null \
    || stop "a service or container restarted during apt (diff pids-before-apt.txt pids-after-apt.txt)"
  say "packages OK: installed, policy-rc.d removed, no service or container restarted"
}

step_subids() {
  need MPDASH_SUBID_RANGE
  [[ "$MPDASH_SUBID_RANGE" =~ ^([0-9]+)-([0-9]+)$ ]] || stop "MPDASH_SUBID_RANGE must be start-end"
  local lo="${BASH_REMATCH[1]}" hi="${BASH_REMATCH[2]}" f
  [ "$hi" -gt "$lo" ] || stop "empty subid range"
  for f in /etc/subuid /etc/subgid; do
    ! grep -q "^$MPDASH_USER:" "$f" || stop "$MPDASH_USER already has a range in $f"
    awk -F: -v lo="$lo" -v hi="$hi" '{s = $2; e = $2 + $3 - 1} s <= hi && e >= lo {bad = 1} END {exit bad}' "$f" \
      || stop "range $MPDASH_SUBID_RANGE overlaps an existing one in $f"
  done
  usermod --add-subuids "$MPDASH_SUBID_RANGE" --add-subgids "$MPDASH_SUBID_RANGE" "$MPDASH_USER"
  journal_add subids "$MPDASH_USER" "$MPDASH_SUBID_RANGE"
  say "subids OK: $MPDASH_SUBID_RANGE"
}

step_delegate() {
  local dropdir="$MPDASH_SYSTEMD_DIR/user@$MPDASH_UID.service.d"
  journal_has dir "$dropdir" || stop "$dropdir was not created by this deployment (step volume first)"
  new_file "$MPDASH_STAGE_DIR/delegate.conf" "$dropdir/delegate.conf" 644
  systemctl daemon-reload
  say "delegate OK: $dropdir/delegate.conf"
}

step_gateway() {
  local cuid
  cuid="$(caddy_uid)" || stop "user $MPDASH_CADDY_USER not found"
  new_dir "$MPDASH_GW_PUBLIC_DIR" 700 root:root
  setfacl -m 'u:caddy:rx,g::---,m::rx,o::---' "$MPDASH_GW_PUBLIC_DIR"
  journal_add acl "$MPDASH_GW_PUBLIC_DIR"
  new_dir "$MPDASH_GW_PRIVATE_DIR" 700 "$MPDASH_USER:$MPDASH_USER"
  setfacl -m 'd:u::rwx,d:u:caddy:rw-,d:g::---,d:m::rw-,d:o::---' "$MPDASH_GW_PRIVATE_DIR"
  journal_add acl "$MPDASH_GW_PRIVATE_DIR"
  [ "$(acl_of "$MPDASH_GW_PUBLIC_DIR")" = "$(gw_public_acl "$cuid")" ] || stop "ACL of $MPDASH_GW_PUBLIC_DIR is not as planned"
  [ "$(acl_of "$MPDASH_GW_PRIVATE_DIR")" = "$(gw_private_acl "$cuid")" ] || stop "ACL of $MPDASH_GW_PRIVATE_DIR is not as planned"
  [ "$(stat -c '%d' -- "$MPDASH_GW_PUBLIC_DIR")" = "$(stat -c '%d' -- "$MPDASH_GW_PRIVATE_DIR")" ] || stop "gateway dirs on different file systems"
  say "gateway OK: $MPDASH_GW_PUBLIC_DIR (root, u:caddy:rx), $MPDASH_GW_PRIVATE_DIR ($MPDASH_USER, default u:caddy:rw-)"
}

step_egress() {  # only if preflight.sh found a reachable neighbour listener
  need MPDASH_NB_ADDRS4 MPDASH_NB_PORTS
  if ! { [[ "$MPDASH_NB_ADDRS4" =~ ^[0-9.,/]+$ ]] && [[ "$MPDASH_NB_PORTS" =~ ^[0-9,]+$ ]]; }; then stop "MPDASH_NB_ADDRS4 / MPDASH_NB_PORTS malformed"; fi
  ! nft list table inet mpdash_m1 >/dev/null 2>&1 || stop "nftables table inet mpdash_m1 already exists"
  local rendered="$MPDASH_M1_DIR/mpdash-egress.nft"
  sed -e "s|@NB_ADDRS4@|$MPDASH_NB_ADDRS4|" -e "s|@NB_PORTS@|$MPDASH_NB_PORTS|g" "$MPDASH_STAGE_DIR/mpdash-egress.nft.in" >"$rendered"
  nft -c -f "$rendered"
  [ -d /etc/mpdash-m1 ] || new_dir /etc/mpdash-m1 755 root:root
  new_file "$rendered" /etc/mpdash-m1/mpdash-egress.nft 644
  new_file "$MPDASH_STAGE_DIR/mpdash-m1-egress.service" "$MPDASH_SYSTEMD_DIR/mpdash-m1-egress.service" 644
  systemctl daemon-reload
  systemctl enable --now mpdash-m1-egress.service
  journal_add unit mpdash-m1-egress.service enabled
  [ "$(nft list table inet mpdash_m1 | grep -c 'meta skuid')" = "2" ] || stop "table mpdash_m1 does not hold exactly the two rules"
  say "egress OK: UID $MPDASH_UID cannot reach $MPDASH_NB_ADDRS4 / 127.0.0.0/8 / ::1 on $MPDASH_NB_PORTS"
}

step_apparmor() {  # only if the rootless installer asks for it (phase 2), add-only
  local bin name
  bin="$(readlink -f /usr/bin/rootlesskit)"
  dpkg -S "$bin" | grep -q '^docker-ce-rootless-extras:' || stop "$bin is not from docker-ce-rootless-extras"
  [ "$(stat -c '%U:%G %a' -- "$bin")" = "root:root 755" ] || stop "$bin is not root:root 755"
  name="$(printf '%s' "${bin#/}" | tr / .)"
  absent "/etc/apparmor.d/$name"
  ! grep -qF "$bin (" /sys/kernel/security/apparmor/profiles || stop "a profile for $bin is already loaded"
  sed -e "s|@ROOTLESSKIT@|$bin|g" -e "s|@NAME@|$name|g" "$MPDASH_STAGE_DIR/rootlesskit.apparmor" >"$MPDASH_M1_DIR/$name"
  new_file "$MPDASH_M1_DIR/$name" "/etc/apparmor.d/$name" 644
  apparmor_parser -a "/etc/apparmor.d/$name"
  journal_add apparmor "$name"
  say "apparmor OK: profile $name added (never replaced)"
}

step_linger() {
  if [ -e "/var/lib/systemd/linger/$MPDASH_USER" ]; then say "linger already on (not ours)"; return; fi
  loginctl enable-linger "$MPDASH_USER"
  journal_add linger "$MPDASH_USER"
  say "linger OK"
}

step_user_restart() {
  local manager others
  manager="$(systemctl show "user@$MPDASH_UID.service" -p MainPID --value)"
  # The running manager always has its (sd-pam) helper next to it; anything else is a
  # process of the user that a restart would kill.
  others="$(ps -u "$MPDASH_UID" -o pid=,comm= | awk -v m="$manager" '$1 != m && $2 != "(sd-pam)"')"
  [ -z "$others" ] || stop "UID $MPDASH_UID has processes besides its manager – a restart would kill them: $others"
  systemctl restart "user@$MPDASH_UID.service"
  # Kernel values of the slice limits (also checked before every start, mpdash-data.conf).
  MPDASH_UID="$MPDASH_UID" MPDASH_DATA_DIR="$MPDASH_DATA_DIR" MPDASH_IMAGE_DIR="$MPDASH_IMAGE_DIR" MPDASH_CGROUP_ROOT="$MPDASH_CGROUP_ROOT" \
    "$MPDASH_STAGE_DIR/io-cap-check.sh" || stop "I/O or swap caps not in force"
  local ctl
  ctl="$(cat "$MPDASH_CGROUP_ROOT/user.slice/user-$MPDASH_UID.slice/user@$MPDASH_UID.service/cgroup.controllers")"
  for c in cpu io memory pids; do [[ " $ctl " == *" $c "* ]] || stop "controller $c not delegated ($ctl)"; done
  say "user-restart OK: controllers $ctl"
}

require_root
load_config
case "${1:-}" in
  reserve) step_reserve ;;
  packages) step_packages ;;
  subids) step_subids ;;
  volume) step_volume ;;
  delegate) step_delegate ;;
  limits) step_limits ;;
  gateway) step_gateway ;;
  egress) step_egress ;;
  apparmor) step_apparmor ;;
  linger) step_linger ;;
  user-restart) step_user_restart ;;
  *) stop "usage: phase1-system.sh reserve|packages|subids|volume|delegate|limits|gateway|egress|apparmor|linger|user-restart" ;;
esac
