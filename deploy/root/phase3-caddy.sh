#!/usr/bin/env bash
# Phase 3 of docs/deploy-rootless.md: mpdash's vhost in the SHARED Caddy. Root.
# Caddy is never restarted. A reload re-reads the whole config and closes proxied
# WebSocket connections of every site (neighbour included), so it runs only in a quiet
# window agreed with the owner, only through Caddy's own closed admin endpoint, and is
# undone automatically if neighbour does not come back exactly as before.
#
# Usage: deploy/root/phase3-caddy.sh check|apply|mpdash-check|undo-check|undo
#   check  read-only: the admin endpoint is a closed unix socket and answers; ExecReload of
#          caddy.service is `caddy reload` on that endpoint; the active config (saved to a
#          root 600 file) equals the Caddyfile on disk; a candidate copy of /etc/caddy with
#          mpdash's vhost adapts and only ADDS to the active config (caddy-config-diff.py);
#          DNS of both mpdash hosts points to this server (ACME needs it after the reload).
#   apply  check again, then (MPDASH_CADDY_WINDOW_OK=yes) write the vhost and at most one
#          import line without overwriting anything, validate, reload, and verify right
#          away: same MainPID and start time, active config = candidate, neighbour HTTP and
#          WebSocket as before – any failure -> undo and stop. Then mpdash's hosts through this
#          Caddy (127.0.0.1:443) up to MPDASH_CADDY_CERT_WAIT s while Caddy gets their
#          certificates: 503 -> OK; another HTTP status -> undo and stop; still no TLS ->
#          kept, not undone (no second reload), exit 3: run mpdash-check later.
#   mpdash-check  read-only: both mpdash hosts through this Caddy answer 503 (waits as apply).
#   undo   remove only what apply added (by hash), validate, reload, active config = saved.
set -euo pipefail

# shellcheck source=deploy/root/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

MPDASH_CADDY_DIR="${MPDASH_CADDY_DIR:-/etc/caddy}"
caddyfile="$MPDASH_CADDY_DIR/Caddyfile"
vhost="$MPDASH_CADDY_DIR/sites/mpdash.caddy"
import_line="import sites/mpdash.caddy"
mpdash_hosts=(mpdash.example.com mpdash-mcp.example.com)
work="$MPDASH_M1_DIR/caddy"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

admin_get() {  # admin_get PATH – GET on the admin endpoint, body to stdout; fails unless 200
  local out code
  # Empty Host and no Origin, as Caddy's own CLI talks to a unix admin socket (an Origin
  # such as http://127.0.0.1 is refused with 403; checked with Caddy v2.11 in the tests).
  out="$(curl -s --max-time 5 --unix-socket "$MPDASH_CADDY_ADMIN_SOCK" -H 'Host: ' \
    -w '\n%{http_code}' "http://localhost$1")" || return 1
  code="${out##*$'\n'}"
  [ "$code" = "200" ] || return 1
  printf '%s\n' "${out%$'\n'*}"
}
norm() { python3 -I -c 'import json, sys; print(json.dumps(json.load(sys.stdin), sort_keys=True))'; }
adapt() { caddy adapt --config "$1" --adapter caddyfile 2>/dev/null | norm; }
caddy_pid() { systemctl show caddy -p MainPID -p ExecMainStartTimestamp; }

do_check() {
  need MPDASH_CADDY_ADMIN_SOCK
  install -d -m 700 -- "$work"
  # 1. Admin endpoint: a unix socket of root or caddy, not writable by others, answering.
  local s="$MPDASH_CADDY_ADMIN_SOCK" meta
  if ! { [ -S "$s" ] && [ ! -L "$s" ]; }; then stop "admin endpoint $s is not a unix socket – with admin off or on TCP there is no safe reload"; fi
  meta="$(stat -c '%U %a' -- "$s")"
  if ! [[ "$meta" =~ ^(root|$MPDASH_CADDY_USER)\ [0-7]?[0-7][0-7][0-7]$ ]] || (( (8#${meta##* } & 8#002) != 0 )); then
    stop "admin socket $s: '$meta' – must belong to root or $MPDASH_CADDY_USER and not be writable by others"
  fi
  # Once mpdash is in Caddy, active.json is the baseline of undo: never overwrite it then.
  if [ -e "$vhost" ] || [ -L "$vhost" ] || grep -qF "$import_line" "$caddyfile"; then
    stop "mpdash's vhost or import is already in $MPDASH_CADDY_DIR – check/apply only before it (undo first); saved active config kept"
  fi
  admin_get /config/ | norm >"$work/active.json.new" || stop "admin endpoint $s does not return the active config"
  chmod 600 "$work/active.json.new"
  mv -f "$work/active.json.new" "$work/active.json"
  [ "$(python3 -I -c 'import json, sys; c = json.load(open(sys.argv[1])); a = c.get("admin") or {}; print("off" if a.get("disabled") else a.get("listen", ""))' "$work/active.json")" = "unix/$s" ] \
    || stop "active config does not listen for admin on unix/$s"
  # 2. ExecReload of the unit: `caddy reload` (no kill, no restart) on that endpoint.
  local er
  er="$(systemctl show caddy -p ExecReload --value)"
  if ! { [[ "$er" == *"caddy reload"* ]] && [[ "$er" == *"--config $caddyfile"* ]] \
    && [[ "$er" != *kill* ]] && [[ "$er" != *restart* ]]; }; then stop "ExecReload of caddy.service is not 'caddy reload --config $caddyfile': $er"; fi
  if [[ "$er" == *--address* ]] && [[ "$er" != *"--address unix/$s"* ]] && [[ "$er" != *"--address unix//${s#/}"* ]]; then
    stop "ExecReload uses another admin address: $er"
  fi
  # 3. The Caddyfile on disk is what runs: otherwise a reload would apply unknown changes.
  [ "$(adapt "$caddyfile")" = "$(cat "$work/active.json")" ] || stop "the active config differs from $caddyfile on disk – someone changed one of them"
  # 4. Candidate: a copy of /etc/caddy with mpdash's vhost (and the import line if needed).
  if grep -nE '^[[:space:]]*import[[:space:]]+/' "$caddyfile"; then
    stop "$caddyfile imports by absolute path – a candidate copy cannot be checked"
  fi
  rm -rf -- "$work/candidate"
  cp -a -- "$MPDASH_CADDY_DIR" "$work/candidate"
  install -d -m 755 -- "$work/candidate/sites"
  absent "$work/candidate/sites/mpdash.caddy"
  cp -- "$MPDASH_STAGE_DIR/mpdash.caddy" "$work/candidate/sites/mpdash.caddy"
  if grep -qE '^[[:space:]]*import[[:space:]]+sites/\*(\.caddy)?[[:space:]]*$' "$caddyfile"; then
    echo glob >"$work/import-mode"
  else
    echo line >"$work/import-mode"
    printf '\n%s\n' "$import_line" >>"$work/candidate/Caddyfile"
  fi
  caddy validate --config "$work/candidate/Caddyfile" --adapter caddyfile >/dev/null 2>&1 || stop "candidate config does not validate"
  adapt "$work/candidate/Caddyfile" >"$work/candidate.json"
  python3 -I "$here/caddy-config-diff.py" "$work/active.json" "$work/candidate.json" "$work/additions.jsonl" \
    || stop "candidate changes the active config – only additions of mpdash are allowed"
  chmod 600 "$work/candidate.json" "$work/additions.jsonl"
  # 5. DNS: after the reload Caddy gets the certificates of mpdash's hosts by ACME,
  #    which reaches this server by these names. Every address of both must be this server's.
  local mine h addrs a
  mine="$(ip -o addr show scope global | awk '{sub("/.*", "", $4); print $4}')" || stop "cannot list the addresses of this server (ip addr)"
  for h in "${mpdash_hosts[@]}"; do
    addrs="$(getent ahosts "$h" | awk '{print $1}' | sort -u)" || true
    [ -n "$addrs" ] || stop "DNS: $h does not resolve – Caddy could not get its certificate; set its A/AAAA to this server first"
    for a in $addrs; do
      grep -qxF -- "$a" <<<"$mine" || stop "DNS: $h -> $a, not an address of this server – Caddy could not get its certificate"
    done
  done
  say "check OK: admin unix/$s, ExecReload caddy reload, active = disk, candidate only adds mpdash ($(wc -l <"$work/additions.jsonl" | tr -d ' ') additions in $work/additions.jsonl), DNS of ${mpdash_hosts[*]} -> this server"
}

# mpdash_code HOST – HTTP status of https://HOST/ from this Caddy itself (SNI HOST to
# 127.0.0.1:443, no public DNS on the way); 000 while there is no TLS (no certificate yet).
mpdash_code() {
  curl -s -o /dev/null --max-time 5 -w '%{http_code}' --resolve "$1:443:127.0.0.1" "https://$1/" || true
}
# mpdash_poll SECONDS – both mpdash hosts, each polled while it has no TLS, up to SECONDS in all;
# prints "HOST CODE" per host. 0: both 503; 1: a host answers another HTTP status (the
# vhost is not what was checked); 3: no TLS yet on a host (certificate still being issued).
mpdash_poll() {
  local deadline=$((SECONDS + $1)) h code rc=0
  for h in "${mpdash_hosts[@]}"; do
    code="$(mpdash_code "$h")"
    while [ "$code" = "000" ] && [ "$SECONDS" -lt "$deadline" ]; do
      sleep 2
      code="$(mpdash_code "$h")"
    done
    echo "$h $code"
    case "$code" in
      503) ;;
      000) [ "$rc" = 1 ] || rc=3 ;;
      *) rc=1 ;;
    esac
  done
  return "$rc"
}
cert_wait() {
  local w="${MPDASH_CADDY_CERT_WAIT:-180}"
  [[ "$w" =~ ^[0-9]+$ ]] || stop "MPDASH_CADDY_CERT_WAIT='$w' is not a number of seconds"
  echo "$w"
}

nb_http() { curl -s -o /dev/null --max-time 10 -w '%{http_code}' "$MPDASH_NB_HTTP_URL" || true; }
nb_ws() {  # status line of a WebSocket handshake through Caddy (101 when the stream is up)
  local u="${MPDASH_NB_WS_URL/#wss:/https:}"
  curl -s --http1.1 --max-time 5 -o /dev/null -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$u" || true
}

# undo-check: the undo done in a copy of /etc/caddy, validated and compared with the saved
# active config; nothing is written to /etc/caddy (rollback.sh runs it before any write).
do_undo_check() {
  [ -f "$work/active.json" ] || stop "no saved active config $work/active.json"
  local u="$work/undo"
  rm -rf -- "$u"
  cp -a -- "$MPDASH_CADDY_DIR" "$u"
  if journal_has caddyfile-import "$caddyfile"; then
    [ "$(sha256_of "$caddyfile")" = "$(cat "$work/Caddyfile.after.sha256")" ] || stop "$caddyfile changed after the import line was added"
    [ "$(sha256_of "$work/Caddyfile.orig")" = "$(cat "$work/Caddyfile.orig.sha256")" ] || stop "saved original Caddyfile changed"
    cat -- "$work/Caddyfile.orig" >"$u/Caddyfile"
  fi
  if journal_has file "$vhost"; then
    [ "$(sha256_of "$vhost")" = "$(awk -F'\t' -v p="$vhost" '$1 == "file" && $2 == p {print $3}' "$MPDASH_JOURNAL" | tail -1)" ] \
      || stop "$vhost changed after it was installed"
    rm -f -- "$u/sites/mpdash.caddy"
  fi
  caddy validate --config "$u/Caddyfile" --adapter caddyfile >/dev/null 2>&1 || stop "the undone config does not validate"
  [ "$(adapt "$u/Caddyfile")" = "$(cat "$work/active.json")" ] || stop "the undone config differs from the saved active config"
  say "undo-check OK: removing mpdash gives back the saved active config"
}

do_undo() {
  need MPDASH_CADDY_ADMIN_SOCK
  [ -f "$work/active.json" ] || stop "no saved active config $work/active.json – nothing to compare the undo with"
  if journal_has caddyfile-import "$caddyfile"; then
    local orig="$work/Caddyfile.orig"
    if [ "$(sha256_of "$caddyfile")" = "$(cat "$work/Caddyfile.after.sha256")" ]; then
      [ "$(sha256_of "$orig")" = "$(cat "$work/Caddyfile.orig.sha256")" ] || stop "saved original $orig changed"
      cat -- "$orig" >"$caddyfile"
    else
      stop "$caddyfile changed after the import line was added – undo by hand with the owner"
    fi
  fi
  if journal_has file "$vhost"; then
    [ "$(sha256_of "$vhost")" = "$(awk -F'\t' -v p="$vhost" '$1 == "file" && $2 == p {print $3}' "$MPDASH_JOURNAL" | tail -1)" ] \
      || stop "$vhost changed after it was installed – not removed, ask the owner"
    rm -f -- "$vhost"
  fi
  caddy validate --config "$caddyfile" --adapter caddyfile >/dev/null 2>&1 || stop "config after undo does not validate – nothing reloaded"
  [ "$(adapt "$caddyfile")" = "$(cat "$work/active.json")" ] || stop "config after undo differs from the saved active config – nothing reloaded"
  systemctl reload caddy
  [ "$(admin_get /config/ | norm)" = "$(cat "$work/active.json")" ] || stop "active config after undo differs from the saved one"
  journal_has file "$vhost" && journal_add rolledback "$vhost" file
  journal_has caddyfile-import "$caddyfile" && journal_add rolledback "$caddyfile" caddyfile-import
  journal_add caddy-undone "$caddyfile"
  say "undo OK: Caddy runs the saved active config again"
}

do_apply() {
  need MPDASH_NB_HTTP_URL MPDASH_NB_HTTP_CODE MPDASH_CADDY_WINDOW_OK
  [ "$MPDASH_CADDY_WINDOW_OK" = "yes" ] || stop "no quiet window agreed (MPDASH_CADDY_WINDOW_OK) – a reload drops proxied WebSockets"
  local wait_s
  wait_s="$(cert_wait)"
  do_check
  local pid_before code ws=""
  pid_before="$(caddy_pid)"
  code="$(nb_http)"
  [ "$code" = "$MPDASH_NB_HTTP_CODE" ] || stop "neighbour answers $code before the reload, want $MPDASH_NB_HTTP_CODE – not now"
  if [ -n "${MPDASH_NB_WS_URL:-}" ]; then ws="$(nb_ws)"; [ "$ws" = "101" ] || stop "neighbour WebSocket answers $ws before the reload – not now"; fi
  # Writes: never over an existing name; the Caddyfile only by an appended line, journaled.
  [ -d "$MPDASH_CADDY_DIR/sites" ] || new_dir "$MPDASH_CADDY_DIR/sites" 755 root:root
  new_file "$MPDASH_STAGE_DIR/mpdash.caddy" "$vhost" 644
  trap 'echo "apply failed – undo" >&2; do_undo || true' ERR
  if [ "$(cat "$work/import-mode")" = "line" ]; then
    cp -a -- "$caddyfile" "$work/Caddyfile.orig" && sha256_of "$work/Caddyfile.orig" >"$work/Caddyfile.orig.sha256"
    printf '\n%s\n' "$import_line" >>"$caddyfile"
    sha256_of "$caddyfile" >"$work/Caddyfile.after.sha256"
    journal_add caddyfile-import "$caddyfile" "$(cat "$work/Caddyfile.orig.sha256")"
  fi
  [ "$(adapt "$caddyfile")" = "$(cat "$work/candidate.json")" ] || { do_undo; stop "written config differs from the checked candidate"; }
  caddy validate --config "$caddyfile" --adapter caddyfile >/dev/null 2>&1 || { do_undo; stop "written config does not validate"; }
  # `caddy reload` returns once the new config runs: neighbour is compared right away.
  systemctl reload caddy
  local fail=""
  [ "$(caddy_pid)" = "$pid_before" ] || fail="Caddy MainPID or start time changed"
  [ "$(admin_get /config/ | norm)" = "$(cat "$work/candidate.json")" ] || fail="${fail:+$fail; }active config is not the candidate"
  [ "$(nb_http)" = "$MPDASH_NB_HTTP_CODE" ] || fail="${fail:+$fail; }neighbour HTTP not $MPDASH_NB_HTTP_CODE"
  if [ -n "${MPDASH_NB_WS_URL:-}" ] && [ "$(nb_ws)" != "101" ]; then fail="${fail:+$fail; }neighbour WebSocket not 101"; fi
  if [ -n "$fail" ]; then do_undo; stop "after reload: $fail – undone"; fi
  say "after reload: same Caddy process, active config = candidate, neighbour HTTP $MPDASH_NB_HTTP_CODE${ws:+ and WebSocket 101}"
  # mpdash's hosts: Caddy gets their certificates by ACME only now, in the
  # background, so their TLS may take a while. No TLS yet is not a reason to undo (a second
  # reload would drop the neighbour's streams again); a wrong HTTP answer is.
  local poll prc=0
  poll="$(mpdash_poll "$wait_s")" || prc=$?
  if [ "$prc" = 1 ]; then do_undo; stop "after reload: mpdash's hosts answer $(tr '\n' ' ' <<<"$poll")(want 503) – undone"; fi
  trap - ERR
  if [ "$prc" = 3 ]; then
    echo "СТОП: mpdash's hosts after ${wait_s}s: $(tr '\n' ' ' <<<"$poll")– no TLS yet (certificate not issued?); vhost kept, not undone, neighbour fine. Check Caddy's log for ACME, then: phase3-caddy.sh mpdash-check" >&2
    exit 3
  fi
  say "apply OK: same Caddy process, neighbour HTTP $MPDASH_NB_HTTP_CODE${ws:+ and WebSocket 101}, mpdash's vhosts on (503)"
}

do_mpdash_check() {
  local wait_s poll
  wait_s="$(cert_wait)"
  poll="$(mpdash_poll "$wait_s")" || stop "mpdash's hosts through this Caddy: $(tr '\n' ' ' <<<"$poll")– want 503 on both"
  say "mpdash-check OK: $(tr '\n' ' ' <<<"$poll")"
}

require_root
load_config
case "${1:-}" in
  check) do_check ;;
  apply) do_apply ;;
  mpdash-check) do_mpdash_check ;;
  undo-check) do_undo_check ;;
  undo) do_undo_check; do_undo ;;
  *) stop "usage: phase3-caddy.sh check|apply|mpdash-check|undo-check|undo" ;;
esac
