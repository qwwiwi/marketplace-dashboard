#!/usr/bin/env bash
# Kernel check of mpdash's I/O and swap caps, root. Runs in phase1-system.sh
# user-restart and before EVERY start of user@1002 (ExecStartPre=+ in the drop-in
# mpdash-data.conf): loop device numbers are not stable across boots, and set-property stored
# /dev/block/MAJ:MIN of the deploy day. If the loop device of /srv/mpdash-data or the disk
# under /var/lib/mpdash-m1 has no full cap in io.max of user-1002.slice, or the slice may
# swap, the user manager does not start – mpdash stays down, the neighbour's disk stays capped.
#
# Usage: deploy/root/io-cap-check.sh
set -euo pipefail

uid="${MPDASH_UID:-1002}"
data="${MPDASH_DATA_DIR:-/srv/mpdash-data}"
img_dir="${MPDASH_IMAGE_DIR:-/var/lib/mpdash-m1}"
cg="${MPDASH_CGROUP_ROOT:-/sys/fs/cgroup}/user.slice/user-$uid.slice"
sys="${MPDASH_SYSFS:-/sys}"
fail() { echo "СТОП: io-cap-check: $*" >&2; exit 1; }

loop_mm="$(findmnt -rno MAJ:MIN -T "$data" | head -1)"
src="$(findmnt -rno SOURCE -T "$data" | head -1)"
[[ "$src" =~ ^/dev/loop[0-9]+$ ]] || fail "$data is not mounted from a loop device ($src)"
img_mm="$(findmnt -rno MAJ:MIN -T "$img_dir" | head -1)"
if [ -e "$sys/dev/block/$img_mm/partition" ]; then disk_mm="$(cat "$sys/dev/block/$img_mm/../dev")"; else disk_mm="$img_mm"; fi
[ -r "$cg/io.max" ] || fail "$cg/io.max not readable (slice not active?)"
for mm in "$loop_mm" "$disk_mm"; do
  grep -Eq "^$mm rbps=[0-9]+ wbps=[0-9]+ riops=[0-9]+ wiops=[0-9]+$" "$cg/io.max" \
    || fail "io.max has no full cap for $mm (loop device moved after a reboot? limits must be set again with the owner)"
done
[ "$(cat "$cg/memory.swap.max")" = "0" ] || fail "memory.swap.max of user-$uid.slice is not 0"
echo "io-cap-check OK: $loop_mm (data volume) and $disk_mm (disk) capped, no swap"
