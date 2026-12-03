#!/usr/bin/env bash
# The switch demo <-> real data while something goes wrong, on the fake host of fake-host.sh:
#   F1  a `docker ps` that fails or lists nothing: no database is moved while a container is there
#   F3  the load command of docs/demo-data.md: under the deploy lock, only into a demo, not during a switch
#   F4  stack.env cannot be read or written to the end: the old file stays, whole
#   F5  source and destination on two disks: refused before anything stops; every move is on disk before the next step
#   F6  a container of somebody else that appears in the middle is never recorded as ours
#   F7  only whole batches are counted
#   C1  not enough memory or disk for real data: refused while the demo runs
#   C2  up.sh after the switch is an update, next to other installs too
#
# Usage: deploy/shared/tests/test-switch-safety.sh [F1 F3 ...]   (no argument: everything)
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015,SC2016,SC2154
set -euo pipefail
# shellcheck source=deploy/shared/tests/fake-host.sh
source "$(dirname "${BASH_SOURCE[0]}")/fake-host.sh"
# shellcheck source=deploy/shared/tests/switch-host.sh
source "$(dirname "${BASH_SOURCE[0]}")/switch-host.sh"

only=" $* "
part() { [ "$only" = "  " ] || [[ "$only" == *" $1 "* ]]; }
containers() { docker ps -aq --filter label=com.docker.compose.project=mpdash-demo | wc -l; }
nothing_changed() { unchanged "$1 – nothing changed" demo "$tmp/D"; }

# at_every_ps KIND CHECK ARGS... – the script run once per `docker ps` it makes, that one misbehaving
# (fail | empty | stranger, see fake/docker); CHECK prints what is wrong afterwards.
at_every_ps() {
  local kind="$1" check="$2" n wrong="" hits=0 out
  shift 2
  for n in $(seq 1 60); do
    back_host; echo "$n $kind" >"$fx/ps-fault"
    run demo "$@" || true
    if [ -f "$fx/ps-fault" ]; then rm "$fx/ps-fault"; break; fi
    hits=$((hits + 1))
    out="$("$check")"
    [ -z "$out" ] || wrong="$wrong $n:$out"
  done
  if [ "$hits" -ge 2 ] && [ -z "$wrong" ]; then ok "$label ($hits places)"; else bad "$label ($hits places):$wrong"; tail -n 4 "$fx/out"; fi
}
# no_live_move – a database left its place although a container of the install was there.
no_live_move() { if [ "$(containers)" -gt 0 ] && [ "$(where "$row")" != "data/db " ]; then echo moved-with-containers; fi; }
# not_adopted – the stranger is recorded as ours, or a database moved next to it.
not_adopted() {
  grep -q stranger "$D/state/docker-owned" && echo recorded
  if docker ps -aq | grep -q stranger; then no_live_move; else echo stranger-removed; fi
}

if part F1; then
live_demo; keep_host; row=demo-row
for kind in fail empty; do
  label="F1 leave-demo.sh, one docker ps: $kind"; at_every_ps "$kind" no_live_move leave-demo.sh --outbox "$box"
done
back_host; echo "1 fail" >"$fx/ps-fault"; snap demo >"$tmp/D"
refused "F1b the refusal says what failed" 'STOP: .*docker.*list' leave
nothing_changed F1b
must leave; check "F1c Docker answers again: the same command goes through" [ "$(where demo-row)$(containers)" = "demo/db 0" ]
must run demo up.sh; real_rows; keep_host; row=real-row
for kind in fail empty; do
  label="F1d return-to-demo.sh, one docker ps: $kind"; at_every_ps "$kind" no_live_move return-to-demo.sh
done
fi

if part F6; then
live_demo; keep_host; row=demo-row
label="F6 a container of somebody else appears while leave-demo.sh runs"; at_every_ps stranger not_adopted leave-demo.sh --outbox "$box"
# After our containers were removed, right before the database moves.
back_host; echo "2 stranger" >"$fx/ps-fault"; run demo leave-demo.sh --outbox "$box" || true
refused "F6b the repeat and up.sh refuse and name it" 'stranger' leave
refused "F6c" 'STOP' run demo up.sh
check "F6d it still runs" eval 'docker ps -q | grep -q stranger'
fi

if part F3; then
doc="$repo/docs/demo-data.md"
load="$(grep -m1 "^node scripts/demo-seed.ts | ssh root@<IP> '" "$doc" | sed -E "s/^[^']*'(.*)'\$/\1/; s|/srv/|$srv/|g")"
load_it() { printf 'select 1;\n' | bash -c "$load" >"$fx/out" 2>&1; }
no_psql() { if grep -q psql "$fx/calls"; then bad "$1 – no database is opened"; else ok "$1 – no database is opened"; fi; }
live_demo; lock="$tmp/lock/mpdash-demo-deploy.lock"
# While the SQL runs no other script can get the lock.
printf '#!/bin/sh\nexec 9>>"%s"\nflock -n 9 && echo free >"%s/lock-seen" || echo held >"%s/lock-seen"\n' "$lock" "$fx" "$fx" >"$fx/psql-hook"; chmod +x "$fx/psql-hook"
check "F3 the documented command loads the demo data" load_it
check "F3b and holds the deploy lock while the SQL runs" grep -qx held "$fx/lock-seen"
check "F3c the SQL reaches the database whole" grep -qx 'select 1;' "$fx/psql-stdin"
rm "$fx/psql-hook"; fresh_calls
refused "F3d nothing came over the line: refused" 'STOP: no SQL' bash -c "$load </dev/null >'$fx/out' 2>&1"; no_psql F3d
exec 5>>"$lock"; flock -n 5
refused "F3e another script works on the install: refused" 'STOP: another' load_it; no_psql F3e
exec 5>&-
echo "script leave-demo.sh" >"$D/state/switching"
refused "F3f a switch that was cut off: refused" 'STOP: leave-demo.sh was cut off' load_it; no_psql F3f
rm "$D/state/switching"; must leave
refused "F3g after leave-demo.sh: refused" 'STOP: not a demo install' load_it; no_psql F3g
must run demo up.sh; fresh_calls
refused "F3h and while real data runs" 'STOP: not a demo install' load_it; no_psql F3h
fi

if part F4; then
live_demo; keep_host
real_grep="$(PATH="${PATH#"$bin:"}" command -v grep)"; export REAL_GREP="$real_grep"
# $fx/grep-fault: a text in the arguments; that grep prints one line and fails like on a read error.
shim grep <<'EOF'
#!/bin/sh
if [ -f "$FX/grep-fault" ]; then
  case "$*" in *"$(cat "$FX/grep-fault")"*) echo "PART=1"; echo "grep: read error: Input/output error" >&2; exit 2 ;; esac
fi
exec "$REAL_GREP" "$@"
EOF
hash -r
sum="$(cksum <"$E")"; snap demo >"$tmp/D"
echo '-v ^MPDASH_OZON_SOURCE=' >"$fx/grep-fault"
refused "F4 stack.env cannot be read to the end: STOP" 'STOP: .*stack\.env' leave
check "F4b stack.env is the old one, whole" [ "$(cksum <"$E")" = "$sum" ]
check "F4c and no part of it is left next to it" [ -z "$(find "$D/secrets" -name '.stack.env.*')" ]
rm "$fx/grep-fault"; nothing_changed F4c
back_host; echo '-E ^(MPDASH_MCP' >"$fx/grep-fault"
refused "F4d the access lists cannot be read: STOP" 'STOP: .*stack\.env' leave
check "F4e the demo database did not move" [ "$(where demo-row)" = "data/db " ]
rm "$fx/grep-fault"; must leave
check "F4f the repeat keeps both lists" [ "$(sort "$D"/demo-*/access.env | tr '\n' ' ')" = "$(sort <"$tmp/kept/srv/mpdash-demo/secrets/stack.env" | "$real_grep" -E '^MPDASH_(MCP_ALLOWED_USERS|BOT_ALLOWED_TG_IDS|BOT_ADMIN_TG_IDS)=' | tr '\n' ' ')" ]
rm "$bin/grep"; hash -r
# A full disk: every byte written to the new file is refused.
back_host
real_mktemp="$(PATH="${PATH#"$bin:"}" command -v mktemp)"; export REAL_MKTEMP="$real_mktemp"
shim mktemp <<'EOF'
#!/bin/sh
case "$*" in *stack.env*) f="$("$REAL_MKTEMP" "$@")"; rm "$f"; ln -s /dev/full "$f"; echo "$f" ;; *) exec "$REAL_MKTEMP" "$@" ;; esac
EOF
hash -r
refused "F4g the disk is full: STOP" 'STOP: .*stack\.env' leave
check "F4h stack.env is the old one" [ "$(cksum <"$E")" = "$sum" ]
rm "$bin/mktemp"; hash -r
fi

if part F5; then
live_demo; keep_host; snap demo >"$tmp/D"
disk() { echo "$1" >"$fx/other-disk"; }
for d in data data/db backups; do
  back_host; disk "$D/$d"; refused "F5 $d on another disk: refused" "STOP: .*$d.*another disk.*Nothing changed" leave; nothing_changed "F5 $d"
done
back_host; echo "40 30 0:40 / $D/data/db-config rw - ext4 /dev/vda1 rw" >"$fx/mountinfo"
refused "F5b a directory that is mounted by itself, same disk" 'STOP: .*data/db-config.*another disk.*Nothing changed' leave; nothing_changed F5b
echo "40 30 0:40 / ${D}x rw - ext4 /dev/vda1 rw" >"$fx/mountinfo"; rm -f "$fx/durable"
# The order of renames and fsyncs: a moved directory is on disk in both parents before the next rename.
real_mv="$(command -v mv)"; export REAL_MV="$real_mv"
shim mv <<'EOF'
#!/bin/sh
echo "mv $*" >>"$FX/durable"
exec "$REAL_MV" "$@"
EOF
hash -r
durable() {
  python3 -I - "$fx/durable" "$D" <<'EOF'
import os, sys
root = sys.argv[2]
need, bad, moves = set(), [], 0
for line in open(sys.argv[1]):
    cmd, *args = line.split()
    args = [a for a in args if a != "-f"]
    if cmd == "sync":
        need -= set(args)
        continue
    src, dst = args[:2]
    if not dst.startswith(root):
        continue
    # Files of one directory, in any order: the two directories are synced once, after the last one.
    among = dst.endswith("/") and need <= {os.path.dirname(src), dst.rstrip("/")}
    if need and not among:
        bad.append(f"{dst} before sync of {sorted(need)}")
    moves += 1
    need |= {os.path.dirname(src), os.path.dirname(dst.rstrip("/"))} if not dst.endswith("/") else {os.path.dirname(src), dst.rstrip("/")}
if need:
    bad.append(f"at the end: {sorted(need)}")
print("; ".join(bad) or f"durable {moves >= 5}")
EOF
}
check "F5c leave-demo.sh on one disk" leave
got="$(durable 2>&1 || true)"; if [ "$got" = "durable True" ]; then ok "F5d every move is on disk before the next one"; else bad "F5d $got"; fi
must run demo up.sh; real_rows; keep_host; snap demo >"$tmp/D"
aside="$(dirname "$(dirname "$(find "$D" -name demo-row)")")"
for d in "$D/data" "$aside"; do
  disk "$d"; refused "F5e the way back, ${d#"$D/"} on another disk: refused" 'STOP: .*another disk.*Nothing changed' run demo return-to-demo.sh; nothing_changed F5e
done
rm "$fx/other-disk"; rm -f "$fx/durable"
check "F5f the way back on one disk" run demo return-to-demo.sh
got="$(durable 2>&1 || true)"; if [ "$got" = "durable True" ]; then ok "F5g every move is on disk before the next one"; else bad "F5g $got"; fi
rm "$bin/mv"; hash -r
fi

if part F7; then
counted() { python3 -I "$here/../outbox-check.py" "$box" "$(python3 -I -c 'import os, sys; print(os.stat(sys.argv[1]).st_gid)' "$box")"; }
mkdir -p "$srv"; put_box; batch 2
check "F7 two whole batches" [ "$(counted)" = 2 ]
batch 3 '{"idempotency_key":"k3'; batch 4 '[1]'; batch 5; rm "$box/5.gz"; batch 6; rm "$box/6.json"; batch 7; : >"$box/7.gz"
check "F7b a JSON that is cut off or no object, a missing or empty half: not counted" [ "$(counted)" = 2 ]
rm "$box"/[12].*; check "F7c parts only: no batch, and no refusal" [ "$(counted)" = 0 ]
rm "$box"/[0-9]*; check "F7d an empty directory as before" [ "$(counted)" = 0 ]
fi

memory() { printf 'MemTotal: 33554432 kB\nMemAvailable: %s kB\n' $(($1 * 1024)) >"$fx/meminfo"; }
if part C1; then
live_demo; keep_host; snap demo >"$tmp/D"
memory 5000; refused "C1 too little memory for real data: refused" 'STOP: .*7136 MiB.*Nothing changed' leave; nothing_changed C1
memory 7000; refused "C1b what the demo may use at most is not what it frees" 'STOP: .*7136 MiB.*Nothing changed' leave; nothing_changed C1b
# Eight containers with 100 MiB each: 7000 free now, 7800 after the stop.
echo 100MiB >"$fx/mem-usage"; check "C1c what it really uses counts as free" leave
back_host; echo 20971520 >"$fx/df_kb"
refused "C1d too little disk: refused" 'STOP: .*free on .*30 GiB.*Nothing changed' leave; nothing_changed C1d
back_host; : >"$D/state/watchdog.stopped"; snap demo >"$tmp/D"
refused "C1e the watchdog's stop flag, which up.sh would refuse" 'STOP: .*watchdog.stopped.*Nothing changed' leave; nothing_changed C1e
# A run that was cut off must be able to finish: the demo is down already.
back_host; echo "script leave-demo.sh" >"$D/state/switching"; memory 5000
check "C1f the repeat of a run that was cut off goes on" leave
fi

if part C2; then
start_host; put_code mpdash; first_a; put_code demo; no_keys; put_box
with MPDASH_INSTANCE=demo MPDASH_PORT_BASE=18310 MPDASH_DEMO=1 MPDASH_MARKETPLACES=ozon -- must first_up demo
echo demo >"$D/data/db/demo-row"; echo 36700160 >"$fx/df_kb"
check "C2 35 GiB free next to another install: leave-demo.sh" leave
check "C2b and up.sh, as for an update" run demo up.sh
check "C2c the same on the way back" run demo return-to-demo.sh
check "C2d" run demo up.sh
must run demo rollback.sh
refused "C2e after rollback.sh it is a first start again" 'FAIL .*free on .*45 GiB' run demo up.sh
fi

finish test-switch-safety
