#!/usr/bin/env bash
# Test of the root scripts in deploy/root/ without root: the test user stands in for root,
# for UID 1002 and for the owner of the public dir; getent / getfacl are shims; GNU ln, mv
# and stat are used (gln/gmv/gstat from coreutils on macOS). Real sockets come from python3.
#
# Usage: deploy/tests/test-root-scripts.sh
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# Shims written with printf expand their own variables at run time.
# shellcheck disable=SC2015,SC2016
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root_dir="$here/../root"
command -v python3 >/dev/null 2>&1 || { echo "SKIP: python3 not installed"; exit 0; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-root.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/acl" "$tmp/m1"

# GNU tools under their plain names.
for t in ln mv stat; do
  if "$t" --version 2>/dev/null | grep -q GNU; then continue; fi
  g="$(command -v "g$t" || true)"
  [ -n "$g" ] || { echo "SKIP: GNU $t not found (coreutils)"; exit 0; }
  ln -s "$g" "$tmp/bin/$t"
done
# getent: passwd of caddy; ahosts HOST from $tmp/dns/HOST (one address per line, as getent
# prints them). ip: the addresses of "this server" from $tmp/dns/ip.txt (phase3 DNS check).
mkdir -p "$tmp/dns"
cat >"$tmp/bin/getent" <<SHIM
#!/bin/sh
case "\$1" in
  passwd) [ "\$2" = caddy ] && echo "caddy:x:998:998::/var/lib/caddy:/usr/sbin/nologin" ;;
  ahosts) [ -f "$tmp/dns/\$2" ] || exit 2; while read -r a; do echo "\$a       STREAM \$2"; echo "\$a       DGRAM"; done <"$tmp/dns/\$2" ;;
  *) exit 2 ;;
esac
SHIM
printf '#!/bin/sh\ncat "%s/dns/ip.txt"\n' "$tmp" >"$tmp/bin/ip"
chmod +x "$tmp/bin/ip"
# getfacl -cpn [--] PATH: prints $tmp/acl/<basename of PATH>; the temp link
# .gw.sock.new.<pid> reads the ACL of gw.sock (a hard link shares the inode and its ACL).
printf '#!/bin/sh\nfor a; do p="$a"; done\nb="$(basename "$p")"\ncase "$b" in .gw.sock.new.*) b=gw.sock ;; esac\ncat "%s/$b"\n' "$tmp/acl" >"$tmp/bin/getfacl"
chmod +x "$tmp/bin/getent" "$tmp/bin/getfacl"

uid="$(id -u)"
priv="$tmp/p"
pub="$tmp/q"
mkdir -m 700 "$priv" "$pub"
printf 'user::rwx\nuser:998:r-x\ngroup::---\nmask::r-x\nother::---\n' >"$tmp/acl/q"
sock_acl_ok() { printf 'user::rw-\nuser:998:rw-\ngroup::---\nmask::rw-\nother::---\n' >"$tmp/acl/$1"; }
sock_acl_ok gw.sock

mksock() { rm -f "$1"; python3 -I -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$1"; }
ino() { "$tmp/bin/stat" -c '%i' "$1" 2>/dev/null || stat -c '%i' "$1"; }

publish() {
  PATH="$tmp/bin:$PATH" MPDASH_ROOT_UID="$uid" MPDASH_UID="$uid" MPDASH_GW_PUBLIC_UID="$uid" \
    MPDASH_GW_PRIVATE_DIR="$priv" MPDASH_GW_PUBLIC_DIR="$pub" MPDASH_M1_DIR="$tmp/m1" \
    "$root_dir/publish-gw-socket.sh" --no-http >"$tmp/out" 2>&1
}

failures=0
ok()  { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }
no_temp() { [ -z "$(find "$pub" -name '.gw.sock.new.*')" ]; }

# --- publish-gw-socket.sh ---------------------------------------------------
if publish; then bad "R1 published although there is no socket yet"; else
  [ ! -e "$pub/gw.sock" ] && no_temp && ok "R1 no private socket: nothing published, public proxy stays closed" || bad "R1: $(cat "$tmp/out")"
fi
mksock "$priv/gw.sock"
if publish && [ -S "$pub/gw.sock" ] && [ "$(ino "$pub/gw.sock")" = "$(ino "$priv/gw.sock")" ] && no_temp; then
  ok "R2 socket published as a hard link of the private one (same inode), no temp left"
else
  bad "R2 publish: $(cat "$tmp/out")"
fi
grep -q "^socket	$pub/gw.sock	" "$tmp/m1/journal.tsv" && ok "R3 publication journaled for rollback" || bad "R3 journal: $(cat "$tmp/m1/journal.tsv" 2>/dev/null)"
first="$(ino "$pub/gw.sock")"

# Envoy restarted: a new inode; republishing replaces the link atomically.
mksock "$priv/gw.sock"
if publish && [ "$(ino "$pub/gw.sock")" = "$(ino "$priv/gw.sock")" ] && [ "$(ino "$pub/gw.sock")" != "$first" ]; then
  ok "R4 republish after Envoy recreated its socket: public link moves to the new inode"
else
  bad "R4 republish: $(cat "$tmp/out")"
fi
good="$(ino "$pub/gw.sock")"

# A compromised stack swaps the private name for a symlink to another socket Caddy may open.
mksock "$tmp/foreign.sock"
rm -f "$priv/gw.sock" && ln -s "$tmp/foreign.sock" "$priv/gw.sock"
if publish; then bad "R5 a symlink was published"; else
  [ "$(ino "$pub/gw.sock")" = "$good" ] && no_temp && grep -q 'not a socket' "$tmp/out" \
    && ok "R5 private gw.sock is a symlink: refused, public link unchanged" || bad "R5: $(cat "$tmp/out")"
fi
rm -f "$priv/gw.sock" && : >"$priv/gw.sock"
if publish; then bad "R6 a regular file was published"; else
  [ "$(ino "$pub/gw.sock")" = "$good" ] && no_temp && ok "R6 private gw.sock is a regular file: refused" || bad "R6: $(cat "$tmp/out")"
fi
mksock "$priv/gw.sock"
if PATH="$tmp/bin:$PATH" MPDASH_ROOT_UID="$uid" MPDASH_UID=4242 MPDASH_GW_PUBLIC_UID="$uid" \
    MPDASH_GW_PRIVATE_DIR="$priv" MPDASH_GW_PUBLIC_DIR="$pub" MPDASH_M1_DIR="$tmp/m1" \
    "$root_dir/publish-gw-socket.sh" --no-http >"$tmp/out" 2>&1; then
  bad "R7 a socket of another UID was published"
else
  [ "$(ino "$pub/gw.sock")" = "$good" ] && ok "R7 socket (or dir) of another UID refused" || bad "R7: $(cat "$tmp/out")"
fi
printf 'user::rw-\nuser:998:rw-\ngroup::---\nmask::rw-\nother::rw-\n' >"$tmp/acl/gw.sock"
if publish; then bad "R8 a socket open to others was published"; else
  [ "$(ino "$pub/gw.sock")" = "$good" ] && grep -q 'ACL of' "$tmp/out" && ok "R8 socket ACL not u:caddy:rw- only: refused" || bad "R8: $(cat "$tmp/out")"
fi
sock_acl_ok gw.sock
printf 'user::rwx\nuser:998:rwx\ngroup::---\nmask::rwx\nother::---\n' >"$tmp/acl/q"
if publish; then bad "R9 published into a public dir caddy may write"; else
  grep -q "ACL of $pub differs" "$tmp/out" && ok "R9 public dir ACL differs from phase 1: refused" || bad "R9: $(cat "$tmp/out")"
fi
printf 'user::rwx\nuser:998:r-x\ngroup::---\nmask::r-x\nother::---\n' >"$tmp/acl/q"
mv "$pub" "$tmp/q-real" && ln -s "$tmp/q-real" "$pub"
if publish; then bad "R10 published through a symlinked public dir"; else ok "R10 public dir is a symlink: refused"; fi
rm -f "$pub" && mv "$tmp/q-real" "$pub"
if PATH="$tmp/bin:$PATH" MPDASH_ROOT_UID=0 MPDASH_UID="$uid" MPDASH_GW_PUBLIC_UID="$uid" \
    MPDASH_GW_PRIVATE_DIR="$priv" MPDASH_GW_PUBLIC_DIR="$pub" MPDASH_M1_DIR="$tmp/m1" \
    "$root_dir/publish-gw-socket.sh" --no-http >"$tmp/out" 2>&1; then
  bad "R11 ran without root"
else
  grep -q 'СТОП: run as root' "$tmp/out" && ok "R11 refuses to run as a non-root user" || bad "R11: $(cat "$tmp/out")"
fi

# --- phase1-system.sh reserve / volume ----------------------------------------
mkdir -p "$tmp/p1/bin" "$tmp/p1/var/lib" "$tmp/p1/srv" "$tmp/p1/etc"
: >"$tmp/p1/calls"
for t in fallocate mkfs.ext4 systemctl chown; do
  printf '#!/bin/sh\necho "%s $*" >>"%s"\n' "$t" "$tmp/p1/calls" >"$tmp/p1/bin/$t"
done
printf '#!/bin/sh\necho "${FAKE_NPROC:-8}"\n' >"$tmp/p1/bin/nproc"
printf '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/vda1 0 0 ${FAKE_AVAIL_KB:-104857600} 1%% /"\n' >"$tmp/p1/bin/df"
chmod +x "$tmp/p1/bin/"*
printf 'MemTotal:       %s kB\n' 16777216 >"$tmp/p1/meminfo"
cfg() {  # cfg MEM_MB CPUS DISK_MB IMG_MB
  printf 'MPDASH_NB_RESERVE_MEM_MB=%s\nMPDASH_NB_RESERVE_CPUS=%s\nMPDASH_NB_RESERVE_DISK_MB=%s\nMPDASH_IMG_SIZE_MB=%s\n' "$@" >"$tmp/p1/config.env"
  chmod 600 "$tmp/p1/config.env"
}
phase1() {
  : >"$tmp/p1/calls"
  PATH="$tmp/p1/bin:$tmp/bin:$PATH" MPDASH_ROOT_UID="$uid" MPDASH_M1_DIR="$tmp/p1" MPDASH_M1_CONFIG="$tmp/p1/config.env" \
    MPDASH_PROC_MEMINFO="$tmp/p1/meminfo" MPDASH_IMAGE_DIR="$tmp/p1/var/lib/mpdash-m1" MPDASH_DATA_DIR="$tmp/p1/srv/mpdash-data" \
    MPDASH_SYSTEMD_DIR="$tmp/p1/etc" "$root_dir/phase1-system.sh" "$@" >"$tmp/out" 2>&1
}
cfg 8192 2 20480 10240
phase1 reserve && grep -q 'reserve OK' "$tmp/out" && ok "P1a reserve: 16 GiB, 8 cores, 100 GiB free – neighbour keeps its reserve" || bad "P1a: $(cat "$tmp/out")"
cfg 16384 2 20480 10240
if phase1 reserve; then bad "P1b RAM reserve not enforced"; else grep -q 'neighbour reserve 16384 MiB' "$tmp/out" && ok "P1b RAM left after mpdash's MemoryMax below the reserve: stop" || bad "P1b: $(cat "$tmp/out")"; fi
cfg 8192 5 20480 10240
if phase1 reserve; then bad "P1c CPU reserve not enforced"; else grep -q 'reserve of 5' "$tmp/out" && ok "P1c CPU reserve above the half outside mpdash's quota: stop" || bad "P1c: $(cat "$tmp/out")"; fi
cfg 8192 2 20480 10240
if FAKE_AVAIL_KB=$((25 * 1024 * 1024)) phase1 volume; then bad "P1d volume created although the disk would drop below the reserve"; else
  ! grep -q '^fallocate' "$tmp/p1/calls" && [ ! -e "$tmp/p1/var/lib/mpdash-m1" ] && grep -q 'neighbour reserve 20480 MiB' "$tmp/out" \
    && ok "P1d free space minus the image below the reserve: stop before fallocate, nothing created" || bad "P1d: $(cat "$tmp/out") calls: $(cat "$tmp/p1/calls")"
fi
mkdir -p "$tmp/p1/var/lib/mpdash-m1"
if phase1 volume; then bad "P1e volume step ran over an existing image dir"; else
  ! grep -q '^fallocate' "$tmp/p1/calls" && grep -q 'already exists' "$tmp/out" \
    && ok "P1e existing $tmp/p1/var/lib/mpdash-m1: not ours, stop, no fallocate" || bad "P1e: $(cat "$tmp/out")"
fi
rmdir "$tmp/p1/var/lib/mpdash-m1"
printf 'MPDASH_NB_RESERVE_MEM_MB=<<PLACEHOLDER: x>>\n' >"$tmp/p1/config.env"
if phase1 reserve; then bad "P1f config with a placeholder accepted"; else grep -q 'placeholders' "$tmp/out" && ok "P1f config.env with a placeholder: stop" || bad "P1f: $(cat "$tmp/out")"; fi
cfg 8192 2 20480 10240 && chmod 644 "$tmp/p1/config.env"
if phase1 reserve; then bad "P1g config readable by others accepted"; else ok "P1g config.env not 600: stop"; fi

# --- phase1-system.sh packages: policy-rc.d only if absent, removed only if ours -----
mkdir -p "$tmp/p1/usr/sbin" "$tmp/p1/before"
echo "5:27.3.1-1~ubuntu" >"$tmp/p1/before/docker-ce.version"
printf '#!/bin/sh\necho "5:27.3.1-1~ubuntu"\n' >"$tmp/p1/bin/dpkg-query"
printf '#!/bin/sh\nexit 0\n' >"$tmp/p1/bin/docker"
cat >"$tmp/p1/bin/apt-get" <<'SHIM'
#!/bin/sh
if [ "$1" = "-s" ]; then printf '%s\n' "${FAKE_APT_SIM:-Inst uidmap (1:4.13 Ubuntu [amd64])}"; exit 0; fi
if [ -x "$MPDASH_POLICY_RC" ]; then "$MPDASH_POLICY_RC" docker restart; echo "apt-install policy=$?" >>"$FAKE_CALLS"; else echo "apt-install policy=none" >>"$FAKE_CALLS"; fi
case "${FAKE_APT:-}" in
  fail) exit 100 ;;
  swap) rm -f "$MPDASH_POLICY_RC"; printf '#!/bin/sh\nexit 0\n' >"$MPDASH_POLICY_RC" ;;
esac
exit 0
SHIM
chmod +x "$tmp/p1/bin/"*
prc="$tmp/p1/usr/sbin/policy-rc.d"
packages() {
  : >"$tmp/p1/calls"; : >"$tmp/p1/journal.tsv"
  PATH="$tmp/p1/bin:$tmp/bin:$PATH" MPDASH_ROOT_UID="$uid" MPDASH_M1_DIR="$tmp/p1" MPDASH_M1_CONFIG="$tmp/p1/config.env" \
    MPDASH_POLICY_RC="$prc" FAKE_CALLS="$tmp/p1/calls" "$@" "$root_dir/phase1-system.sh" packages >"$tmp/out" 2>&1
}
cfg 8192 2 20480 10240
if packages env; then
  grep -q 'apt-install policy=101' "$tmp/p1/calls" && [ ! -e "$prc" ] && grep -q $'^removed\t' "$tmp/p1/journal.tsv" \
    && ok "PK1 policy-rc.d 101 during apt only, removed after (journaled)" || bad "PK1: $(cat "$tmp/out") calls: $(cat "$tmp/p1/calls")"
else
  bad "PK1 packages step failed: $(cat "$tmp/out")"
fi
if packages env FAKE_APT=fail; then bad "PK2 failed apt reported OK"; else
  [ ! -e "$prc" ] && ok "PK2 apt fails: the EXIT trap still removes our policy-rc.d" || bad "PK2 policy-rc.d left: $(cat "$tmp/out")"
fi
if packages env FAKE_APT=swap; then bad "PK3 swapped policy-rc.d passed"; else
  [ -e "$prc" ] && grep -q 'not the file this run created' "$tmp/out" && ok "PK3 policy-rc.d replaced meanwhile: not removed (inode/hash differ), stop" \
    || bad "PK3: $(cat "$tmp/out")"
fi
rm -f "$prc"
printf '#!/bin/sh\nexit 0\n' >"$prc"
if packages env; then bad "PK4 existing policy-rc.d overwritten"; else
  [ "$(cat "$prc")" = "$(printf '#!/bin/sh\nexit 0')" ] && ! grep -q apt-install "$tmp/p1/calls" \
    && ok "PK4 policy-rc.d of someone else: stop before apt, file untouched" || bad "PK4: $(cat "$tmp/out")"
fi
rm -f "$prc"
if packages env FAKE_APT_SIM="Remv docker-ce [5:27.3.1-1]"; then bad "PK5 removal accepted"; else
  [ ! -e "$prc" ] && ! grep -q apt-install "$tmp/p1/calls" && ok "PK5 apt would remove a package: stop before policy-rc.d and install" || bad "PK5: $(cat "$tmp/out")"
fi

# --- rollback.sh: whole journal verified before the first write ----------------------
r="$tmp/rb"
mkdir -p "$r/bin" "$r/etc/drop.d"
printf '#!/bin/sh\necho "$(basename "$0") $*" >>"%s"\nexit 0\n' "$r/calls" >"$r/bin/systemctl"
cp "$r/bin/systemctl" "$r/bin/loginctl"
printf '#!/bin/sh\nexit "${FAKE_PGREP:-1}"\n' >"$r/bin/pgrep"
command -v tac >/dev/null 2>&1 || printf '#!/bin/sh\nexec tail -r "$@"\n' >"$r/bin/tac"
chmod +x "$r/bin/"*
cp "$tmp/p1/config.env" "$r/config.env"
mk_rb() {
  rm -rf "${r:?}/etc" && mkdir -p "$r/etc/drop.d"
  echo one >"$r/etc/a.conf" && echo two >"$r/etc/drop.d/b.conf"
  {
    printf 'packages\tuidmap\t\n'
    printf 'file\t%s\t%s\n' "$r/etc/a.conf" "$(shasum -a 256 "$r/etc/a.conf" | cut -d' ' -f1)"
    printf 'dir\t%s\t\n' "$r/etc/drop.d"
    printf 'file\t%s\t%s\n' "$r/etc/drop.d/b.conf" "$(shasum -a 256 "$r/etc/drop.d/b.conf" | cut -d' ' -f1)"
    printf 'unit\tmpdash-m1-egress.service\tenabled\n'
    printf 'linger\tmpdash\t\n'
  } >"$r/journal.tsv"
  : >"$r/calls"
}
rollback() {
  PATH="$r/bin:$tmp/bin:$PATH" MPDASH_ROOT_UID="$uid" MPDASH_M1_DIR="$r" MPDASH_M1_CONFIG="$r/config.env" "$@" \
    "$root_dir/rollback.sh" >"$tmp/out" 2>&1
}
mk_rb
echo changed >"$r/etc/drop.d/b.conf"
if rollback env; then bad "RB1 rollback ran over a changed file"; else
  [ -e "$r/etc/a.conf" ] && [ ! -s "$r/calls" ] && grep -q 'changed since the deployment wrote it' "$tmp/out" \
    && ok "RB1 one journaled file changed: stop before ANY write (other files, units untouched)" || bad "RB1: $(cat "$tmp/out")"
fi
mk_rb
if rollback env; then
  [ ! -e "$r/etc/a.conf" ] && [ ! -e "$r/etc/drop.d" ] && grep -q 'systemctl disable --now mpdash-m1-egress.service' "$r/calls" \
    && grep -q 'loginctl disable-linger mpdash' "$r/calls" && grep -q 'kept: packages' "$tmp/out" \
    && ok "RB2 only journaled objects removed, newest first; unit disabled, linger off, packages kept" || bad "RB2: $(cat "$tmp/out") calls: $(cat "$r/calls")"
else
  bad "RB2 rollback failed: $(cat "$tmp/out")"
fi
mk_rb
echo foreign >"$r/etc/drop.d/not-ours.conf"
if rollback env; then bad "RB3 rollback removed a dir with a foreign file"; else
  [ -e "$r/etc/drop.d/not-ours.conf" ] && grep -q 'not empty' "$tmp/out" && ok "RB3 foreign file in a journaled dir: rmdir refuses, stop" || bad "RB3: $(cat "$tmp/out")"
fi
# An object removed by an earlier undo (rolledback after it) is not "missing"; Envoy's own
# socket in the private gateway dir does not block its rmdir.
mk_rb
mkdir -p "$r/etc/priv"
python3 -I -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$r/etc/priv/gw.sock"
printf 'file\t%s\tdeadbeef\nrolledback\t%s\tfile\ndir\t%s\t\n' "$r/etc/gone.conf" "$r/etc/gone.conf" "$r/etc/priv" >>"$r/journal.tsv"
if rollback env MPDASH_UID="$uid" MPDASH_GW_PRIVATE_DIR="$r/etc/priv"; then
  [ ! -e "$r/etc/priv" ] && ok "RB5 earlier-undone object skipped; private gateway dir with Envoy's socket removed" || bad "RB5 priv dir left: $(cat "$tmp/out")"
else
  bad "RB5 rollback: $(cat "$tmp/out")"
fi
mk_rb
if rollback env FAKE_PGREP=0; then bad "RB4 root rollback ran while the user's Docker runs"; else
  [ -e "$r/etc/a.conf" ] && grep -q 'rollback-user.sh' "$tmp/out" && ok "RB4 user's Docker still running: stop, run rollback-user.sh first" || bad "RB4: $(cat "$tmp/out")"
fi

# --- phase3-caddy.sh check / caddy-config-diff.py with a real Caddy ------------
# The live Caddy is the pinned 2.11.9 (MPDASH_CADDY_BIN, else fetched into MPDASH_TOOLS_CACHE). The
# test runs that exact file by its absolute path (an override may have any name, e.g. caddy-2.11.9).
# The scripts under test call a bare `caddy`: they get a test-local `caddy` shim that execs the
# same file, first in PATH; the caddy of the host is never used.
if [ -n "${MPDASH_CADDY_BIN:-}" ]; then
  caddy_pinned="$MPDASH_CADDY_BIN"
  { [ -x "$caddy_pinned" ] && [ -f "$caddy_pinned" ]; } || { echo "FAIL: MPDASH_CADDY_BIN=$caddy_pinned is not an executable caddy"; exit 1; }
else
  caddy_pinned="$("$here/../shared/tests/caddy-pinned.sh" 2.11.9)" \
    || { echo "FAIL: pinned Caddy 2.11.9 not available (deploy/shared/tests/caddy-pinned.sh 2.11.9) – no fallback to the caddy in PATH"; exit 1; }
fi
caddy_pinned="$(cd "$(dirname "$caddy_pinned")" && pwd)/$(basename "$caddy_pinned")"
mkdir -p "$tmp/caddy-shim"
printf '#!/bin/sh\nexec "%s" "$@"\n' "$caddy_pinned" >"$tmp/caddy-shim/caddy"
chmod 755 "$tmp/caddy-shim/caddy"
PATH="$tmp/caddy-shim:$PATH"
echo "caddy: $("$caddy_pinned" version | cut -d' ' -f1) ($caddy_pinned)"
if command -v curl >/dev/null 2>&1; then
  c="$tmp/c"
  mkdir -p "$c/etc/sites" "$c/m1/stage" "$c/bin"
  cp "$here/../caddy/mpdash.caddy" "$c/m1/stage/mpdash.caddy"
  # DNS of both mpdash hosts -> this server (ip -o addr show scope global, as iproute2 prints it).
  echo 203.0.113.7 >"$tmp/dns/mpdash.example.com"
  echo 203.0.113.7 >"$tmp/dns/mpdash-mcp.example.com"
  printf '2: eth0    inet 203.0.113.7/24 brd 203.0.113.255 scope global eth0\\       valid_lft forever preferred_lft forever\n2: eth0    inet6 2001:db8::7/64 scope global \\       valid_lft forever preferred_lft forever\n' >"$tmp/dns/ip.txt"
  # shellcheck source=lib-free-ports.sh
  source "$here/lib-free-ports.sh"
  nb_port="$(free_port_base 1)"
  # "neighbour" Caddy: admin only on a unix socket, one site of its own.
  printf '{\n\tadmin unix/%s\n\tauto_https off\n}\n\nhttp://nb.example.invalid:%s {\n\trespond "nb" 200\n}\n' "$c/a.sock" "$nb_port" >"$c/etc/Caddyfile"
  XDG_DATA_HOME="$c/data" XDG_CONFIG_HOME="$c/config" "$caddy_pinned" run --config "$c/etc/Caddyfile" --adapter caddyfile >"$c/caddy.log" 2>&1 &
  caddy_pid=$!
  for _ in $(seq 1 50); do [ -S "$c/a.sock" ] && break; sleep 0.1; done
  er="{ path=/usr/bin/caddy ; argv[]=/usr/bin/caddy reload --config $c/etc/Caddyfile --force ; ignore_errors=no }"
  sysctl_shim() { printf '#!/bin/sh\ncase "$*" in *ExecReload*) echo "%s" ;; *) echo "MainPID=1" ;; esac\n' "$1" >"$c/bin/systemctl"; chmod +x "$c/bin/systemctl"; }
  sysctl_shim "$er"
  printf 'MPDASH_CADDY_ADMIN_SOCK=%s\n' "$c/a.sock" >"$c/m1/config.env" && chmod 600 "$c/m1/config.env"
  phase3() {
    PATH="$c/bin:$tmp/bin:$PATH" MPDASH_ROOT_UID="$uid" MPDASH_M1_DIR="$c/m1" MPDASH_CADDY_DIR="$c/etc" MPDASH_CADDY_USER="$(id -un)" \
      "$root_dir/phase3-caddy.sh" "$@" >"$tmp/out" 2>&1
  }
  if phase3 check && grep -q 'check OK' "$tmp/out" && [ "$(stat -c '%a' "$c/m1/caddy/active.json" 2>/dev/null || stat -f '%Lp' "$c/m1/caddy/active.json")" = "600" ]; then
    ok "C1 check: unix admin endpoint answers, ExecReload is caddy reload, active = disk, candidate only adds mpdash; active config saved 600"
  else
    bad "C1 check: $(cat "$tmp/out")"
  fi
  [ ! -e "$c/etc/sites/mpdash.caddy" ] && ! grep -q mpdash.caddy "$c/etc/Caddyfile" && ok "C2 check writes nothing to the live Caddy dir" || bad "C2 check wrote to the live dir"
  # ACME reaches this server by mpdash's names only if their DNS points here.
  echo 198.51.100.9 >"$tmp/dns/mpdash-mcp.example.com"
  if phase3 check; then bad "C10 check passed with mpdash's DNS pointing elsewhere"; else
    grep -q 'DNS.*mpdash-mcp.example.com.*198.51.100.9' "$tmp/out" && ok "C10 check: DNS of a mpdash host is not this server -> stop before any reload" || bad "C10: $(cat "$tmp/out")"
  fi
  rm -f "$tmp/dns/mpdash-mcp.example.com"
  if phase3 check; then bad "C11 check passed with a mpdash host not resolving"; else
    grep -q 'DNS.*mpdash-mcp.example.com.*does not resolve' "$tmp/out" && ok "C11 check: a mpdash host does not resolve -> stop" || bad "C11: $(cat "$tmp/out")"
  fi
  printf '203.0.113.7\n2001:db8::7\n' >"$tmp/dns/mpdash-mcp.example.com"
  sysctl_shim "{ path=/bin/kill ; argv[]=/bin/kill -USR1 \$MAINPID ; }"
  if phase3 check; then bad "C3 ExecReload by signal accepted"; else grep -q 'ExecReload' "$tmp/out" && ok "C3 ExecReload is not caddy reload (signal): stop" || bad "C3: $(cat "$tmp/out")"; fi
  sysctl_shim "$er"
  printf '\nhttp://other.example.invalid:%s {\n\trespond "x" 200\n}\n' "$nb_port" >>"$c/etc/Caddyfile"
  if phase3 check; then bad "C4 disk config differing from the active one accepted"; else
    grep -q 'differs from' "$tmp/out" && ok "C4 Caddyfile on disk is not the active config: stop (reload would apply unknown changes)" || bad "C4: $(cat "$tmp/out")"
  fi
  kill "$caddy_pid" 2>/dev/null || true; wait "$caddy_pid" 2>/dev/null || true
  # caddy-config-diff.py on adapted configs: the neighbour's site changed -> FAIL; only mpdash added -> PASS.
  printf '{\n\tauto_https off\n}\n\nhttp://nb.example.invalid:%s {\n\trespond "nb" 200\n}\n' "$nb_port" >"$c/nb.Caddyfile"
  cp "$c/m1/stage/mpdash.caddy" "$c/mpdash.caddy"
  { cat "$c/nb.Caddyfile"; printf '\nimport mpdash.caddy\n'; } >"$c/add.Caddyfile"
  { sed 's/respond "nb" 200/respond "nb" 201/' "$c/nb.Caddyfile"; printf '\nimport mpdash.caddy\n'; } >"$c/chg.Caddyfile"
  for f in nb add chg; do "$caddy_pinned" adapt --config "$c/$f.Caddyfile" --adapter caddyfile >"$c/$f.json" 2>/dev/null; done
  python3 -I "$root_dir/caddy-config-diff.py" "$c/nb.json" "$c/add.json" >"$tmp/out" 2>&1 \
    && ok "C5 diff: only mpdash's vhost added -> PASS" || bad "C5: $(cat "$tmp/out")"
  if python3 -I "$root_dir/caddy-config-diff.py" "$c/nb.json" "$c/chg.json" >"$tmp/out" 2>&1; then bad "C6 a changed neighbour site passed"; else
    grep -q 'changes the active config' "$tmp/out" && ok "C6 diff: neighbour site changed -> FAIL" || bad "C6: $(cat "$tmp/out")"
  fi
  if python3 -I "$root_dir/caddy-config-diff.py" "$c/nb.json" "$c/nb.json" >"$tmp/out" 2>&1; then bad "C7 no addition passed"; else ok "C7 diff: nothing added (vhost not imported) -> FAIL"; fi
  # Nothing removed, but a handler added inside the neighbour's site: not mpdash's -> FAIL.
  { sed 's/respond "nb" 200/header X-Mpdash-Test 1\n\trespond "nb" 200/' "$c/nb.Caddyfile"; printf '\nimport mpdash.caddy\n'; } >"$c/inj.Caddyfile"
  "$caddy_pinned" adapt --config "$c/inj.Caddyfile" --adapter caddyfile >"$c/inj.json" 2>/dev/null
  if python3 -I "$root_dir/caddy-config-diff.py" "$c/nb.json" "$c/inj.json" >"$tmp/out" 2>&1; then bad "C8 an addition inside the neighbour's site passed"; else
    grep -q 'is not mpdash' "$tmp/out" && ok "C8 diff: an added handler inside the neighbour's site (nothing removed) -> FAIL" || bad "C8: $(cat "$tmp/out")"
  fi
  # The neighbour's site on :443 (mpdash's server) with its own `log` – the adapter adds
  # logs/logger_names/<mpdash host> to that server; it is mpdash's, not a change of the neighbour.
  printf 'nb.example.com {\n\tlog\n\treverse_proxy 127.0.0.1:9\n}\n' >"$c/nblog.Caddyfile"
  { cat "$c/nblog.Caddyfile"; printf '\nimport mpdash.caddy\n'; } >"$c/nblog-add.Caddyfile"
  for f in nblog nblog-add; do "$caddy_pinned" adapt --config "$c/$f.Caddyfile" --adapter caddyfile >"$c/$f.json" 2>/dev/null; done
  if python3 -I "$root_dir/caddy-config-diff.py" "$c/nblog.json" "$c/nblog-add.json" "$c/nblog.jsonl" >"$tmp/out" 2>&1 \
     && grep -q '"path": "/apps/http/servers/:443/logs/logger_names/mpdash.example.com"' "$c/nblog.jsonl"; then
    ok "C9 diff: neighbour site with \`log\` on mpdash's :443 server, only mpdash added -> PASS (logger_names/<mpdash host> is mpdash's)"
  else
    bad "C9: $(cat "$tmp/out")"
  fi

  # --- phase3-caddy.sh apply / undo with a real `caddy reload` ----------------
  # mpdash's hosts are answered by a curl shim (codes from $a/mpdash-codes, one per call, the last
  # one repeated): their TLS needs an ACME certificate, which no test can get. Everything
  # else – reload, admin endpoint, the neighbour's HTTP – goes to the real Caddy.
  a="$tmp/a"
  mkdir -p "$a/etc/sites" "$a/m1/stage" "$a/bin"
  cp "$here/../caddy/mpdash.caddy" "$a/m1/stage/mpdash.caddy"
  ap="$(free_port_base 3)"
  printf '{\n\tadmin unix/%s\n\tauto_https off\n\thttp_port %s\n\thttps_port %s\n}\n\nhttp://127.0.0.1:%s {\n\trespond "nb" 200\n}\n' \
    "$a/a.sock" "$((ap + 1))" "$((ap + 2))" "$ap" >"$a/etc/Caddyfile"
  cp "$a/etc/Caddyfile" "$a/Caddyfile.orig"
  XDG_DATA_HOME="$a/data" XDG_CONFIG_HOME="$a/config" "$caddy_pinned" run --config "$a/etc/Caddyfile" --adapter caddyfile >"$a/caddy.log" 2>&1 &
  acaddy=$!
  for _ in $(seq 1 50); do [ -S "$a/a.sock" ] && break; sleep 0.1; done
  cat >"$a/bin/systemctl" <<SHIM
#!/bin/sh
echo "systemctl \$*" >>"$a/calls"
case "\$*" in
  *ExecReload*) echo "{ path=/usr/bin/caddy ; argv[]=/usr/bin/caddy reload --config $a/etc/Caddyfile --force ; }" ;;
  "reload caddy") XDG_DATA_HOME="$a/data" XDG_CONFIG_HOME="$a/config" "$caddy_pinned" reload --config "$a/etc/Caddyfile" --adapter caddyfile >>"$a/reload.log" 2>&1 ;;
  *) printf 'MainPID=1\nExecMainStartTimestamp=Thu 2026-11-26 10:00:00 UTC\n' ;;
esac
SHIM
  cat >"$a/bin/curl" <<SHIM
#!/bin/sh
case "\$*" in
  *https://mpdash*)
    echo "\$*" >>"$a/mpdash-curl.log"
    n=\$(wc -l <"$a/mpdash-curl.log")
    code=\$(sed -n "\${n}p" "$a/mpdash-codes"); [ -n "\$code" ] || code=\$(tail -1 "$a/mpdash-codes")
    printf '%s' "\$code"; [ "\$code" != 000 ] ;;
  *) exec "$(command -v curl)" "\$@" ;;
esac
SHIM
  chmod +x "$a/bin/systemctl" "$a/bin/curl"
  printf 'MPDASH_CADDY_ADMIN_SOCK=%s\nMPDASH_NB_HTTP_URL=http://127.0.0.1:%s/\nMPDASH_NB_HTTP_CODE=200\nMPDASH_NB_WS_URL=\nMPDASH_CADDY_WINDOW_OK=yes\n' \
    "$a/a.sock" "$ap" >"$a/m1/config.env" && chmod 600 "$a/m1/config.env"
  phase3a() {  # phase3a CODES ARGS... – mpdash's hosts answer CODES (space-separated) in turn
    tr ' ' '\n' <<<"$1" >"$a/mpdash-codes"; shift
    : >"$a/mpdash-curl.log"
    PATH="$a/bin:$tmp/bin:$PATH" MPDASH_ROOT_UID="$uid" MPDASH_M1_DIR="$a/m1" MPDASH_CADDY_DIR="$a/etc" MPDASH_CADDY_USER="$(id -un)" \
      "$root_dir/phase3-caddy.sh" "$@" >"$tmp/out" 2>&1
  }
  reloads() { grep -c '^systemctl reload caddy$' "$a/calls" 2>/dev/null || true; }
  active_has_mpdash() { curl -s --unix-socket "$a/a.sock" -H 'Host: ' http://localhost/config/ | grep -q 'mpdash\.example\.com'; }
  # A1: no certificate yet for two polls, then 503 on both hosts: apply OK, one reload.
  if MPDASH_CADDY_CERT_WAIT=20 phase3a "000 000 503 503" apply; then
    [ -e "$a/etc/sites/mpdash.caddy" ] && grep -q '^import sites/mpdash.caddy$' "$a/etc/Caddyfile" && active_has_mpdash \
      && [ "$(reloads)" = 1 ] && grep -q 'apply OK' "$tmp/out" \
      && grep -q -- '--resolve mpdash.example.com:443:127.0.0.1 https://mpdash.example.com/' "$a/mpdash-curl.log" \
      && grep -q -- '--resolve mpdash-mcp.example.com:443:127.0.0.1 https://mpdash-mcp.example.com/' "$a/mpdash-curl.log" \
      && ok "A1 apply: one reload, neighbour as before, mpdash's hosts polled through 127.0.0.1:443 until the certificate is there (503)" \
      || bad "A1: $(cat "$tmp/out") reloads=$(reloads) curl: $(cat "$a/mpdash-curl.log")"
  else
    bad "A1 apply failed: $(cat "$tmp/out")"
  fi
  if phase3a "503" undo && [ ! -e "$a/etc/sites/mpdash.caddy" ] && cmp -s "$a/etc/Caddyfile" "$a/Caddyfile.orig" && ! active_has_mpdash && [ "$(reloads)" = 2 ]; then
    ok "A1u undo: vhost and import line removed, Caddy back on the saved config"
  else
    bad "A1u undo: $(cat "$tmp/out") reloads=$(reloads)"
  fi
  # A2: the certificate is not issued within MPDASH_CADDY_CERT_WAIT: no undo, no second reload.
  if MPDASH_CADDY_CERT_WAIT=2 phase3a "000" apply; then bad "A2 apply reported OK without TLS on mpdash's hosts"; else
    rc=$?
    [ "$rc" = 3 ] && [ -e "$a/etc/sites/mpdash.caddy" ] && active_has_mpdash && [ "$(reloads)" = 3 ] && grep -q 'not undone' "$tmp/out" \
      && ok "A2 certificate not issued yet: neighbour checked right away and fine -> kept, no undo, no second reload (exit 3)" \
      || bad "A2: rc=$rc $(cat "$tmp/out") reloads=$(reloads)"
  fi
  if phase3a "503 503" mpdash-check && grep -q 'mpdash-check OK' "$tmp/out" && [ "$(reloads)" = 3 ]; then
    ok "A2r mpdash-check later: both hosts 503, read-only (no reload)"
  else
    bad "A2r mpdash-check: $(cat "$tmp/out")"
  fi
  phase3a "503" undo || bad "A2u undo: $(cat "$tmp/out")"
  # A3: mpdash's host answers, but not 503 (another site took it): undo.
  if MPDASH_CADDY_CERT_WAIT=20 phase3a "200" apply; then bad "A3 apply OK although mpdash's host answers 200"; else
    [ ! -e "$a/etc/sites/mpdash.caddy" ] && cmp -s "$a/etc/Caddyfile" "$a/Caddyfile.orig" && ! active_has_mpdash && grep -q 'undone' "$tmp/out" \
      && ok "A3 mpdash's host answers 200, not 503: undone, Caddy back on the saved config" || bad "A3: $(cat "$tmp/out")"
  fi
  kill "$acaddy" 2>/dev/null || true; wait "$acaddy" 2>/dev/null || true
else
  echo "SKIP: caddy or curl not installed – phase3-caddy.sh"
fi

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "test-root-scripts: PASS"
else
  echo "test-root-scripts: FAIL ($failures)"
  exit 1
fi
