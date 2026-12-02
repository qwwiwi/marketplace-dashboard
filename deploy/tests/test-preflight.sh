#!/usr/bin/env bash
# Test of deploy/scripts/preflight.sh on a fake host: cgroup tree, /home, system docker
# socket, rootless socket, docker CLI and `id` are replaced by files and shims in a temp
# dir. One good host must PASS; each broken variant must FAIL with its own reason.
#
# Usage: deploy/tests/test-preflight.sh
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# Shims written with printf expand their own variables at run time.
# shellcheck disable=SC2015,SC2016
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
preflight="$here/../scripts/preflight.sh"
command -v python3 >/dev/null 2>&1 || { echo "SKIP: python3 not installed"; exit 0; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-preflight.XXXXXX")"
listener=""
cleanup() {
  if [ -n "$listener" ]; then kill "$listener" 2>/dev/null || true; wait "$listener" 2>/dev/null || true; fi
  chmod -R u+rwx "$tmp" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

me="$(id -un)"
uid="$(id -u)"
slice="$tmp/cgroup/user.slice/user-$uid.slice"
mkdir -p "$tmp/data/backups" "$slice/user@$uid.service" "$tmp/home/$me" "$tmp/home/neighbour" "$tmp/run" "$tmp/xdg" "$tmp/bin" "$tmp/foreign"
chmod 700 "$tmp/xdg"
# Gateway socket dirs: private dir of Envoy (this user, 0700, default ACL for
# caddy) and the public dir Caddy uses (root, 0700 + ACL u:caddy:rx; stat shows 750 = mask).
# No root here: the test user stands in for root (MPDASH_GW_PUBLIC_UID), the parent stands in
# for root-owned /srv, getent (caddy = uid 998) and getfacl (ACL per path) are shims.
export MPDASH_GW_PRIVATE_DIR="$tmp/srv/mpdash-gw-private" MPDASH_GW_PUBLIC_DIR="$tmp/srv/mpdash-gw"
export MPDASH_GW_PARENT_UID="$uid" MPDASH_GW_PUBLIC_UID="$uid"
mkdir -p "$tmp/acl"
printf '#!/bin/sh\ncase "$1" in\n  passwd) [ "$2" = caddy ] && echo "caddy:x:998:998::/var/lib/caddy:/usr/sbin/nologin" ;;\nesac\n' >"$tmp/bin/getent"
# getfacl -cpn PATH: prints $tmp/acl/<basename of PATH>, fails if there is none.
printf '#!/bin/sh\n[ "$1" = "-cpn" ] || exit 2\ncat "%s/$(basename "$2")"\n' "$tmp/acl" >"$tmp/bin/getfacl"
chmod +x "$tmp/bin/getent" "$tmp/bin/getfacl"
acl_public() { printf 'user::rwx\nuser:998:r-x\ngroup::---\nmask::r-x\nother::---\n\n' >"$tmp/acl/mpdash-gw"; }
acl_private() {
  printf 'user::rwx\ngroup::---\nother::---\ndefault:user::rwx\ndefault:user:998:rw-\ndefault:group::---\ndefault:mask::rw-\ndefault:other::---\n\n' \
    >"$tmp/acl/mpdash-gw-private"
}

# findmnt_shim "TARGET SOURCE MAJ:MIN of the data dir" – `findmnt -rno COLS -T PATH`; the
# image dir is on partition 252:1 of the shared disk, everything else on / (also 252:1).
findmnt_shim() {
  printf '#!/bin/sh\ncols="$2"; for a; do p="$a"; done\ncase "$p" in\n  "%s"|"%s"/*) set -- %s ;;\n  "%s") set -- /var/lib /dev/vda1 252:1 ;;\n  *) set -- / /dev/vda1 252:1 ;;\nesac\ncase "$cols" in\n  TARGET,SOURCE,MAJ:MIN) echo "$1 $2 $3" ;;\n  MAJ:MIN) echo "$3" ;;\n  *) exit 2 ;;\nesac\n' \
    "$tmp/data" "$tmp/data" "$1" "$tmp/img" >"$tmp/bin/findmnt"
  chmod +x "$tmp/bin/findmnt"
}

good_host() {
  rm -rf "$tmp/srv"
  mkdir -p "$MPDASH_GW_PRIVATE_DIR" "$MPDASH_GW_PUBLIC_DIR"
  chmod 755 "$tmp/srv"
  chmod 700 "$MPDASH_GW_PRIVATE_DIR"
  chmod 750 "$MPDASH_GW_PUBLIC_DIR"
  acl_public
  acl_private
  echo 4294967296 >"$slice/memory.max"
  echo "200000 100000" >"$slice/cpu.max"
  echo 2048 >"$slice/pids.max"
  echo 50 >"$slice/cpu.weight"
  echo "default 50" >"$slice/io.weight"
  # F1: caps for exactly the loop device of the data volume (7:9) and the whole disk (252:0)
  # under the file system of the image dir (partition 252:1, fake sysfs below).
  printf '7:9 rbps=104857600 wbps=52428800 riops=2000 wiops=1000\n252:0 rbps=104857600 wbps=52428800 riops=2000 wiops=1000\n' >"$slice/io.max"
  echo 0 >"$slice/memory.swap.max"
  # findmnt -rno TARGET,SOURCE,MAJ:MIN -T PATH: the data dir is its own loop volume, the
  # image dir is on partition 252:1 of the shared disk, everything else on /.
  findmnt_shim "$tmp/data /dev/loop9 7:9"
  rm -rf "$tmp/sys" && mkdir -p "$tmp/sys/devices/vda/vda1" "$tmp/sys/dev/block"
  echo 252:0 >"$tmp/sys/devices/vda/dev" && echo 1 >"$tmp/sys/devices/vda/vda1/partition"
  ln -s ../../devices/vda/vda1 "$tmp/sys/dev/block/252:1"
  printf '#!/bin/sh\n[ "$1" = show ] && echo "%s"\n' "/srv/x $tmp/data" >"$tmp/bin/systemctl"
  chmod +x "$tmp/bin/systemctl"
  echo "cpuset cpu io memory pids" >"$slice/user@$uid.service/cgroup.controllers"
  # Stands in for /var/run/docker.sock: present, but no access for this user.
  rm -f "$tmp/run/docker.sock"
  : >"$tmp/run/docker.sock"
  chmod 000 "$tmp/run/docker.sock"
  # Owned by the test user, so "closed" means mode 000 here (another owner on a real host).
  chmod 000 "$tmp/home/neighbour" "$tmp/foreign"
  printf '#!/bin/sh\necho %s\n' "'[\"name=seccomp,profile=builtin\",\"name=rootless\",\"name=cgroupns\"] systemd 2 $tmp/data/docker'" >"$tmp/bin/docker"
  printf '#!/bin/sh\nif [ "$1" = "-nG" ]; then echo "%s"; else exec %s "$@"; fi\n' "$me" "$(command -v id)" >"$tmp/bin/id"
  printf '#!/bin/sh\necho "4242 rootlesskit --state-dir=/x --net=slirp4netns --mtu=65520 --disable-host-loopback --port-driver=builtin"\n' >"$tmp/bin/pgrep"
  chmod +x "$tmp/bin/docker" "$tmp/bin/id" "$tmp/bin/pgrep"
}

# The rootless socket of this user: a real unix socket in XDG_RUNTIME_DIR.
python3 -I -c 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])' "$tmp/xdg/docker.sock"
free_port() { python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
caddy_port="$(free_port)"
# A "neighbour" port: closed on the good host, a listener in the F2 variant below.
nb_port="$(free_port)"
# compose.yml as preflight reads it (F2: the compose network must be internal).
cp "$here/../compose.yml" "$tmp/compose.yml"

run() {
  MPDASH_FOREIGN_PORTS="${NB_PORTS-$nb_port}" MPDASH_HOST_PROBE_ADDRS="${NB_ADDRS-::1}" MPDASH_COMPOSE_FILE="$tmp/compose.yml" \
  MPDASH_IMAGE_DIR="$tmp/img" MPDASH_SYSFS="$tmp/sys" \
  PATH="$tmp/bin:$PATH" MPDASH_USER="$me" MPDASH_HOME="$tmp/home/$me" MPDASH_HOMES_ROOT="$tmp/home" \
    MPDASH_CGROUP_ROOT="$tmp/cgroup" MPDASH_SYSTEM_DOCKER_SOCKS="$tmp/run/docker.sock" \
    MPDASH_CADDY_ADMIN="127.0.0.1:$caddy_port" MPDASH_FOREIGN_PATHS="${FOREIGN-$tmp/foreign}" MPDASH_NPROC=4 MPDASH_DATA_DIR="$tmp/data" MPDASH_BACKUP_DIR="${BACKUP-$tmp/data/backups}" \
    XDG_RUNTIME_DIR="$tmp/xdg" DOCKER_HOST="unix://$tmp/xdg/docker.sock" \
    "$preflight" >"$tmp/out" 2>&1
}

failures=0
ok()  { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }

# expect_fail NAME PATTERN – preflight must fail and print PATTERN on a FAIL line.
expect_fail() {
  if run; then
    bad "$1: preflight passed"
  elif grep -E '^FAIL' "$tmp/out" | grep -qE "$2"; then
    ok "$1"
  else
    bad "$1: unexpected output: $(tr '\n' ' ' <"$tmp/out")"
  fi
  good_host
}

good_host
if run && grep -q '^PREFLIGHT: PASS' "$tmp/out"; then ok "good host passes"; else bad "good host: $(tr '\n' ' ' <"$tmp/out")"; fi

chmod 666 "$tmp/run/docker.sock"
expect_fail "system docker socket writable (group or ACL)" 'system docker socket'
chmod 755 "$tmp/home/neighbour"
expect_fail "another user's home is readable" 'neighbour'
chmod 755 "$tmp/foreign"
expect_fail "a neighbour path is readable" 'foreign'
printf '#!/bin/sh\nif [ "$1" = "-nG" ]; then echo "%s docker"; else exec %s "$@"; fi\n' "$me" "$(command -v id)" >"$tmp/bin/id"
expect_fail "user in the docker group" 'group docker'
echo max >"$slice/memory.max"
expect_fail "no memory limit on the slice" 'memory.max'
echo "max 100000" >"$slice/cpu.max"
expect_fail "no CPU quota on the slice" 'cpu.max'
echo "300000 100000" >"$slice/cpu.max"
expect_fail "CPU quota above half of the cores (3 of 4)" 'cpu.max'
echo 99999 >"$slice/pids.max"
expect_fail "pids limit above 2048" 'pids.max'
if FOREIGN="" run; then bad "empty MPDASH_FOREIGN_PATHS: preflight passed"; else
  grep -q '^FAIL: MPDASH_FOREIGN_PATHS is empty' "$tmp/out" && ok "empty MPDASH_FOREIGN_PATHS fails" || bad "empty MPDASH_FOREIGN_PATHS: $(tr '\n' ' ' <"$tmp/out")"
fi
good_host
echo "253:0 rbps=max wbps=max riops=max wiops=max" >"$slice/io.max"
expect_fail "no I/O bandwidth cap on the slice" 'io.max'
# --- F1: io.max for the exact devices, real mounts, swap, mount dependency -------------
echo "7:9 rbps=104857600 wbps=52428800 riops=2000 wiops=1000" >"$slice/io.max"
expect_fail "io.max caps only the loop device, not the shared disk under the image" 'io.max .* 252:0'
printf '253:0 rbps=1 wbps=1 riops=1 wiops=1\n252:0 rbps=104857600 wbps=52428800 riops=2000 wiops=1000\n' >"$slice/io.max"
expect_fail "io.max for some other device instead of the data volume" 'io.max .* 7:9'
printf '7:9 rbps=104857600 wbps=52428800 riops=max wiops=max\n252:0 rbps=104857600 wbps=52428800 riops=2000 wiops=1000\n' >"$slice/io.max"
expect_fail "io.max without IOPS caps" 'io.max .* 7:9'
good_host
echo max >"$slice/memory.swap.max"
expect_fail "slice may swap" 'memory.swap.max'
findmnt_shim "/ /dev/vda1 252:1"
expect_fail "data dir on the shared root file system" 'not a separate mounted volume'
findmnt_shim "$tmp/data /dev/vda2 252:2"
expect_fail "data dir mounted, but not from a loop image" 'not a separate mounted volume'
good_host
printf '#!/bin/sh\necho %s\n' "'[\"name=rootless\"] systemd 2 $tmp/home/$me/.local/share/docker'" >"$tmp/bin/docker"
expect_fail "Docker data-root outside the data volume" 'DockerRootDir'
if BACKUP="$tmp/elsewhere/backups" run; then bad "backups outside the data volume passed"; else
  grep -q '^FAIL: MPDASH_BACKUP_DIR .* not on the data volume' "$tmp/out" && ok "backups outside the data volume (real mount, not a path prefix)" \
    || bad "backup dir: $(tr '\n' ' ' <"$tmp/out")"
fi
printf '#!/bin/sh\n[ "$1" = show ] && echo ""\n' >"$tmp/bin/systemctl"
expect_fail "user@UID.service does not require the data mount" 'RequiresMountsFor'
# --- F4: two gateway dirs, ACLs checked numerically ---------------------------------------
rm -rf "$MPDASH_GW_PRIVATE_DIR"
expect_fail "private gateway dir missing" 'private gateway dir .* missing'
rm -rf "$MPDASH_GW_PRIVATE_DIR" && mkdir -p "$tmp/srv/elsewhere" && ln -s "$tmp/srv/elsewhere" "$MPDASH_GW_PRIVATE_DIR"
expect_fail "private gateway dir is a symlink" 'private gateway dir .* not a plain directory'
chmod 750 "$MPDASH_GW_PRIVATE_DIR"
expect_fail "private gateway dir open to the group" 'private gateway dir .* mode 750, want 700'
printf 'user::rwx\ngroup::---\nother::---\n' >"$tmp/acl/mpdash-gw-private"
expect_fail "private gateway dir without the default ACL for caddy" 'private gateway dir .* ACL'
printf 'user::rwx\ngroup::---\nother::---\ndefault:user::rwx\ndefault:user:998:rw-\ndefault:group::rw-\ndefault:mask::rw-\ndefault:other::---\n' >"$tmp/acl/mpdash-gw-private"
expect_fail "private gateway dir: default ACL gives the group access" 'private gateway dir .* ACL'
rm -rf "$MPDASH_GW_PUBLIC_DIR"
expect_fail "public gateway dir missing" 'public gateway dir .* missing'
chmod 755 "$MPDASH_GW_PUBLIC_DIR"
expect_fail "public gateway dir open to others" 'public gateway dir .* mode 755, want 750'
if MPDASH_GW_PUBLIC_UID=0 run; then bad "public gateway dir not owned by root: preflight passed"; else
  grep -qE '^FAIL: public gateway dir .* owned by uid [0-9]+, want 0' "$tmp/out" && ok "public gateway dir not owned by root" \
    || bad "public owner: $(tr '\n' ' ' <"$tmp/out")"
fi
good_host
printf 'user::rwx\nuser:998:r-x\nuser:1002:r-x\ngroup::---\nmask::r-x\nother::---\n' >"$tmp/acl/mpdash-gw"
expect_fail "public gateway dir: ACL also for another user" 'public gateway dir .* ACL'
printf 'user::rwx\nuser:998:rwx\ngroup::---\nmask::rwx\nother::---\n' >"$tmp/acl/mpdash-gw"
expect_fail "public gateway dir: caddy may write (could swap gw.sock)" 'public gateway dir .* ACL'
rm -f "$tmp/acl/mpdash-gw"
expect_fail "getfacl fails on the public dir (no ACL proof)" 'public gateway dir .* ACL'
chmod 777 "$tmp/srv"
expect_fail "parent of the gateway dirs writable by others (dir could be swapped)" 'parent .* of the gateway dirs'
printf '#!/bin/sh\nexit 2\n' >"$tmp/bin/getent"
expect_fail "caddy user unknown" 'user caddy not found'
echo 100 >"$slice/cpu.weight"
expect_fail "CPU weight not lowered" 'cpu.weight'
echo "cpuset cpu memory pids" >"$slice/user@$uid.service/cgroup.controllers"
expect_fail "io controller not delegated" 'controllers'
printf '#!/bin/sh\necho %s\n' "'[\"name=seccomp,profile=builtin\"] cgroupfs 2'" >"$tmp/bin/docker"
expect_fail "docker daemon not rootless" 'rootless'
printf '#!/bin/sh\necho "4242 rootlesskit --net=vpnkit --port-driver=builtin"\n' >"$tmp/bin/pgrep"
expect_fail "rootless network without slirp4netns / host loopback" 'rootlesskit'
rmdir "$tmp/foreign" && mkdir -p "$tmp/x" && mv "$tmp/x" "$tmp/foreign-moved"
if PATH="$tmp/bin:$PATH" MPDASH_USER="$me" MPDASH_HOME="$tmp/home/$me" MPDASH_HOMES_ROOT="$tmp/home" \
    MPDASH_CGROUP_ROOT="$tmp/cgroup" MPDASH_SYSTEM_DOCKER_SOCKS="$tmp/run/docker.sock" \
    MPDASH_CADDY_ADMIN="127.0.0.1:$caddy_port" MPDASH_FOREIGN_PATHS="$tmp/foreign" \
    XDG_RUNTIME_DIR="$tmp/xdg" DOCKER_HOST="unix://$tmp/xdg/docker.sock" "$preflight" >"$tmp/out" 2>&1; then
  bad "a missing MPDASH_FOREIGN_PATHS entry passed silently"
else
  grep -q '^FAIL: foreign path .*does not exist' "$tmp/out" && ok "a missing MPDASH_FOREIGN_PATHS entry fails (typo guard)" || bad "missing path: $(tr '\n' ' ' <"$tmp/out")"
fi
mv "$tmp/foreign-moved" "$tmp/foreign"
python3 -I -c '
import socket, sys, time
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[1]))); s.listen(5); time.sleep(60)' "$caddy_port" &
listener=$!
for _ in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/$caddy_port") 2>/dev/null && break; sleep 0.1; done
expect_fail "Caddy admin API reachable" 'Caddy admin'
kill "$listener" 2>/dev/null || true; wait "$listener" 2>/dev/null || true; listener=""

# --- F2: neighbour listeners checked from this UID before the stack starts --------------
python3 -I -c '
import socket, sys, time
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[1]))); s.listen(5); time.sleep(60)' "$nb_port" &
listener=$!
for _ in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/$nb_port") 2>/dev/null && break; sleep 0.1; done
expect_fail "a neighbour port on 127.0.0.1 reachable from this UID" "neighbour listener 127.0.0.1:$nb_port reachable"
kill "$listener" 2>/dev/null || true; wait "$listener" 2>/dev/null || true; listener=""
if NB_ADDRS="not-an-address" run; then bad "F2 a broken probe passed as 'no access'"; else
  grep -qE '^FAIL: probe of not-an-address:[0-9]+ failed' "$tmp/out" && ! grep -q '^PASS: not-an-address' "$tmp/out" \
    && ok "a probe that cannot run is a FAIL, not 'no access'" || bad "broken probe: $(tr '\n' ' ' <"$tmp/out")"
fi
if NB_PORTS="" run; then bad "empty MPDASH_FOREIGN_PORTS passed"; else
  grep -q '^FAIL: MPDASH_FOREIGN_PORTS is empty' "$tmp/out" && ok "empty MPDASH_FOREIGN_PORTS fails" || bad "empty ports: $(tr '\n' ' ' <"$tmp/out")"
fi
printf '#!/bin/sh\nexit 1\n' >"$tmp/bin/python3" && chmod +x "$tmp/bin/python3"
expect_fail "TCP probe without a working python3 (control fails)" 'TCP probe does not work'
rm -f "$tmp/bin/python3"
grep -v '^    internal: true$' "$here/../compose.yml" >"$tmp/compose.yml"
expect_fail "compose network not internal (outbound access to host/private addresses)" 'compose network .* not internal'
cp "$here/../compose.yml" "$tmp/compose.yml"
if PATH="$tmp/bin:$PATH" MPDASH_USER="$me" MPDASH_HOME="$tmp/home/$me" MPDASH_HOMES_ROOT="$tmp/home" \
    MPDASH_CGROUP_ROOT="$tmp/cgroup" MPDASH_SYSTEM_DOCKER_SOCKS="$tmp/run/docker.sock" \
    MPDASH_CADDY_ADMIN="127.0.0.1:$caddy_port" MPDASH_FOREIGN_PATHS="$tmp/foreign" \
    XDG_RUNTIME_DIR="$tmp/xdg" DOCKER_HOST="unix://$tmp/run/docker.sock" "$preflight" >"$tmp/out" 2>&1; then
  bad "DOCKER_HOST on a foreign socket: preflight passed"
else
  grep -q 'DOCKER_HOST' "$tmp/out" && ok "DOCKER_HOST on a socket not owned by this user" || bad "DOCKER_HOST: $(tr '\n' ' ' <"$tmp/out")"
fi

# DOCKER_CONTEXT overrides DOCKER_HOST: refused, and docker is never called.
printf '#!/bin/sh\necho called >"%s"\n' "$tmp/docker-called" >"$tmp/bin/docker"
if DOCKER_CONTEXT=neighbour run; then
  bad "DOCKER_CONTEXT set: preflight passed"
else
  grep -q '^FAIL: DOCKER_CONTEXT' "$tmp/out" && [ ! -e "$tmp/docker-called" ] \
    && ok "DOCKER_CONTEXT set: FAIL, docker never called" || bad "DOCKER_CONTEXT: $(tr '\n' ' ' <"$tmp/out")"
fi
good_host

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "test-preflight: PASS"
else
  echo "test-preflight: FAIL ($failures)"
  exit 1
fi
