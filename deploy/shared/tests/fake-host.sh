# shellcheck shell=bash
# shellcheck disable=SC2015,SC2030,SC2031,SC2034,SC2154
# A fake host for tests with several instances: /srv, /etc and the kernel tables live in a temp
# dir, docker, caddy, curl, systemctl and iptables are the stand-ins of fake/. Sourced.
# Each instance runs its own copy of deploy/ from <root>/src, as on a real host.

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-hosts.XXXXXX")"
tmp="$(cd "$tmp" && pwd -P)"
trap 'rm -rf "$tmp"' EXIT
bin="$tmp/bin" fx="$tmp/fx" srv="$tmp/srv" etc="$tmp/etc"
mkdir -p "$bin"
# No setting of the caller's shell reaches the scripts under test.
while IFS= read -r v; do unset "$v"; done < <(compgen -e | grep '^MPDASH_' || true)
export FX="$fx" FAKE_SRV="$srv" RENDER_COMPOSE="$here/render-compose.py" PYTHONDONTWRITEBYTECODE=1
export MPDASH_SRV_DIR="$srv" MPDASH_CADDYFILE="$etc/caddy/Caddyfile" MPDASH_SYSTEMD_DIR="$etc/systemd/system"
export MPDASH_CRON_DIR="$etc/cron.d" MPDASH_LOCK_DIR="$tmp/lock" MPDASH_SYS_NET="$fx/net"
export MPDASH_PROC_MEMINFO="$fx/meminfo" MPDASH_FW_IPV6_PROC="$fx/if_inet6" MPDASH_RECHECK_SLEEP=0
export MPDASH_PROC_MOUNTINFO="$fx/mountinfo"

for f in docker caddy curl systemctl iptables; do cp "$here/fake/$f" "$bin/$f"; done
cp "$here/fake/iptables" "$bin/ip6tables"
shim() { cat >"$bin/$1"; chmod +x "$bin/$1"; }
shim id <<'EOF'
#!/bin/sh
echo 0
EOF
shim nproc <<'EOF'
#!/bin/sh
echo 8
EOF
shim getent <<'EOF'
#!/bin/sh
case "$1" in passwd) echo "caddy:x:990:990::/var/lib/caddy:/usr/sbin/nologin" ;; group) echo "caddy:x:990:" ;; esac
EOF
shim runuser <<'EOF'
#!/bin/sh
shift 3
exec "$@"
EOF
shim sync <<'EOF'
#!/bin/sh
echo "sync $*" >>"$FX/durable"
EOF
shim df <<'EOF'
#!/bin/sh
echo "Filesystem 1024-blocks Used Available Capacity Mounted"
echo "/dev/vda1 209715200 26214400 $(cat "$FX/df_kb") 25% /"
EOF
shim sha256sum <<'EOF'
#!/usr/bin/env python3
import hashlib, sys
print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest() + "  " + sys.argv[1])
EOF
# Owners: the test user cannot chown, so a chown is remembered and read back by stat.
shim chown <<'EOF'
#!/bin/sh
mkdir -p "$FX/owner"
printf '%s\n' "$1" | sed -e 's/:.*//' -e 's/^root$/0/' >"$FX/owner/$(printf %s "$2" | tr '/' '_')"
EOF
shim stat <<'EOF'
#!/usr/bin/env python3
import os, sys
path = sys.argv[3]
if sys.argv[2] == "%d":
    # $FX/other-disk: a directory that is on a second disk with everything below it.
    far = os.environ["FX"] + "/other-disk"
    far = open(far).read().strip() if os.path.exists(far) else None
    os.stat(path)
    print(2 if far and (path + "/").startswith(far + "/") else 1)
    sys.exit()
note = os.environ["FX"] + "/owner/" + path.replace("/", "_")
print(open(note).read().strip() if os.path.exists(note) else "0", format(os.stat(path).st_mode & 0o777, "o"))
EOF
# A real lock on the inherited descriptor: -n or -w SECONDS.
shim flock <<'EOF'
#!/usr/bin/env python3
import fcntl, sys, time
fd, wait = int(sys.argv[-1]), float(sys.argv[2]) if sys.argv[1] == "-w" else 0
end = time.time() + wait
while True:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except OSError:
        if time.time() >= end:
            sys.exit(1)
        time.sleep(0.05)
EOF
# gen-stack-secrets.cjs and openssl: fixed values, so generated files can be compared.
shim node <<'EOF'
#!/bin/sh
if [ "$1" = -v ]; then echo v22.18.0; exit 0; fi
cat >/dev/null
for k in POSTGRES_PASSWORD AUTH_ADMIN_DB_PASSWORD AUTHENTICATOR_DB_PASSWORD JWT_SECRET ANON_KEY SERVICE_ROLE_KEY JWT_KEYS JWT_JWKS ANON_KEY_ASYMMETRIC SERVICE_ROLE_KEY_ASYMMETRIC DASHBOARD_PASSWORD; do echo "$k=gen$k" | tr -d _ | sed "s/^[A-Z]*=/$k=/"; done >"$2"
EOF
shim openssl <<'EOF'
#!/bin/sh
n="$(cat "$FX/rand" 2>/dev/null || echo 0)"; n=$((n + 1)); echo "$n" >"$FX/rand"
printf '%064d\n' "$n"
EOF
# The waits of the scripts and of the units pass at once.
shim sleep <<'EOF'
#!/bin/sh
exit 0
EOF
shim ss <<'EOF'
#!/usr/bin/env python3
import json, os
fx = os.environ["FX"]
for line in open(f"{fx}/ss-extra"):
    print(line.rstrip("\n"))
if os.path.exists(f"{fx}/docker.json"):
    for c in json.load(open(f"{fx}/docker.json"))["containers"]:
        for host, _ in c["ports"] if c["running"] else []:
            print(f'LISTEN 0 4096 127.0.0.1:{host} 0.0.0.0:* users:(("docker-proxy",pid=7,fd=4))')
EOF
export PATH="$bin:$PATH"

failures=0
ok() { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }

# root_of NAME – root directory of an instance; mpdash = the instance without a name.
root_of() { if [ "$1" = mpdash ]; then echo "$srv/mpdash"; else echo "$srv/mpdash-$1"; fi; }

new_host() {
  rm -rf "${fx:?}" "${srv:?}" "${etc:?}" "$tmp/lock"
  mkdir -p "$fx/net" "$fx/pgcustom/conf.d" "$srv" "$etc/caddy" "$etc/cron.d" "$etc/systemd/system" "$tmp/lock"
  : >"$fx/calls"; : >"$fx/if_inet6"; : >"$fx/mountinfo"; : >"$fx/pgcustom/supautils.conf"; : >"$fx/pgcustom/read-replica.conf"
  echo 104857600 >"$fx/df_kb"
  printf 'MemTotal: 33554432 kB\nMemAvailable: 25165824 kB\n' >"$fx/meminfo"
  printf 'LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))\nLISTEN 0 4096 0.0.0.0:443 0.0.0.0:* users:(("caddy",pid=2,fd=3))\n' >"$fx/ss-extra"
  printf 'neighbour.example {\n\treverse_proxy 127.0.0.1:9000\n}\n' >"$MPDASH_CADDYFILE"
  caddy reload
}
# put_code NAME [TAG] – what the operator copies: the code, the keys and the image archive.
put_code() {
  local r f uid tag="${2:-t1}"
  r="$(root_of "$1")"
  mkdir -p "$r/src" "$r/secrets" "$r/images"
  chmod 700 "$r" "$r/secrets"
  cp -R "$repo/deploy" "$r/src/deploy"
  for f in wildberries-api.key ozon-seller-api.env ozon-performance-api.env telegram-bot.token; do
    echo "$f of $1" >"$r/secrets/$f"
    chmod 600 "$r/secrets/$f"
    uid=10001; [ "$f" != telegram-bot.token ] || uid=10005
    chown "$uid:$uid" "$r/secrets/$f"
  done
  put_image "$1" "$tag"
}
# put_image NAME TAG – an archive mpdash-app-TAG.tar of the instance.
put_image() {
  local r; r="$(root_of "$1")"
  mkdir -p "$fx/img"
  printf '[{"Config":"c.json","RepoTags":["mpdash-app:%s"],"Layers":[]}]' "$2" >"$fx/img/manifest.json"
  tar -C "$fx/img" -cf "$r/images/mpdash-app-$2.tar" manifest.json
  sha256sum "$r/images/mpdash-app-$2.tar" | awk '{print $1}' >"$r/images/mpdash-app-$2.tar.sha256"
}
# run NAME SCRIPT [ARGS...] – a script out of the instance's own code; output in $fx/out, exit code returned.
run() {
  local r rc=0; r="$(root_of "$1")"
  "$r/src/deploy/shared/$2" "${@:3}" >"$fx/out" 2>&1 || rc=$?
  return "$rc"
}
# first_up NAME – the first start, with domains and image of that instance.
first_up() { run "$1" up.sh --images "$(root_of "$1")/images/mpdash-app-t1.tar" --web-domain "$1.seller.test" --mcp-domain "mcp.$1.seller.test"; }
# must COMMAND... – a setup step; its output is shown if it fails.
must() { "$@" || { bad "setup: $*"; grep -E '^FAIL|STOP' "$fx/out" || tail -n 15 "$fx/out"; }; }
# snap NAME – everything that belongs to the instance, one line per item; two equal snapshots mean
# that nothing of it was stopped, changed, removed or reloaded differently.
snap() {
  python3 -I - "$1" "$srv" "$etc" "$fx" <<'EOF'
import hashlib, json, os, sys
name, srv, etc, fx = sys.argv[1:]
root, suffix = (f"{srv}/mpdash", "") if name == "mpdash" else (f"{srv}/mpdash-{name}", f"-{name}")
project = os.path.basename(root)
own = {f"{etc}/cron.d/mpdash-watchdog{suffix}", f"{etc}/systemd/system/mpdash-fw{suffix}.service", f"{etc}/systemd/system/mpdash-fw{suffix}-failed.service",
       f"{etc}/systemd/system/docker.service.d/mpdash-fw{suffix}.conf", f"{etc}/caddy/sites/mpdash{suffix}.caddy",
       f"{etc}/caddy/sites/mpdash{suffix}-edge.secret", f"{etc}/caddy/Caddyfile"}
for top in (root, etc):
    for d, _, files in sorted(os.walk(top)):
        for f in sorted(files):
            p = os.path.join(d, f)
            if top == root or p in own:
                print("file", p, oct(os.stat(p).st_mode), hashlib.sha256(open(p, "rb").read()).hexdigest())
chain = "MPDASH-FW" + suffix.upper()
for d, _, files in sorted(os.walk(f"{fx}/ipt")):
    for f in sorted(files):
        for line in open(os.path.join(d, f)):
            if f == chain or line.rstrip().endswith(f"-j {chain}"):
                print("rule", d[len(fx):], f, line.strip())
docker = json.load(open(f"{fx}/docker.json")) if os.path.exists(f"{fx}/docker.json") else {"containers": [], "networks": [], "images": {}}
for kind in ("containers", "networks"):
    for o in docker[kind]:
        if o["project"] == project:
            print(kind, json.dumps(o, sort_keys=True))
used = {c["image_id"] for c in docker["containers"] if c["project"] == project}
for tag, iid in sorted(docker["images"].items()):
    if iid in used:
        print("image", tag, iid)
sites = json.load(open(f"{fx}/live.json"))["sites"]
for key, text in sorted(sites.items()):
    if key == "neighbour.example" or key.endswith(f"{name}.seller.test") or key in (f"({project.replace('-', '_')}_logs)", f"({project.replace('-', '_')}_fwd)"):
        print("site", key, hashlib.sha256(text.encode()).hexdigest())
if os.path.exists(f"{fx}/enabled"):
    print("enabled", [l.strip() for l in open(f"{fx}/enabled") if l.strip() == f"mpdash-fw{suffix}.service"])
EOF
}
# unchanged LABEL NAME BEFORE – the instance is as in the snapshot file BEFORE.
unchanged() {
  snap "$2" >"$tmp/snap.now"
  if cmp -s "$3" "$tmp/snap.now"; then ok "$1"; else bad "$1"; diff "$3" "$tmp/snap.now" | head -n 20 || true; fi
}
# said PATTERN – the last script printed it.
said() { grep -qE -- "$1" "$fx/out"; }
# check LABEL COMMAND... – the command succeeds; else the end of the last script's output is shown.
check() { local label="$1"; shift; if "$@"; then ok "$label"; else bad "$label"; tail -n 12 "$fx/out"; fi; }
shop2() { export MPDASH_INSTANCE=shop2 MPDASH_PORT_BASE=18310; }
nobody() { unset MPDASH_INSTANCE MPDASH_PORT_BASE MPDASH_DEMO; }
# with VAR=VALUE... -- COMMAND – COMMAND with these variables only for this call.
with() { local rc=0 a=(); while [ "$1" != -- ]; do a+=("$1"); shift; done; shift; (export "${a[@]}"; "$@") || rc=$?; return "$rc"; }
running() { docker ps --filter "label=com.docker.compose.project=$1" --format '{{.Names}}' | sort | tr '\n' ' '; }
refused() { local label="$1" pat="$2"; shift 2; if ! "$@" && said "$pat"; then ok "$label"; else bad "$label"; tail -n 6 "$fx/out"; fi; }
# first_a – the first install, with a database (its stack.env says /srv/mpdash/data, not the fake /srv).
first_a() { must first_up mpdash; echo 17 >"$srv/mpdash/data/db/PG_VERSION"; }
all_calls="$tmp/all-calls"
: >"$all_calls"
# fresh_calls – forget the calls so far (kept in all-calls for the last test).
fresh_calls() { cat "$fx/calls" >>"$all_calls"; : >"$fx/calls"; }
start_host() { [ ! -f "$fx/calls" ] || fresh_calls; new_host; }
finish() {
  echo
  if [ "$failures" -eq 0 ]; then echo "$1: PASS"; else echo "$1: FAIL ($failures)"; exit 1; fi
}
