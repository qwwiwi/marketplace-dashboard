#!/usr/bin/env bash
# MPDASH_OZON_SOURCE=ingest (docs/ozon-ingest.md) on the fake host of fake-host.sh:
#   I  the worker gets the outbox read-only and its group, no Ozon key file and no way out
#   S  smoke.sh: a worker that reaches the internet or cannot read the outbox is a FAIL
#   W  the source changes both ways with up.sh
#   E  wrong settings: refused before anything changes, the watchdog and rollback.sh go on
#
# Usage: deploy/shared/tests/test-ozon-ingest.sh
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015,SC2016
set -euo pipefail
# shellcheck source=deploy/shared/tests/fake-host.sh
source "$(dirname "${BASH_SOURCE[0]}")/fake-host.sh"

M="$srv/mpdash"
box="$srv/collector/outbox"
# worker KEY – what the worker container runs with.
worker() {
  python3 -I -c 'import json, sys
for c in json.load(open(sys.argv[1]))["containers"]:
    if c["service"] == "worker": print(c["config"].get(sys.argv[2], ""))' "$fx/docker.json" "$1"
}
secrets() { python3 -I -c 'import ast, sys; print(" ".join(f.split("/")[-1] for f in ast.literal_eval(sys.argv[1])))' "$(worker secrets)"; }
set_line() { sed -i.bak "/^$1=/d" "$M/secrets/stack.env"; rm "$M/secrets/stack.env.bak"; echo "$1=$2" >>"$M/secrets/stack.env"; }
put_box() { mkdir -p "$box"; chmod 750 "$box"; echo '{}' >"$box/a.json"; }
no_keys() { rm -f "$M/secrets/wildberries-api.key" "$M/secrets/ozon-seller-api.env" "$M/secrets/ozon-performance-api.env"; }
new_install() { start_host; put_code mpdash; no_keys; put_box; }
ingest_up() { with MPDASH_MARKETPLACES=ozon MPDASH_OZON_SOURCE=ingest MPDASH_OUTBOX_HOST_DIR="$box" "$@" -- first_up mpdash; }
mkdir -p "$tmp/g"; gid="$(python3 -I -c 'import os, sys; print(os.stat(sys.argv[1]).st_gid)' "$tmp/g")"

# --- I: a new install -------------------------------------------------------------------------
new_install
check "I1 no marketplace key file at all: installed, smoke PASS" ingest_up MPDASH_OZON_ACCOUNT_KEY=shop-1
check "I2 the worker has its database password and no key file" [ "$(secrets)" = db-mpdash_sync.password ]
check "I3 it is on the internal network only" [ "$(worker networks)" = "['internal']" ]
check "I4 the outbox is mounted read-only" [ "$(worker outbox)" = "$box:/outbox:ro" ]
check "I5 with the group of the outbox" [ "$(worker group)" = "$gid" ]
check "I6 the source and the cabinet reach the worker" [ "$(worker source)" = "ingest shop-1" ]
check "I7 stack.env keeps the choice" grep -qx MPDASH_OZON_SOURCE=ingest "$M/secrets/stack.env"
check "I7b" grep -qx "MPDASH_OUTBOX_HOST_DIR=$box" "$M/secrets/stack.env"
check "I8 an update without settings: the same" run mpdash up.sh
check "I8b" [ "$(worker outbox)$(secrets)" = "$box:/outbox:rodb-mpdash_sync.password" ]
check "I9 bot-up.sh works" run mpdash bot-up.sh

# --- S: smoke.sh --------------------------------------------------------------------------------
check "S1 smoke PASS" run mpdash smoke.sh
check "S1b no way out is what it wants" said 'OK .*worker: no way out'
check "S1c and a readable outbox" said 'OK .*worker reads the outbox'
echo yes >"$fx/worker-out"
refused "S2 the worker reaches the internet: FAIL" 'FAIL .*worker: .*no way out' run mpdash smoke.sh
rm "$fx/worker-out"; echo yes >"$fx/outbox-denied"
refused "S3 the worker cannot read the outbox: FAIL" 'FAIL .*outbox' run mpdash smoke.sh
rm "$fx/outbox-denied"

# --- W: the other source and back -----------------------------------------------------------------
set_line MPDASH_OZON_SOURCE api
refused "W1 api again without the keys: refused" 'owner secret ozon-seller-api.env missing' run mpdash up.sh
for f in ozon-seller-api.env ozon-performance-api.env; do echo key >"$M/secrets/$f"; chmod 600 "$M/secrets/$f"; chown 10001:10001 "$M/secrets/$f"; done
check "W2 with the keys" run mpdash up.sh
check "W2b the worker as it always was" [ "$(secrets)|$(worker outbox)" = "db-mpdash_sync.password null ozon-seller-api.env ozon-performance-api.env|" ]
check "W2c smoke asks Ozon" said 'OK .*worker egress: TCP 443 to Ozon$'
set_line MPDASH_OZON_SOURCE ingest
check "W3 and back" run mpdash up.sh
check "W3b" [ "$(secrets)|$(worker outbox)" = "db-mpdash_sync.password|$box:/outbox:ro" ]

# --- E: wrong settings ----------------------------------------------------------------------------
snap mpdash >"$tmp/A"
refused "E1 another source in the shell than in stack.env: refused" 'STOP: MPDASH_OZON_SOURCE.*unset.*Nothing changed' with MPDASH_OZON_SOURCE=api -- run mpdash up.sh
snap mpdash | cmp -s "$tmp/A" - && ok "E1b nothing changed" || bad "E1b"
set_line MPDASH_OZON_SOURCE files
refused "E2 an unknown source" 'STOP: MPDASH_OZON_SOURCE.*api.*ingest.*Nothing changed' run mpdash up.sh
set_line MPDASH_OZON_SOURCE ingest
mv "$box" "$box.away"
refused "E3 the directory is gone" 'STOP: MPDASH_OUTBOX_HOST_DIR.*Nothing changed' run mpdash up.sh
check "E3b the watchdog still works" run mpdash watchdog.sh
echo 20971520 >"$fx/df_kb"; run mpdash watchdog.sh || true; echo 104857600 >"$fx/df_kb"
check "E3c and stops the worker on a full disk" [ "$(running mpdash | grep -c worker || true)" = 0 ]
check "E3d rollback.sh too" run mpdash rollback.sh
new_install
refused "E4 both marketplaces: the worker would need a way out" 'STOP: MPDASH_OZON_SOURCE=ingest.*MPDASH_MARKETPLACES=ozon.*Nothing changed' \
  with MPDASH_OZON_SOURCE=ingest MPDASH_OUTBOX_HOST_DIR="$box" -- first_up mpdash
refused "E5 no directory given" 'STOP: MPDASH_OUTBOX_HOST_DIR.*Nothing changed' with MPDASH_MARKETPLACES=ozon MPDASH_OZON_SOURCE=ingest -- first_up mpdash
refused "E6 a relative path" 'STOP: MPDASH_OUTBOX_HOST_DIR.*Nothing changed' ingest_up MPDASH_OUTBOX_HOST_DIR=outbox
refused "E7 a cabinet name that breaks stack.env" 'STOP: MPDASH_OZON_ACCOUNT_KEY.*Nothing changed' ingest_up MPDASH_OZON_ACCOUNT_KEY='a b'
chmod 700 "$box"
refused "E8 the group may not read the directory" 'STOP: .*group.*Nothing changed' ingest_up MPDASH_DEMO=0
check "E9 nothing was installed" [ ! -e "$M/state" ]

finish test-ozon-ingest
