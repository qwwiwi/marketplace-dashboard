#!/usr/bin/env bash
# Test of the Docker guard in deploy/scripts/lib.sh and of the restore drill container
# (deploy/scripts/restore-test.sh, compose mode) with a fake docker CLI: every docker
# call is recorded, so the test sees which calls happen and with which arguments.
#
# Usage: deploy/tests/test-docker-scripts.sh
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# Shims written with printf expand their own variables at run time.
# shellcheck disable=SC2015,SC2016
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
scripts="$here/../scripts"
command -v python3 >/dev/null 2>&1 || { echo "SKIP: python3 not installed"; exit 0; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-docker.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/xdg" "$tmp/other" "$tmp/backups"
chmod 700 "$tmp/xdg"
python3 -I -c 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])' "$tmp/xdg/docker.sock"
python3 -I -c 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])' "$tmp/other/docker.sock"

# Fake docker: logs argv, answers `info` as a rootless daemon, `run` consumes stdin.
cat >"$tmp/bin/docker" <<'SHIM'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_DOCKER_LOG"
if [ -n "${DOCKER_CONTEXT:-}" ]; then echo "CTX=$DOCKER_CONTEXT" >>"$FAKE_DOCKER_LOG"; fi
case "$1" in
  info) echo '["name=seccomp,profile=builtin","name=rootless"]' ;;
  run) cat >/dev/null; echo "PASS: restore drill – fake container" ;;
  compose) case " $* " in *" logs "*) cat "${FAKE_LOGS:-/dev/null}"; exit "${FAKE_LOGS_RC:-0}" ;; esac ;;
esac
SHIM
chmod +x "$tmp/bin/docker"
export FAKE_DOCKER_LOG="$tmp/docker.log"

failures=0
ok()  { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }

# guard [VAR=VALUE...] – source lib.sh in a clean env and run require_rootless_docker;
# prints the DOCKER_HOST it ended with.
guard() {
  : >"$FAKE_DOCKER_LOG"
  env -i PATH="$tmp/bin:/usr/bin:/bin" HOME="$tmp" XDG_RUNTIME_DIR="$tmp/xdg" FAKE_DOCKER_LOG="$FAKE_DOCKER_LOG" "$@" \
    bash -c 'source "$0"; require_rootless_docker; echo "host=$DOCKER_HOST context=${DOCKER_CONTEXT:-}"' "$scripts/lib.sh" \
    >"$tmp/guard.out" 2>&1
}

if guard DOCKER_HOST="unix://$tmp/xdg/docker.sock" DOCKER_CONTEXT=neighbour; then
  bad "D1 DOCKER_CONTEXT set: guard passed"
else
  grep -q 'DOCKER_CONTEXT' "$tmp/guard.out" && [ ! -s "$FAKE_DOCKER_LOG" ] \
    && ok "D1 DOCKER_CONTEXT set: refused before any docker call" || bad "D1: $(cat "$tmp/guard.out") calls: $(cat "$FAKE_DOCKER_LOG")"
fi
if guard && grep -q "^host=unix://$tmp/xdg/docker.sock context=$" "$tmp/guard.out"; then
  ok "D2 DOCKER_HOST unset: pinned to \$XDG_RUNTIME_DIR/docker.sock"
else
  bad "D2 unset DOCKER_HOST: $(cat "$tmp/guard.out")"
fi
if guard DOCKER_HOST="unix://$tmp/other/docker.sock"; then
  bad "D3 DOCKER_HOST on another socket (even an own one) passed"
else
  [ ! -s "$FAKE_DOCKER_LOG" ] && ok "D3 DOCKER_HOST other than the rootless socket refused before any docker call" \
    || bad "D3 docker called: $(cat "$FAKE_DOCKER_LOG")"
fi
if guard DOCKER_HOST="tcp://127.0.0.1:2375"; then
  bad "D4 tcp DOCKER_HOST passed"
else
  [ ! -s "$FAKE_DOCKER_LOG" ] && ok "D4 tcp DOCKER_HOST refused before any docker call" || bad "D4 docker called"
fi

# --- Restore drill container (compose mode): no writes to Docker storage, hard size cap --
printf 'fake dump' >"$tmp/backups/mpdash-20261127T000000Z.dump"
chmod 600 "$tmp/backups/mpdash-20261127T000000Z.dump"
drill() {
  : >"$FAKE_DOCKER_LOG"
  env -i PATH="$tmp/bin:/usr/bin:/bin" HOME="$tmp" XDG_RUNTIME_DIR="$tmp/xdg" FAKE_DOCKER_LOG="$FAKE_DOCKER_LOG" \
    MPDASH_DB_MODE=compose MPDASH_USER="$(id -un)" MPDASH_BACKUP_DIR="$tmp/backups" MPDASH_MIN_FREE_MB=1 "$@" \
    "$scripts/restore-test.sh" "$tmp/backups/mpdash-20261127T000000Z.dump" >"$tmp/drill.out" 2>&1
}
if drill; then
  run_line="$(grep '^run ' "$FAKE_DOCKER_LOG" || true)"
  for want in '--read-only' '--network none' '--log-driver none' '--cap-drop ALL' '--tmpfs /drill:rw,size=512m,mode=1777' '--memory 1024m' '--memory-swap 1024m'; do
    [[ " $run_line " == *" $want "* ]] && ok "D5 drill container: $want" || bad "D5 drill container lacks '$want': $run_line"
  done
  [[ " $run_line " != *" -v "* && " $run_line " != *" --volume"* && " $run_line " != *" --mount"* ]] \
    && ok "D6 drill container mounts no host path or volume" || bad "D6 mounts: $run_line"
else
  bad "D5 drill with fake docker: $(cat "$tmp/drill.out")"
fi
# A dump that does not fit the cap (4x its size) is refused before docker run.
if drill MPDASH_RESTORE_MAX_MB=0; then
  bad "D7 drill ran although the dump exceeds MPDASH_RESTORE_MAX_MB"
else
  grep -q 'MPDASH_RESTORE_MAX_MB' "$tmp/drill.out" && ! grep -q '^run ' "$FAKE_DOCKER_LOG" \
    && ok "D7 dump larger than the drill cap refused before docker run" || bad "D7: $(cat "$tmp/drill.out")"
fi
# F8: the user and the rootless daemon are checked before any file operation: run as the
# wrong user, the drill must not create (or chmod) the backup dir and never call docker.
if drill MPDASH_USER=mpdash-somebody-else MPDASH_BACKUP_DIR="$tmp/backups-new"; then
  bad "D8 drill ran as a user other than MPDASH_USER"
else
  [ ! -e "$tmp/backups-new" ] && [ ! -s "$FAKE_DOCKER_LOG" ] && grep -q 'run as mpdash-somebody-else' "$tmp/drill.out" \
    && ok "D8 wrong user refused before the backup dir is touched or docker is called" || bad "D8: $(cat "$tmp/drill.out") calls: $(cat "$FAKE_DOCKER_LOG")"
fi

# --- F1: nb-guard.sh – heavy mpdash steps stop when neighbour stalls ---------------------
mkdir -p "$tmp/nbcg"
psi() { for r in cpu io memory; do printf 'some avg10=%s avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n' "$1" >"$tmp/nbcg/$r.pressure"; done; }
touch "$tmp/secrets-dummy.env"
guard() {
  : >"$FAKE_DOCKER_LOG"
  env -i PATH="$tmp/bin:/usr/bin:/bin" HOME="$tmp" XDG_RUNTIME_DIR="$tmp/xdg" FAKE_DOCKER_LOG="$FAKE_DOCKER_LOG" \
    MPDASH_USER="$(id -un)" MPDASH_ENV_FILE="$tmp/secrets-dummy.env" MPDASH_NB_CGROUP="$tmp/nbcg" MPDASH_NB_PSI_MAX=20 \
    MPDASH_GUARD_INTERVAL=0.2 "$@" >"$tmp/guard.out" 2>&1
}
psi 1.50
if guard "$scripts/nb-guard.sh" sh -c 'sleep 0.5; echo done'; then
  grep -q '^done$' "$tmp/guard.out" && ! grep -q ' stop' "$FAKE_DOCKER_LOG" \
    && ok "G1 neighbour calm: the guarded step runs to the end, nothing stopped" || bad "G1: $(cat "$tmp/guard.out")"
else
  bad "G1 guarded step failed: $(cat "$tmp/guard.out")"
fi
# stall.sh CMD... – the step itself makes the neighbour stall (PSI 75%), then runs CMD.
printf '#!/bin/sh\nfor r in cpu io memory; do printf "some avg10=75.00 avg60=0.00 avg300=0.00 total=1\\n" >"%s/nbcg/$r.pressure"; done\nexec "$@"\n' "$tmp" >"$tmp/stall.sh"
# tree.sh LEVEL MARKER [ignore] – a chain of processes like guard -> docker CLI -> compose
# plugin: each level starts the next and waits. The last one – with TREE_STALL=<cgroup dir>
# it first makes the neighbour stall, once the whole chain exists – writes MARKER after
# TREE_SLEEP (1.5) s unless it was killed (with `ignore` it does not die from TERM).
cat >"$tmp/tree.sh" <<'TREE'
#!/bin/sh
if [ "$1" -gt 0 ]; then "$0" $(($1 - 1)) "$2" "${3:-}" & wait; exit 0; fi
[ "${3:-}" = ignore ] && trap "" TERM
if [ -n "${TREE_STALL:-}" ]; then
  for r in cpu io memory; do echo "some avg10=75.00 avg60=0.00 avg300=0.00 total=1" >"$TREE_STALL/$r.pressure"; done
fi
sleep "${TREE_SLEEP:-1.5}"; echo survived >"$2"
TREE
chmod +x "$tmp/stall.sh" "$tmp/tree.sh"
psi 1.50
start="$(date +%s)"
if guard "$scripts/nb-guard.sh" "$tmp/stall.sh" sleep 30; then bad "G2 guard let the step run although neighbour stalls"; else
  [ $(( $(date +%s) - start )) -lt 10 ] && grep -q 'compose .* stop' "$FAKE_DOCKER_LOG" && grep -q 'neighbour stall' "$tmp/guard.out" \
    && ok "G2 neighbour stall over MPDASH_NB_PSI_MAX during the step: step killed at once, mpdash stack stopped" || bad "G2: $(cat "$tmp/guard.out") calls: $(cat "$FAKE_DOCKER_LOG")"
fi
# G5: the step's grandchildren (docker CLI -> compose plugin) die too, not only its first process.
psi 1.50
rm -f "$tmp/g5.marker"
if guard TREE_STALL="$tmp/nbcg" "$scripts/nb-guard.sh" "$tmp/tree.sh" 2 "$tmp/g5.marker"; then bad "G5 guard let the step run although neighbour stalls"; else
  sleep 2
  [ ! -e "$tmp/g5.marker" ] && grep -q 'compose .* stop' "$FAKE_DOCKER_LOG" \
    && ok "G5 stall: the whole process group of the step is killed (great-grandchild like the compose plugin does not survive)" \
    || bad "G5 a process of the step survived the guard: $(cat "$tmp/guard.out")"
fi
# G6: a process that ignores TERM gets KILL after MPDASH_GUARD_KILL_WAIT; mpdash is stopped after that.
psi 1.50
rm -f "$tmp/g6.marker"
start="$(date +%s)"
if guard MPDASH_GUARD_KILL_WAIT=1 TREE_SLEEP=3 TREE_STALL="$tmp/nbcg" "$scripts/nb-guard.sh" "$tmp/tree.sh" 2 "$tmp/g6.marker" ignore; then bad "G6 guard let the step run"; else
  sleep 3
  [ ! -e "$tmp/g6.marker" ] && [ $(( $(date +%s) - start )) -lt 10 ] && grep -q 'compose .* stop' "$FAKE_DOCKER_LOG" \
    && ok "G6 a step process ignoring TERM is killed with KILL, then mpdash stopped" || bad "G6 TERM-ignoring process survived: $(cat "$tmp/guard.out")"
fi
# G7: neighbour already over the threshold – the step is not started at all.
psi 75.00
if guard "$scripts/nb-guard.sh" sh -c 'echo ran'; then bad "G7 guard started a step into a stall"; else
  ! grep -q '^ran$' "$tmp/guard.out" && grep -q 'not started' "$tmp/guard.out" \
    && ok "G7 neighbour over MPDASH_NB_PSI_MAX before the step: not started" || bad "G7: $(cat "$tmp/guard.out")"
fi
# G8: the guard itself is stopped (TERM, as on Ctrl-C or a closed ssh): the step's group goes with it.
psi 1.50
rm -f "$tmp/g8.marker"
env -i PATH="$tmp/bin:/usr/bin:/bin" HOME="$tmp" XDG_RUNTIME_DIR="$tmp/xdg" FAKE_DOCKER_LOG="$FAKE_DOCKER_LOG" \
  MPDASH_USER="$(id -un)" MPDASH_ENV_FILE="$tmp/secrets-dummy.env" MPDASH_NB_CGROUP="$tmp/nbcg" MPDASH_NB_PSI_MAX=20 \
  MPDASH_GUARD_INTERVAL=0.2 "$scripts/nb-guard.sh" "$tmp/tree.sh" 2 "$tmp/g8.marker" >"$tmp/guard.out" 2>&1 &
gpid=$!
# TERM only once the step runs (not before it started: that would test nothing).
for _ in $(seq 1 50); do grep -q 'running:' "$tmp/guard.out" 2>/dev/null && break; sleep 0.1; done
sleep 0.3
kill -TERM "$gpid" 2>/dev/null || true
wait "$gpid" 2>/dev/null || true
sleep 2
[ ! -e "$tmp/g8.marker" ] && ok "G8 guard stopped by TERM: the step's process group is killed with it" || bad "G8 step survived the stopped guard: $(cat "$tmp/guard.out")"
# G9: a shell function as the step, as bootstrap.sh runs `nb_guard compose pull` (subshell ->
# docker CLI -> plugin): the function's whole tree is killed, then mpdash stopped.
psi 1.50
rm -f "$tmp/g9.marker"
if guard TREE_STALL="$tmp/nbcg" bash -c 't="$2"; source "$1/lib.sh"; step() { "$t/tree.sh" 1 "$t/g9.marker"; }; nb_guard step' _ "$scripts" "$tmp"; then
  bad "G9 guard let a function step run although neighbour stalls"
else
  sleep 2
  [ ! -e "$tmp/g9.marker" ] && grep -q 'compose .* stop' "$FAKE_DOCKER_LOG" \
    && ok "G9 function step (like compose pull): its whole tree killed, mpdash stopped" || bad "G9: $(cat "$tmp/guard.out") calls: $(cat "$FAKE_DOCKER_LOG")"
fi
rm -f "$tmp/nbcg/io.pressure"
if guard "$scripts/nb-guard.sh" sh -c 'echo ran'; then bad "G3 guard ran without readable PSI"; else
  ! grep -q '^ran$' "$tmp/guard.out" && ok "G3 unreadable PSI of the neighbour: the step does not start (fail closed)" || bad "G3: $(cat "$tmp/guard.out")"
fi
psi 1.00
if guard MPDASH_NB_PSI_MAX= "$scripts/nb-guard.sh" true; then bad "G4 guard ran without a threshold"; else ok "G4 no MPDASH_NB_PSI_MAX: refused"; fi

# --- F9: rollback-user.sh – backup stopped first, own daemon, project mpdash, volumes kept --
mkdir -p "$tmp/cfg/systemd/user" "$tmp/ubin"
printf '#!/bin/sh\necho "systemctl $*" >>"$FAKE_DOCKER_LOG"\ncase "$*" in *is-active*) exit 3 ;; esac\nexit 0\n' >"$tmp/ubin/systemctl"
chmod +x "$tmp/ubin/systemctl"
cp "$scripts/../systemd/user/mpdash-backup.service" "$tmp/cfg/systemd/user/"
echo "# edited by hand" >"$tmp/cfg/systemd/user/mpdash-backup.timer"
: >"$FAKE_DOCKER_LOG"
if env -i PATH="$tmp/ubin:$tmp/bin:/usr/bin:/bin" HOME="$tmp" XDG_RUNTIME_DIR="$tmp/xdg" XDG_CONFIG_HOME="$tmp/cfg" \
     FAKE_DOCKER_LOG="$FAKE_DOCKER_LOG" MPDASH_USER="$(id -un)" MPDASH_ENV_FILE="$tmp/secrets-dummy.env" DOCKER_CONTEXT=neighbour \
     "$scripts/rollback-user.sh" >"$tmp/rb.out" 2>&1; then
  down="$(grep -n ' down$' "$FAKE_DOCKER_LOG" | head -1)"
  timer="$(grep -n 'systemctl --user disable --now mpdash-backup.timer' "$FAKE_DOCKER_LOG" | cut -d: -f1)"
  svc="$(grep -n 'systemctl --user stop mpdash-backup.service' "$FAKE_DOCKER_LOG" | cut -d: -f1)"
  [[ "$down" == *"compose --project-directory "*" --project-name mpdash --profile admin down" ]] \
    && [ -n "$timer" ] && [ -n "$svc" ] && [ "$timer" -lt "${down%%:*}" ] && [ "$svc" -lt "${down%%:*}" ] \
    && ok "R-U1 timer and running backup stopped before 'compose --project-name mpdash --profile admin down'" \
    || bad "R-U1 order/args: $(cat "$FAKE_DOCKER_LOG")"
  ! grep -qE ' down .*(-v|--volumes|--rmi)|--volumes| -v( |$)' "$FAKE_DOCKER_LOG" && ok "R-U2 compose down keeps volumes (no -v, no --rmi)" || bad "R-U2: $(grep down "$FAKE_DOCKER_LOG")"
  ! grep -q '^CTX=' "$FAKE_DOCKER_LOG" && ok "R-U3 DOCKER_CONTEXT unset: docker only on the own rootless socket" || bad "R-U3 docker saw a context"
  [ ! -e "$tmp/cfg/systemd/user/mpdash-backup.service" ] && [ -e "$tmp/cfg/systemd/user/mpdash-backup.timer" ] \
    && ok "R-U4 only the unit equal to the repo copy removed, the edited one kept" || bad "R-U4 user units"
else
  bad "R-U1 rollback-user failed: $(cat "$tmp/rb.out")"
fi

# --- F6: check-logs.sh – secrets in container logs; a failed read is a FAIL ---------------
mkdir -p "$tmp/secrets"
printf 'POSTGRES_PASSWORD=pgpw%s\nJWT_SECRET=jwt%s\nANON_KEY=eyJanon%s\nDISABLE_SIGNUP=true\n' \
  "$RANDOM$RANDOM" "$RANDOM$RANDOM" "$RANDOM$RANDOM" >"$tmp/secrets/supabase.env"
printf 'rolepw%s' "$RANDOM$RANDOM" >"$tmp/secrets/db-mpdash_read.password"
pg_pw="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$tmp/secrets/supabase.env")"
role_pw="$(cat "$tmp/secrets/db-mpdash_read.password")"
logs() {
  : >"$FAKE_DOCKER_LOG"
  env -i PATH="$tmp/bin:/usr/bin:/bin" HOME="$tmp" XDG_RUNTIME_DIR="$tmp/xdg" FAKE_DOCKER_LOG="$FAKE_DOCKER_LOG" \
    MPDASH_USER="$(id -un)" MPDASH_SECRETS_DIR="$tmp/secrets" MPDASH_ENV_FILE="$tmp/secrets/supabase.env" \
    FAKE_LOGS="$tmp/fake.logs" "$@" "$scripts/check-logs.sh" synthetic-token-123 >"$tmp/logs.out" 2>&1
}
printf 'db  | database system is ready to accept connections\nauth | started\n' >"$tmp/fake.logs"
logs && grep -q '^LOGS: PASS' "$tmp/logs.out" && ! grep -qF -e "$pg_pw" -e "$role_pw" "$tmp/logs.out" \
  && ok "D9 clean container logs: PASS, no value printed" || bad "D9 clean logs: $(cat "$tmp/logs.out")"
for leak in "$pg_pw" "$role_pw" synthetic-token-123; do
  printf 'db | LOG:  statement: ALTER USER x WITH PASSWORD %s\n' "$leak" >"$tmp/fake.logs"
  if logs; then bad "D10 a secret in the logs passed"; else
    grep -q '^FAIL: 1 log lines contain a secret value' "$tmp/logs.out" && ! grep -qF -- "$leak" "$tmp/logs.out" \
      && ok "D10 a secret in the logs fails, the value is not printed" || bad "D10: $(cat "$tmp/logs.out")"
  fi
done
printf 'db | ready\n' >"$tmp/fake.logs"
if logs FAKE_LOGS_RC=1; then bad "D11 failed log read counted as clean"; else
  grep -q '^FAIL: logs of the compose project could not be read' "$tmp/logs.out" \
    && ok "D11 a failed log read is a FAIL, not 'no secrets'" || bad "D11: $(cat "$tmp/logs.out")"
fi

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "test-docker-scripts: PASS"
else
  echo "test-docker-scripts: FAIL ($failures)"
  exit 1
fi
