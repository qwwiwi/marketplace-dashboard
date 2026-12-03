#!/usr/bin/env bash
# Safety of an install next to foreign projects, on the fake host of fake-host.sh:
#   B1  the firewall rules match the instance's own bridges and nothing else
#   B2  an install killed at any step goes on when the same command is run again
#   B3  an import line of another stack in the Caddyfile: never touched, its loss is reported
#   B4  scripts outside every install never choose an install by themselves
#   B5  one bot token, however written, serves one instance
#   B6  the rules at boot do not need the code directory; without rules no container runs
#   B7  an ordinary `docker compose up` in the demo starts no worker
#   C1  a retry of a killed caddy-add.sh leaves the sites of the other installs served
#   L1  a busy xtables lock never passes for "rule absent"; L2  an old import record is no proof
#   F1  host files never go through a name that somebody else can prepare
#   D1  after a killed run only containers of this install's compose file become ours
#   T1-T8  findings of a run on a real server: the caller's stdin, a first start cut off before the
#          migrations, the stop without isolation, a power cut after the secrets, the watchdog's flag, the
#          unit after a rollback, the load command of the demo data
#   N2-N7  capacity next to foreign projects, MPDASH_ROOT, MPDASH_DEMO, printed commands, demo data
# What fakes cannot prove: real-host.md.
#
# Usage: deploy/shared/tests/test-install-safety.sh [B1 B2 ...]   (no argument: everything)
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015,SC2016,SC2030,SC2031
set -euo pipefail
# shellcheck source=deploy/shared/tests/fake-host.sh
source "$(dirname "${BASH_SOURCE[0]}")/fake-host.sh"

only=" $* "
part() { [ "$only" = "  " ] || [[ "$only" == *" $1 "* ]]; }
refuse() { refused "$@"; }

# Every command that changes the host passes through a wrapper: $fx/kill-at is "after REGEX" or
# "before REGEX" on "command arguments"; at the first match the whole script dies (kill -9 of its
# process group, like a power cut), no trap runs.
mkdir -p "$tmp/real"
for c in docker systemctl iptables ip6tables; do mv "$bin/$c" "$tmp/real/$c"; done
ln -s "$(command -v mv)" "$tmp/real/mv"
for c in docker systemctl iptables ip6tables mv; do
  cat >"$bin/$c" <<'EOF'
#!/bin/sh
me="$(basename "$0")"
hit=""
if [ -n "${KILLABLE:-}" ] && [ -f "$FX/kill-at" ]; then
  read -r when re <"$FX/kill-at"
  if printf '%s\n' "$me $*" | grep -qE -- "$re"; then hit="$when"; rm "$FX/kill-at"; fi
fi
[ "$hit" != before ] || kill -9 0
# T1: a command whose stdin is the caller's block of commands could swallow it. T5: the order of renames and fsyncs.
if [ -f "$FX/block" ] && [ /dev/stdin -ef "$FX/block" ]; then echo "$me $*" >>"$FX/leaks"; fi
[ "$me" != mv ] || echo "mv $*" >>"$FX/durable"
"$FX/../real/$me" "$@" || exit $?
[ "$hit" != after ] || kill -9 0
EOF
  chmod +x "$bin/$c"
done
hash -r
own_group() {
  python3 -I -c 'import os, sys
os.setsid()
os.execvp(sys.argv[1], sys.argv[1:])' "$@"
}
# killed WHEN REGEX COMMAND... – COMMAND in its own process group dies at that step.
killed() {
  local rc=0
  echo "$1 $2" >"$fx/kill-at"
  (KILLABLE=1 own_group "${@:3}" >"$fx/out" 2>&1) 2>/dev/null || rc=$?
  if [ -e "$fx/kill-at" ]; then rm "$fx/kill-at"; return 1; fi
  [ "$rc" -eq 137 ]
}
up_args=()
# up_cmd NAME – the command line of a first start, as an array (the killed run and the repeat are the same).
up_cmd() { up_args=("$(root_of "$1")/src/deploy/shared/up.sh" --images "$(root_of "$1")/images/mpdash-app-t1.tar" --web-domain "$1.seller.test" --mcp-domain "mcp.$1.seller.test"); }
again() { "$@" >"$fx/out" 2>&1; }
container() {  # container ID NAME PROJECT MEM_MIB – a running container of a foreign project
  python3 -I - "$fx/docker.json" "$@" <<'EOF'
import json, os, sys
path, cid, name, project, mem = sys.argv[1:]
st = json.load(open(path)) if os.path.exists(path) else {"n": 0, "containers": [], "networks": [], "images": {}}
st["containers"].append({"id": cid, "name": name, "project": project, "service": "app", "ports": [], "mem": int(mem), "image": "x", "image_id": "x", "running": True})
json.dump(st, open(path, "w"))
EOF
}
# caught IFACE – the jump rules (any family, table) that would catch traffic of that interface.
caught() {
  local fam t i
  for fam in iptables ip6tables; do for t in filter mangle; do
    "$fam" -t "$t" -S | { grep -- '-j MPDASH-FW' || true; } | sed -nE 's/.* -i ([^ ]+) .*/\1/p' | while read -r i; do
      case "$i" in *+) [[ "$1" != "${i%+}"* ]] || echo "$fam $t $i" ;; *) [ "$1" != "$i" ] || echo "$fam $t $i" ;; esac
    done
  done; done
}

# An install of the version with the wildcard br-mpd+: its rules and record are put as they were.
wildcard() {
  local fam t rec="$srv/mpdash/state/fw-installed"
  rm -rf "$fx/ipt"; : >"$rec"
  for fam in iptables ip6tables; do for t in filter mangle; do
    "$fam" -t "$t" -N MPDASH-FW; "$fam" -t "$t" -A MPDASH-FW -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN; "$fam" -t "$t" -A MPDASH-FW -j DROP
    if [ "$t" = filter ]; then "$fam" -t filter -I INPUT 1 -i br-mpd+ -j MPDASH-FW
    else "$fam" -t mangle -I PREROUTING 1 -i br-mpd+ -m addrtype --dst-type LOCAL -j MPDASH-FW; "$fam" -t mangle -I FORWARD 1 -i br-mpd+ -o tailscale0 -j MPDASH-FW; fi
    { echo "chain -N MPDASH-FW"; "$fam" -t "$t" -S | grep '^-A MPDASH-FW' | sed 's/^/rule /'; "$fam" -t "$t" -S | grep -- '-j MPDASH-FW' | sed 's/^/jump /'; } | sed "s/^/$fam $t /" >>"$rec"
  done; done
}

if part B1; then
start_host; put_code mpdash; first_a; put_code shop2; shop2; must first_up shop2; nobody
foreign=""
for br in br-shop2-old br-shop2-intx br-shop2-e br-mpd-old br-mpdx br-mpd-int2; do [ -z "$(caught "$br")" ] || foreign="$foreign $br"; done
[ -z "$foreign" ] && ok "B1 no rule of ours catches a neighbour's bridge with a similar name" || bad "B1 caught:$foreign"
n=""; for br in br-shop2-int br-shop2-edg br-shop2-egr br-mpd-int br-mpd-edge br-mpd-egress; do n="$n$(caught "$br" | wc -l | tr -d ' ') "; done
[ "$n" = "6 6 6 6 6 6 " ] && ok "B1b every own bridge is in INPUT, PREROUTING and FORWARD, IPv4 and IPv6" || bad "B1b $n"
put_code mpdash; wildcard
was="$(running mpdash)"; run mpdash watchdog.sh || true
[ "$(running mpdash)" = "$was" ] && [ ! -e "$srv/mpdash/state/watchdog.stopped" ] && ok "B1c new code over the old complete rules: the watchdog stops nothing before up.sh" || bad "B1c $(running mpdash)"
check "B1d up.sh replaces the wildcard rules" run mpdash up.sh
[ -z "$(caught br-mpd-old)" ] && [ "$(caught br-mpd-int | wc -l | tr -d ' ')" = 6 ] && ok "B1e only exact rules are left" || { bad "B1e"; iptables -t filter -S; }
for step in 'after ^iptables .*-I INPUT' 'after ^iptables .*-D INPUT' 'after ^ip6tables .*-D FORWARD'; do
  wildcard
  killed "${step%% *}" "${step#* }" "$srv/mpdash/src/deploy/shared/up.sh" || bad "B1f setup: not killed ($step)"
  if run mpdash up.sh && [ -z "$(caught br-mpd-old)" ] && [ "$(caught br-mpd-egress | wc -l | tr -d ' ')" = 6 ]; then ok "B1f killed while replacing them ($step): the repeat finishes"; else bad "B1f $step"; tail -n 4 "$fx/out"; fi
done
fi

if part B2; then
# at LABEL WHEN REGEX – first start of shop2 killed there; the same command then completes (its smoke passes).
at() {
  start_host; put_code shop2; shop2; up_cmd shop2
  killed "$2" "$3" "${up_args[@]}" || { bad "B2 $1: setup, the script was not killed there"; tail -n 3 "$fx/out"; return 0; }
  if again "${up_args[@]}" && [ "$(running mpdash-shop2 | wc -w | tr -d ' ')" = 8 ]; then ok "B2 killed $2 $1: the same command completes the install"
  else bad "B2 killed $2 $1"; tail -n 4 "$fx/out"; fi
}
sd="$etc/systemd/system"
at "the record of the rules" after 'mv .*state/fw-installed$'
at "the first firewall rule" after 'iptables .*-I INPUT'
at "the rules script" after "mv .*$sd/mpdash-fw-shop2.sh\$"
at "the unit for a failure" after "mv .*$sd/mpdash-fw-shop2-failed.service\$"
at "the firewall unit" after "mv .*$sd/mpdash-fw-shop2.service\$"
at "enabling the unit" before 'systemctl enable'
at "enabling the unit" after 'systemctl enable'
at "state/instance" after 'mv .*state/instance$'
at "stack.env" after 'mv .*secrets/stack.env$'
at "the first container" after 'docker compose .* up -d --wait db$'
at "all containers" after 'docker compose .* up -d --wait .*web'
at "the cron file" after "mv .*$etc/cron.d/mpdash-watchdog-shop2\$"
at "the bot" after 'docker compose .* up .*bot$'
snap shop2 | grep -E '^(rule|enabled|file .*/etc/)' >"$tmp/killed"
start_host; put_code shop2; shop2; must first_up shop2
snap shop2 | grep -E '^(rule|enabled|file .*/etc/)' | cmp -s - "$tmp/killed" && ok "B2b a continued install has the same host files and rules as an uninterrupted one" || bad "B2b"
# An update that changes a published file: the record must know both versions until the file is there.
for f in "$sd/mpdash-fw-shop2.service fw-unit-installed" "$sd/mpdash-fw-shop2-failed.service fw-failed-installed" "$etc/cron.d/mpdash-watchdog-shop2 cron-installed"; do
  p="${f% *}" rec="$srv/mpdash-shop2/state/${f#* }"
  echo '# an older version' >>"$p"; sha256sum "$p" | awk '{print $1}' >"$rec"
  killed before "mv .*$p\$" "$srv/mpdash-shop2/src/deploy/shared/up.sh" || bad "B2c setup: $p"
  check "B2c an update killed before it replaces $(basename "$p"): the repeat completes" run shop2 up.sh
  grep -q 'older version' "$p" && bad "B2d $p is still the old one" || ok "B2d $(basename "$p") is the new one"
done
check "B2e rollback takes every host file back" run shop2 rollback.sh
[ -z "$(find "$etc" -type f ! -name Caddyfile)" ] && ok "B2f nothing of it is left in /etc" || { bad "B2f"; find "$etc" -type f; }
# Half of the seeded Postgres configuration must not pass for the whole.
start_host; put_code shop2; shop2; up_cmd shop2
cat >"$tmp/real/tar-cut" <<'EOF'
#!/bin/sh
tar -C "$FX/pgcustom" -cf - ./supautils.conf
EOF
chmod +x "$tmp/real/tar-cut"; mv "$bin/docker" "$tmp/docker.keep"
cat >"$bin/docker" <<'EOF'
#!/bin/sh
if [ "$1 $2" = "run --rm" ] && [ ! -e "$FX/cut" ]; then touch "$FX/cut"; "$FX/../real/tar-cut"; python3 -I -c 'import time; time.sleep(1)'; kill -9 0; fi
exec "$FX/../real/docker" "$@"
EOF
chmod +x "$bin/docker"
(own_group "${up_args[@]}" >"$fx/out" 2>&1) 2>/dev/null || true
/bin/mv -f "$tmp/docker.keep" "$bin/docker"
check "B2g killed while the Postgres configuration is copied out of the image: the repeat completes" again "${up_args[@]}"
[ -f "$srv/mpdash-shop2/data/db-config/read-replica.conf" ] && ok "B2h and the configuration is complete" || bad "B2h"
nobody
# The install without a name: its unit, drop-in and cron file.
for p in "$sd/mpdash-fw.service" "$sd/docker.service.d/mpdash-fw.conf" "$etc/cron.d/mpdash-watchdog"; do
  start_host; put_code mpdash; up_cmd mpdash
  killed after "mv .*$p\$" "${up_args[@]}" || bad "B2i setup: $p"
  check "B2i default install killed after $(basename "$p"): the same command completes it" again "${up_args[@]}"
done
# Caddy: killed between the files and the reload, the running configuration is not the one on disk.
caddy_at() {  # caddy_at LABEL WHEN REGEX [ARG]
  local c=("$srv/mpdash-shop2/src/deploy/shared/caddy-add.sh" ${4:+"$4"})
  start_host; put_code shop2; shop2; must first_up shop2; nobody
  [ -n "${4:-}" ] || { mkdir -p "$etc/caddy/sites"; printf '\nimport %s/sites/*.caddy\n' "$etc/caddy" >>"$MPDASH_CADDYFILE"; caddy reload; }
  killed "$2" "$3" "${c[@]}" || { bad "B2j $1: setup"; tail -n 3 "$fx/out"; return 0; }
  if again "${c[@]}" && run shop2 smoke.sh --caddy; then ok "B2j caddy-add.sh $* killed: the same command completes it"; else bad "B2j $*"; tail -n 5 "$fx/out"; return 0; fi
  if run shop2 rollback.sh && [ -z "$(find "$etc/caddy" -type f ! -name Caddyfile)" ] && ! { [ -n "${4:-}" ] && grep -q '^import' "$MPDASH_CADDYFILE"; }; then ok "B2k and the rollback still knows what is ours"; else bad "B2k $*"; tail -n 5 "$fx/out"; fi
}
caddy_at "the site file" after "mv .*sites/mpdash-shop2.caddy\$"
caddy_at "the secret file" after "mv .*sites/mpdash-shop2-edge.secret\$"
caddy_at "the reload" before 'systemctl reload caddy'
caddy_at "the reload" after 'systemctl reload caddy'
caddy_at "the site file" after "mv .*sites/mpdash-shop2.caddy\$" --add-import
caddy_at "the import line" after "mv .*/Caddyfile\$" --add-import
caddy_at "the reload" after 'systemctl reload caddy' --add-import
# An update of the site file (another domain) killed before the reload: back to the installed one, then forward.
start_host; put_code shop2; shop2; must first_up shop2; nobody; must run shop2 caddy-add.sh --add-import
must run shop2 up.sh --web-domain new.seller.test
killed after "mv .*sites/mpdash-shop2.caddy\$" "$srv/mpdash-shop2/src/deploy/shared/caddy-add.sh" || bad "B2l setup"
refuse "B2l rollback.sh after a killed caddy-add.sh: refused, the command is named" 'caddy-add.sh' run shop2 rollback.sh
[ -n "$(running mpdash-shop2)" ] && ok "B2m and nothing was stopped" || bad "B2m"
check "B2n the same caddy-add.sh completes the change of domain" run shop2 caddy-add.sh
check "B2o" run shop2 smoke.sh --caddy
fi

if part B3; then
# Another stack added the import line and has a site of its own under it.
other_stack() {
  start_host; mkdir -p "$etc/caddy/sites"
  printf 'other.example {\n\treverse_proxy 127.0.0.1:9100\n}\n' >"$etc/caddy/sites/other.caddy"
  cp "$MPDASH_CADDYFILE" "$fx/Caddyfile.other-bak"
  printf '\nimport %s/sites/*.caddy\n' "$etc/caddy" >>"$MPDASH_CADDYFILE"; caddy reload
}
other_stack; put_code shop2; shop2
check "B3 preflight next to a foreign import line: PASS" run shop2 preflight.sh --images "$srv/mpdash-shop2/images/mpdash-app-t1.tar"
[ "$(grep -c '^WARN ' "$fx/out")" = 1 ] && said '^WARN .*import .*another stack.*caddy-add.sh --add-import' && ok "B3b one warning: what can take our sites away, how to see it, what to do" || { bad "B3b"; grep -i 'warn\|import' "$fx/out" || true; }
must first_up shop2
[ "$(grep -c '^WARN ' "$fx/out")" = 1 ] && ok "B3c up.sh shows the same one warning" || bad "B3c"
nobody; cp "$MPDASH_CADDYFILE" "$tmp/Caddyfile"
must run shop2 caddy-add.sh
check "B3d the line is recorded as foreign" grep -qxF "import $etc/caddy/sites/*.caddy" "$srv/mpdash-shop2/state/caddy-import-foreign"
check "B3e smoke: PASS while the line is there" run shop2 smoke.sh
run shop2 watchdog.sh || true
[ ! -s "$srv/mpdash-shop2/state/watchdog.log" ] && ok "B3f the watchdog has nothing to say" || bad "B3f"
# The other stack's rollback: its Caddyfile from before the line, a reload.
cp "$fx/Caddyfile.other-bak" "$MPDASH_CADDYFILE"; caddy reload
refuse "B3g the line is gone: smoke FAIL names the line and the command" 'FAIL .*import.*caddy-add.sh' run shop2 smoke.sh
run shop2 watchdog.sh || true; run shop2 watchdog.sh || true
[ "$(grep -c 'import' "$srv/mpdash-shop2/state/watchdog.log" 2>/dev/null)" = 1 ] && [ -n "$(running mpdash-shop2)" ] && [ ! -e "$srv/mpdash-shop2/state/watchdog.stopped" ] \
  && ok "B3h the watchdog writes it once and stops nothing" || { bad "B3h"; cat "$srv/mpdash-shop2/state/watchdog.log" || true; }
check "B3i caddy-add.sh --add-import puts our sites back" run shop2 caddy-add.sh --add-import
check "B3j smoke: PASS" run shop2 smoke.sh --caddy
check "B3k now the line is ours" [ ! -e "$srv/mpdash-shop2/state/caddy-import-foreign" ]
other_stack; put_code shop2; shop2; must first_up shop2; nobody; must run shop2 caddy-add.sh
python3 -I - "$fx/live.json" <<'EOF'
import json, sys
cfg = json.load(open(sys.argv[1]))
cfg["sites"] = {k: v for k, v in cfg["sites"].items() if "seller.test" not in k}
json.dump(cfg, open(sys.argv[1], "w"))
EOF
refuse "B3l the line is there but the running Caddy has no route of ours: smoke FAIL" 'FAIL .*shop2.seller.test' run shop2 smoke.sh
caddy reload
check "B3m rollback of our install" run shop2 rollback.sh
cmp -s "$MPDASH_CADDYFILE" "$tmp/Caddyfile" && [ -f "$etc/caddy/sites/other.caddy" ] && [ ! -e "$srv/mpdash-shop2/state/caddy-import-foreign" ] && ok "B3n the foreign line and file stay, our record goes" || bad "B3n"
# A line that one of our own installs added is not foreign.
start_host; put_code mpdash; first_a; must run mpdash caddy-add.sh --add-import; put_code shop2; shop2
must first_up shop2; nobody
grep -q '^WARN ' "$fx/out" && bad "B3o" || ok "B3o the import line of our own first install: no warning"
fi

if part C1; then
start_host; put_code mpdash; first_a; put_code shop2; shop2; must first_up shop2; nobody
killed after 'systemctl reload caddy' "$srv/mpdash/src/deploy/shared/caddy-add.sh" --add-import || bad "C1 setup: not killed"
must run shop2 caddy-add.sh
routes() { python3 -I -c 'import json, sys; print(" ".join(k for k in json.load(open(sys.argv[1]))["sites"] if k.endswith("seller.test")))' "$fx/live.json"; }
# The retry of the first install, cut off again after its first reload: what Caddy serves at that moment.
killed after 'systemctl reload caddy' "$srv/mpdash/src/deploy/shared/caddy-add.sh" --add-import || bad "C1 setup: retry not killed"
[[ " $(routes) " == *" shop2.seller.test "* ]] && ok "C1 the retry of the first install never takes the second one's site away" || bad "C1 served: $(routes)"
check "C1b without --add-import it completes: the line is still there" run mpdash caddy-add.sh
check "C1c both are served" run mpdash smoke.sh --caddy
check "C1d" run shop2 smoke.sh --caddy
check "C1e the line is still recorded as that of the first install" grep -q import-added-by-us "$srv/mpdash/state/caddy-import"
must run shop2 rollback.sh; must run mpdash rollback.sh
if grep -q '^import' "$MPDASH_CADDYFILE" || [ -n "$(find "$etc/caddy" -type f ! -name Caddyfile)" ]; then bad "C1f"; else ok "C1f the rollbacks take both sites and then the line"; fi
fi

if part L1; then
start_host; put_code mpdash; first_a
rec="$srv/mpdash/state/fw-installed"
for at in 'iptables .*-C INPUT -i br-mpd\+' 'iptables .*-D INPUT -i br-mpd\+' 'ip6tables .*-C FORWARD -i br-mpd\+'; do
  wildcard; echo "$at" >"$fx/ipt-lock"
  refuse "L1 the lock is busy while the old rule is removed ($at): up.sh stops and says so" 'old rules.*run up.sh again' run mpdash up.sh
  grep -q 'br-mpd+' "$rec" && ok "L1b the record still has the old rules" || bad "L1b"
  if run mpdash up.sh && [ -z "$(caught br-mpd-old)" ] && ! grep -q 'br-mpd+' "$rec"; then ok "L1c the repeat removes them"; else bad "L1c"; tail -n 3 "$fx/out"; fi
done
for at in 'iptables .*mangle -S MPDASH-FW$' 'iptables .*-D INPUT'; do
  echo "$at" >"$fx/ipt-lock"; must run mpdash mpdash-fw.sh install; echo "$at" >"$fx/ipt-lock"
  refuse "L1d the lock is busy during the removal ($at): reported, the record stays" 'mpdash-fw: .*still in place' run mpdash mpdash-fw.sh remove
  [ -f "$rec" ] && ok "L1e" || bad "L1e"
  check "L1f the repeat removes the rest" run mpdash mpdash-fw.sh remove
  [ ! -e "$rec" ] && ! iptables -t mangle -S | grep -q MPDASH && ! iptables -t filter -S | grep -q MPDASH && ok "L1g nothing is left" || bad "L1g"
done
fi

if part L2; then
start_host; put_code mpdash; first_a; must run mpdash caddy-add.sh --add-import
printf '\nlater.example {\n\treverse_proxy 127.0.0.1:9200\n}\n' >>"$MPDASH_CADDYFILE"; caddy reload
check "L2 a site added below our line: preflight PASS" run mpdash preflight.sh
grep -q '^WARN .*import' "$fx/out" && bad "L2b our own line called foreign" || ok "L2b the line is still ours, no warning"
# Another stack put its own Caddyfile there, with a line of its own.
printf 'other.example {\n\treverse_proxy 127.0.0.1:9100\n}\nimport %s/sites/*.caddy\n' "$etc/caddy" >"$MPDASH_CADDYFILE"; caddy reload
check "L2c the record is from an older Caddyfile" run mpdash preflight.sh
check "L2d the line of the other stack is warned about" said '^WARN .*import .*another stack'
put_code shop2; shop2; run shop2 preflight.sh --images "$srv/mpdash-shop2/images/mpdash-app-t1.tar" || true; nobody
check "L2e and a second install is warned too" said '^WARN .*import .*another stack'
fi

if part F1; then
start_host; put_code mpdash; mkdir -p "$etc/systemd/system/docker.service.d" "$etc/caddy/sites"
echo untouched >"$fx/victim"
for f in systemd/system/.mpdash-fw.service systemd/system/docker.service.d/.mpdash-fw.conf cron.d/.mpdash-watchdog caddy/sites/.mpdash.caddy caddy/sites/.mpdash-edge.secret; do ln -s "$fx/victim" "$etc/$f.tmp"; done
must first_up mpdash; must run mpdash caddy-add.sh --add-import
[ "$(cat "$fx/victim")" = untouched ] && ok "F1 links under the old temporary names: nothing is written through them" || bad "F1 written through a link"
[ -z "$(find "$etc" -type l ! -name '*.tmp')" ] && ok "F1b the published files are files" || bad "F1b"
find "$etc" -type l -delete
# A run killed before the rename leaves its temporary file; the next one clears it away.
echo '# an older version' >>"$etc/cron.d/mpdash-watchdog"; sha256sum "$etc/cron.d/mpdash-watchdog" | awk '{print $1}' >"$srv/mpdash/state/cron-installed"
killed before "mv .*$etc/cron.d/mpdash-watchdog\$" "$srv/mpdash/src/deploy/shared/up.sh" || bad "F1c setup"
must run mpdash up.sh
[ -z "$(find "$etc" -name '.*' -type f)" ] && ok "F1c no temporary file is left after a killed run and its repeat" || { bad "F1c"; find "$etc" -name '.*'; }
fi

if part D1; then
start_host; put_code shop2; shop2; up_cmd shop2
killed after 'docker compose .* up -d --wait db$' "${up_args[@]}" || bad "D1 setup"
container foreign1 theirs-app-1 mpdash-shop2 64   # the same project name, started from another directory
refuse "D1 a foreign container with our project name after a killed run: refused" 'not recorded by up.sh.*foreign1' again "${up_args[@]}"
own="$(cat "$srv/mpdash-shop2/state/docker-owned")"
[[ "$own" != *foreign1* ]] && [ "$(grep -c '^container' <<<"$own")" = 1 ] && [ "$(grep -c '^network' <<<"$own")" = 3 ] && ok "D1b it is not adopted, our own container and networks are" || bad "D1b $own"
docker rm -f foreign1
check "D1c without it the same command completes the install" again "${up_args[@]}"
# The code moved to another directory between two runs: what was recorded stays ours.
echo t >"$srv/mpdash-shop2/state/docker-owned.pending"; sed -i.bak 's|"dir": "[^"]*"|"dir": "/old/place"|' "$fx/docker.json"
check "D1d recorded containers stay ours wherever they were started from" run shop2 up.sh
nobody
fi

if part B4; then
rm -rf "$tmp/checkout"; mkdir -p "$tmp/checkout"; cp -R "$repo/deploy" "$tmp/checkout/deploy"
loose() { "$tmp/checkout/deploy/shared/$1" "${@:2}" >"$fx/out" 2>&1; }
new_args=(up.sh --web-domain staged.seller.test --mcp-domain mcp.staged.seller.test)
start_host; put_code mpdash; first_a; snap mpdash >"$tmp/A"
refuse "B4 a checkout outside every install, one default install on the host: refused" 'MPDASH_INSTANCE=' loose "${new_args[@]}"
for s in rollback.sh smoke.sh leave-demo.sh caddy-add.sh; do refuse "B4b the same for $s" 'MPDASH_INSTANCE=' loose "$s"; done
unchanged "B4c the install is unchanged" mpdash "$tmp/A"
check "B4d with MPDASH_INSTANCE=mpdash it is updated" with MPDASH_INSTANCE=mpdash -- loose up.sh
start_host; put_code shop2; shop2; must first_up shop2; nobody; snap shop2 >"$tmp/B"
refuse "B4e the same with one named install" 'MPDASH_INSTANCE=' loose smoke.sh
unchanged "B4f it is unchanged" shop2 "$tmp/B"
start_host; put_code mpdash
check "B4g a host without any install: a checkout elsewhere installs as before" loose up.sh --images "$srv/mpdash/images/mpdash-app-t1.tar" --web-domain mpdash.seller.test --mcp-domain mcp.mpdash.seller.test
fi

if part B5; then
token() { printf '%b' "$2" >"$(root_of "$1")/secrets/telegram-bot.token"; }
start_host; put_code mpdash; token mpdash '100:SECRETTOKEN\n'; first_a; put_code shop2; shop2
for t in '100:SECRETTOKEN' '100:SECRETTOKEN\r\n' ' 100:SECRETTOKEN \n\n' '\0357\0273\0277100:SECRETTOKEN\n'; do
  token shop2 "$t"
  refuse "B5 the first instance's bot token written as $(printf %q "$t"): refused" "bot token.*instance 'mpdash'" first_up shop2
  grep -q 'SECRETTOKEN' "$fx/out" && bad "B5b the token is in the output" || ok "B5b no part of it is printed"
done
token shop2 '200:OTHERTOKEN\n'; check "B5c another bot: installed" first_up shop2; nobody
token shop2 '100:SECRETTOKEN'
refuse "B5d bot-up.sh with the token of the first instance: refused before any change" "bot token.*instance 'mpdash'" run shop2 bot-up.sh
check "B5e the bot that runs is untouched" [ "$(running mpdash-shop2 | grep -c bot)" = 1 ]
# The first instance got a new token file but still runs with the old token (its web copy).
token shop2 '200:OTHERTOKEN\n'; token mpdash '300:NEXTTOKEN\n'; token shop2 '100:SECRETTOKEN\n'
refuse "B5f a token the other instance still runs with: refused" "bot token.*instance 'mpdash'" run shop2 up.sh
# Two first starts at once with one token.
start_host; put_code shop2; put_code shop3; token shop2 '100:SAME\n'; token shop3 '100:SAME'
pids=()
for n in 2 3; do
  (export MPDASH_INSTANCE=shop$n MPDASH_PORT_BASE=183${n}0; up_cmd "shop$n"; "${up_args[@]}" >"$fx/out$n" 2>&1) & pids+=("$!")
done
won=0; for p in "${pids[@]}"; do if wait "$p"; then won=$((won + 1)); fi; done
cat "$fx/out2" "$fx/out3" >"$fx/out"
[ "$won" = 1 ] && said 'bot token' && ok "B5g two installs at once with one token: one installs, the other is refused" || { bad "B5g $won"; tail -n 3 "$fx/out2" "$fx/out3"; }
fi

if part B6; then
# reboot – the kernel tables are empty, systemd starts our units; Docker has brought the containers back.
reboot_host() { rm -rf "$fx/ipt" "$fx/active"; systemctl daemon-reload; local u; for u in mpdash-fw.service mpdash-fw-shop2.service; do [ ! -f "$sd/$u" ] || systemctl start "$u" >>"$fx/out" 2>&1 || true; done; }
sd="$etc/systemd/system"
start_host; put_code mpdash; first_a; put_code shop2; shop2; must first_up shop2; nobody
all="$(running mpdash-shop2)"; snap mpdash >"$tmp/A"
iptables -t filter -S >"$tmp/rules"
/bin/mv "$srv/mpdash-shop2/src" "$srv/mpdash-shop2/src.old"; reboot_host
if [ "$(running mpdash-shop2)" = "$all" ] && iptables -t filter -S | sort | cmp -s - <(sort "$tmp/rules"); then ok "B6 reboot with the code directory gone: the rules are in place, the containers run"; else bad "B6 $(running mpdash-shop2)"; iptables -t filter -S; fi
/bin/mv "$srv/mpdash-shop2/src.old" "$srv/mpdash-shop2/src"
cp "$srv/mpdash-shop2/state/instance" "$fx/record"; echo 'MPDASH_PORT_BASE=1;id' >"$srv/mpdash-shop2/state/instance"; reboot_host
[ "$(caught br-shop2-int | wc -l | tr -d ' ')" = 6 ] && ok "B6b reboot with a damaged record: the rules are in place" || bad "B6b"
cp "$fx/record" "$srv/mpdash-shop2/state/instance"
check "B6c smoke after it" run shop2 smoke.sh
# The rules themselves cannot be put in place, and nothing of ours but the unit is left.
/bin/mv "$srv/mpdash-shop2/src" "$srv/mpdash-shop2/src.old"; container x1 other-app-1 other 64
[ ! -f "$sd/mpdash-fw-shop2.sh" ] || echo 'exit 1' >"$sd/mpdash-fw-shop2.sh"
reboot_host
[ -z "$(running mpdash-shop2)" ] && ok "B6d no rules and no code directory: the containers of the instance are stopped" || bad "B6d still running: $(running mpdash-shop2)"
[ "$(running other)" = "other-app-1 " ] && ok "B6e the other project runs" || bad "B6e"
rm -rf "$fx/ipt.x"; unchanged "B6f the first install is unchanged" mpdash "$tmp/A"
/bin/mv "$srv/mpdash-shop2/src.old" "$srv/mpdash-shop2/src"
check "B6g up.sh refuses the changed script first" [ "$("$srv/mpdash-shop2/src/deploy/shared/mpdash-fw.sh" status | cut -d' ' -f1)" = foreign ]
rm -f "$sd/mpdash-fw-shop2.sh"
check "B6h the script deleted: up.sh repairs the install" run shop2 up.sh
check "B6i" run shop2 smoke.sh
# The handler may be late: an isolated instance must not be stopped.
systemctl start mpdash-fw-shop2-failed.service
[ "$(running mpdash-shop2)" = "$all" ] && ok "B6j the failure unit stops nothing once the firewall unit is active again" || bad "B6j"
# A rules script that does not work is seen before it replaces anything.
touch "$fx/ipt-fail"; rm -rf "$fx/ipt"
refuse "B6k iptables fails during up.sh: STOP, and the running containers are not stopped by the failure unit" 'STOP' run shop2 up.sh
rm "$fx/ipt-fail"
! grep -v '^#' "$sd/mpdash-fw-shop2.sh" | grep -qE 'deploy/shared|/srv/|lib\.sh' && ! grep -E '^Exec' "$sd/mpdash-fw-shop2.service" "$sd/mpdash-fw-shop2-failed.service" | grep -q "$srv" \
  && ok "B6l neither the rules script nor the commands of the units name the code directory" || bad "B6l"
fi

if part B7; then
start_host; put_code demo1
export MPDASH_INSTANCE=demo1 MPDASH_PORT_BASE=18320 MPDASH_DEMO=1; must first_up demo1; nobody
D="$srv/mpdash-demo1"
by_hand() { (cd "$D" && docker compose -p mpdash-demo1 -f src/deploy/shared/compose.yml --env-file secrets/stack.env "$@") >"$fx/out" 2>&1; }
# The real keys are already in place, leave-demo.sh has not run yet.
check "B7 docker compose up by hand in the demo" by_hand up -d
check "B7b starts no worker" [ "$(running mpdash-demo1 | grep -c worker || true)" = 0 ]
by_hand --profile mcp up -d; by_hand up -d worker
check "B7c nor with another profile or with its name" [ "$(running mpdash-demo1 | grep -c worker || true)" = 0 ]
by_hand --profile mcp rm mcp
must run demo1 leave-demo.sh; must run demo1 up.sh
check "B7d after leaving the demo the worker runs" [ "$(running mpdash-demo1 | grep -c worker)" = 1 ]
check "B7e and an ordinary up keeps it" by_hand up -d
check "B7f" [ "$(running mpdash-demo1 | grep -c worker)" = 1 ]
fi

if part N2; then
start_host; put_code shop2; shop2; pre() { run shop2 preflight.sh --images "$srv/mpdash-shop2/images/mpdash-app-t1.tar"; }
echo 41943040 >"$fx/df_kb"
check "N2 40 GiB free, nothing else on the host: enough" pre
container x1 private-web-1 private 3000; container x2 private-db-1 private 2000
refuse "N2b another docker project runs: 40 GiB are not enough" 'FAIL .*free on .*45 GiB' pre
echo 104857600 >"$fx/df_kb"; printf 'MemTotal: 10485760 kB\nMemAvailable: 8388608 kB\n' >"$fx/meminfo"
refuse "N2c its memory limits count, and it is named" 'FAIL .*memory limits.*private 5000' pre
printf 'MemTotal: 33554432 kB\nMemAvailable: 25165824 kB\n' >"$fx/meminfo"; container x3 loose-1 "" 0
check "N2d enough for all: PASS" pre
check "N2e a container without a limit is named" said '^WARN .*without a memory limit.*loose-1'
check "N2f the total of the stack is the real one" said 'stack limit 5088 MiB'
printf 'MemTotal: 33554432 kB\nMemAvailable: 6710886 kB\n' >"$fx/meminfo"
refuse "N2g 6.4 GiB available: less than the stack may use" 'FAIL .*MemAvailable' pre
must with MPDASH_MIN_MEM_MB=1 -- first_up shop2; nobody
check "N2h an update with the same memory: its own containers are already in" run shop2 preflight.sh
fi

if part N3; then
start_host; put_code mpdash; first_a; put_code demo1; with MPDASH_INSTANCE=demo1 MPDASH_PORT_BASE=18320 MPDASH_DEMO=1 -- must first_up demo1
snap mpdash >"$tmp/A"; snap demo1 >"$tmp/D"
refuse "N3 MPDASH_ROOT of the first install with the scripts of the demo: refused" "belong to instance 'demo1'" with MPDASH_ROOT="$srv/mpdash" -- run demo1 rollback.sh --keep-caddy
put_code shop2
refuse "N3b the same with code that is not installed yet" "shop2" with MPDASH_ROOT="$srv/mpdash" -- run shop2 rollback.sh --keep-caddy
unchanged "N3c the first install is unchanged" mpdash "$tmp/A"; unchanged "N3d the demo too" demo1 "$tmp/D"
check "N3e MPDASH_ROOT of the own install is fine" with MPDASH_ROOT="$srv/mpdash" -- run mpdash smoke.sh
fi

if part N4; then
start_host; put_code demo1; with MPDASH_INSTANCE=demo1 MPDASH_PORT_BASE=18320 MPDASH_DEMO=1 -- must first_up demo1
D="$srv/mpdash-demo1"
refuse "N7 MPDASH_DEMO=0 leave-demo.sh: the advice is to unset the variable" 'unset MPDASH_DEMO' with MPDASH_DEMO=0 -- run demo1 leave-demo.sh
check "N4 leave-demo.sh with MPDASH_DEMO=1 still in the shell" with MPDASH_DEMO=1 -- run demo1 leave-demo.sh
check "N4b its last words name the variable" said 'unset MPDASH_DEMO'
refuse "N4c up.sh with MPDASH_DEMO=1 still in the shell: refused" 'unset MPDASH_DEMO' with MPDASH_DEMO=1 -- run demo1 up.sh
check "N4d the record still says real data" grep -qx 'MPDASH_DEMO=0' "$D/state/instance"
check "N4e without the variable: the worker comes" run demo1 up.sh
check "N4f" [ "$(running mpdash-demo1 | grep -c worker)" = 1 ]
# A first start that failed before the database: the recorded choice holds too.
start_host; put_code demo1; touch "$fx/up-fail-mpdash-demo1"
with MPDASH_INSTANCE=demo1 MPDASH_PORT_BASE=18320 MPDASH_DEMO=1 -- first_up demo1 || true; rm "$fx/up-fail-mpdash-demo1"
refuse "N4g a demo without a database yet, MPDASH_DEMO=0: refused" 'MPDASH_DEMO' with MPDASH_DEMO=0 -- run demo1 up.sh
fi

if part N6; then
start_host; put_code demo1; with MPDASH_INSTANCE=demo1 MPDASH_PORT_BASE=18320 MPDASH_DEMO=1 -- must first_up demo1
docker compose -p mpdash-demo1 -f "$srv/mpdash-demo1/src/deploy/shared/compose.yml" --env-file "$srv/mpdash-demo1/secrets/stack.env" stop api web
touch "$fx/migrate-fail-mpdash-demo1" "$fx/migrate-part"
refuse "N6 a demo update fails in the migrations, nothing ran before: commands are printed" 'start auth rest api web$' run demo1 up.sh
grep -qE 'start auth rest.*worker' "$fx/out" && bad "N6b the printed start names the worker" || ok "N6b without the worker, which the demo does not have"
fi

if part N5; then
doc="$repo/docs/demo-data.md"
# The load command of the document, as it is sent over ssh, on the fake host.
load="$(grep -m1 "^node scripts/demo-seed.ts | ssh root@<IP> '" "$doc" | sed -E "s/^[^']*'(.*)'\$/\1/; s|/srv/|$srv/|g")"
start_host; put_code demo; with MPDASH_INSTANCE=demo MPDASH_PORT_BASE=18320 MPDASH_DEMO=1 -- must first_up demo
put_code mpdash; first_a; fresh_calls
load_it() { printf 'select 1;\n' | bash -c "$load" >"$fx/out" 2>&1; }
check "N5 the documented load command runs on a named demo install" load_it
grep -q '^docker compose -p mpdash-demo .*psql' "$fx/calls" && ! grep -q '^docker compose -p mpdash ' "$fx/calls" && ok "N5b into the database of the demo only" || { bad "N5b"; cat "$fx/calls"; }
must run demo leave-demo.sh; must run demo up.sh; fresh_calls
refuse "N5c on an install that left the demo it refuses" 'MPDASH_DEMO=1' load_it
grep -q 'psql' "$fx/calls" && bad "N5d" || ok "N5d and opens no database"
grep -qE 'не писать в .ops\.sync_run' "$repo/docs/deploy-shared.md" && bad "N5e docs/deploy-shared.md still forbids ops.sync_run" || ok "N5e one story about ops.sync_run"
awk '/^## .*Загрузить/ {on = 1} /worker-cleanup/ {on = 0} on' "$doc" | grep -qE -- '-p mpdash( |$)|/srv/mpdash/' && bad "N5f a command of the main path names the default install" || ok "N5f the main path names the demo install only"
fi

if part T1; then
# The block of commands an operator pipes into `ssh host bash -s`: what comes after the script must run.
in_block() { printf '%s\n' "$1" 'echo THE-NEXT-COMMAND' | bash -s >"$fx/out" 2>&1 || true; }
S2="$srv/mpdash-shop2/src/deploy/shared"
start_host; put_code shop2; shop2; up_cmd shop2
in_block "$(printf '%q ' "${up_args[@]}")"; check "T1 up.sh in a piped block: the next command runs" said '^THE-NEXT-COMMAND$'
check "T1b the install is complete" said 'smoke: PASS'
in_block "$S2/up.sh"; check "T1c the same for an update" said '^THE-NEXT-COMMAND$'
in_block "$S2/smoke.sh"; check "T1d and for smoke.sh" said '^THE-NEXT-COMMAND$'
in_block "$S2/seed-access.sh list"; check "T1e and for the list of seed-access.sh" said '^THE-NEXT-COMMAND$'
nobody
# No other script hands the caller's stdin to the commands it starts.
for s in preflight.sh bot-up.sh 'caddy-add.sh --add-import' rollback.sh; do
  echo 'echo THE-NEXT-COMMAND' >"$fx/block"; rm -f "$fx/leaks"; read -ra words <<<"$s"
  "$S2/${words[0]}" "${words[@]:1}" <"$fx/block" >"$fx/out" 2>&1 || { bad "T1f setup: $s"; tail -n 3 "$fx/out"; }
  [ ! -e "$fx/leaks" ] && ok "T1f ${words[0]} keeps the caller's stdin to itself" || { bad "T1f ${words[0]}"; head -n 2 "$fx/leaks"; }
done
start_host; put_code demo; with MPDASH_INSTANCE=demo MPDASH_PORT_BASE=18320 MPDASH_DEMO=1 -- must first_up demo
echo x >"$fx/block"; "$srv/mpdash-demo/src/deploy/shared/leave-demo.sh" <"$fx/block" >"$fx/out" 2>&1 || bad "T1g setup"
[ ! -e "$fx/leaks" ] && ok "T1g leave-demo.sh too" || { bad "T1g"; head -n 2 "$fx/leaks"; }
fi

if part T2; then
# cut_first – a first start of shop2 cut off after its database started: a cluster without any table of ours.
cut_first() {
  start_host; put_code shop2; shop2; up_cmd shop2
  killed after 'docker compose .* up -d --wait db$' "${up_args[@]}" || bad "T2 setup: not killed"
  [ -f "$srv/mpdash-shop2/data/db/PG_VERSION" ] || bad "T2 setup: no cluster"
  fresh_calls
}
dumps() { find "$srv/mpdash-shop2/backups" -name 'pre-migrate-*.dump' | wc -l | tr -d ' '; }
migrations_ran() { grep -q 'compose .* run --rm -T migrate' "$fx/calls"; }
cut_first
check "T2 cut off before the first migration: the same command completes the install" again "${up_args[@]}"
check "T2b it says why there is no dump" said 'no migration applied yet'
check "T2c and makes none" [ "$(dumps)" = 0 ]
must run shop2 up.sh
check "T2d the next update makes its dump as always" [ "$(dumps)" = 1 ]
# A part of a restored dump: no ledger, but rows in raw.
cut_first; touch "$fx/raw-only"
check "T2k rows in raw and no ledger: the same command goes on" again "${up_args[@]}"
check "T2l with a verified dump first" [ "$(dumps)" = 1 ]
said 'no migration applied yet' && bad "T2m it calls the database empty" || ok "T2m and does not call the database empty"
# A query that fails is not an empty database.
for q in to_regclass query_to_xml; do
  cut_first; echo "$q" >"$fx/psql-fail"
  refuse "T2e the query $q fails: STOP" 'migrations NOT run' again "${up_args[@]}"
  migrations_ran && bad "T2f a migration ran" || ok "T2f no migration ran"
  rm "$fx/psql-fail"; check "T2g the database answers again: the same command completes" again "${up_args[@]}"
done
# The first migration fails: there is no previous version to go back to.
cut_first; touch "$fx/migrate-fail-mpdash-shop2" "$fx/migrate-part"
if again "${up_args[@]}"; then bad "T2h setup"; fi
said 'Go back to the previous version' && bad "T2h a first start is offered a previous version" || ok "T2h a migration of the first start fails: no word of a previous version"
rm "$fx/migrate-fail-mpdash-shop2" "$fx/migrate-part"; check "T2i repaired: the same command completes" again "${up_args[@]}"
nobody
# An update while none of the writers runs, and its migration fails.
docker compose -p mpdash-shop2 -f "$srv/mpdash-shop2/src/deploy/shared/compose.yml" --env-file "$srv/mpdash-shop2/secrets/stack.env" stop worker api web
touch "$fx/migrate-fail-mpdash-shop2"; fresh_calls
if run shop2 up.sh; then bad "T2j setup"; fi
if said 'missing dependency|start them by hand'; then bad "T2j"; grep -E 'missing|by hand' "$fx/out"; else ok "T2j nothing ran before, the migration fails: no start without a service"; fi
fi

if part T4; then
# stops – "SECONDS SERVICE" of every container that was stopped, in order, once each.
stops() {
  python3 -I - "$fx/docker.json" "$fx/calls" <<'EOF'
import json, sys
services = {c["id"]: c["service"] for c in json.load(open(sys.argv[1]))["containers"]}
seen = []
for w in (line.split() for line in open(sys.argv[2])):
    if w[:3] == ["docker", "stop", "-t"]:
        seen += [f"{w[3]} {services[i]}" for i in w[4:] if f"{w[3]} {services[i]}" not in seen]
print("\n".join(seen))
EOF
}
# short LABEL – everything but the database had 5 seconds; the database came last and had its 30.
short() {
  local got; got="$(stops)"
  if [ "$(tail -n 1 <<<"$got")" = "30 db" ] && [ "$(grep -c '^5 ' <<<"$got")" = 7 ] && [ "$(grep -c . <<<"$got")" = 8 ]; then ok "$1"; else bad "$1: $(tr '\n' ',' <<<"$got")"; fi
}
start_host; put_code shop2; shop2; must first_up shop2; nobody
echo "mpdash-fw-shop2.service failed" >>"$fx/active"; fresh_calls
systemctl start mpdash-fw-shop2-failed.service || bad "T4 the unit failed"
short "T4 the firewall unit failed: 5 seconds for everything but the database, which stops last and cleanly"
check "T4b nothing of it runs" [ -z "$(running mpdash-shop2)" ]
must run shop2 up.sh
# The same when the rules are lost while it runs: the watchdog.
iptables -t filter -D INPUT -i br-shop2-int -j MPDASH-FW-SHOP2; fresh_calls
run shop2 watchdog.sh || true
short "T4c the watchdog stops it the same way"
check "T4d nothing of it runs" [ -z "$(running mpdash-shop2)" ]
fi

if part T5; then
start_host; put_code mpdash; rm -f "$fx/durable"; must first_up mpdash
# Every file that up.sh writes in secrets/ gets its name by a rename, with an fsync of the file before and of the directory after.
if python3 -I - "$fx/durable" "$srv/mpdash/secrets" >"$fx/out" <<'EOF'
import os, sys
log, d = [line.split() for line in open(sys.argv[1])] + [[""]], sys.argv[2]
named, bad = set(), []
for i, w in enumerate(log):
    if w[0] == "mv" and os.path.dirname(w[-1]) == d:
        named.add(os.path.basename(w[-1]))
        if i == 0 or log[i - 1] != ["sync", w[-2]] or log[i + 1] != ["sync", d]:
            bad.append("rename without fsync: " + os.path.basename(w[-1]))
owner = {"wildberries-api.key", "ozon-seller-api.env", "ozon-performance-api.env", "telegram-bot.token"}
bad += ["written in place: " + f for f in set(os.listdir(d)) - owner - named]
print("\n".join(sorted(set(bad))))
sys.exit(1 if bad else 0)
EOF
then ok "T5 stack.env and every generated secret: fsync, rename, fsync"; else bad "T5"; cat "$fx/out"; fi
check "T5b no temporary file is left" [ -z "$(find "$srv/mpdash/secrets" -name '.*' -type f)" ]
fi

if part T6; then
start_host; put_code shop2; shop2; must first_up shop2; nobody
iptables -t filter -D INPUT -i br-shop2-int -j MPDASH-FW-SHOP2; run shop2 watchdog.sh || true
refuse "T6 stopped by the watchdog because of the firewall: up.sh gives the reason and the file to remove" 'STOP: .*mpdash-fw is not active.*remove .*watchdog\.stopped' run shop2 up.sh
said 'free space|disk' && bad "T6b it sends the reader after disk space" || ok "T6b and no word of disk space"
rm "$srv/mpdash-shop2/state/watchdog.stopped"
check "T6c without the file it brings everything back" run shop2 up.sh
fi

if part T7; then
state_of() { systemctl is-active "$1" || true; }
start_host; put_code mpdash; first_a; put_code shop2; shop2; must first_up shop2; nobody
must run shop2 rollback.sh
check "T7 after the rollback of a named install systemd no longer has its unit" [ "$(state_of mpdash-fw-shop2.service)" = inactive ]
check "T7b that of the neighbour is untouched" [ "$(state_of mpdash-fw.service)" = active ]
must run mpdash rollback.sh
check "T7c the same for the install without a name" [ "$(state_of mpdash-fw.service)" = inactive ]
check "T7d and Docker was not stopped with it" [ ! -e "$fx/docker-stopped" ]
# Docker still requires the unit, or systemd does not say: its stop would stop Docker.
for why in foreign unknown; do
  start_host; put_code mpdash; first_a
  if [ "$why" = foreign ]; then printf '[Unit]\nRequires=mpdash-fw.service\n' >"$etc/systemd/system/docker.service.d/zz-theirs.conf"; else touch "$fx/show-fail"; fi
  run mpdash rollback.sh || true
  if [ "$(state_of mpdash-fw.service)" = active ] && [ ! -e "$fx/docker-stopped" ] && said 'mpdash-fw.service .*next reboot'; then ok "T7e ($why) the unit is left loaded and Docker runs"; else bad "T7e $why"; tail -n 4 "$fx/out"; fi
done
# Every other dependency that passes a stop on: in Docker's unit, from ours, and over a third unit.
for dep in docker:Requisite=mpdash-fw docker:BindsTo=mpdash-fw docker:PartOf=mpdash-fw docker:StopPropagatedFrom=mpdash-fw mpdash-fw:PropagatesStopTo=docker containerd:PartOf=mpdash-fw; do
  start_host; put_code mpdash; first_a
  unit="${dep%%:*}" line="${dep#*:}"
  mkdir -p "$etc/systemd/system/$unit.service.d"; printf '[Unit]\n%s.service\n' "$line" >"$etc/systemd/system/$unit.service.d/zz-theirs.conf"
  run mpdash rollback.sh || true
  if [ "$(state_of mpdash-fw.service)" = active ] && [ ! -e "$fx/docker-stopped" ] && said 'mpdash-fw.service .*next reboot'; then ok "T7g ($unit.service: $line) the unit is left loaded and Docker runs"; else bad "T7g $dep"; tail -n 4 "$fx/out"; fi
done
# Cut off after the files were removed: the repeat loads that first.
for step in 'before ^systemctl daemon-reload' 'before ^systemctl stop'; do
  start_host; put_code mpdash; first_a
  killed "${step%% *}" "${step#* }" "$srv/mpdash/src/deploy/shared/rollback.sh" || bad "T7f setup: not killed ($step)"
  run mpdash rollback.sh || true
  if [ "$(state_of mpdash-fw.service)" = inactive ] && [ ! -e "$fx/docker-stopped" ]; then ok "T7f rollback.sh killed $step: the repeat finishes, Docker runs"; else bad "T7f $step"; fi
done
fi

if part T8; then
real_node="$(PATH="${PATH#"$bin:"}" command -v node || true)"
load="$(grep -m1 "^node scripts/demo-seed.ts | ssh root@<IP> '" "$repo/docs/demo-data.md" | sed -E "s/^[^']*'(.*)'\$/\1/; s|/srv/|$srv/|g; s/mpdash-demo/mpdash/g")"
load_it() { printf 'select 1;\n' | bash -c "$load" >"$fx/out" 2>&1; }
start_host; put_code mpdash; first_a
[ ! -e "$srv/mpdash/state/instance" ] || bad "T8 setup"
refuse "T8 the load command on an install without state/instance: STOP" 'STOP: not a demo install' load_it
check "T8b that one line and nothing else" [ "$(grep -c . "$fx/out")" = 1 ]
if [ -n "$real_node" ]; then
  # The server refuses and closes the connection before the SQL comes.
  codes="$("$real_node" "$repo/scripts/demo-seed.ts" 2>"$fx/out" | (exec <&-; exit 3) || echo "${PIPESTATUS[*]}")"
  check "T8c the reader is gone: demo-seed.ts ends with exit 1" [ "$codes" = "1 3" ]
  check "T8d and prints no stack trace" [ ! -s "$fx/out" ]
else echo "SKIP T8c: node not installed"; fi
fi

finish test-install-safety
