#!/usr/bin/env bash
# Several installs on one host (MPDASH_INSTANCE, MPDASH_PORT_BASE) and the demo mode (MPDASH_DEMO),
# on the fake host of fake-host.sh: real scripts, stateful docker / caddy / iptables stand-ins.
#   N*  names, ports and files of a named instance; validation
#   W*  which instance a script acts on
#   A*  the first install stays exactly as it was: every file, rule, container, image and site
#   F*  failure in the middle, repeat, race of two installs, reboot, rollback
#   P*  preflight: busy ports and names with their owner, memory and disk for a second instance
#   D*  demo mode and leaving it
#
# Usage: deploy/shared/tests/test-instances.sh
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2030,SC2031,SC2015,SC2016
set -euo pipefail
# shellcheck source=deploy/shared/tests/fake-host.sh
source "$(dirname "${BASH_SOURCE[0]}")/fake-host.sh"

# --- a first install (A) and a second one (B = shop2) next to it --------------------------------
start_host
put_code mpdash; put_code shop2
first_a
must run mpdash caddy-add.sh --add-import
must run mpdash smoke.sh --caddy
snap mpdash >"$tmp/A"
fresh_calls

shop2
check "N1 first start of a second instance: smoke PASS" first_up shop2
B="$srv/mpdash-shop2"
check "N2 Caddy for the second instance, through the import line of the first" run shop2 caddy-add.sh
check "N3 smoke of the second instance, also through Caddy" run shop2 smoke.sh --caddy
unchanged "A1 install, Caddy and smoke of B: nothing of A changed (files, rules, containers, image, sites)" mpdash "$tmp/A"
# From here on no setting is repeated: the install knows what it is.
nobody
want_names="mpdash-shop2-api-1 mpdash-shop2-api-gw-1 mpdash-shop2-auth-1 mpdash-shop2-bot-1 mpdash-shop2-db-1 mpdash-shop2-rest-1 mpdash-shop2-web-1 mpdash-shop2-worker-1 "
check "N4 project, container and network names" [ "$(running mpdash-shop2)" = "$want_names" ]
r="$fx/rendered-mpdash-shop2.yml"
if grep -qx 'name: mpdash-shop2' "$r" && [ "$(grep -oE '127\.0\.0\.1:183[0-9]+' "$r" | tr '\n' ' ')" = "127.0.0.1:18310 127.0.0.1:18311 127.0.0.1:18312 127.0.0.1:18313 " ] \
   && ! grep -oE '(br-mpd|/srv/mpdash/|127\.0\.0\.1:1830)' "$r" && [ "$(grep -c "$B/data/" "$r")" = 2 ]; then
  ok "N5 compose: project, ports 18310-18313, data under $(basename "$B"); nothing of the first instance"
else bad "N5"; grep -nE '183|br-|source: /|^name' "$r" || true; fi
bridges="$(awk '/bridge.name:/ {print $2}' "$r")"
if [ "$(grep -c '^br-shop2-' <<<"$bridges")" = 3 ] && [ -z "$(awk 'length($0) > 15' <<<"$bridges")" ]; then ok "N6 bridges: $(tr '\n' ' ' <<<"$bridges")– at most 15 characters"; else bad "N6 $bridges"; fi
missing=""
for f in "$etc/cron.d/mpdash-watchdog-shop2" "$etc/systemd/system/mpdash-fw-shop2.service" "$etc/caddy/sites/mpdash-shop2.caddy" \
         "$etc/caddy/sites/mpdash-shop2-edge.secret" "$B/state/docker-owned" "$B/secrets/stack.env" "$tmp/lock/mpdash-shop2-deploy.lock"; do [ -e "$f" ] || missing="$missing $f"; done
[ -z "$missing" ] && ok "N7 cron, unit, Caddy, state, secrets and lock files carry the name" || bad "N7 missing:$missing"
if iptables -t filter -S | grep -qx -- '-A INPUT -i br-shop2-edg -j MPDASH-FW-SHOP2' && iptables -t filter -S MPDASH-FW-SHOP2 | grep -qx -- '-A MPDASH-FW-SHOP2 -j DROP'; then
  ok "N8 firewall: own chain MPDASH-FW-SHOP2 for br-shop2-*"
else bad "N8"; iptables -t filter -S; fi
site="$etc/caddy/sites/mpdash-shop2.caddy"
if grep -q '^shop2.seller.test {$' "$site" && grep -q '127.0.0.1:18313' "$site" && ! grep -qE '1830[0-3]|example\.com|import mpdash-edge|mpdash_logs|mpdash_fwd' "$site"; then ok "N9 Caddy file: own domains, ports, snippets and secret file"; else bad "N9"; grep -nE '1830|import|example' "$site" | head; fi
check "N10 generated secrets are not those of the first instance" [ "$(grep MPDASH_EDGE "$B/secrets/stack.env")" != "$(grep MPDASH_EDGE "$srv/mpdash/secrets/stack.env")" ]

# --- later scripts without the settings ---------------------------------------------------------
only_b() { ! grep -E '^docker compose -p' "$fx/calls" | grep -qv '^docker compose -p mpdash-shop2 ' && grep -q '^docker compose -p mpdash-shop2 ' "$fx/calls"; }
for call in "up.sh" "smoke.sh --caddy" "seed-access.sh list" "bot-up.sh" "watchdog.sh" "caddy-add.sh" "preflight.sh"; do
  fresh_calls
  # shellcheck disable=SC2086
  if run shop2 $call && { [[ "$call" =~ ^(watchdog|caddy|preflight) ]] || only_b; } && ! grep -q 'project=mpdash ' "$fx/calls"; then ok "W1 $call without MPDASH_INSTANCE acts on shop2 only"; else bad "W1 $call"; tail -n 8 "$fx/out"; fi
done
unchanged "A2 update, smoke, seed-access, bot-up, watchdog, caddy-add, preflight of B: A unchanged" mpdash "$tmp/A"
check "W2 caddy-add.sh again: nothing to do" run shop2 caddy-add.sh
check "W2b" said 'nothing to do'
fresh_calls
check "W3 the first instance still needs no setting" run mpdash smoke.sh --caddy
check "W3b" grep -q '^docker compose -p mpdash ' "$fx/calls"

snap shop2 >"$tmp/B"; snap mpdash >"$tmp/A"
refused "W4 the scripts of A with MPDASH_INSTANCE=shop2: refused" "belong to instance 'mpdash'" with MPDASH_INSTANCE=shop2 MPDASH_PORT_BASE=18310 -- run mpdash up.sh
refused "W5 the scripts of B with MPDASH_INSTANCE=mpdash: refused" "belong to instance 'shop2'" with MPDASH_INSTANCE=mpdash -- run shop2 rollback.sh
refused "W6 another port base for an installed instance: refused" 'uses ports from 18310' with MPDASH_PORT_BASE=18320 -- run shop2 up.sh
refused "W6b the same for the first instance" 'uses ports from 18300' with MPDASH_PORT_BASE=18320 -- run mpdash up.sh
# Scripts outside every install: a checkout in another directory.
mkdir -p "$tmp/checkout"; cp -R "$repo/deploy" "$tmp/checkout/deploy"
out_of_tree() { local rc=0; "$tmp/checkout/deploy/shared/$1" "${@:2}" >"$fx/out" 2>&1 || rc=$?; return "$rc"; }
for s in up.sh rollback.sh smoke.sh watchdog.sh "seed-access.sh list" bot-up.sh caddy-add.sh preflight.sh "mpdash-fw.sh apply" leave-demo.sh; do
  # shellcheck disable=SC2086
  refused "W7 two installs, $s from another directory: refused, both named" 'belong to no install.*mpdash.*shop2' out_of_tree $s
done
check "W8 the same with MPDASH_INSTANCE: acts on that one" with MPDASH_INSTANCE=shop2 -- out_of_tree smoke.sh
unchanged "W9 after all refusals: A unchanged" mpdash "$tmp/A"
unchanged "W9b after all refusals: B unchanged" shop2 "$tmp/B"
# A setting of the first instance in the shell must not lead B to its data.
fresh_calls
check "W10 paths of A exported in the shell: B keeps its own" with MPDASH_DATA_DIR="$srv/mpdash/data" MPDASH_SECRETS_DIR="$srv/mpdash/secrets" MPDASH_PORT_API=18301 -- run shop2 up.sh
check "W10b" [ "$(grep -c "$srv/mpdash/\|18301" "$fx/rendered-mpdash-shop2.yml" || true)" = 0 ]

# --- names and ports that are refused -----------------------------------------------------------
start_host; put_code mpdash; first_a; put_code shop2
snap mpdash >"$tmp/A"; snap shop2 >"$tmp/B"; find "$etc" "$tmp/lock" "$srv" | sort >"$tmp/tree"
for n in Shop2 shop-2 shop_2 2shop shop2.x 'shop2 x' '../x' 'a;id' "$(printf 'shop2\nx')" ninechars mpd mpdx gw '$(id)'; do
  if with MPDASH_INSTANCE="$n" MPDASH_PORT_BASE=18310 -- run shop2 up.sh || ! said 'STOP: MPDASH_INSTANCE'; then bad "N11 accepted or unclear: '$n'"; tail -n 3 "$fx/out"; else ok "N11 refused name: $(printf %q "$n")"; fi
done
for p in 0 80 1023 65533 70000 018310 18310x '18310 18320' -18310 1831O '$(id)' '18310]'; do
  if with MPDASH_INSTANCE=shop2 MPDASH_PORT_BASE="$p" -- run shop2 up.sh || ! said 'STOP: MPDASH_PORT_BASE'; then bad "N12 accepted or unclear: '$p'"; tail -n 3 "$fx/out"; else ok "N12 refused port base: $p"; fi
done
refused "N13 a named instance without a port base: refused" 'MPDASH_PORT_BASE' with MPDASH_INSTANCE=shop2 -- run shop2 up.sh
refused "N14 the directory of B without any setting: refused, never A" 'MPDASH_INSTANCE=shop2' run shop2 up.sh --web-domain x.seller.test --mcp-domain y.seller.test
refused "N15 MPDASH_DEMO other than 0 or 1: refused" 'MPDASH_DEMO' with MPDASH_INSTANCE=shop2 MPDASH_PORT_BASE=18310 MPDASH_DEMO=yes -- run shop2 up.sh
find "$etc" "$tmp/lock" "$srv" | sort | diff "$tmp/tree" - >/dev/null && ok "N16 after the refusals no file was created" || { bad "N16"; find "$etc" "$tmp/lock" "$srv" | sort | diff "$tmp/tree" - | head; }
unchanged "N16b A unchanged" mpdash "$tmp/A"

# --- what another instance already holds ---------------------------------------------------------
tar2="$srv/mpdash-shop2/images/mpdash-app-t1.tar"
up2() { run shop2 up.sh --images "$tar2" --web-domain "${1:-shop2.seller.test}" --mcp-domain mcp.shop2.seller.test; }
for b in 18300 18303 18297; do refused "P1 port base $b overlaps the first instance: refused, owner named" "ports.*instance 'mpdash'" with MPDASH_INSTANCE=shop2 MPDASH_PORT_BASE="$b" -- up2; done
shop2
refused "P2 a domain of the first instance: refused, owner named" "mpdash.seller.test.*instance 'mpdash'" up2 mpdash.seller.test
cp "$srv/mpdash-shop2/secrets/telegram-bot.token" "$fx/token"; cat "$srv/mpdash/secrets/telegram-bot.token" >"$srv/mpdash-shop2/secrets/telegram-bot.token"
refused "P3 the bot token of the first instance: refused (two pollers stop each other)" "bot token.*instance 'mpdash'" up2
cat "$fx/token" >"$srv/mpdash-shop2/secrets/telegram-bot.token"
pre() { run shop2 preflight.sh --images "$tar2"; }
check "P4 preflight for a second instance: PASS" pre
echo 'LISTEN 0 4096 127.0.0.1:18311 0.0.0.0:* users:(("redis-server",pid=99,fd=6))' >>"$fx/ss-extra"
refused "P5 a port held by another program: FAIL with its name" 'FAIL .*port 18311 .*redis-server' pre
sed -i.bak '$d' "$fx/ss-extra"
python3 -I - "$fx/docker.json" <<'EOF'
import json, sys
st = json.load(open(sys.argv[1]))
st["containers"].append({"id": "x1", "name": "other-app-1", "project": "other", "service": "app", "ports": [[18312, 80]], "mem": 64, "image": "x", "image_id": "x", "running": True})
st["containers"].append({"id": "x2", "name": "mpdash-shop2-db-1", "project": "", "service": "", "ports": [], "mem": 64, "image": "x", "image_id": "x", "running": False})
st["networks"].append({"id": "n9", "name": "other_net", "project": "other", "bridge": "br-shop2-int"})
json.dump(st, open(sys.argv[1], "w"))
EOF
mkdir "$fx/net/br-shop2-int"; echo foreign >"$etc/cron.d/mpdash-watchdog-shop2"; mkdir -p "$etc/caddy/sites"; echo foreign >"$etc/caddy/sites/mpdash-shop2.caddy"
refused "P6 a port published by another container: FAIL with its name" 'FAIL .*port 18312 .*other-app-1' pre
check "P7 a container name in use: FAIL with the name" said 'FAIL .*mpdash-shop2-db-1'
check "P8 a bridge in use: FAIL with the network" said 'FAIL .*br-shop2-int.*other_net'
check "P9 a foreign cron file: FAIL" said 'FAIL .*cron.d/mpdash-watchdog-shop2'
check "P10 a foreign Caddy file: FAIL" said 'FAIL .*sites/mpdash-shop2.caddy'
start_host; put_code mpdash; nobody; first_a; put_code shop2; shop2
printf 'MemTotal: 10485760 kB\nMemAvailable: 8388608 kB\n' >"$fx/meminfo"
refused "P11 memory for both stacks together is not there: FAIL names both" "FAIL .*memory.*mpdash" pre
printf 'MemTotal: 33554432 kB\nMemAvailable: 25165824 kB\n' >"$fx/meminfo"; echo 41943040 >"$fx/df_kb"
refused "P12 40 GiB free are enough for one instance, not for a second: FAIL" 'FAIL .*free on .*45 GiB' pre
check "P12b the first instance updates as before with 40 GiB" with MPDASH_INSTANCE=mpdash MPDASH_PORT_BASE=18300 -- run mpdash preflight.sh
echo 104857600 >"$fx/df_kb"

# --- Caddy ----------------------------------------------------------------------------------------
must run shop2 up.sh --images "$tar2" --web-domain shop2.seller.test --mcp-domain mcp.shop2.seller.test
nobody; must run mpdash caddy-add.sh --add-import
snap mpdash >"$tmp/A"; cp "$fx/live.json" "$tmp/live"; find "$etc" -type f | sort >"$tmp/tree"; fresh_calls
echo shop2.seller.test >"$fx/caddy-refuse"
refused "A3 Caddy refuses the file of B: no reload" 'NOT reloaded' run shop2 caddy-add.sh
if ! grep -q 'reload' "$fx/calls" && cmp -s "$fx/live.json" "$tmp/live" && find "$etc" -type f | sort | cmp -s - "$tmp/tree"; then ok "A3b the running configuration and the files are as before"; else bad "A3b"; grep reload "$fx/calls"; fi
rm "$fx/caddy-refuse"
unchanged "A3c A unchanged" mpdash "$tmp/A"
must run shop2 caddy-add.sh
exec 6>>"$tmp/lock/mpdash-caddy.lock"; flock -n 6
refused "A4 one change of the shared Caddy at a time, whatever the instance" 'mpdash-caddy.lock' run shop2 caddy-add.sh
exec 6>&-
# Rollback of A: the import line it added now also carries B.
snap shop2 >"$tmp/B"
check "A5 rollback of A while B uses the import line" run mpdash rollback.sh
if [ ! -e "$etc/caddy/sites/mpdash.caddy" ] && grep -q "^import $etc/caddy/sites/\*.caddy" "$MPDASH_CADDYFILE" && [ -z "$(running mpdash)" ]; then ok "A5b A is gone, the import line stays"; else bad "A5b"; cat "$fx/out"; fi
check "A5c smoke of B through Caddy" run shop2 smoke.sh --caddy
unchanged "A5d rollback of A: nothing of B changed" shop2 "$tmp/B"
check "A6 rollback of B" run shop2 rollback.sh
check "A6b then the rollback of A again takes its import line out" run mpdash rollback.sh
if [ "$(cat "$MPDASH_CADDYFILE")" = "$(printf 'neighbour.example {\n\treverse_proxy 127.0.0.1:9000\n}')" ] && [ -z "$(find "$etc/systemd" "$etc/cron.d" "$etc/caddy/sites" -type f)" ] && [ -z "$(iptables -t filter -S | grep MPDASH || true)" ]; then
  ok "A6c Caddyfile, units, cron files and firewall as before both installs"
else bad "A6c"; find "$etc" -type f; fi
[ -f "$srv/mpdash/data/db-config/supautils.conf" ] && [ -f "$srv/mpdash-shop2/data/db/PG_VERSION" ] && ok "A6d data of both kept" || bad "A6d"

# --- failure in the middle, repeat, rollback --------------------------------------------------------
start_host; put_code mpdash; nobody; first_a; must run mpdash caddy-add.sh --add-import; snap mpdash >"$tmp/A"
put_code shop2; shop2; touch "$fx/up-fail-mpdash-shop2"
refused "F1 B fails at its first container" 'compose up failed' first_up shop2
nobody
refused "F1b the next script knows the instance without the settings" 'compose up failed' run shop2 up.sh
rm "$fx/up-fail-mpdash-shop2"
unchanged "F1c A unchanged" mpdash "$tmp/A"
check "F2 repeat without settings: B comes up" run shop2 up.sh
touch "$fx/migrate-fail-mpdash-shop2"; refused "F3 an update of B fails in the migrations" 'ledger unchanged' run shop2 up.sh; rm "$fx/migrate-fail-mpdash-shop2"
check "F3b the previous version of B runs again" [ "$(running mpdash-shop2)" = "$want_names" ]
unchanged "F3c A unchanged" mpdash "$tmp/A"
fresh_calls
check "F4 rollback of B" run shop2 rollback.sh
unchanged "F4b rollback of B: A unchanged, Caddy of A too" mpdash "$tmp/A"
if [ -z "$(running mpdash-shop2)" ] && [ ! -e "$etc/systemd/system/mpdash-fw-shop2.service" ] && [ ! -e "$etc/cron.d/mpdash-watchdog-shop2" ] && [ -f "$srv/mpdash-shop2/data/db/PG_VERSION" ] \
   && ! iptables -t filter -S | grep -q SHOP2; then ok "F4c containers, unit, rules and cron of B gone, data kept"; else bad "F4c"; find "$etc" -type f; fi
check "F5 B comes up again after its rollback, still without settings" run shop2 up.sh
rm "$srv/mpdash-shop2/state/instance"
check "F6 state/instance lost: stack.env still says which instance it is" run shop2 up.sh
check "F6b and the record is written again" grep -qx 'MPDASH_PORT_BASE=18310' "$srv/mpdash-shop2/state/instance"
printf 'MPDASH_INSTANCE=shop2\nMPDASH_PORT_BASE=1;id\nMPDASH_DEMO=0\n' >"$srv/mpdash-shop2/state/instance"
refused "F7 a damaged record: refused" 'MPDASH_PORT_BASE' run shop2 up.sh
start_host; put_code shop2; mkdir -p "$srv/mpdash-shop2/state"; printf 'MPDASH_INSTANCE=shop3\nMPDASH_PORT_BASE=18310\nMPDASH_DEMO=0\n' >"$srv/mpdash-shop2/state/instance"
refused "F8 the record of another instance (a copied directory): refused" "shop3" run shop2 up.sh

# --- race of two installs ----------------------------------------------------------------------------
race() {  # race BASE2 BASE3 – first starts of shop2 and shop3 at the same time
  start_host; put_code shop2; put_code shop3
  (export MPDASH_INSTANCE=shop2 MPDASH_PORT_BASE="$1"; "$srv/mpdash-shop2/src/deploy/shared/up.sh" --images "$srv/mpdash-shop2/images/mpdash-app-t1.tar" --web-domain a.seller.test --mcp-domain b.seller.test >"$fx/out2" 2>&1) & p2=$!
  (export MPDASH_INSTANCE=shop3 MPDASH_PORT_BASE="$2"; "$srv/mpdash-shop3/src/deploy/shared/up.sh" --images "$srv/mpdash-shop3/images/mpdash-app-t1.tar" --web-domain c.seller.test --mcp-domain d.seller.test >"$fx/out3" 2>&1) & p3=$!
  r2=0; r3=0; wait "$p2" || r2=$?; wait "$p3" || r3=$?
  cat "$fx/out2" "$fx/out3" >"$fx/out"
}
nobody
race 18310 18312
if [ $(( (r2 == 0) + (r3 == 0) )) = 1 ] && grep -qE "ports .*instance 'shop[23]'" "$fx/out" && { [ -z "$(running mpdash-shop2)" ] || [ -z "$(running mpdash-shop3)" ]; }; then ok "F9 two installs at once with overlapping ports: one installs, the other is refused before any change"; else bad "F9 ($r2 $r3)"; tail -n 5 "$fx/out2" "$fx/out3"; fi
race 18310 18320
if [ "$r2$r3" = 00 ] && [ "$(docker image inspect --format '{{.Id}}' mpdash-app:t1 | wc -l)" = 1 ] && [ "$(grep -c 'docker image load' "$fx/calls")" = 1 ] && run shop2 smoke.sh && run shop3 smoke.sh; then ok "F10 two installs at once with different ports: both run, the common image is loaded once"; else bad "F10 ($r2 $r3)"; tail -n 5 "$fx/out2" "$fx/out3" "$fx/out"; fi

# --- images --------------------------------------------------------------------------------------------
start_host; put_code mpdash; first_a; put_code shop2; shop2; must first_up shop2; nobody
id1="$(docker image inspect --format '{{.Id}}' mpdash-app:t1)"
upd() { put_image "$1" "$2"; must run "$1" up.sh --images "$(root_of "$1")/images/mpdash-app-$2.tar"; }
# B is rolled back: no container holds its image, only its record does.
must run shop2 rollback.sh --keep-caddy
upd mpdash t2; upd mpdash t3
check "A7 the cleanup of A leaves the image B was installed with" [ "$(docker image inspect --format '{{.Id}}' mpdash-app:t1 2>/dev/null)" = "$id1" ]
check "A7b A hands the image over: it is no longer in its list" [ "$(grep -c "$id1" "$srv/mpdash/state/images-owned" || true)" = 0 ]
must run shop2 up.sh
upd shop2 t2; upd shop2 t3; upd shop2 t4
check "A8 the last instance that has the image removes it" [ -z "$(docker image inspect --format '{{.Id}}' mpdash-app:t1 2>/dev/null || true)" ]

# --- reboot -----------------------------------------------------------------------------------------------
start_host; put_code mpdash; first_a; put_code shop2; shop2; must first_up shop2; nobody
unit="$etc/systemd/system/mpdash-fw-shop2.service"
if grep -qx 'Before=docker.service' "$unit" && grep -qx 'mpdash-fw-shop2.service' "$fx/enabled" && [ "$(find "$etc/systemd/system/docker.service.d" -type f)" = "$etc/systemd/system/docker.service.d/mpdash-fw.conf" ] \
   && ! grep -rq shop2 "$etc/systemd/system/docker.service.d"; then ok "F11 boot: the unit of B runs before Docker, and Docker does not depend on it (A starts even if B cannot)"; else bad "F11"; cat "$unit"; fi
# boot UNIT – what systemd does with a unit at boot (fake/systemctl): its Environment=, its ExecStart=, its OnFailure=.
boot() { systemctl start "$1" >"$fx/out" 2>&1; }
rm -r "$fx/ipt"
check "F12 after a reboot the unit of A puts its rules back" boot mpdash-fw.service
check "F12b and the unit of B its own" boot mpdash-fw-shop2.service
check "F12c both isolations active" run shop2 smoke.sh
check "F12d" run mpdash smoke.sh
# The unit of B fails at boot: Docker and A run, the containers of B are stopped at once.
iptables -t filter -D INPUT -i br-shop2-int -j MPDASH-FW-SHOP2; echo "mpdash-fw-shop2.service failed" >>"$fx/active"
snap mpdash >"$tmp/A"
check "F13 the unit of B names what to run when it fails" grep -qx 'OnFailure=mpdash-fw-shop2-failed.service' "$unit"
check "F13b that unit runs after Docker" grep -qx 'After=docker.service' "$etc/systemd/system/mpdash-fw-shop2-failed.service"
boot mpdash-fw-shop2-failed.service || true
if [ -z "$(running mpdash-shop2)" ]; then ok "F13c it stops the containers of B that have no isolation"; else bad "F13c $(running mpdash-shop2)"; cat "$fx/out"; fi
unchanged "F13d A unchanged" mpdash "$tmp/A"
check "F13e up.sh of B repairs it" run shop2 up.sh
# The cron line carries the instance (cron starts with an empty environment).
check "F14 cron file of B names its instance and its own script" grep -qx 'MPDASH_INSTANCE=shop2' "$etc/cron.d/mpdash-watchdog-shop2"
echo 20971520 >"$fx/df_kb"; run shop2 watchdog.sh || true
if ! running mpdash-shop2 | grep -q worker && running mpdash | grep -q worker; then ok "F15 the watchdog of B stops the worker of B only"; else bad "F15"; cat "$fx/out"; fi
echo 104857600 >"$fx/df_kb"
# A's scripts in a directory of its own choice: its unit file says so, and the byte-identical unit and cron file carry no name.
start_host; put_code mpdash; mkdir -p "$tmp/opt"; rm -rf "$tmp/opt/a"; mv "$srv/mpdash/src" "$tmp/opt/a"
"$tmp/opt/a/deploy/shared/up.sh" --images "$srv/mpdash/images/mpdash-app-t1.tar" --web-domain mpdash.seller.test --mcp-domain mcp.mpdash.seller.test >"$fx/out" 2>&1 || { bad "F16 setup"; tail -n 5 "$fx/out"; }
put_code shop2; shop2; must first_up shop2; nobody; rm -r "$fx/ipt"
check "F16 A installed from another directory still boots next to B" boot mpdash-fw.service
refused "F17 one code directory serves one instance" "belong to instance 'mpdash'" with MPDASH_INSTANCE=shop3 MPDASH_PORT_BASE=18330 -- env "$tmp/opt/a/deploy/shared/up.sh" 2>"$fx/out"

# --- demo mode -------------------------------------------------------------------------------------------------
keys() { for f in wildberries-api.key ozon-seller-api.env ozon-performance-api.env; do "$1" "$f"; done; }
hide() { mv "$srv/mpdash-demo1/secrets/$1" "$fx/key-$1"; }
show() { mv "$fx/key-$1" "$srv/mpdash-demo1/secrets/$1"; }
start_host; put_code mpdash; first_a
put_code demo1; keys hide
export MPDASH_INSTANCE=demo1 MPDASH_PORT_BASE=18320
refused "D1 without keys and without MPDASH_DEMO: refused as before" 'owner secret wildberries-api.key missing' first_up demo1
export MPDASH_DEMO=1
check "D2 MPDASH_DEMO=1 without marketplace keys: installed, smoke PASS" first_up demo1
nobody
D="$srv/mpdash-demo1"
check "D3 no worker; bot, web, api and the rest run" [ "$(running mpdash-demo1)" = "mpdash-demo1-api-1 mpdash-demo1-api-gw-1 mpdash-demo1-auth-1 mpdash-demo1-bot-1 mpdash-demo1-db-1 mpdash-demo1-rest-1 mpdash-demo1-web-1 " ]
check "D4 caddy-add and smoke --caddy without settings" run demo1 caddy-add.sh --add-import
check "D4b" run demo1 smoke.sh --caddy
snap mpdash >"$tmp/A"
check "D4c smoke says that it is the demo, and does not ask the worker" said 'demo'
if grep -qE 'FAIL|wildberries-api' "$fx/out"; then bad "D4d"; else ok "D4d nothing about the worker or its keys"; fi
check "D5 the watchdog has nothing to say" run demo1 watchdog.sh
[ ! -s "$D/state/watchdog.log" ] && [ ! -e "$D/state/watchdog.stopped" ] && ok "D5b no flag, no log line" || bad "D5b"
sed -i.bak 's/^MPDASH_MCP_ALLOWED_USERS=$/MPDASH_MCP_ALLOWED_USERS=u1/' "$D/secrets/stack.env"
check "D6 an update without settings stays in the demo, with MCP" run demo1 up.sh
check "D6b" [ "$(running mpdash-demo1 | grep -c 'mcp' )$(running mpdash-demo1 | grep -c worker || true)" = 10 ]
cp "$D/state/instance" "$fx/record"; rm "$D/state/instance"
check "D7 the record lost: still the demo" run demo1 up.sh
check "D7b" [ "$(running mpdash-demo1 | grep -c worker || true)" = 0 ]
keys show
check "D8 keys in place do not start the worker by themselves" run demo1 up.sh
check "D8b" [ "$(running mpdash-demo1 | grep -c worker || true)" = 0 ]
MPDASH_WORKER_REPLICAS=1 docker compose -p mpdash-demo1 -f "$D/src/deploy/shared/compose.yml" --env-file "$D/secrets/stack.env" up -d worker
refused "D9 a worker forced by hand into the demo: smoke FAIL" 'FAIL .*worker' run demo1 smoke.sh
refused "D9b up.sh refuses it before any change (its container is not recorded)" 'not recorded' run demo1 up.sh
docker rm -f "$(docker ps -q --filter label=com.docker.compose.project=mpdash-demo1 --filter label=com.docker.compose.service=worker)"
snap demo1 >"$tmp/D"
refused "D10 MPDASH_DEMO=0 on a demo database: refused, the command is named" 'leave-demo.sh' with MPDASH_DEMO=0 -- run demo1 up.sh
refused "D11 MPDASH_DEMO=1 on an install with real data: refused" 'real data' with MPDASH_DEMO=1 -- run mpdash up.sh
refused "D12 leave-demo.sh on an install with real data: refused" 'not a demo' run mpdash leave-demo.sh
keys hide
refused "D13 leave-demo.sh without the marketplace keys: refused" 'wildberries-api.key' run demo1 leave-demo.sh
keys show
unchanged "D14 after the refusals the demo is unchanged" demo1 "$tmp/D"
unchanged "D14b and A" mpdash "$tmp/A"
# Leaving: the demo database is put aside whole, the real one starts empty.
echo demo >"$D/data/db/demo-row"; echo dump >"$D/backups/pre-migrate-x.dump"
docker compose -p mpdash-demo1 -f "$D/src/deploy/shared/compose.yml" --env-file "$D/secrets/stack.env" stop web
check "D15 leave-demo.sh" run demo1 leave-demo.sh
aside="$(find "$D" -name demo-row)"
if [ ! -e "$D/data/db/demo-row" ] && [ ! -e "$D/data/db/PG_VERSION" ] && [ -n "$aside" ] && [ -z "$(running mpdash-demo1)" ] && [ -z "$(find "$D/backups" -maxdepth 1 -type f)" ] && grep -qx 'MPDASH_DEMO=0' "$D/state/instance"; then
  ok "D15b demo database and dumps put aside, nothing deleted, no container left"
else bad "D15b $aside"; cat "$fx/out"; fi
check "D16 up.sh then starts an empty database with the worker" run demo1 up.sh
check "D16b" [ "$(running mpdash-demo1 | grep -c worker)" = 1 ]
[ ! -e "$D/data/db/demo-row" ] && ok "D16c no demo data in it" || bad "D16c"
refused "D17 and the way back is closed" 'real data' with MPDASH_DEMO=1 -- run demo1 up.sh
unchanged "D18 leaving the demo of one instance: A unchanged" mpdash "$tmp/A"
# Interrupted half way: the database is aside, the record still says demo.
start_host; put_code demo1; with MPDASH_INSTANCE=demo1 MPDASH_PORT_BASE=18320 MPDASH_DEMO=1 -- must first_up demo1
echo demo >"$D/data/db/demo-row"; chmod 500 "$D/data/db-config"; touch "$fx/mv-fail"
shim mv <<'EOF'
#!/bin/sh
case "$*" in *db-config*) [ ! -f "$FX/mv-fail" ] || exit 1 ;; esac
exec /bin/mv "$@"
EOF
if run demo1 leave-demo.sh; then bad "D19 setup"; else ok "D19 leave-demo.sh interrupted half way: an error"; fi
check "D19b the install is still the demo: no worker can start" grep -qx 'MPDASH_DEMO=1' "$D/state/instance"
rm "$fx/mv-fail" "$bin/mv"; hash -r; chmod 700 "$D/data/db-config"
check "D20 repeat: finishes" run demo1 leave-demo.sh
check "D20b" grep -qx 'MPDASH_DEMO=0' "$D/state/instance"
[ ! -e "$D/data/db/demo-row" ] && [ -n "$(find "$D" -name demo-row)" ] && ok "D20c the demo database is aside exactly once" || bad "D20c"
# The install without a name can be a demo too.
start_host; put_code mpdash; rm "$srv"/mpdash/secrets/ozon-seller-api.env "$srv"/mpdash/secrets/ozon-performance-api.env "$srv"/mpdash/secrets/wildberries-api.key
check "D21 MPDASH_DEMO=1 for the install without a name" with MPDASH_DEMO=1 -- first_up mpdash
check "D21b no worker, also after an update without settings" run mpdash up.sh
check "D21c" [ "$(running mpdash | grep -c worker || true)" = 0 ]
start_host; put_code mpdash; check "N17 MPDASH_PORT_BASE alone moves the ports of the install without a name" with MPDASH_PORT_BASE=18340 -- first_up mpdash
check "N17b" grep -q '127.0.0.1:18341:8080' "$fx/rendered-mpdash.yml"

# --- over all runs of this file ---------------------------------------------------------------------------------
fresh_calls
if grep -E '^systemctl stop ' "$all_calls" | grep -vE ' mpdash-fw(-[a-z0-9]+)?\.service$' || grep -E '^systemctl (restart|try-restart|reload-or-restart|kill)|^systemctl (start|reload) docker|^docker (system|volume|builder|container) |prune|^docker (image rm|rmi) (-f|--force)' "$all_calls"; then bad "A9 a daemon-wide call (above)"; else ok "A9 in $(wc -l <"$all_calls" | tr -d ' ') calls: no restart or stop of Docker or Caddy, no prune, no forced image removal"; fi
doc="$repo/docs/deploy-shared.md"
if grep -q 'MPDASH_INSTANCE=shop2' "$doc" && grep -q 'MPDASH_PORT_BASE=18310' "$doc" && grep -q 'leave-demo.sh' "$doc" && grep -q 'MPDASH_DEMO=1' "$doc"; then ok "R1 runbook: second install, demo and leaving it"; else bad "R1 runbook"; fi
finish test-instances
