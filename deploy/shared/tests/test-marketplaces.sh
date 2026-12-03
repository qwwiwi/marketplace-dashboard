#!/usr/bin/env bash
# MPDASH_MARKETPLACES as a setting of the install, on the fake host of fake-host.sh:
#   K  a disabled marketplace needs no key file; an install with both needs all of them
#   P  smoke.sh asks only the hosts of the enabled marketplaces, none in a demo
#   C  the list changes for all services at once (up.sh), never for one of them
#   V  a broken list or another one in the shell: refused, the watchdog goes on
#   D  an Ozon-only demo as a second install, and leaving it
#
# Usage: deploy/shared/tests/test-marketplaces.sh
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015,SC2016
set -euo pipefail
# shellcheck source=deploy/shared/tests/fake-host.sh
source "$(dirname "${BASH_SOURCE[0]}")/fake-host.sh"

# lists PROJECT – the marketplaces each container runs with: "api=ozon bot=ozon ...".
lists() {
  python3 -I -c 'import json, sys
for c in sorted(json.load(open(sys.argv[1]))["containers"], key=lambda c: c["service"]):
    if c["project"] == sys.argv[2] and c["config"]["marketplaces"]: print(c["service"] + "=" + c["config"]["marketplaces"], end=" ")' "$fx/docker.json" "$1"
}
# mounted PROJECT – the key files of the worker.
mounted() {
  python3 -I -c 'import json, sys
for c in json.load(open(sys.argv[1]))["containers"]:
    if c["project"] == sys.argv[2] and c["service"] == "worker": print(" ".join(f.split("/")[-1] for f in c["config"]["secrets"][1:]))' "$fx/docker.json" "$1"
}
all_run() { echo "api=$1 bot=$1 mcp=$1 web=$1 worker=$1 "; }
# choose NAME LIST – what the operator writes into stack.env.
choose() { sed -i.bak "s/^MPDASH_MARKETPLACES=.*/MPDASH_MARKETPLACES=$2/" "$(root_of "$1")/secrets/stack.env"; rm "$(root_of "$1")/secrets/stack.env.bak"; }
with_mcp() { sed -i.bak 's/^MPDASH_MCP_ALLOWED_USERS=$/MPDASH_MCP_ALLOWED_USERS=u1/' "$(root_of "$1")/secrets/stack.env"; rm "$(root_of "$1")/secrets/stack.env.bak"; }
no_key() { local r="$1" f; shift; for f in "$@"; do rm "$(root_of "$r")/secrets/$f"; done; }
put_key() { echo key >"$(root_of "$1")/secrets/$2"; chmod 600 "$(root_of "$1")/secrets/$2"; chown 10001:10001 "$(root_of "$1")/secrets/$2"; }
O="$srv/mpdash-oz" M="$srv/mpdash"

# --- K, P: one marketplace, second install ----------------------------------------------------------------------
start_host; put_code mpdash; first_a
snap mpdash >"$tmp/A"
put_code oz; no_key oz wildberries-api.key
export MPDASH_INSTANCE=oz MPDASH_PORT_BASE=18310
refused "K1 both marketplaces, no Wildberries key: refused as before" 'owner secret wildberries-api.key missing' first_up oz
export MPDASH_MARKETPLACES=ozon
echo wildberries >"$fx/down"   # P1 in the same run: Wildberries does not answer
check "K2 Ozon only, no Wildberries key file: installed, smoke PASS" first_up oz
nobody; unset MPDASH_MARKETPLACES
if said 'owner secret wildberries|WB'; then bad "K2b Wildberries named"; grep -E 'wildberries|WB' "$fx/out"; else ok "K2b no word of Wildberries"; fi
check "P1 Wildberries out of reach: smoke of the Ozon-only install asks only Ozon" said 'OK .*worker egress: TCP 443 to Ozon$'
check "K3 no placeholder in its place" [ ! -e "$O/secrets/wildberries-api.key" ]
check "K3b the worker mounts the Ozon keys and nothing for Wildberries" [ "$(mounted mpdash-oz)" = "null ozon-seller-api.env ozon-performance-api.env" ]
check "K3c every service has the list" [ "$(lists mpdash-oz)" = "api=ozon bot=ozon web=ozon worker=ozon " ]
check "K4 stack.env and the record of the install have the list" grep -qx MPDASH_MARKETPLACES=ozon "$O/secrets/stack.env" "$O/state/instance"
check "K4b once" [ "$(grep -c MPDASH_MARKETPLACES "$O/secrets/stack.env")" = 1 ]
check "K5 an update without settings: the same" run oz up.sh
check "K5b" [ "$(lists mpdash-oz)" = "api=ozon bot=ozon web=ozon worker=ozon " ]
docker compose -p mpdash-oz -f "$O/src/deploy/shared/compose.yml" --env-file "$O/secrets/stack.env" up -d worker && ok "K5c docker compose by hand asks for no Wildberries file either" || bad "K5c"
check "K6 bot-up.sh works" run oz bot-up.sh
refused "P2 the install with both still needs Wildberries to answer" 'FAIL .*worker egress' run mpdash smoke.sh
echo ozon >"$fx/down"
refused "P3 Ozon out of reach: smoke of the Ozon-only install FAIL" 'FAIL .*worker egress' run oz smoke.sh
rm "$fx/down"
check "P4 both answer: the line of the install with both is as it was" run mpdash smoke.sh
check "P4b" said 'OK .*worker egress: TCP 443 to WB and Ozon$'
no_key oz ozon-performance-api.env
refused "K7 a key of the enabled marketplace is still needed" 'owner secret ozon-performance-api.env missing' run oz up.sh
unchanged "K8 the neighbour with both is unchanged" mpdash "$tmp/A"
start_host; put_code oz; no_key oz ozon-seller-api.env ozon-performance-api.env; echo ozon >"$fx/down"
check "K9 Wildberries only: no Ozon key files, Ozon not asked" with MPDASH_INSTANCE=oz MPDASH_PORT_BASE=18310 MPDASH_MARKETPLACES=wb -- first_up oz
check "K9b" [ "$(mounted mpdash-oz)" = "wildberries-api.key null null" ]
start_host; put_code mpdash; no_key mpdash wildberries-api.key
check "K10 the install without a name, Ozon only" with MPDASH_MARKETPLACES=ozon -- first_up mpdash
check "K10b and its update" run mpdash up.sh
check "K10c" [ "$(lists mpdash)$(mounted mpdash)" = "api=ozon bot=ozon web=ozon worker=ozon null ozon-seller-api.env ozon-performance-api.env" ]
start_host; put_code mpdash; no_key mpdash wildberries-api.key
sed -i.bak 's/^MPDASH_MARKETPLACES=.*/MPDASH_MARKETPLACES=ozon/' "$M/src/deploy/shared/env.example"
check "K11 the list in env.example of one's own copy works without a variable" first_up mpdash
check "K11b" [ "$(lists mpdash)" = "api=ozon bot=ozon web=ozon worker=ozon " ]
# Cut off before stack.env exists, repeated from a new shell.
start_host; put_code oz; no_key oz wildberries-api.key
cp "$bin/node" "$fx/node"; printf '#!/bin/sh\n[ "$1" != -v ] || { echo v22.18.0; exit 0; }\nexit 1\n' >"$bin/node"
if with MPDASH_INSTANCE=oz MPDASH_PORT_BASE=18310 MPDASH_MARKETPLACES=ozon -- first_up oz || [ -e "$O/secrets/stack.env" ]; then bad "K12 setup"; fi
cp "$fx/node" "$bin/node"
check "K12 first start cut off before stack.env: the record keeps the list" first_up oz
check "K12b" [ "$(lists mpdash-oz)" = "api=ozon bot=ozon web=ozon worker=ozon " ]

# --- C: the list changes for all services at once -----------------------------------------------------------------
start_host; put_code mpdash; first_a; with_mcp mpdash; must run mpdash up.sh
check "C1 both by default" [ "$(lists mpdash)" = "$(all_run wb,ozon)" ]
check "C1b and no record: the install without a name stays as it was" [ ! -e "$M/state/instance" ]
choose mpdash ozon; snap mpdash >"$tmp/A"
refused "C2 bot-up.sh after a change of the list: refused, up.sh is named" "STOP: .*'wb,ozon'.*'ozon'.*up\.sh" run mpdash bot-up.sh
unchanged "C2b nothing changed" mpdash "$tmp/A"
refused "C3 smoke.sh says it too" "FAIL .*'wb,ozon'.*'ozon'.*up\.sh" run mpdash smoke.sh
: >"$fx/migrate-fail-mpdash"
if run mpdash up.sh; then bad "C4 setup"; fi
check "C4 up.sh stopped at the migrations: the previous services run with the old list" [ "$(lists mpdash)" = "$(all_run wb,ozon)" ]
refused "C4b and bot-up.sh still refuses" 'up\.sh' run mpdash bot-up.sh
rm "$fx/migrate-fail-mpdash"
no_key mpdash wildberries-api.key
check "C5 up.sh changes it" run mpdash up.sh
check "C5b for every service that reads it" [ "$(lists mpdash)" = "$(all_run ozon)" ]
check "C5c bot-up.sh works again" run mpdash bot-up.sh
snap mpdash >"$tmp/A"; choose mpdash wb,ozon
refused "C6 back to both without the Wildberries key: refused" 'owner secret wildberries-api.key missing' run mpdash up.sh
check "C6b the services run on" [ "$(lists mpdash)" = "$(all_run ozon)" ]
put_key mpdash wildberries-api.key
check "C7 with the key" run mpdash up.sh
check "C7b every service has both, the worker its key file" [ "$(lists mpdash)$(mounted mpdash)" = "$(all_run wb,ozon)wildberries-api.key ozon-seller-api.env ozon-performance-api.env" ]
# A change that broke off while the services were recreated, then taken back.
choose mpdash ozon; echo web >"$fx/up-fail-mpdash"
if run mpdash up.sh; then bad "C8 setup"; fi
rm "$fx/up-fail-mpdash"; choose mpdash wb,ozon
refused "C8 a change that broke off half-way: no single service until up.sh is through" 'not finished.*up\.sh' run mpdash bot-up.sh
check "C8b up.sh repairs it" run mpdash up.sh
check "C8c" run mpdash bot-up.sh
# Cut off after the other services were recreated and before the bot was: it still has the old list.
choose mpdash ozon; mv "$bin/docker" "$bin/docker.real"
shim docker <<'CUT'
#!/bin/sh
case "$*" in compose*" up "*" bot") kill -9 "$PPID"; exit 1 ;; esac
exec "$0.real" "$@"
CUT
if run mpdash up.sh 2>/dev/null; then bad "C12 setup"; fi
mv "$bin/docker.real" "$bin/docker"
check "C12 killed before the bot: has the old list" [ "$(lists mpdash)" = "api=ozon bot=wb,ozon mcp=ozon web=ozon worker=ozon " ]
refused "C12b smoke.sh does not call the change finished" 'FAIL .*not finished.*up\.sh' run mpdash smoke.sh
check "C12c up.sh finishes it" run mpdash up.sh
check "C12d every service has the new list" [ "$(lists mpdash)" = "$(all_run ozon)" ]
check "C12e and the record says so" grep -qx MPDASH_MARKETPLACES=ozon "$M/state/instance"
# The bot itself cannot be recreated.
choose mpdash wb,ozon; echo bot >"$fx/up-fail-mpdash"
if run mpdash up.sh; then bad "C13 setup"; fi
check "C13 the bot could not be recreated: up.sh is the next step, bot-up.sh would refuse" said 'bot did not become healthy.*then .*/up\.sh'
refused "C13b smoke.sh does not call the change finished" 'FAIL .*not finished.*up\.sh' run mpdash smoke.sh
rm "$fx/up-fail-mpdash"
check "C13c up.sh finishes it" run mpdash up.sh
check "C13d every service has both again" [ "$(lists mpdash)" = "$(all_run wb,ozon)" ]
choose mpdash 'ozon, wb'; snap mpdash >"$tmp/A"
check "C9 another order is the same list" run mpdash bot-up.sh
# state/instance lost: the next up.sh puts it back, the key of a marketplace that comes back is mounted.
choose mpdash ozon; must run mpdash up.sh; rm -f "$M/state/instance"; choose mpdash wb,ozon
check "C10 the record lost, then both again" run mpdash up.sh
check "C10b" [ "$(lists mpdash)$(mounted mpdash)" = "$(all_run wb,ozon)wildberries-api.key ozon-seller-api.env ozon-performance-api.env" ]
# A stack.env of a version without the line.
sed -i.bak '/^MPDASH_MARKETPLACES=/d' "$M/secrets/stack.env"; rm "$M/secrets/stack.env.bak"
check "C11 no line in stack.env: both" run mpdash bot-up.sh

# --- V: broken lists, another list in the shell ----------------------------------------------------------------
for v in '' yandex 'ozon,ozon' '"ozon"'; do
  start_host; put_code mpdash; first_a; choose mpdash "$v"; snap mpdash >"$tmp/A"
  refused "V1 list '$v': up.sh refuses" "STOP: MPDASH_MARKETPLACES .*wb,ozon.*Nothing changed" run mpdash up.sh
  refused "V1b '$v': bot-up.sh refuses" "STOP: MPDASH_MARKETPLACES .*Nothing changed" run mpdash bot-up.sh
  unchanged "V1c '$v': nothing changed" mpdash "$tmp/A"
done
refused "V1d preflight.sh and smoke.sh say it" 'FAIL .*MPDASH_MARKETPLACES' run mpdash preflight.sh
refused "V1e" 'FAIL .*MPDASH_MARKETPLACES' run mpdash smoke.sh
check "V2 the watchdog does its work with a broken list" run mpdash watchdog.sh
echo 20971520 >"$fx/df_kb"; run mpdash watchdog.sh || true; echo 104857600 >"$fx/df_kb"
check "V2b" [ "$(running mpdash | grep -c worker || true)" = 0 ]
check "V3 and so does rollback.sh" run mpdash rollback.sh
start_host; put_code mpdash
refused "V4 a broken variable at the first start" "STOP: MPDASH_MARKETPLACES .*Nothing changed" with MPDASH_MARKETPLACES= -- first_up mpdash
check "V4b" [ ! -e "$M/state" ]
first_a; snap mpdash >"$tmp/A"
for s in up.sh bot-up.sh; do
  refused "V5 $s with another list in the shell than in stack.env: refused" 'unset MPDASH_MARKETPLACES.*stack\.env' with MPDASH_MARKETPLACES=ozon -- run mpdash "$s"
done
unchanged "V5b nothing changed" mpdash "$tmp/A"
check "V5c the same list in the shell is fine" with MPDASH_MARKETPLACES=wb,ozon -- run mpdash up.sh

# --- D: an Ozon-only demo as a second install ---------------------------------------------------------------------
start_host; put_code mpdash; first_a; must run mpdash caddy-add.sh --add-import
snap mpdash >"$tmp/A"; fresh_calls
put_code demo; no_key demo wildberries-api.key ozon-seller-api.env ozon-performance-api.env
export MPDASH_INSTANCE=demo MPDASH_PORT_BASE=18310 MPDASH_DEMO=1 MPDASH_MARKETPLACES=ozon
check "D1 preflight and up.sh without any key" first_up demo
check "D1b" run demo caddy-add.sh
check "D1c" run demo smoke.sh --caddy
nobody; unset MPDASH_MARKETPLACES
check "D2 every service has Ozon only, no worker" [ "$(lists mpdash-demo)" = "api=ozon bot=ozon web=ozon " ]
if grep -qE 'wildberries|api-seller' "$fx/calls"; then bad "D3 a marketplace was asked"; else ok "D3 no check asks a marketplace"; fi
unchanged "D4 the first install is unchanged" mpdash "$tmp/A"
refused "D5 leave-demo.sh without the Ozon keys: refused" 'ozon-seller-api.env' run demo leave-demo.sh
put_key demo ozon-seller-api.env; put_key demo ozon-performance-api.env
check "D6 leave-demo.sh with the Ozon keys only" run demo leave-demo.sh
check "D6b then up.sh" run demo up.sh
check "D6c" [ "$(lists mpdash-demo)" = "api=ozon bot=ozon web=ozon worker=ozon " ]

finish test-marketplaces
