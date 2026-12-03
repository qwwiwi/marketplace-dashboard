#!/usr/bin/env bash
# A running demo install goes over to the data of a collector and back (docs/demo-to-ingest.md), on the
# fake host of fake-host.sh, next to another install:
#   R  a missing or wrong outbox: refused, nothing changed
#   L  leave-demo.sh --outbox without any marketplace key, then up.sh: worker, smoke.sh, watchdog
#   B  return-to-demo.sh: the demo database is back, the real one is kept; and over once more
#   K  both scripts killed after every rename and before every second one: no database lost or mixed up, up.sh waits, the repeat finishes
#   A  MPDASH_OZON_SOURCE=api as it always was, with the way back
#
# Usage: deploy/shared/tests/test-demo-to-ingest.sh
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015,SC2016
set -euo pipefail
# shellcheck source=deploy/shared/tests/fake-host.sh
source "$(dirname "${BASH_SOURCE[0]}")/fake-host.sh"
# shellcheck source=deploy/shared/tests/switch-host.sh
source "$(dirname "${BASH_SOURCE[0]}")/switch-host.sh"

# mv that dies with its script (kill -9, like a power cut) at the rename number $FX/cut, before or after it.
real_mv="$(command -v mv)"
export REAL_MV="$real_mv"
shim mv <<'EOF'
#!/bin/sh
if [ -f "$FX/cut" ]; then
  read -r n when <"$FX/cut"
  if [ "$n" -le 1 ]; then
    rm "$FX/cut"
    [ "$when" = before ] || "$REAL_MV" "$@"
    kill -9 "$PPID"; exit 1
  fi
  echo "$((n - 1)) $when" >"$FX/cut"
fi
exec "$REAL_MV" "$@"
EOF
hash -r
# worker KEY – what the worker container of the demo install runs with.
worker() {
  python3 -I -c 'import json, sys
for c in json.load(open(sys.argv[1]))["containers"]:
    if c["service"] == "worker" and c["project"] == "mpdash-demo": print(c["config"].get(sys.argv[2], ""))' "$fx/docker.json" "$1"
}
recorded() { grep -qx "MPDASH_DEMO=$1" "$D/state/instance"; }

# --- R: refused, nothing changed --------------------------------------------------------------------
live_demo; snap demo >"$tmp/D"
no() { refused "$1" "STOP: .*$2.*[Nn]othing changed" "${@:3}"; unchanged "$1 – nothing changed" demo "$tmp/D"; }
no "R1 no outbox named and no keys: the keys are missing" 'ozon-seller-api.env' run demo leave-demo.sh
no "R2 the directory does not exist" MPDASH_OUTBOX_HOST_DIR run demo leave-demo.sh --outbox "$box.none"
no "R3 a relative path" MPDASH_OUTBOX_HOST_DIR run demo leave-demo.sh --outbox outbox
no "R3b an empty one" MPDASH_OUTBOX_HOST_DIR run demo leave-demo.sh --outbox ""
chmod 2700 "$box"; no "R4 the group may not read it" 'group' leave
chmod 2755 "$box"; no "R5 everybody may read it" 'chmod 2750' leave
chmod 2750 "$box"; chmod 600 "$box/1.gz"; no "R6 a file the group may not read" '1\.gz.*group' leave
put_box; echo '{"client":"shop","stub":true,"after":1}' >"$box/cursor"; no "R7 the exporter says stub" 'stub' leave
put_box; echo '{"client":"demo","stub":false}' >"$box/cursor"; no "R8 the exporter's client is demo" 'demo' leave
put_box; echo '{"cli' >"$box/cursor"; no "R8b its file cannot be read" 'cursor' leave
put_box; batch 2 '{"idempotency_key":"k2","stub":true}'; no "R9 one batch marked as stub" '2\.json.*stub' leave
put_box; batch 2 '{"idempotency_key":"k2","demo":true}'; no "R9b or as demo" '2\.json.*demo' leave
put_box; mkfifo "$box/3.json"; no "R9c a file that is none" '3\.json' leave
put_box
refused "R10 an unknown argument" '^usage' run demo leave-demo.sh --box "$box"
unchanged "R10b nothing changed" demo "$tmp/D"
no "R11 another source in the shell" 'unset MPDASH_OZON_SOURCE' with MPDASH_OZON_SOURCE=ingest -- run demo leave-demo.sh
no "R12 return-to-demo.sh on the demo" 'is the demo' run demo return-to-demo.sh
set_line MPDASH_MARKETPLACES wb,ozon; snap demo >"$tmp/D"
no "R13 a demo with both marketplaces" 'MPDASH_MARKETPLACES=ozon' leave
# Written into stack.env by hand instead of --outbox: the same checks.
set_line MPDASH_MARKETPLACES ozon; set_line MPDASH_OZON_SOURCE ingest; set_line MPDASH_OUTBOX_HOST_DIR "$box"; chmod 2700 "$box"; snap demo >"$tmp/D"
no "R14 the outbox of stack.env is checked too" 'group' run demo leave-demo.sh
chmod 2750 "$box"
check "R15 the demo with these lines updates as before" run demo up.sh
check "R15b and has no worker" [ "$(workers)" = 0 ]
check "R16 without arguments it takes the lines of stack.env" run demo leave-demo.sh

# --- L: over to the collector's data --------------------------------------------------------------
start_host; put_code mpdash; first_a; must run mpdash caddy-add.sh --add-import
live_fx="$tmp/A"; snap mpdash >"$live_fx"
put_code demo; no_keys; put_box
with MPDASH_INSTANCE=demo MPDASH_PORT_BASE=18310 MPDASH_DEMO=1 MPDASH_MARKETPLACES=ozon -- must first_up demo
must run demo caddy-add.sh; echo demo >"$D/data/db/demo-row"; echo demo >"$D/data/db-config/demo-key"
set_line MPDASH_BOT_ALLOWED_TG_IDS 100000001
kept() { { grep -E '^(MPDASH_(WEB|MCP)_DOMAIN|MPDASH_PORT_|MPDASH_EDGE_SECRET|JWT_|POSTGRES_PASSWORD|SERVICE_ROLE)' "$E" | sort; cat "$D"/secrets/*.password "$D"/secrets/*.token "$etc/caddy/sites/mpdash-demo.caddy"; } | cksum; }
before="$(kept)"
check "L1 leave-demo.sh --outbox without any key file" leave
check "L2 the source and the directory are recorded" [ "$(grep -cxE "MPDASH_OZON_SOURCE=ingest|MPDASH_OUTBOX_HOST_DIR=$box" "$E")" = 2 ]
check "L2b the demo database is put aside whole" [ "$(where demo-row)$(where demo-key)" = "demo/db demo/db-config " ]
check "L3 up.sh without settings, smoke PASS" run demo up.sh
check "L3b no way out, a readable outbox" said 'OK .*worker: no way out'
check "L3c" said 'OK .*worker reads the outbox'
check "L4 the worker runs: read-only outbox, internal network, its group, no key" \
  [ "$(workers)|$(worker outbox)|$(worker networks)|$(worker group)|$(worker secrets)" = "1|$box:/outbox:ro|['internal']|$(python3 -I -c 'import os, sys; print(os.stat(sys.argv[1]).st_gid)' "$box")|['$D/secrets/db-mpdash_sync.password']" ]
check "L5 an empty database" [ "$(where demo-row)" = "demo/db " ]
check "L6 address, domains, bot and passwords are the same" [ "$(kept)" = "$before" ]
check "L7 smoke through Caddy" run demo smoke.sh --caddy
check "L8 the watchdog has nothing to say" run demo watchdog.sh
check "L8b" [ ! -e "$D/state/watchdog.stopped" ]
echo 20971520 >"$fx/df_kb"; run demo watchdog.sh || true; echo 104857600 >"$fx/df_kb"
check "L8c a full disk stops this worker" [ "$(workers)" = 0 ]
rm "$D/state/watchdog.stopped"; must run demo up.sh
refused "L9 a second leave-demo.sh" 'not a demo.*nothing changed' leave
unchanged "L10 the other install is unchanged" mpdash "$live_fx"

# --- B: the way back --------------------------------------------------------------------------------
real_rows; set_line MPDASH_BOT_ALLOWED_TG_IDS 100000002; set_line MPDASH_MCP_ALLOWED_USERS real-user
mkdir -p "$D/demo-20200101T000000Z/db"; echo 17 >"$D/demo-20200101T000000Z/db/PG_VERSION"; snap demo >"$tmp/D"
no "B1 two demo databases: it asks which one" '--demo' run demo return-to-demo.sh
no "B1b a directory without a database" 'PG_VERSION' run demo return-to-demo.sh --demo "$D/backups"
rm -r "$D/demo-20200101T000000Z"
check "B2 return-to-demo.sh" run demo return-to-demo.sh
check "B2b the demo database, its keys are back" [ "$(where demo-row)$(where demo-key)" = "data/db data/db-config " ]
check "B2c the real ones are kept" [ "$(where real-row)$(where real-key)$(where pre-migrate-real.dump)" = "real/db real/db-config real/backups " ]
check "B2d it is the demo again, for a plain docker compose too" recorded 1
check "B2e" [ "$(grep -cxE 'MPDASH_DEMO=1|MPDASH_WORKER_REPLICAS=0' "$E")" = 2 ]
check "B2f with the access lists of the demo" [ "$(grep -cxE 'MPDASH_BOT_ALLOWED_TG_IDS=100000001|MPDASH_MCP_ALLOWED_USERS=' "$E")" = 2 ]
check "B2g those of the real one are next to its database" grep -qx MPDASH_MCP_ALLOWED_USERS=real-user "$(dirname "$(dirname "$(find "$D" -name real-row)")")/access.env"
check "B3 up.sh, smoke PASS" run demo up.sh
check "B3b the demo runs, no worker" [ "$(workers)$(running mpdash-demo | grep -c web)" = 01 ]
check "B4 address, domains, bot and passwords are still the same" [ "$(kept)" = "$before" ]
check "B5 over once more, the outbox is remembered" run demo leave-demo.sh
check "B5b" run demo up.sh
check "B5c both old databases are there, an empty one runs" [ "$(where demo-row)$(where real-row)$(workers)" = "demo/db real/db 1" ]
unchanged "B6 the other install is unchanged" mpdash "$live_fx"
# The first up.sh never ran: there is no real database yet.
live_demo; must leave
check "B7 back before up.sh ever ran" run demo return-to-demo.sh
check "B7b" run demo up.sh
check "B7c" [ "$(where demo-row)$(where pre-migrate-demo.dump)$(workers)" = "data/db backups 0" ]
rm -rf "$D"/demo-*; live_demo; must leave; must run demo up.sh; rm -rf "$D"/demo-*; snap demo >"$tmp/D"
no "B8 the demo database was deleted: refused" 'no demo database' run demo return-to-demo.sh

# --- K: killed at the renames ----------------------------------------------------------------------
# apart – no database is lost, and none is in place under the wrong record.
apart() {
  [ "$(where demo-row | wc -w)" -eq 1 ] && [ "$(where real-row | wc -w)" -eq "$1" ] || return 1
  if recorded 0; then [ "$(where demo-row)" != "data/db " ]; else [ "$(where real-row)" != "data/db " ]; fi
}
# cut_everywhere LABEL REAL_DATABASES SETUP ARGS... – the script killed at its 1st, 2nd ... rename.
cut_everywhere() {
  local label="$1" reals="$2" setup="$3" n when want wrong="" cuts=0
  shift 3
  for when in after before; do
    for n in $(if [ "$when" = after ]; then seq 1 40; else seq 2 2 40; fi); do
      "$setup"
      echo "$n $when" >"$fx/cut"
      if run demo "$@" 2>/dev/null; then rm -f "$fx/cut"; break; fi
      [ ! -f "$fx/cut" ] || { wrong="$wrong $when-$n:failed"; rm "$fx/cut"; continue; }
      cuts=$((cuts + 1))
      apart "$reals" || wrong="$wrong $when-$n:mixed"
      # Not finished: up.sh waits. (Before the first step and after the last one it may run.)
      if [ -e "$D/state/switching" ]; then
        if run demo up.sh || ! said 'STOP: .*was cut off.*[Nn]othing changed'; then wrong="$wrong $when-$n:up"; fi
      fi
      run demo "$@" || said 'not a demo|is the demo' || wrong="$wrong $when-$n:repeat"
      apart "$reals" || wrong="$wrong $when-$n:mixed-after"
      [ ! -e "$D/state/switching" ] || wrong="$wrong $when-$n:unfinished"
      if [ "$1" = leave-demo.sh ]; then
        recorded 0 && [ "$(where demo-row)$(where demo-key)$(where pre-migrate-demo.dump)" = "demo/db demo/db-config demo/backups " ] || wrong="$wrong $when-$n:end"
        want=1
      else
        recorded 1 && [ "$(where demo-row)$(where demo-key)$(where real-row)$(where real-key)$(where pre-migrate-real.dump)" = "data/db data/db-config real/db real/db-config real/backups " ] \
          && grep -qx MPDASH_WORKER_REPLICAS=0 "$E" && grep -qx MPDASH_BOT_ALLOWED_TG_IDS=100000001 "$E" || wrong="$wrong $when-$n:end"
        want=0
      fi
      # A whole up.sh takes seconds: after one cut in the middle.
      if [ "$when-$n" = after-5 ]; then run demo up.sh && [ "$(workers)" = "$want" ] || wrong="$wrong $when-$n:up-after"; fi
    done
  done
  if [ -z "$wrong" ] && [ "$cuts" -ge 12 ]; then ok "$label ($cuts cuts)"; else bad "$label ($cuts cuts):$wrong"; tail -n 6 "$fx/out"; fi
}
live_demo; keep_host
cut_everywhere "K1 leave-demo.sh killed at every step" 0 back_host leave-demo.sh --outbox "$box"
live_demo; must leave; must run demo up.sh; real_rows; keep_host
cut_everywhere "K2 return-to-demo.sh killed at every step" 1 back_host return-to-demo.sh
# The wrong script after a cut.
back_host; echo "6 after" >"$fx/cut"; run demo return-to-demo.sh 2>/dev/null || true
refused "K3 leave-demo.sh while the way back is not finished" 'STOP: return-to-demo.sh was cut off.*[Nn]othing changed' leave

# --- A: source api --------------------------------------------------------------------------------
live_demo
for f in ozon-seller-api.env ozon-performance-api.env; do echo key >"$D/secrets/$f"; chmod 600 "$D/secrets/$f"; chown 10001:10001 "$D/secrets/$f"; done
check "A1 with the keys, without arguments: as always" run demo leave-demo.sh
check "A1b" run demo up.sh
check "A1c the worker asks Ozon itself" [ "$(workers)|$(worker outbox)" = "1|" ]
check "A1d no outbox is recorded" [ "$(grep -cE '^MPDASH_(OZON_SOURCE|OUTBOX)' "$E" || true)" = 0 ]
real_rows
check "A2 the way back is the same" run demo return-to-demo.sh
check "A2b" run demo up.sh
check "A2c" [ "$(where demo-row)$(where real-row)$(workers)" = "data/db real/db 0" ]

finish test-demo-to-ingest
