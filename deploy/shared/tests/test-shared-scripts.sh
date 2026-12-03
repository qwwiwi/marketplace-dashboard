#!/usr/bin/env bash
# Tests of deploy/shared/{preflight,caddy-add,rollback}.sh on a fake host: docker,
# systemctl, caddy, curl, ss, df, stat, id, nproc and sha256sum are shims in a temp dir;
# /srv/mpdash and /etc/caddy live in the temp dir. No root, no daemon, no network.
#   P*  preflight: a good host passes and changes nothing; each stop condition fails alone;
#   C*  caddy-add: placement by an existing import, --add-import, validate / reload errors,
#       automatic revert when an existing site changes its status after the reload;
#   R*  rollback: Caddy file and import line removed, only project `mpdash` removed, data kept
#       unless --with-data (and only with the marker).
#
# Usage: deploy/shared/tests/test-shared-scripts.sh
# Shims written with printf/cat expand their own variables at run time.
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015,SC2016
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
shared="$here/.."
command -v python3 >/dev/null 2>&1 || { echo "SKIP: python3 not installed"; exit 0; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/mpdash-shared.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
bin="$tmp/bin" fx="$tmp/fx"
mkdir -p "$bin" "$fx"
export FX="$fx"
export MPDASH_ROOT="$tmp/srv/mpdash" MPDASH_CADDYFILE="$tmp/etc/caddy/Caddyfile" MPDASH_PROC_MEMINFO="$fx/meminfo"
export MPDASH_RECHECK_SLEEP=0
export MPDASH_SRV_DIR="$tmp/srv" MPDASH_SYSTEMD_DIR="$tmp/etc/systemd/system" MPDASH_CRON_DIR="$tmp/etc/cron.d" MPDASH_LOCK_DIR="$tmp" MPDASH_SYS_NET="$tmp/net"
export MPDASH_FAKE_TARGET="$tmp/etc/caddy/sites/mpdash.caddy"
export MPDASH_LOCK_FILE="$tmp/deploy.lock" MPDASH_CRON_FILE="$tmp/etc/cron.d/mpdash-watchdog"
IMPORT_LINE="import $tmp/etc/caddy/sites/*.caddy"

shim() { cat >"$bin/$1"; chmod +x "$bin/$1"; }
shim id <<'EOF'
#!/bin/sh
cat "$FX/uid"
EOF
# date: $FX/now replaces the UTC time stamp of a file name.
shim date <<'EOF'
#!/bin/sh
case "$*" in *%Y%m%dT%H%M%SZ*) [ ! -f "$FX/now" ] || { cat "$FX/now"; exit 0; } ;; esac
exec /bin/date "$@"
EOF
shim nproc <<'EOF'
#!/bin/sh
cat "$FX/nproc"
EOF
shim ss <<'EOF'
#!/bin/sh
[ ! -f "$FX/ss-fail" ] || { echo "ss: netlink: Operation not permitted" >&2; exit 1; }
cat "$FX/ss"
EOF
shim df <<'EOF'
#!/bin/sh
echo "Filesystem 1024-blocks Used Available Capacity Mounted"
echo "/dev/vda1 104857600 26214400 $(cat "$FX/df_kb") 25% /"
EOF
shim sha256sum <<'EOF'
#!/bin/sh
python3 -I -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest() + "  " + sys.argv[1])' "$1"
EOF
# stat -c '%u %a' PATH: override from $FX/meta/<path with / -> _>, else the test user is uid 0.
shim stat <<'EOF'
#!/bin/sh
key="$(printf %s "$3" | tr '/' '_')"
if [ -f "$FX/meta/$key" ]; then cat "$FX/meta/$key"; exit 0; fi
python3 -I -c 'import os,sys; st=os.stat(sys.argv[1]); u=st.st_uid; print(("0" if u == os.getuid() else str(u)) + " " + format(st.st_mode & 0o777, "o"))' "$3"
EOF
shim getent <<'EOF'
#!/bin/sh
case "$1" in passwd) echo "caddy:x:990:990::/var/lib/caddy:/usr/sbin/nologin" ;; group) echo "caddy:x:990:" ;; esac
EOF
shim runuser <<'EOF'
#!/bin/sh
echo "runuser $2" >>"$FX/calls"
shift 3
exec "$@"
EOF
shim flock <<'EOF'
#!/bin/sh
[ -f "$FX/lock-held" ] && exit 1
exit 0
EOF
# sync: fsync stand-in; notes whether the Caddy rollback record already exists at that moment.
shim sync <<'EOF'
#!/bin/sh
for p; do
  if [ -f "$MPDASH_ROOT/state/caddy-import" ]; then echo "sync with-record $p" >>"$FX/calls"; else echo "sync $p" >>"$FX/calls"; fi
  # sync-fail: the fsync of the temp Caddyfile fails (the write of the new Caddyfile).
  case "$p" in *.Caddyfile.mpdash.*) [ -f "$FX/sync-fail" ] && exit 1 ;; esac
done
exit 0
EOF
shim chown <<'EOF'
#!/bin/sh
echo "chown $*" >>"$FX/calls"
[ ! -f "$FX/chown-fail" ]
EOF
shim systemctl <<'EOF'
#!/bin/sh
case "$1" in
  is-active) [ "$2" != -q ] || shift; s="$(cat "$FX/unit-$2" 2>/dev/null || echo active)"; echo "$s"; [ "$s" = active ] ;;
  reload)
    echo "reload $2" >>"$FX/calls"
    [ -f "$FX/reload-fail" ] && exit 1
    # The live config now has mpdash iff the file is on disk and imported.
    if [ -f "$MPDASH_FAKE_TARGET" ]; then touch "$FX/live-mpdash"; else rm -f "$FX/live-mpdash"; fi
    exit 0 ;;
  daemon-reload|enable|disable|start|stop) echo "systemctl $*" >>"$FX/calls"; [ ! -f "$FX/enable-fail" ] ;;
  # show -p Requires --value docker.service: the drop-in counts as loaded once it is on disk.
  show) [ -f "$MPDASH_FW_DROPIN" ] && [ ! -f "$FX/dropin-notloaded" ] && echo "containerd.service mpdash-fw.service"; exit 0 ;;
  *) exit 2 ;;
esac
EOF
shim caddy <<'EOF'
#!/bin/sh
if [ "$1" = adapt ]; then cat "$FX/adapted" 2>/dev/null || echo '{"apps":{"http":{}}}'; exit 0; fi
[ "$1" = validate ] || exit 2
echo "validate" >>"$FX/calls"
[ -f "$FX/validate-fail" ] && exit 1
[ -f "$FX/validate-fail-mpdash" ] && [ -f "$MPDASH_FAKE_TARGET" ] && exit 1
[ -f "$FX/validate-fail-nompdash" ] && [ ! -f "$MPDASH_FAKE_TARGET" ] && exit 1
exit 0
EOF
# curl: admin API -> $FX/admin_code; a site -> 200, or 502 for neighbour.example while the
# live config has mpdash and $FX/break exists. Other calls (smoke) are not used here.
shim curl <<'EOF'
#!/bin/sh
url="" w=0
for a; do case "$a" in http://*|https://*) url="$a" ;; -w) w=1 ;; esac; done
case "$url" in
  http://localhost:2019/load) echo "load" >>"$FX/calls"; rm -f "$FX/live-mpdash"; exit 0 ;;
  http://localhost:2019/config/) if [ "$w" = 0 ]; then cat "$FX/live" 2>/dev/null || echo '{"apps":{"http":{}}}'; exit 0; fi
    printf '%s' "$(cat "$FX/admin_code")"; exit 0 ;;
  http://localhost:2019/*) printf '%s' "$(cat "$FX/admin_code")"; exit 0 ;;
  https://neighbour.example*)
    # break-sticky: 502 after any reload, whatever the config (the revert does not help).
    if { [ -f "$FX/live-mpdash" ] && [ -f "$FX/break" ]; } || { [ -f "$FX/break-sticky" ] && grep -q '^reload' "$FX/calls"; }; then printf 502; else printf 200; fi ;;
  https://api.neighbour.example*) printf 401 ;;
  *) printf 200 ;;
esac
EOF
shim docker <<'EOF'
#!/bin/sh
echo "docker $*" >>"$FX/calls"
case "$1 $2" in
  "info --format")
    case "$3" in *ServerVersion*) [ -f "$FX/docker-down" ] && exit 1; echo 29.1.3 ;; *DockerRootDir*) echo "$FX" ;; esac ;;
  "compose version") [ -f "$FX/no-compose" ] && exit 1; echo 2.40.3 ;;
  "image inspect") [ -f "$FX/image" ] || exit 1; case "$*" in *--format*) cat "$FX/image-id" 2>/dev/null || echo sha256:cur ;; esac ;;
  "image load") cat "$FX/loaded" ;;
  "image ls") cat "$FX/image-tags" 2>/dev/null || true ;;
  "run --rm") tar -C "$FX/pgcustom" -cf - . ;;
  "stop -t") : ;;
  "network ls") [ -f "$FX/down" ] || cat "$FX/nets" ;;
  "network rm") : ;;
  "network inspect")
    case "$4" in
      *bridge.name*) cat "$FX/bridge-$5" 2>/dev/null || echo br-mpd-int ;;
      *Gateway*) [ -f "$FX/no-gw" ] || echo "172.30.0.1 " ;;
    esac ;;
  "rm -f") : ;;
  *)
    case "$*" in
      compose*down*) touch "$FX/down" ;;
      compose*" up "*" bot")
        [ ! -f "$MPDASH_CRON_FILE" ] || echo "cron-present-at-bot-up" >>"$FX/calls"
        [ ! -f "$FX/bot-new-id" ] || cat "$FX/bot-new-id" >>"$FX/ids"
        [ ! -f "$FX/bot-down" ] || exit 1 ;;
      compose*--remove-orphans*) [ ! -f "$FX/flag-on-up" ] || echo "free on /srv: 3 GiB" >"$MPDASH_ROOT/state/watchdog.stopped" ;;
      compose*pg_dump*) [ -f "$FX/dump-empty" ] || cat "$FX/dump" 2>/dev/null || printf 'PGDMP-fake' ;;
      # running: services of the previous version up before the deploy; ps-fail: the listing fails
      # (after a part of the list); migrate-fail: worker migrate fails; migrate-out: its output.
      compose*"ps --services --status running"*) cat "$FX/running" 2>/dev/null || true; [ ! -f "$FX/ps-fail" ] || exit 1 ;;
      compose*"run --rm -T migrate"*) touch "$FX/migrate-ran"; cat "$FX/migrate-out" 2>/dev/null || true; [ ! -f "$FX/migrate-fail" ] || exit 1 ;;
      # The migration ledger: ledger (default 0021), after `migrate` ran ledger-after if present;
      # ledger-down / ledger-down-after: it cannot be read before / after `migrate`.
      compose*psql*"to_regclass('ops.schema_migration')"*)
        if [ -f "$FX/migrate-ran" ]; then [ ! -f "$FX/ledger-down-after" ] || exit 1; else [ ! -f "$FX/ledger-down" ] || exit 1; fi
        echo t ;;
      compose*psql*"from ops.schema_migration"*)
        if [ -f "$FX/migrate-ran" ] && [ -f "$FX/ledger-after" ]; then cat "$FX/ledger-after"
        else cat "$FX/ledger" 2>/dev/null || printf '0021_a.sql aa\n'; fi ;;
      # smoke's TCP probe (node -e SCRIPT TARGET...): a target is open if listed in probe-open-<svc>;
      # WB / Ozon hosts are open unless egress-down.
      compose*"exec -T "*" node -e "*)
        svc="$(printf '%s\n' "$*" | sed -E 's/.*exec -T ([a-z-]+) node -e.*/\1/')"; after=0; skip=0
        # probe-crash: node missing in the container; probe-code: every probe fails with that code.
        if [ -f "$FX/probe-crash" ]; then echo 'OCI runtime exec failed: exec: "node": executable file not found in $PATH' >&2; exit 126; fi
        for a; do
          if [ "$skip" = 1 ]; then skip=0; after=1; continue; fi
          if [ "$a" = -e ]; then skip=1; continue; fi
          [ "$after" = 1 ] || continue
          case "$a" in
            *wildberries*|*ozon*) if [ -f "$FX/egress-down" ]; then echo "closed(ENOTFOUND) $a"; else echo "open $a"; fi ;;
            *) if grep -qxF "$a" "$FX/probe-open-$svc" 2>/dev/null; then echo "open $a"
               elif [ -f "$FX/probe-code" ]; then echo "closed($(cat "$FX/probe-code")) $a"
               else echo "closed(ETIMEDOUT) $a"; fi ;;
          esac
        done ;;
      compose*pg_restore*--list*) cat >/dev/null; echo "; header"; echo "1; 2615 2200 SCHEMA - public" ;;
      compose*pg_restore*) cat >/dev/null ;;
      compose*psql*"-d mpdash_restore_check -At"*) cat "$FX/counts-scratch" 2>/dev/null || printf 'core.item 3\nops.schema_migration 18\n' ;;
      compose*psql*-At*) cat "$FX/counts-live" 2>/dev/null || printf 'core.item 3\nops.schema_migration 18\n' ;;
      compose*psql*-c*) : ;;
      compose*psql*) cat >/dev/null ;;
      ps*Ports*) cat "$FX/ports" ;;
      ps*) [ -f "$FX/down" ] || cat "$FX/ids" ;;
    esac ;;
esac
EOF
# iptables / ip6tables: a table model in $FX/ipt/<family>/<table>/<chain> ("-A CHAIN spec" lines).
# Changing calls go to $FX/calls. Faults: ipt-down (exit 3 always), ipt-fail (changing calls
# fail), ipt-noaddrtype (the addrtype match is unknown, exit 2).
cp "$here/fake/iptables" "$bin/iptables"
chmod +x "$bin/iptables"; cp "$bin/iptables" "$bin/ip6tables"
export MPDASH_FW_UNIT="$tmp/etc/systemd/system/mpdash-fw.service" MPDASH_FW_IPV6_PROC="$fx/if_inet6"
export MPDASH_FW_DROPIN="$tmp/etc/systemd/system/docker.service.d/mpdash-fw.conf"
export PATH="$bin:$PATH"

failures=0
ok() { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }
meta() { printf '%s\n' "$2" >"$fx/meta/$(printf %s "$1" | tr '/' '_')"; }

caddyfile_base() {
  mkdir -p "$tmp/etc/caddy"
  cat >"$MPDASH_CADDYFILE" <<'EOF'
{
	email ops@example.com
}

(nb_common) {
	header -Server
}

neighbour.example {
	import nb_common
	reverse_proxy 127.0.0.1:9000
}

api.neighbour.example, ws.neighbour.example {
	reverse_proxy 127.0.0.1:9001 # another API
}
EOF
}

good_host() {
  rm -rf "${tmp:?}/srv" "${tmp:?}/etc" "${fx:?}"
  mkdir -p "$fx/meta" "$MPDASH_ROOT/secrets" "$MPDASH_ROOT/data" "$MPDASH_ROOT/state"
  chmod 700 "$MPDASH_ROOT" "$MPDASH_ROOT/secrets"
  echo 0 >"$fx/uid"; echo 8 >"$fx/nproc"; echo 78643200 >"$fx/df_kb"; echo 200 >"$fx/admin_code"
  printf 'MemTotal: 16000000 kB\nMemAvailable: 11000000 kB\n' >"$fx/meminfo"
  printf 'LISTEN 0 4096 127.0.0.1:22 0.0.0.0:*\nLISTEN 0 4096 0.0.0.0:443 0.0.0.0:*\nLISTEN 0 4096 127.0.0.1:2019 0.0.0.0:*\n' >"$fx/ss"
  : >"$fx/ports"; : >"$fx/ids"; : >"$fx/nets"; : >"$fx/calls"
  for f in wildberries-api.key ozon-seller-api.env ozon-performance-api.env; do
    echo "x" >"$MPDASH_ROOT/secrets/$f"; chmod 600 "$MPDASH_ROOT/secrets/$f"; meta "$MPDASH_ROOT/secrets/$f" "10001 600"
  done
  f="$MPDASH_ROOT/secrets/telegram-bot.token"; echo "x" >"$f"; chmod 600 "$f"; meta "$f" "10005 600"
  touch "$fx/image"
  printf 'MPDASH_APP_TAG=abc123\nMPDASH_WEB_DOMAIN=mpdash.example.com\nMPDASH_MCP_DOMAIN=mpdash-mcp.example.com\nMPDASH_MCP_ALLOWED_USERS=\nMPDASH_EDGE_SECRET=0123456789abcdef0123456789abcdef\nPOSTGRES_PASSWORD=pgpw1\nANON_KEY=anon1\nSERVICE_ROLE_KEY=svc1\nAUTH_ADMIN_DB_PASSWORD=aapw1\nAUTHENTICATOR_DB_PASSWORD=atpw1\n' >"$MPDASH_ROOT/secrets/stack.env"
  mkdir -p "$fx/pgcustom/conf.d" "$tmp/etc/cron.d" "$tmp/etc/systemd/system"; : >"$fx/pgcustom/supautils.conf"; : >"$fx/pgcustom/read-replica.conf"
  : >"$fx/if_inet6"
  chmod 600 "$MPDASH_ROOT/secrets/stack.env"
  caddyfile_base
}
tree() { find "$tmp/srv" "$tmp/etc" -exec ls -ld {} + 2>/dev/null | awk '{print $1, $NF}' | sort; }

# run_pre NAME WANT(PASS|FAIL) [PATTERN] – preflight on the current fake host.
run_pre() {
  local name="$1" want="$2" pat="${3:-}" out rc=0
  out="$("$shared/preflight.sh" 2>&1)" || rc=$?
  if [ "$want" = PASS ] && [ "$rc" -eq 0 ]; then ok "$name"
  elif [ "$want" = FAIL ] && [ "$rc" -ne 0 ] && grep -q -- "FAIL  .*$pat" <<<"$out"; then ok "$name"
  else bad "$name (rc=$rc)"; printf '%s\n' "$out"; fi
}

# --- preflight -------------------------------------------------------------------------------
good_host
before_tree="$(tree)"
run_pre "P1 good host passes" PASS
[ "$(tree)" = "$before_tree" ] && ok "P2 preflight changed no file" || bad "P2 preflight changed files"
grep -qE '^(reload|docker (compose .*(up|down|pull|run)|load|rm|network rm))' "$fx/calls" && bad "P3 preflight made a changing call" || ok "P3 only read-only calls"
out="$("$shared/preflight.sh" 2>&1)"
grep -q 'existing Caddy sites to watch: https://api.neighbour.example https://neighbour.example https://ws.neighbour.example$' <<<"$out" \
  && ok "P4 existing sites parsed (snippet and global block skipped)" || { bad "P4 site list"; echo "$out" | grep sites; }
good_host; echo 1000 >"$fx/uid";                       run_pre "P5 not root" FAIL "run as root"
good_host; echo inactive >"$fx/unit-docker";           run_pre "P6 docker not active" FAIL "docker is 'inactive'"
good_host; echo failed >"$fx/unit-containerd";         run_pre "P7 containerd not active" FAIL "containerd is"
good_host; touch "$fx/docker-down";                    run_pre "P8 daemon does not answer" FAIL "docker info failed"
good_host; echo 'LISTEN 0 4096 127.0.0.1:18301 0.0.0.0:*' >>"$fx/ss"; run_pre "P9 port in use by another process" FAIL "port 18301 is in use"
good_host; echo 'LISTEN 0 4096 *:18303 *:*' >>"$fx/ss"; run_pre "P10 port in use on all interfaces" FAIL "port 18303 is in use"
good_host; echo 'LISTEN 0 4096 127.0.0.1:18301 0.0.0.0:*' >>"$fx/ss"; echo '127.0.0.1:18301->8080/tcp' >"$fx/ports"
run_pre "P11 port held by project mpdash is fine" PASS
good_host; echo 15728640 >"$fx/df_kb";                 run_pre "P12 disk < 20 GiB" FAIL "free on"
good_host; printf 'MemAvailable: 4000000 kB\n' >"$fx/meminfo"; run_pre "P13 memory low" FAIL "MemAvailable"
good_host; echo 2 >"$fx/nproc";                        run_pre "P14 too few CPUs" FAIL "CPUs, need"
good_host; chmod 755 "$MPDASH_ROOT";                     run_pre "P15 /srv/mpdash wrong mode" FAIL "expected '0 700'"
good_host; meta "$MPDASH_ROOT/secrets/wildberries-api.key" "0 644"; run_pre "P16 secret wrong owner/mode" FAIL "expected '10001 600'"
good_host; rm "$MPDASH_ROOT/secrets/ozon-seller-api.env"; run_pre "P17 owner secret missing" FAIL "owner secret ozon-seller-api.env missing"
good_host; rm "$MPDASH_ROOT/secrets/telegram-bot.token"; run_pre "P17b bot token missing, with its uid" FAIL "owner secret telegram-bot.token missing .*uid 10005"
good_host; meta "$MPDASH_ROOT/secrets/telegram-bot.token" "10001 600"; run_pre "P17c bot token of another uid" FAIL "expected '10005 600'"
good_host; touch "$fx/validate-fail";                  run_pre "P18 current Caddy config invalid" FAIL "does not validate"
good_host; echo 000 >"$fx/admin_code";                 run_pre "P19 Caddy admin API down" FAIL "admin API"
good_host; rm "$fx/image";                             run_pre "P20 no app image" FAIL "no app image"
good_host; rm -rf "$tmp/srv"; mkdir -p "$tmp/srv"
run_pre "P21 fresh host: /srv/mpdash absent, owner secrets missing" FAIL "owner secret wildberries-api.key missing"

# --- caddy-add -------------------------------------------------------------------------------
reloads() { grep -c '^reload caddy' "$fx/calls" || true; }

good_host; mkdir -p "$tmp/etc/caddy/sites"; printf '\n%s\n' "$IMPORT_LINE" >>"$MPDASH_CADDYFILE"
orig="$(cat "$MPDASH_CADDYFILE")"
if "$shared/caddy-add.sh" >"$fx/out" 2>&1 && cmp -s "$shared/caddy/mpdash.caddy" "$MPDASH_FAKE_TARGET" \
   && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] && [ "$(reloads)" = 1 ]; then
  ok "C1 existing glob import: file placed in sites/, Caddyfile untouched, one reload"
else bad "C1"; cat "$fx/out"; fi
: >"$fx/calls"
if "$shared/caddy-add.sh" >"$fx/out" 2>&1 && grep -q 'nothing to do' "$fx/out" && [ "$(reloads)" = 0 ]; then
  ok "C2 rerun: nothing to do, no reload"
else bad "C2"; cat "$fx/out"; fi

good_host; orig="$(cat "$MPDASH_CADDYFILE")"
if ! "$shared/caddy-add.sh" >"$fx/out" 2>&1 && grep -q 'rerun with --add-import' "$fx/out" \
   && [ ! -e "$MPDASH_FAKE_TARGET" ] && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] && [ "$(reloads)" = 0 ]; then
  ok "C3 no import line, no flag: stop, nothing changed"
else bad "C3"; cat "$fx/out"; fi

good_host; orig="$(cat "$MPDASH_CADDYFILE")"
if "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && [ "$(grep -cxF "$IMPORT_LINE" "$MPDASH_CADDYFILE")" = 1 ] \
   && [ "$(grep -vxF "$IMPORT_LINE" "$MPDASH_CADDYFILE")" = "$orig" ] \
   && [ -n "$(find "$MPDASH_ROOT/state" -maxdepth 1 -name 'Caddyfile.mpdash-bak.*')" ] && [ "$(reloads)" = 1 ]; then
  ok "C4 --add-import: backup, exactly one import line, one reload"
else bad "C4"; cat "$fx/out"; fi
: >"$fx/calls"
if "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && [ "$(grep -cxF "$IMPORT_LINE" "$MPDASH_CADDYFILE")" = 1 ] && [ "$(reloads)" = 0 ]; then
  ok "C5 rerun with --add-import: no second import line, no reload"
else bad "C5"; cat "$fx/out"; fi

good_host; orig="$(cat "$MPDASH_CADDYFILE")"; touch "$fx/break"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'reverted automatically' "$fx/out" \
   && grep -q 'neighbour.example: before 200, after 502' "$fx/out" \
   && [ ! -e "$MPDASH_FAKE_TARGET" ] && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] && [ "$(reloads)" = 2 ] \
   && [ "$(grep -n '^load' "$fx/calls" | cut -d: -f1)" -lt "$(grep -n '^reload' "$fx/calls" | tail -1 | cut -d: -f1)" ] \
   && [ ! -e "$fx/live-mpdash" ] && grep -q 'every existing site answers as before' "$fx/out" \
   && [ ! -e "$MPDASH_ROOT/state/caddy-import" ] && [ ! -e "$MPDASH_ROOT/state/caddy-installed" ]; then
  ok "C6 existing site broken after reload: POST /load, files and import line restored, validate, second reload, sites back, records dropped"
else bad "C6"; cat "$fx/out"; fi

good_host; orig="$(cat "$MPDASH_CADDYFILE")"; touch "$fx/validate-fail-mpdash"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'NOT reloaded' "$fx/out" \
   && [ ! -e "$MPDASH_FAKE_TARGET" ] && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] && [ "$(reloads)" = 0 ]; then
  ok "C7 validate fails with mpdash.caddy: reverted, no reload"
else bad "C7"; cat "$fx/out"; fi

good_host; orig="$(cat "$MPDASH_CADDYFILE")"; touch "$fx/reload-fail"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'reload caddy failed' "$fx/out" \
   && [ ! -e "$MPDASH_FAKE_TARGET" ] && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] && [ "$(reloads)" = 1 ]; then
  ok "C8 reload fails: files reverted, no second reload"
else bad "C8"; cat "$fx/out"; fi

good_host; touch "$fx/validate-fail"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'CURRENT Caddy config does not validate' "$fx/out" \
   && [ ! -e "$MPDASH_FAKE_TARGET" ] && [ "$(reloads)" = 0 ]; then
  ok "C9 current config invalid: nothing changed"
else bad "C9"; cat "$fx/out"; fi

good_host; echo 1000 >"$fx/uid"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && [ ! -e "$MPDASH_FAKE_TARGET" ]; then ok "C10 not root: stop"; else bad "C10"; fi

# An import inside a site block (snippet dir) is not a place for vhosts.
good_host; mkdir -p "$tmp/etc/caddy/snippets"
printf 'other.example {\n\timport snippets/*.caddy\n}\n' >>"$MPDASH_CADDYFILE"
if ! "$shared/caddy-add.sh" >"$fx/out" 2>&1 && grep -q 'rerun with --add-import' "$fx/out" && [ ! -e "$tmp/etc/caddy/snippets/mpdash.caddy" ]; then
  ok "C11 import inside a site block ignored"
else bad "C11"; cat "$fx/out"; fi

# --- rollback --------------------------------------------------------------------------------
good_host; orig="$(cat "$MPDASH_CADDYFILE")"
"$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 || { bad "R setup"; cat "$fx/out"; }
printf 'c1\nc2\n' >"$fx/ids"; echo n1 >"$fx/nets"; : >"$fx/calls"
printf 'container c1\ncontainer c2\nnetwork n1\n' >"$MPDASH_ROOT/state/docker-owned"
echo "db" >"$MPDASH_ROOT/data/pg"
if "$shared/rollback.sh" >"$fx/out" 2>&1 && [ ! -e "$MPDASH_FAKE_TARGET" ] && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] \
   && [ "$(reloads)" = 1 ] && grep -q '^docker compose -p mpdash .* down' "$fx/calls" && [ -f "$MPDASH_ROOT/data/pg" ]; then
  ok "R1 rollback: mpdash.caddy and import line removed, validated reload, compose down -p mpdash, data kept"
else bad "R1"; cat "$fx/out"; cat "$fx/calls"; fi
if grep -E '^docker (rm|network rm|ps)' "$fx/calls" | grep -v 'label=com.docker.compose.project=mpdash' | grep -qvE '^docker (rm -f|network rm)'; then
  bad "R2 a docker call without the project label"
else ok "R2 every listing filtered by label com.docker.compose.project=mpdash"; fi

# a labelled container that up.sh did not record is not ours: never removed.
good_host; printf 'c1\n' >"$fx/ids"; : >"$fx/calls"; rm -f "$MPDASH_ROOT/secrets/stack.env"
rc=0; "$shared/rollback.sh" >"$fx/out" 2>&1 || rc=$?
if [ "$rc" -ne 0 ] && ! grep -qE '^docker (rm|compose .*down)' "$fx/calls" && grep -q 'NOT recorded' "$fx/out" && ! grep -q '^reload' "$fx/calls"; then
  ok "R3 unrecorded 'mpdash' container: no compose down, not removed, exit 1"
else bad "R3"; cat "$fx/out"; cat "$fx/calls"; fi

# no data deletion at all.
good_host; echo "db" >"$MPDASH_ROOT/data/pg"; rc=0; "$shared/rollback.sh" --with-data >"$fx/out" 2>&1 || rc=$?
if [ "$rc" -eq 2 ] && [ -f "$MPDASH_ROOT/data/pg" ] && ! grep -qE 'rm -[a-zA-Z]*r' "$shared/rollback.sh"; then
  ok "R4 --with-data refused (exit 2), data kept, no recursive rm in rollback.sh"
else bad "R4 (rc=$rc)"; cat "$fx/out"; fi

good_host; mkdir -p "$tmp/etc/caddy/sites"; printf '\n%s\n' "$IMPORT_LINE" >>"$MPDASH_CADDYFILE"
"$shared/caddy-add.sh" >"$fx/out" 2>&1 || bad "R6 setup"
orig="$(cat "$MPDASH_CADDYFILE")"; : >"$fx/calls"; touch "$fx/break"; touch "$fx/live-mpdash"
"$shared/rollback.sh" >"$fx/out" 2>&1 || true
if [ ! -e "$MPDASH_FAKE_TARGET" ] && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] && [ "$(reloads)" = 1 ]; then
  ok "R6 glob import: only mpdash.caddy removed, Caddyfile untouched"
else bad "R6"; cat "$fx/out"; fi

# Config without mpdash.caddy does not validate: files restored, no reload, compose down still runs.
good_host; "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 || bad "R7 setup"
with_mpdash="$(cat "$MPDASH_CADDYFILE")"; printf 'c1\n' >"$fx/ids"; printf 'container c1\n' >"$MPDASH_ROOT/state/docker-owned"; : >"$fx/calls"; touch "$fx/validate-fail-nompdash"
if ! "$shared/rollback.sh" >"$fx/out" 2>&1 && [ -f "$MPDASH_FAKE_TARGET" ] && [ "$(cat "$MPDASH_CADDYFILE")" = "$with_mpdash" ] \
   && [ "$(reloads)" = 0 ] && grep -q '^docker compose -p mpdash .* down' "$fx/calls"; then
  ok "R7 rollback: invalid config without mpdash -> restored, no reload, containers still removed, exit 1"
else bad "R7"; cat "$fx/out"; fi


# --- one stub test per stop condition -----------------------------------------------------
changing='^(reload|load|docker (compose .*(up|down|pull|run|rm)|image load|load|rm|network rm|run|stop))'

# an existing mpdash.caddy we did not install, or a symlink, is never touched.
good_host; mkdir -p "$tmp/etc/caddy/sites"; echo "foreign" >"$MPDASH_FAKE_TARGET"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'not the file this script installed' "$fx/out" \
   && [ "$(cat "$MPDASH_FAKE_TARGET")" = foreign ] && [ "$(reloads)" = 0 ]; then ok "C12 foreign mpdash.caddy: stop, untouched"; else bad "C12"; cat "$fx/out"; fi
good_host; mkdir -p "$tmp/etc/caddy/sites"; ln -s "$tmp/elsewhere" "$MPDASH_FAKE_TARGET"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'symlink' "$fx/out" && [ ! -e "$tmp/elsewhere" ]; then ok "C13 symlink target: refused"; else bad "C13"; cat "$fx/out"; fi
good_host
if "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && [ "$(python3 -I -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$MPDASH_FAKE_TARGET")" = 0o644 ] \
   && grep -q "chown root:caddy .*mpdash-edge.secret" "$fx/calls" && grep -q '^runuser caddy' "$fx/calls" \
   && grep -q 'X-Mpdash-Edge 0123456789abcdef0123456789abcdef' "$tmp/etc/caddy/sites/mpdash-edge.secret" \
   && grep -q "mpdash.caddy" "$MPDASH_ROOT/state/caddy-installed"; then
  ok "C14 mpdash.caddy 0644, secret root:caddy, validated as caddy, hashes recorded"
else bad "C14"; cat "$fx/out"; fi

# Running config != file -> stop before any change; revert loads the saved JSON.
good_host; echo '{"apps":{"http":{"changed":1}}}' >"$fx/live"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'RUNNING Caddy config differs' "$fx/out" \
   && [ ! -e "$MPDASH_FAKE_TARGET" ] && [ "$(reloads)" = 0 ]; then ok "C15 live config differs from the Caddyfile: stop, nothing changed"; else bad "C15"; cat "$fx/out"; fi
good_host; touch "$fx/break"; "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 || true
if grep -q '^load' "$fx/calls" && [ -f "$MPDASH_ROOT/state/caddy-live.before.json" ]; then ok "C16 revert restores the saved running config (POST /load)"; else bad "C16"; cat "$fx/out"; fi
good_host; "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1; echo '{"x":1}' >"$fx/live"; : >"$fx/calls"
if ! "$shared/rollback.sh" >"$fx/out" 2>&1 && [ -f "$MPDASH_FAKE_TARGET" ] && [ "$(reloads)" = 0 ]; then ok "R8 rollback: live config differs -> Caddy left as is"; else bad "R8"; cat "$fx/out"; fi
good_host; "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1; echo "edited" >>"$MPDASH_FAKE_TARGET"; : >"$fx/calls"
if ! "$shared/rollback.sh" >"$fx/out" 2>&1 && grep -q 'changed since our install' "$fx/out" && [ -f "$MPDASH_FAKE_TARGET" ] && [ "$(reloads)" = 0 ]; then
  ok "R9 rollback: mpdash.caddy hash differs -> not removed"
else bad "R9"; cat "$fx/out"; fi

# disk before copying; watchdog.
good_host; out="$("$shared/preflight.sh" --archive-size 50000000000 2>&1 || true)"
grep -q 'FAIL  free on .* after the archive' <<<"$out" && ok "P22 --archive-size 50 GB on 75 GB free: FAIL before copying" || { bad "P22"; echo "$out"; }
# A public listener is fine while mpdash-fw can be installed (P28-P29).
good_host; echo 'LISTEN 0 4096 0.0.0.0:5432 0.0.0.0:*' >>"$fx/ss"; out="$("$shared/preflight.sh" 2>&1)" \
  && grep -q 'OK    non-loopback listeners isolated from mpdash containers by mpdash-fw: 0.0.0.0:443 0.0.0.0:5432$' <<<"$out" \
  && ok "P23 public listener besides 22/80/443: isolated by mpdash-fw" || { bad "P23"; grep -E 'FAIL|listener' <<<"$out"; }
good_host; printf 'w1\n' >"$fx/ids"; printf 'container w1\n' >"$MPDASH_ROOT/state/docker-owned"; echo 20971520 >"$fx/df_kb"; : >"$fx/calls"
"$shared/watchdog.sh" >/dev/null 2>&1 || true
if grep -q '^docker stop -t 30 w1' "$fx/calls" && grep -q 'free on' "$MPDASH_ROOT/state/watchdog.stopped"; then ok "W1 watchdog: < 25 GiB free -> recorded worker stopped, flag written"; else bad "W1"; cat "$fx/calls"; fi
good_host; printf 'w9\n' >"$fx/ids"; echo 20971520 >"$fx/df_kb"; : >"$fx/calls"; "$shared/watchdog.sh" >/dev/null 2>&1 || true
grep -q '^docker stop' "$fx/calls" && bad "W2 stopped an unrecorded container" || ok "W2 watchdog: unrecorded worker not stopped"
good_host; : >"$fx/calls"; "$shared/watchdog.sh" >/dev/null 2>&1 || true
grep -q '^docker stop' "$fx/calls" && bad "W3" || ok "W3 watchdog: enough space -> nothing stopped"

# up.sh on the fake host (preflight and smoke are tested on their own).
export MPDASH_PREFLIGHT=true MPDASH_SMOKE=true
run_up() { local rc=0; : >"$fx/calls"; "$shared/up.sh" "$@" >"$fx/out" 2>&1 || rc=$?; return "$rc"; }
nochange() { ! grep -qE "$changing" "$fx/calls"; }

good_host; touch "$fx/lock-held"
if ! run_up && grep -q 'holds .*deploy.lock' "$fx/out" && nochange; then ok "U1 lock held: stop, nothing changed"; else bad "U1"; cat "$fx/out"; fi
good_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"; rm "$MPDASH_ROOT/secrets/stack.env"
if ! run_up && grep -q 'missing or empty' "$fx/out" && nochange && [ ! -e "$MPDASH_ROOT/secrets/stack.env" ]; then ok "U2 database exists, stack.env lost: stop before generating keys"; else bad "U2"; cat "$fx/out"; fi
good_host; printf 'c7\n' >"$fx/ids"
if ! run_up && grep -q 'not recorded by up.sh' "$fx/out" && nochange; then ok "U3 unrecorded 'mpdash' container: stop before any change"; else bad "U3"; cat "$fx/out"; fi

good_host
if run_up && [ -f "$MPDASH_ROOT/data/db-config/supautils.conf" ] \
   && [ "$(grep -n 'compose .* up -d --wait db' "$fx/calls" | head -1 | cut -d: -f1)" -gt "$(grep -n '^docker run --rm --network none' "$fx/calls" | head -1 | cut -d: -f1)" ] \
   && grep -q 'compose .*--profile mcp rm --stop --force mcp' "$fx/calls" && ! grep -q 'pg_dump' "$fx/calls" \
   && [ -f "$MPDASH_ROOT/state/docker-owned" ] && [ -f "$MPDASH_CRON_FILE" ]; then
  ok "U4 first start: db-config seeded before db up, mcp removed, ids recorded, watchdog cron file"
else bad "U4"; cat "$fx/out"; fi
good_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"
if run_up && [ "$(grep -n 'pg_dump' "$fx/calls" | cut -d: -f1)" -lt "$(grep -n 'run --rm -T migrate' "$fx/calls" | cut -d: -f1)" ] \
   && ls "$MPDASH_ROOT"/backups/pre-migrate-*.dump >/dev/null 2>&1; then ok "U5 existing database: verified pg_dump before migrate"; else bad "U5"; cat "$fx/out"; fi
good_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"; touch "$fx/dump-empty"
if ! run_up && grep -q 'migrations NOT run' "$fx/out" && ! grep -q 'run --rm -T migrate' "$fx/calls"; then ok "U6 empty dump: stop, migrations not run"; else bad "U6"; cat "$fx/out"; fi

# docker load only of the expected image.
mk_tar() {  # mk_tar NAME TAGS_JSON
  mkdir -p "$fx/img"; printf '[{"Config":"c.json","RepoTags":%s,"Layers":[]}]' "$2" >"$fx/img/manifest.json"
  tar -C "$fx/img" -cf "$MPDASH_ROOT/images/$1" manifest.json
  python3 -I -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$MPDASH_ROOT/images/$1" >"$MPDASH_ROOT/images/$1.sha256"
}
good_host; mkdir -p "$MPDASH_ROOT/images"; mk_tar mpdash-app-t2.tar '["mpdash-app:t2","neighbour:latest"]'
if ! run_up --images "$MPDASH_ROOT/images/mpdash-app-t2.tar" && grep -q 'does not hold exactly mpdash-app:t2' "$fx/out" && ! grep -q 'image load' "$fx/calls"; then
  ok "U7 archive with an extra tag: not loaded"
else bad "U7"; cat "$fx/out"; fi
good_host; mkdir -p "$MPDASH_ROOT/images"; mk_tar mpdash-app-t3.tar '["mpdash-app:t3"]'; echo "Loaded image: mpdash-app:t3" >"$fx/loaded"
if run_up --images "$MPDASH_ROOT/images/mpdash-app-t3.tar" && grep -q 'image load' "$fx/calls"; then ok "U8 archive with exactly mpdash-app:t3: loaded"; else bad "U8"; cat "$fx/out"; fi
good_host; mkdir -p "$MPDASH_ROOT/images"; mk_tar mpdash-app-t4.tar '["mpdash-app:t4"]'; printf 'Loaded image: mpdash-app:t4\nLoaded image: other:1\n' >"$fx/loaded"
if ! run_up --images "$MPDASH_ROOT/images/mpdash-app-t4.tar" && grep -q 'want exactly' "$fx/out"; then ok "U9 docker load reports another image: stop"; else bad "U9"; cat "$fx/out"; fi
unset MPDASH_PREFLIGHT MPDASH_SMOKE

# smoke fails while a disabled mcp still listens.
good_host; echo 'LISTEN 0 4096 127.0.0.1:18302 0.0.0.0:*' >>"$fx/ss"
out="$("$shared/smoke.sh" 2>&1 || true)"
grep -q 'FAIL  mcp disabled but port 18302 is open' <<<"$out" && ok "S1 smoke: mcp disabled but port open -> FAIL" || { bad "S1"; echo "$out" | tail -n 15; }

# --- links, modes, records -----------------------------------------------------------------
inode() { python3 -I -c 'import os,sys; print(os.stat(sys.argv[1]).st_ino)' "$1"; }
mode_of() { python3 -I -c 'import os,sys; print(format(os.stat(sys.argv[1]).st_mode & 0o777, "o"))' "$1"; }

# 1. First run: /srv/mpdash/state does not exist yet, the live/file comparison must still work.
good_host; rm -rf "${MPDASH_ROOT:?}/state"
run_pre "P24 first run without state dir: live == file comparison passes" PASS
[ ! -e "$MPDASH_ROOT/state" ] && ok "P25 preflight did not create the state dir" || bad "P25 state dir created by preflight"

# 2. Import line: record first, Caddyfile replaced atomically (rename, owner / mode kept, fsync).
good_host; chmod 640 "$MPDASH_CADDYFILE"; ino="$(inode "$MPDASH_CADDYFILE")"; orig="$(cat "$MPDASH_CADDYFILE")"
if "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && [ "$(inode "$MPDASH_CADDYFILE")" != "$ino" ] && [ "$(mode_of "$MPDASH_CADDYFILE")" = 640 ] \
   && grep -q "^sync with-record $tmp/etc/caddy/.Caddyfile.mpdash." "$fx/calls" && [ "$(grep -vxF "$IMPORT_LINE" "$MPDASH_CADDYFILE")" = "$orig" ] \
   && [ -z "$(find "$tmp/etc/caddy" -maxdepth 1 -name '.Caddyfile.mpdash.*')" ] && grep -q ' import-added-by-us$' "$MPDASH_ROOT/state/caddy-import"; then
  ok "C17 --add-import: record written before the Caddyfile, temp file in /etc/caddy, fsync, rename, mode kept"
else bad "C17"; cat "$fx/out"; cat "$fx/calls"; fi
good_host; orig="$(cat "$MPDASH_CADDYFILE")"; ino="$(inode "$MPDASH_CADDYFILE")"; touch "$fx/sync-fail"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] && [ "$(inode "$MPDASH_CADDYFILE")" = "$ino" ] \
   && [ ! -e "$MPDASH_FAKE_TARGET" ] && [ ! -e "$MPDASH_ROOT/state/caddy-import" ] && [ "$(reloads)" = 0 ] \
   && [ -z "$(find "$tmp/etc/caddy" -maxdepth 1 -name '.Caddyfile.mpdash.*')" ]; then
  ok "C18 write of the new Caddyfile fails: old file untouched, temp removed, record dropped, no reload"
else bad "C18"; cat "$fx/out"; fi
good_host; touch "$fx/break-sticky"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q '^load' "$fx/calls" && [ "$(reloads)" = 2 ] \
   && [ -f "$MPDASH_ROOT/state/caddy-import" ] && [ ! -e "$MPDASH_ROOT/state/caddy-installed" ] && [ ! -e "$MPDASH_FAKE_TARGET" ] && grep -q 'records kept' "$fx/out"; then
  ok "C19 sites still differ after the automatic revert: caddy-import kept for rollback.sh, caddy-installed = disk (nothing)"
else bad "C19"; cat "$fx/out"; fi
# Review: on an update the kept install record must name the restored (previous) file.
good_host; mkdir -p "$tmp/etc/caddy/sites"; printf '\n%s\n' "$IMPORT_LINE" >>"$MPDASH_CADDYFILE"
"$shared/caddy-add.sh" >"$fx/out" 2>&1 || bad "C21 setup"
cp "$shared/caddy/mpdash.caddy" "$fx/mpdash-v2.caddy"; echo "# v2" >>"$fx/mpdash-v2.caddy"; touch "$fx/break-sticky"; : >"$fx/calls"
if ! MPDASH_CADDY_SITE_SRC="$fx/mpdash-v2.caddy" "$shared/caddy-add.sh" >"$fx/out" 2>&1 && cmp -s "$shared/caddy/mpdash.caddy" "$MPDASH_FAKE_TARGET" \
   && grep -qF "$(python3 -I -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$MPDASH_FAKE_TARGET") $MPDASH_FAKE_TARGET" "$MPDASH_ROOT/state/caddy-installed"; then
  ok "C21 update reverted, sites still differ: caddy-installed names the restored previous mpdash.caddy"
else bad "C21"; cat "$fx/out"; cat "$MPDASH_ROOT/state/caddy-installed"; fi
# Review: a failure inside a function (put_file -> chown) still fires the ERR trap (set -E).
good_host; orig="$(cat "$MPDASH_CADDYFILE")"; touch "$fx/chown-fail"
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'reverted, Caddy was NOT reloaded' "$fx/out" && [ ! -e "$MPDASH_FAKE_TARGET" ] \
   && [ ! -e "$MPDASH_ROOT/state/caddy-import" ] && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] && [ -z "$(find "$tmp/etc/caddy" -name '.mpdash*.tmp')" ]; then
  ok "C20 chown fails inside put_file: ERR trap undoes the run (record dropped, no temp files)"
else bad "C20"; cat "$fx/out"; fi
good_host; chmod 640 "$MPDASH_CADDYFILE"; orig="$(cat "$MPDASH_CADDYFILE")"
"$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 || bad "R11 setup"
ino="$(inode "$MPDASH_CADDYFILE")"; : >"$fx/calls"
if "$shared/rollback.sh" >"$fx/out" 2>&1 && [ "$(cat "$MPDASH_CADDYFILE")" = "$orig" ] && [ "$(inode "$MPDASH_CADDYFILE")" != "$ino" ] \
   && [ "$(mode_of "$MPDASH_CADDYFILE")" = 640 ] && grep -qE "^sync (with-record )?$tmp/etc/caddy/.Caddyfile.mpdash." "$fx/calls"; then
  ok "R11 rollback: Caddyfile restored from the backup by rename (mode kept, fsync)"
else bad "R11"; cat "$fx/out"; fi
good_host; "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 || bad "R10 setup"
echo "# edited by hand" >>"$MPDASH_CADDYFILE"; edited="$(cat "$MPDASH_CADDYFILE")"; : >"$fx/calls"
if ! "$shared/rollback.sh" >"$fx/out" 2>&1 && grep -q 'not exactly backup + our import line' "$fx/out" && [ "$(cat "$MPDASH_CADDYFILE")" = "$edited" ] && [ "$(reloads)" = 0 ]; then
  ok "R10 rollback: Caddyfile != backup + import line -> STOP for Caddy, file untouched"
else bad "R10"; cat "$fx/out"; fi
good_host; "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 || bad "R12 setup"
: >"$fx/calls"; touch "$fx/break-sticky"
if ! "$shared/rollback.sh" >"$fx/out" 2>&1 && grep -q 'CHANGED after the reload' "$fx/out" \
   && [ -f "$MPDASH_ROOT/state/caddy-import" ] && [ -f "$MPDASH_ROOT/state/caddy-installed" ]; then
  ok "R12 rollback: sites differ after the reload -> state records kept"
else bad "R12"; cat "$fx/out"; fi

# 3. Cron must run; the watchdog shares the deploy lock; the stop flag is re-read after start.
export MPDASH_PREFLIGHT=true MPDASH_SMOKE=true
good_host; echo inactive >"$fx/unit-cron"
if ! run_up && grep -q 'cron is' "$fx/out" && nochange && [ ! -e "$MPDASH_CRON_FILE" ]; then ok "U10 cron not active: stop before any change"; else bad "U10"; cat "$fx/out"; fi
good_host; printf 'w1\n' >"$fx/ids"; printf 'container w1\n' >"$MPDASH_ROOT/state/docker-owned"; echo 20971520 >"$fx/df_kb"; touch "$fx/lock-held"; : >"$fx/calls"
"$shared/watchdog.sh" >/dev/null 2>&1 || true
if ! grep -q '^docker stop' "$fx/calls" && [ ! -e "$MPDASH_ROOT/state/watchdog.stopped" ] && grep -q 'lock held' "$MPDASH_ROOT/state/watchdog.log" 2>/dev/null; then
  ok "W4 watchdog: deploy lock held -> tick skipped"
else bad "W4"; cat "$fx/calls"; fi
good_host; touch "$fx/flag-on-up"
if ! run_up && grep -q 'compose .* stop worker' "$fx/calls" && grep -q 'stop flag appeared' "$fx/out" && [ -f "$MPDASH_ROOT/state/docker-owned" ]; then
  ok "U11 stop flag set while the worker started: worker stopped again, STOP"
else bad "U11"; cat "$fx/out"; fi
# Review: cron ticks skip while up.sh holds the lock, so up.sh runs the watchdog check itself.
good_host; printf 'w1\n' >"$fx/ids"; printf 'container w1\n' >"$MPDASH_ROOT/state/docker-owned"; echo 20971520 >"$fx/df_kb"
if ! run_up && grep -q '^docker stop -t 30 w1' "$fx/calls" && grep -q 'free on' "$MPDASH_ROOT/state/watchdog.stopped" && grep -q 'stop flag appeared' "$fx/out"; then
  ok "U15 disk low after the start: watchdog check under up.sh's lock stops the worker, STOP"
else bad "U15"; cat "$fx/out"; fi

# 4. pg_dump gate: scratch restore, row counts of core / ops / app compared, scratch dropped.
line_of() { grep -n -- "$1" "$fx/calls" | "${2:-head}" -1 | cut -d: -f1; }
good_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"
if run_up && [ -n "$(line_of 'pg_restore .*-d mpdash_restore_check')" ] \
   && [ "$(line_of 'drop database if exists mpdash_restore_check' tail)" -gt "$(line_of 'pg_restore .*-d mpdash_restore_check')" ] \
   && [ "$(line_of 'pg_restore .*-d mpdash_restore_check')" -lt "$(line_of 'run --rm -T migrate')" ]; then
  ok "U13 dump restored into mpdash_restore_check, counts equal, scratch dropped, then migrate"
else bad "U13"; cat "$fx/out"; fi
if [ -n "$(line_of 'stop worker api mcp web')" ] && [ "$(line_of 'stop worker api mcp web')" -lt "$(line_of 'pg_dump')" ]; then
  ok "U16 writers of the previous version stopped before pg_dump (live counts stay those of the dump)"
else bad "U16"; grep -E 'stop|pg_dump' "$fx/calls"; fi
good_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"; printf 'core.item 2\nops.schema_migration 18\n' >"$fx/counts-scratch"
if ! run_up && grep -q 'core.item' "$fx/out" && grep -q 'migrations NOT run' "$fx/out" && ! grep -q 'run --rm -T migrate' "$fx/calls" \
   && grep -q 'drop database if exists mpdash_restore_check' "$fx/calls" && ! ls "$MPDASH_ROOT"/backups/pre-migrate-*.dump >/dev/null 2>&1; then
  ok "U14 row count differs after the scratch restore: STOP, migrations not run, scratch dropped"
else bad "U14"; cat "$fx/out"; fi
# A failed migration rolls back; the services of the previous
# version that ran before the deploy start again instead of staying stopped.
good_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"; printf 'worker\napi\nweb\n' >"$fx/running"; touch "$fx/migrate-fail"
if ! run_up && [ -n "$(line_of 'run --rm -T migrate')" ] && [ -n "$(line_of 'start worker api web')" ] \
   && [ "$(line_of 'start worker api web')" -gt "$(line_of 'run --rm -T migrate')" ] && grep -q 'started again' "$fx/out" \
   && ! grep -q -- '--remove-orphans' "$fx/calls"; then
  ok "UM1 worker migrate fails: STOP, the stopped services of the previous version (worker api web) started again"
else bad "UM1"; cat "$fx/out"; grep -E "stop|start|migrate" "$fx/calls"; fi
good_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"; printf 'worker\napi\nweb\n' >"$fx/running"
if run_up && ! grep -q 'start worker' "$fx/calls" && grep -q -- '--remove-orphans' "$fx/calls"; then
  ok "UM2 migrations applied: no restart of the previous version, the new one starts"
else bad "UM2"; cat "$fx/out"; grep -E "stop|start" "$fx/calls"; fi
# One migration file is one transaction: the files before the failed one stay applied. The
# previous version starts again only on the ledger it ran on.
db_host() { good_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"; printf 'worker\napi\nweb\n' >"$fx/running"; }
applying() { for v in "$@"; do printf '{"ts":"t","event":"migrate.apply","version":"%s"}\n' "$v"; done; }
no_start() { ! grep -qE 'compose .* start( |$)' "$fx/calls" && ! grep -q -- '--remove-orphans' "$fx/calls"; }
marker="$MPDASH_ROOT/state/migrate-incomplete"
first_dump() { find "$MPDASH_ROOT/backups" -name 'pre-migrate-*.dump' | sort | head -1; }
db_host; touch "$fx/migrate-fail"; applying 0022_b.sql >"$fx/migrate-out"
if ! run_up && [ -n "$(line_of 'start worker api web')" ] && grep -q 'failed: 0022_b.sql' "$fx/out" && grep -q 'ledger unchanged' "$fx/out" && [ ! -e "$marker" ]; then
  ok "UM4 the first file fails: ledger unchanged, the previous version started again, the file named"
else bad "UM4"; cat "$fx/out"; grep -E "stop|start|migrate" "$fx/calls"; fi
db_host; touch "$fx/migrate-fail"; applying 0022_b.sql 0023_c.sql >"$fx/migrate-out"; printf '0021_a.sql aa\n0022_b.sql bb\n' >"$fx/ledger-after"
if ! run_up && no_start && grep -q 'applied: 0022_b.sql$' "$fx/out" && grep -q 'failed: 0023_c.sql$' "$fx/out" && ! grep -q 'not applied' "$fx/out" \
   && grep -q 'worker api web .*stay stopped' "$fx/out" && grep -qE '^ +/.*/deploy/shared/up\.sh$' "$fx/out" && grep -qF "$(first_dump)" "$fx/out" && [ -s "$marker" ]; then
  ok "UM5 a file committed, the next failed: nothing started, applied and failed files, rerun and restore commands"
else bad "UM5"; cat "$fx/out"; grep -E "stop|start|migrate" "$fx/calls"; fi
# The rerun fails at the same file: its own ledger did not change, but the database still is not
# the one of the previous version. The dump of the first run is the one to restore: retention keeps it.
made="$(first_dump)"; dump1="$MPDASH_ROOT/backups/pre-migrate-20200101T000000Z.dump"
mv "$made" "$dump1"; sed "s|$made|$dump1|" "$marker" >"$fx/marker" || true; cp "$fx/marker" "$marker"
for d in 20200102 20200103 20200104; do echo x >"$MPDASH_ROOT/backups/pre-migrate-${d}T000000Z.dump"; done
cp "$fx/ledger-after" "$fx/ledger"; rm "$fx/ledger-after" "$fx/migrate-ran"; applying 0023_c.sql >"$fx/migrate-out"
if ! run_up && no_start && grep -q 'failed: 0023_c.sql$' "$fx/out" && grep -qF "$dump1" "$fx/out" && [ -s "$dump1" ] \
   && [ ! -e "$MPDASH_ROOT/backups/pre-migrate-20200103T000000Z.dump" ]; then
  ok "UM6 the rerun fails at the same file: still nothing started, the dump of the first run kept and named"
else bad "UM6"; cat "$fx/out"; ls "$MPDASH_ROOT/backups"; grep -E "stop|start|migrate" "$fx/calls"; fi
# The dump was restored by hand: the ledger is the old one again, the record is dropped.
cp -R "$MPDASH_ROOT/state" "$tmp/state-incomplete"
rm "$fx/ledger" "$fx/migrate-ran"; applying 0022_b.sql >"$fx/migrate-out"
if ! run_up && [ -n "$(line_of 'start worker api web')" ] && [ ! -e "$marker" ]; then ok "UM7 after a restore of the dump a failure starts the previous version again"
else bad "UM7"; cat "$fx/out"; fi
db_host; cp "$tmp/state-incomplete/migrate-incomplete" "$marker"; printf '0021_a.sql aa\n0022_b.sql bb\n' >"$fx/ledger"
if run_up && [ ! -e "$marker" ] && grep -q -- '--remove-orphans' "$fx/calls"; then ok "UM8 a successful rerun drops the record and starts the new version"
else bad "UM8"; cat "$fx/out"; fi
db_host; touch "$fx/migrate-fail" "$fx/ledger-down-after"; applying 0022_b.sql >"$fx/migrate-out"
if ! run_up && no_start && grep -q 'ledger cannot be read' "$fx/out" && grep -q 'stay stopped' "$fx/out" && grep -qF "$(first_dump)" "$fx/out"; then
  ok "UM9 the ledger cannot be read after the failure: nothing started, the same next steps"
else bad "UM9"; cat "$fx/out"; fi
db_host; touch "$fx/ledger-down"
if ! run_up && ! grep -q 'run --rm -T migrate' "$fx/calls" && grep -q 'migrations NOT run' "$fx/out" && [ -n "$(line_of 'start worker api web')" ]; then
  ok "UM10 the ledger cannot be read before the migrations: they do not run, the previous version started again"
else bad "UM10"; cat "$fx/out"; fi
# Dumps made in one second get names of their own: the pinned dump of the first run is never
# replaced by one of the half-migrated database, however often the rerun fails.
db_host; echo 20251203T101010Z >"$fx/now"; printf 'first' >"$fx/dump"
touch "$fx/migrate-fail"; applying 0022_b.sql 0023_c.sql >"$fx/migrate-out"; printf '0021_a.sql aa\n0022_b.sql bb\n' >"$fx/ledger-after"
run_up || true
pinned="$(sed -n 's/^dump //p' "$marker")"; same=1
cp "$fx/ledger-after" "$fx/ledger"; rm "$fx/ledger-after"
for n in 1 2 3 4; do
  if [ "$n" = 3 ]; then echo 20251203T101011Z >"$fx/now"; fi
  rm -f "$fx/migrate-ran"; printf 'retry%s' "$n" >"$fx/dump"; ! run_up || same=0
  [ "$(cat "$pinned")" = first ] && grep -qF "$(sha256sum "$pinned" | cut -d' ' -f1)" "$pinned.sha256" && grep -qF "<$pinned " "$fx/out" || same=0
done
if [ "$same" = 1 ] && [ "$(find "$MPDASH_ROOT/backups" -name 'pre-migrate-*.dump' | wc -l | tr -d ' ')" = 3 ] \
   && [ "$(find "$MPDASH_ROOT/backups" -name 'pre-migrate-*.dump' -exec cat {} + | grep -oE 'first|retry[34]' | sort | tr '\n' ' ')" = "first retry3 retry4 " ]; then
  ok "UM11 four failed reruns, two in the second of the first run: the first dump untouched, the last two kept next to it"
else bad "UM11"; cat "$fx/out"; grep -H . "$MPDASH_ROOT"/backups/*.dump; fi
# A clock set back: the dump just made sorts as the oldest, retention still keeps it.
db_host; echo 20251203T101010Z >"$fx/now"; mkdir -p "$MPDASH_ROOT/backups"
for d in 20260101 20260102; do echo x >"$MPDASH_ROOT/backups/pre-migrate-${d}T000000Z.dump"; done
if run_up && [ -s "$MPDASH_ROOT/backups/pre-migrate-20251203T101010Z.dump" ]; then ok "UM12 the dump of this run is kept whatever the clock says"
else bad "UM12"; cat "$fx/out"; ls "$MPDASH_ROOT/backups"; fi
# Without the list of running services there is nothing to start
# again after a STOP – the deploy aborts before any service is stopped.
good_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"; printf 'worker\n' >"$fx/running"; touch "$fx/ps-fail" "$fx/migrate-fail"
if ! run_up && [ -n "$(line_of 'ps --services --status running')" ] && grep -q 'cannot list the running services' "$fx/out" \
   && ! grep -qE 'compose .* (stop|start|rm)( |$)' "$fx/calls" && ! grep -qE 'pg_dump|run --rm -T migrate|--remove-orphans' "$fx/calls"; then
  ok "UM3 compose ps fails: STOP before stop – no service stopped, no dump, no migrate"
else bad "UM3"; cat "$fx/out"; grep -E "stop|start|migrate|pg_dump|ps " "$fx/calls"; fi

# 5. Image cleanup only by ids recorded in state, never by tag.
good_host; mkdir -p "$MPDASH_ROOT/images"; mk_tar mpdash-app-t5.tar '["mpdash-app:t5"]'; echo "Loaded image: mpdash-app:t5" >"$fx/loaded"
echo sha256:cur >"$fx/image-id"; printf 'sha256:old1\nsha256:old2\n' >"$MPDASH_ROOT/state/images-owned"; printf 'foreign1\nforeign2\nforeign3\n' >"$fx/image-tags"
if run_up --images "$MPDASH_ROOT/images/mpdash-app-t5.tar" && grep -q '^docker image rm sha256:old1$' "$fx/calls" && ! grep -q '^docker image rm sha256:old2' "$fx/calls" \
   && ! grep -q '^docker image rm sha256:cur' "$fx/calls" && ! grep -q '^docker image rm mpdash-app' "$fx/calls" \
   && [ "$(cat "$MPDASH_ROOT/state/images-owned")" = "$(printf 'sha256:old2\nsha256:cur')" ]; then
  ok "U12 retention: only recorded image ids removed (current + previous kept), never by tag"
else bad "U12"; cat "$fx/out"; grep 'image' "$fx/calls"; fi
# 6. The bot depends on Telegram: it starts last and alone, never ahead of the disk watchdog.
good_host; touch "$fx/bot-down"
run_up || true
if [ -f "$MPDASH_CRON_FILE" ] && grep -q '^cron-present-at-bot-up' "$fx/calls" && grep -q 'bot did not become healthy' "$fx/out" \
   && [ -f "$MPDASH_ROOT/state/docker-owned" ]; then ok "U17 bot unhealthy: watchdog cron file installed before the bot start, ids recorded"
else bad "U17"; cat "$fx/out"; fi
good_host; run_up || true
main_up="$(grep 'compose .* up .*--remove-orphans' "$fx/calls" || true)"
if [[ "$main_up" == *" db auth rest api-gw worker api web" ]] && grep -qE 'compose .* up -d --wait --wait-timeout [0-9]+ bot$' "$fx/calls" \
   && [ "$(line_of 'up .*--remove-orphans')" -lt "$(line_of ' bot$')" ]; then ok "U18 the main start names the services without the bot; the bot has its own bounded wait"
else bad "U18"; grep ' up ' "$fx/calls"; fi
good_host; sed 's/^MPDASH_MCP_ALLOWED_USERS=$/MPDASH_MCP_ALLOWED_USERS=u1/' "$MPDASH_ROOT/secrets/stack.env" >"$fx/env"; cat "$fx/env" >"$MPDASH_ROOT/secrets/stack.env"; run_up || true
if grep -qE 'compose .*--profile mcp up .*--remove-orphans db auth rest api-gw worker api web mcp$' "$fx/calls"; then ok "U19 mcp enabled: part of the main start"
else bad "U19"; grep ' up ' "$fx/calls"; fi
in_compose="$(awk '/^services:/{s=1;next} /^[a-z]/{s=0} s && /^  [a-z][a-z0-9-]*:$/ {sub(/:$/, "", $1); print $1}' "$shared/compose.yml" | grep -vxE 'bot|mcp|migrate' | sort)"
in_lib="$(bash -c 'source "$1"; printf "%s\n" "${MPDASH_CORE_SERVICES[@]}"' _ "$shared/lib.sh" 2>/dev/null | sort || true)"
[ "$in_compose" = "$in_lib" ] && ok "U20 MPDASH_CORE_SERVICES = every long-running service of compose.yml but bot and mcp" || bad "U20 compose: $in_compose / lib: $in_lib"

# bot-up.sh: only the bot is recreated; the rest of the stack keeps running.
run_bot() { local rc=0; : >"$fx/calls"; "$shared/bot-up.sh" >"$fx/out" 2>&1 || rc=$?; return "$rc"; }
bot_host() { good_host; printf 'w1\n' >"$fx/ids"; printf 'container w1\n' >"$MPDASH_ROOT/state/docker-owned"; }
bot_host; mkdir -p "$MPDASH_ROOT/data/db"; echo 17 >"$MPDASH_ROOT/data/db/PG_VERSION"; echo bot2 >"$fx/bot-new-id"
if run_bot && grep -qE 'compose .* up -d --wait --wait-timeout [0-9]+ --no-deps --force-recreate bot$' "$fx/calls" \
   && ! grep -qE 'compose .* (stop|run|down|rm|pull)|pg_dump' "$fx/calls" && grep -qx 'container bot2' "$MPDASH_ROOT/state/docker-owned"; then
  ok "B1 bot-up: only the bot recreated (no stop, dump or migration), new id recorded"
else bad "B1"; cat "$fx/out" "$fx/calls"; fi
bot_host; echo bot3 >"$fx/bot-new-id"; touch "$fx/bot-down"
if ! run_bot && grep -qx 'container bot3' "$MPDASH_ROOT/state/docker-owned"; then ok "B2 bot-up: unhealthy bot -> STOP, its id recorded all the same"
else bad "B2"; cat "$fx/out"; fi
bot_host; printf 'c7\n' >>"$fx/ids"
if ! run_bot && grep -q 'not recorded by up.sh' "$fx/out" && nochange; then ok "B3 bot-up: unrecorded 'mpdash' container -> nothing changed"; else bad "B3"; cat "$fx/out"; fi
good_host
if ! run_bot && grep -q 'run up.sh first' "$fx/out" && nochange; then ok "B4 bot-up: stack never started -> nothing changed"; else bad "B4"; cat "$fx/out"; fi
bot_host; : >"$MPDASH_ROOT/secrets/telegram-bot.token"
if ! run_bot && grep -q 'telegram-bot.token' "$fx/out" && nochange; then ok "B5 bot-up: empty token file -> nothing changed"; else bad "B5"; cat "$fx/out"; fi
bot_host; touch "$fx/lock-held"
if ! run_bot && grep -q 'holds .*deploy.lock' "$fx/out" && nochange; then ok "B6 bot-up: deploy lock held -> nothing changed"; else bad "B6"; cat "$fx/out"; fi
unset MPDASH_PREFLIGHT MPDASH_SMOKE

# --- own domains: stack.env is the only place, nothing is hardcoded ----------------------------
DOM_A=(--web-domain shop.seller.test --mcp-domain mcp.seller.test)
set_domains() { sed -e "s/^MPDASH_WEB_DOMAIN=.*/MPDASH_WEB_DOMAIN=$1/" -e "s/^MPDASH_MCP_DOMAIN=.*/MPDASH_MCP_DOMAIN=$2/" "$MPDASH_ROOT/secrets/stack.env" >"$fx/env"; cat "$fx/env" >"$MPDASH_ROOT/secrets/stack.env"; }
export MPDASH_PREFLIGHT=true MPDASH_SMOKE=true
good_host; set_domains CHANGE_ME_WEB_DOMAIN CHANGE_ME_MCP_DOMAIN
if ! run_up && grep -q -- '--web-domain' "$fx/out" && nochange && [ ! -e "$MPDASH_ROOT/state/fw-installed" ]; then ok "D2 up.sh without domains: stop before any change"; else bad "D2"; cat "$fx/out"; fi
good_host; rm "$MPDASH_ROOT/secrets/stack.env"
if ! run_up && grep -q -- '--web-domain' "$fx/out" && nochange && [ ! -e "$MPDASH_ROOT/secrets/stack.env" ]; then ok "D3 first run without domains: stop, stack.env not generated"; else bad "D3"; cat "$fx/out"; fi
d4=0
for pair in "https://shop.seller.test mcp.seller.test" "shop.seller.test shop.seller.test" "shop mcp.seller.test" "SHOP.seller.test mcp.seller.test" "shop.seller.test/x mcp.seller.test" "-shop.seller.test mcp.seller.test" "203.0.113.10 mcp.seller.test"; do
  good_host
  if run_up --web-domain "${pair% *}" --mcp-domain "${pair#* }" || ! nochange; then d4=1; echo "accepted: $pair"; fi
done
[ "$d4" = 0 ] && ok "D4 malformed, equal or address-like domains: stop before any change" || bad "D4"
good_host
if run_up "${DOM_A[@]}" && grep -qx 'MPDASH_WEB_DOMAIN=shop.seller.test' "$MPDASH_ROOT/secrets/stack.env" && grep -qx 'MPDASH_MCP_DOMAIN=mcp.seller.test' "$MPDASH_ROOT/secrets/stack.env" \
   && [ "$(grep -c '_DOMAIN=' "$MPDASH_ROOT/secrets/stack.env")" = 2 ] \
   && [ -n "$(line_of 'psql .*-v resource=https://mcp.seller.test/mcp')" ] \
   && [ "$(line_of 'psql .*-v resource=https://mcp.seller.test/mcp')" -gt "$(line_of 'run --rm -T migrate')" ]; then
  ok "D5 --web-domain / --mcp-domain kept in stack.env; MCP audience written to the database after the migrations"
else bad "D5"; cat "$fx/out"; grep resource "$fx/calls" || true; fi
unset MPDASH_PREFLIGHT MPDASH_SMOKE

good_host; set_domains shop.seller.test mcp.seller.test
if "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q '^shop.seller.test {$' "$MPDASH_FAKE_TARGET" && grep -q '^mcp.seller.test {$' "$MPDASH_FAKE_TARGET" \
   && grep -q 'X-Forwarded-Host shop.seller.test$' "$MPDASH_FAKE_TARGET" && grep -q 'X-Forwarded-Host mcp.seller.test$' "$MPDASH_FAKE_TARGET" \
   && ! grep -q 'example\.com' "$MPDASH_FAKE_TARGET"; then ok "C22 caddy-add: the vhosts carry the domains of stack.env"
else bad "C22"; cat "$fx/out"; fi
good_host; set_domains CHANGE_ME_WEB_DOMAIN CHANGE_ME_MCP_DOMAIN
if ! "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'MPDASH_WEB_DOMAIN' "$fx/out" && [ ! -e "$MPDASH_FAKE_TARGET" ] && [ "$(reloads)" = 0 ]; then
  ok "C23 caddy-add without domains: stop, nothing changed"; else bad "C23"; cat "$fx/out"; fi
# A new server: Caddy's own default Caddyfile has one port-only site.
fresh_caddyfile() { printf '# The Caddyfile of the package\n:80 {\n\troot * /usr/share/caddy\n\tfile_server\n}\n' >"$MPDASH_CADDYFILE"; }
good_host; fresh_caddyfile; run_pre "P35 new server, default Caddyfile (:80 only): PASS" PASS
good_host; fresh_caddyfile
if "$shared/caddy-add.sh" --add-import >"$fx/out" 2>&1 && grep -q 'http://localhost:80 200' "$fx/out" && [ "$(reloads)" = 1 ]; then
  ok "C24 new server: the default :80 site is the before/after check"; else bad "C24"; cat "$fx/out"; fi
good_host; : >"$MPDASH_CADDYFILE"; run_pre "P36 empty Caddyfile: FAIL names the way out" FAIL "no existing site.*:80"
good_host; set_domains shop.seller.test mcp.seller.test; out="$("$shared/smoke.sh" --caddy 2>&1 || true)"
grep -q 'caddy: web login (shop.seller.test)' <<<"$out" && ok "S15 smoke --caddy asks the domains of stack.env" || { bad "S15"; grep -i caddy <<<"$out"; }
# comment lines are skipped: usage text may show the reserved example hosts (cabinet./mcp.example.com)
in_files=""
for f in "$shared/up.sh" "$shared/caddy-add.sh" "$shared/smoke.sh" "$shared/compose.yml" "$shared/env.example"; do
  if grep -vE '^[[:space:]]*#' "$f" | grep -qE '(mpdash|mcp)\.example\.com'; then in_files="$in_files $f"; fi
done
[ -z "$in_files" ] && ok "D6 no domain in the scripts, compose.yml and env.example" || bad "D6 domain in: $in_files"

# 7. Runbook: preflight --archive-size before the archive is copied; current names.
good_host; rm "$fx/image"; rm -f "$MPDASH_ROOT/secrets/stack.env"
out="$("$shared/preflight.sh" --archive-size 1500000000 2>&1)" && grep -q 'PLAN  copy the archive (1430 MiB)' <<<"$out" \
  && ok "P26 first run, --archive-size, no image yet: PASS with a copy PLAN" || { bad "P26"; echo "$out" | grep -E 'FAIL|PLAN'; }
doc="$shared/../../docs/deploy-shared.md"
pre_line="$(grep -n 'preflight.sh --archive-size' "$doc" | head -1 | cut -d: -f1 || true)"
copy_line="$(grep -n 'mpdash-app-<tag>.tar.* root@.*:/srv/mpdash/images/' "$doc" | head -1 | cut -d: -f1 || true)"
if [ -n "$pre_line" ] && [ -n "$copy_line" ] && [ "$pre_line" -lt "$copy_line" ] && ! grep -q '/root/mpdash-app' "$doc" "$shared/build-images.sh" \
   && grep -q 'mpdash-edge.secret' "$doc" && grep -q '/etc/caddy/sites/mpdash-edge.secret' "$shared/caddy-add.sh"; then
  ok "D1 runbook: --archive-size preflight before the copy to /srv/mpdash/images, mpdash-edge.secret named"
else bad "D1 runbook order / names (preflight line ${pre_line:-none}, copy line ${copy_line:-none})"; fi

# --- %iface listeners, host isolation (mpdash-fw) ---------------------------
fwlive() { iptables -w -t "$1" -S; ip6tables -w -t "$1" -S; }
njumps() { { fwlive filter; fwlive mangle; } | grep -c -- '-j MPDASH-FW$' || true; }
busy_ss() {  # listeners of a shared host (synthetic addresses and ports, the form of ss -Htln)
  : >"$fx/ss"
  for a in 0.0.0.0:22 '[::]:22' 0.0.0.0:80 0.0.0.0:443 127.0.0.53%lo:53 127.0.0.54%lo:53 127.0.0.1:2019 \
           192.0.2.10:9101 192.0.2.10:9102 192.0.2.10%tailscale0:9201 '[fd00:db8::10]%tailscale0:50001'; do
    printf 'LISTEN 0 4096 %s 0.0.0.0:*\n' "$a" >>"$fx/ss"
  done
}

# A. systemd-resolved stubs 127.0.0.53%lo:53 / 127.0.0.54%lo:53 are loopback listeners.
good_host; printf 'LISTEN 0 4096 127.0.0.53%%lo:53 0.0.0.0:*\nLISTEN 0 4096 127.0.0.54%%lo:53 0.0.0.0:*\nLISTEN 0 4096 [::1]%%lo:53 [::]:*\n' >>"$fx/ss"
out="$("$shared/preflight.sh" 2>&1)" && ! grep -q '127\.0\.0\.5[34]\|::1\]' <<<"$out" \
  && ok "P27 resolved stub 127.0.0.53%lo:53 / 127.0.0.54%lo:53 counted as loopback" || { bad "P27"; grep -E 'FAIL|listener' <<<"$out"; }
# B. listeners on host addresses: OK while mpdash-fw can be installed, FAIL when it cannot.
good_host; busy_ss; out="$("$shared/preflight.sh" 2>&1)" && grep -q 'PLAN  mpdash-fw: no MPDASH-FW rules' <<<"$out" \
  && grep -q 'OK    non-loopback listeners isolated from mpdash containers by mpdash-fw: .*192.0.2.10:9101 .*\[fd00:db8::10\]:50001' <<<"$out" \
  && ! grep -q '127.0.0.53' <<<"$out" \
  && ok "P28 listeners of a shared host (Tailscale IP, %tailscale0): isolated by mpdash-fw, PASS with a PLAN" || { bad "P28"; grep -E 'FAIL|mpdash-fw|listener' <<<"$out"; }
good_host; echo 'LISTEN 0 4096 0.0.0.0:5432 0.0.0.0:*' >>"$fx/ss"; touch "$fx/ipt-down"
run_pre "P29 public listener, iptables does not answer: FAIL" FAIL "non-loopback listeners besides 22/80/443: 0.0.0.0:5432"
good_host; touch "$fx/ipt-noaddrtype"; run_pre "P30 addrtype match not usable: FAIL" FAIL "mpdash-fw cannot be installed: .*addrtype"
good_host; iptables -w -t filter -N MPDASH-FW; : >"$fx/calls"; run_pre "P31 a MPDASH-FW chain we did not record: FAIL" FAIL "mpdash-fw cannot be installed: foreign"
good_host; echo '[Unit]' >"$MPDASH_FW_UNIT"; run_pre "P32 a mpdash-fw.service we did not write: FAIL" FAIL "mpdash-fw cannot be installed: foreign .*mpdash-fw.service"
good_host; busy_ss; : >"$fx/calls"; "$shared/preflight.sh" >/dev/null 2>&1 || true
grep -qE '^(ip6?tables|systemctl (enable|disable|daemon-reload))' "$fx/calls" && bad "P33 preflight changed iptables / systemd" || ok "P33 preflight: no iptables or systemd change"

export MPDASH_PREFLIGHT=true MPDASH_SMOKE=true
changing='^(reload|load|docker (compose .*(up|down|pull|run|rm)|image load|load|rm|network rm|run|stop)|ip6?tables |systemctl (enable|daemon-reload))'
good_host
if run_up && [ "$(line_of 'iptables -t filter -I INPUT 1 -i br-mpd-int -j MPDASH-FW')" -lt "$(line_of 'compose .* up -d --wait db')" ] \
   && [ "$(line_of 'ip6tables -t mangle -I PREROUTING 1 -i br-mpd-int -m addrtype --dst-type LOCAL -j MPDASH-FW')" -lt "$(line_of 'compose .* up -d --wait db')" ] \
   && [ "$(njumps)" = 18 ] && [ "$(fwlive filter | grep -cxF -- '-A MPDASH-FW -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN')" = 2 ] \
   && [ "$(fwlive mangle | grep -cxF -- '-A MPDASH-FW -j DROP')" = 2 ] && [ -f "$MPDASH_ROOT/state/fw-installed" ] \
   && grep -qx "ExecStart=/.*/deploy/shared/mpdash-fw.sh apply" "$MPDASH_FW_UNIT" \
   && grep -qx 'Before=docker.service' "$MPDASH_FW_UNIT" && [ -s "$MPDASH_ROOT/state/fw-unit-installed" ] && grep -q '^systemctl enable mpdash-fw.service' "$fx/calls" \
   && [ "$("$shared/mpdash-fw.sh" status | cut -d' ' -f1)" = active ]; then
  ok "U17 mpdash-fw: MPDASH-FW in INPUT and PREROUTING (IPv4, IPv6) before the first container, recorded, mpdash-fw.service before docker, enabled"
else bad "U17"; cat "$fx/out"; fwlive filter; fwlive mangle; fi
if run_up && ! grep -qE '^ip6?tables -t [a-z]+ -(N|A|I|F)' "$fx/calls" && [ "$(njumps)" = 18 ] && ! grep -q 'daemon-reload' "$fx/calls"; then
  ok "U18 rerun: rules and unit already in place, nothing added twice"
else bad "U18"; grep -E 'tables|systemctl' "$fx/calls"; fi
good_host; iptables -w -t mangle -N MPDASH-FW
if ! run_up && grep -q 'mpdash-fw: foreign' "$fx/out" && nochange; then ok "U19 foreign MPDASH-FW chain: STOP before any change"; else bad "U19"; cat "$fx/out"; fi
good_host; echo '[Unit]' >"$MPDASH_FW_UNIT"
if ! run_up && grep -q 'mpdash-fw: foreign' "$fx/out" && nochange && [ "$(cat "$MPDASH_FW_UNIT")" = '[Unit]' ]; then ok "U20 mpdash-fw.service not ours: STOP, unit untouched"; else bad "U20"; cat "$fx/out"; fi
good_host; touch "$fx/ipt-fail"
if ! run_up && grep -q 'containers NOT started' "$fx/out" && ! grep -q 'compose .* up' "$fx/calls" && [ -f "$MPDASH_ROOT/state/fw-installed" ]; then
  ok "U21 iptables fails: STOP, no container started, the record names what may be half done"
else bad "U21"; cat "$fx/out"; fi
good_host; echo n1 >"$fx/nets"; printf 'network n1\n' >"$MPDASH_ROOT/state/docker-owned"; echo '<no value>' >"$fx/bridge-n1"
if ! run_up && grep -q 'not on a br-mpd\* bridge' "$fx/out" && nochange; then ok "U22 existing network with a generated bridge name: STOP before any change"; else bad "U22"; cat "$fx/out"; fi

# Review of the change: tailnet, a half-done apply, a hung boot unit, isolation lost later.
good_host
if run_up && [ "$(fwlive mangle | grep -cxF -- '-A FORWARD -i br-mpd-int -o tailscale0 -j MPDASH-FW')" = 2 ] \
   && grep -qx 'TimeoutStartSec=30' "$MPDASH_FW_UNIT" && grep -q '^ExecStart=' "$MPDASH_FW_UNIT"; then
  ok "U23 mangle FORWARD -o tailscale0 -> MPDASH-FW (IPv4, IPv6); unit with TimeoutStartSec=30"
else bad "U23"; fwlive mangle; fi
iptables -w -t filter -D INPUT -i br-mpd-int -j MPDASH-FW; ip6tables -w -t mangle -D FORWARD -i br-mpd-int -o tailscale0 -j MPDASH-FW
if [ "$("$shared/mpdash-fw.sh" status | cut -d' ' -f1)" = partial ] && run_up && [ "$(njumps)" = 18 ]; then
  ok "U24 half-done apply (live ⊂ record): status partial, up.sh completes it"
else bad "U24"; cat "$fx/out"; fi
printf 'w1\n' >"$fx/ids"; printf 'container w1\n' >"$MPDASH_ROOT/state/docker-owned"; iptables -w -t filter -D INPUT -i br-mpd-int -j MPDASH-FW; : >"$fx/calls"
"$shared/watchdog.sh" >/dev/null 2>&1 || true
if grep -q '^docker stop -t 30 w1' "$fx/calls" && grep -q 'mpdash-fw is not active' "$MPDASH_ROOT/state/watchdog.stopped"; then
  ok "W5 watchdog: mpdash-fw recorded but not active -> recorded containers stopped, stop flag written"
else bad "W5"; cat "$fx/calls"; fi
good_host; printf 'w1\n' >"$fx/ids"; printf 'container w1\n' >"$MPDASH_ROOT/state/docker-owned"; : >"$fx/calls"; "$shared/watchdog.sh" >/dev/null 2>&1 || true
grep -q '^docker stop' "$fx/calls" && bad "W6 watchdog stopped containers without a mpdash-fw record" || ok "W6 watchdog: mpdash-fw never installed -> no isolation stop"

# Review #1: fail-closed boot order – a docker.service drop-in requires mpdash-fw.service.
good_host
if run_up && grep -qx 'Requires=mpdash-fw.service' "$MPDASH_FW_DROPIN" && grep -qx 'After=mpdash-fw.service' "$MPDASH_FW_DROPIN" \
   && [ -s "$MPDASH_ROOT/state/fw-dropin-installed" ] && grep -qx 'Before=docker.service' "$MPDASH_FW_UNIT" \
   && [ "$(line_of 'systemctl daemon-reload')" -lt "$(line_of 'compose .* up -d --wait db')" ] \
   && [ "$("$shared/mpdash-fw.sh" boot | cut -d' ' -f1)" = required ] && grep -q 'mpdash-fw: written: .*mpdash-fw.conf' "$fx/out"; then
  ok "U25 install: docker.service drop-in Requires= / After=mpdash-fw.service written and recorded before the first container"
  [ "$(line_of 'systemctl start mpdash-fw.service')" -lt "$(line_of 'compose .* up -d --wait db')" ] \
    && ok "U25b install: mpdash-fw.service started once under systemd before the first container" || bad "U25b"
else bad "U25"; cat "$fx/out"; cat "$MPDASH_FW_DROPIN" 2>/dev/null || true; fi
if run_up && ! grep -q 'daemon-reload' "$fx/calls" && ! grep -q 'mpdash-fw: written' "$fx/out"; then ok "U26 rerun: drop-in already in place, no daemon-reload"; else bad "U26"; cat "$fx/out"; fi
touch "$fx/dropin-notloaded"
if ! run_up && grep -q 'daemon-reload' "$fx/calls" && grep -q 'does not require mpdash-fw.service after daemon-reload' "$fx/out" && ! grep -q 'compose .* up' "$fx/calls" \
   && [ "$("$shared/mpdash-fw.sh" boot | cut -d' ' -f1)" = notloaded ]; then
  ok "U26b requirement not loaded by systemd: daemon-reload, still missing -> STOP, no container; boot = notloaded"
else bad "U26b"; cat "$fx/out"; fi
rm -f "$fx/dropin-notloaded"
touch "$fx/enable-fail"
if ! run_up && ! grep -q 'compose .* up' "$fx/calls"; then ok "U26c systemctl enable / start of mpdash-fw.service fails -> STOP, no container"; else bad "U26c"; cat "$fx/out"; fi
rm -f "$fx/enable-fail"
good_host; mkdir -p "$(dirname "$MPDASH_FW_DROPIN")"; printf '[Unit]\nAfter=foo.service\n' >"$MPDASH_FW_DROPIN"
if ! run_up && grep -q 'mpdash-fw: foreign .*mpdash-fw.conf' "$fx/out" && nochange && [ "$(cat "$MPDASH_FW_DROPIN")" = "$(printf '[Unit]\nAfter=foo.service')" ]; then
  ok "U27 foreign docker.service drop-in mpdash-fw.conf: STOP before any change, untouched"
else bad "U27"; cat "$fx/out"; fi
good_host; mkdir -p "$(dirname "$MPDASH_FW_DROPIN")"; echo '[Unit]' >"$MPDASH_FW_DROPIN"
run_pre "P34 foreign docker.service drop-in: preflight FAIL" FAIL "mpdash-fw cannot be installed: foreign .*mpdash-fw.conf"
good_host; out="$("$shared/preflight.sh" 2>&1)" && grep -q 'PLAN  mpdash-fw boot: absent' <<<"$out" \
  && ok "P35 preflight: drop-in not yet written -> PLAN" || { bad "P35"; grep mpdash-fw <<<"$out"; }
good_host; run_up || bad "R16 setup"; : >"$fx/calls"
if "$shared/rollback.sh" --keep-caddy >"$fx/out" 2>&1 && [ ! -e "$MPDASH_FW_DROPIN" ] && [ ! -e "$MPDASH_ROOT/state/fw-dropin-installed" ] \
   && [ ! -e "$MPDASH_FW_UNIT" ] && grep -q '^systemctl daemon-reload' "$fx/calls" && grep -q 'mpdash-fw: docker.service drop-in removed' "$fx/out"; then
  ok "R16 rollback: our docker.service drop-in removed, daemon-reload"
else bad "R16"; cat "$fx/out"; fi
good_host; run_up || bad "R17 setup"; { echo '# edited by hand' >>"$MPDASH_FW_DROPIN"; } 2>/dev/null || true; edited="$(cat "$MPDASH_FW_DROPIN" 2>/dev/null || true)"; : >"$fx/calls"
if ! "$shared/rollback.sh" --keep-caddy >"$fx/out" 2>&1 && [ "$(cat "$MPDASH_FW_DROPIN")" = "$edited" ] && [ -f "$MPDASH_FW_UNIT" ] \
   && grep -q 'mpdash-fw.conf is not the drop-in up.sh wrote – left alone' "$fx/out" && [ "$(njumps)" = 18 ] && ! grep -qE '^(ip6?tables|systemctl)' "$fx/calls"; then
  ok "R17 rollback: drop-in changed by hand -> drop-in, unit and rules left alone, exit 1"
else bad "R17"; cat "$fx/out"; fi

# rollback: rules and unit go after the containers, only if exactly recorded.
good_host; run_up || bad "R13 setup"; : >"$fx/calls"
if "$shared/rollback.sh" --keep-caddy >"$fx/out" 2>&1 && [ "$(njumps)" = 0 ] && [ "$({ fwlive filter; fwlive mangle; } | grep -c MPDASH-FW || true)" = 0 ] \
   && [ ! -e "$MPDASH_FW_UNIT" ] && [ ! -e "$MPDASH_ROOT/state/fw-installed" ] && grep -q '^systemctl disable mpdash-fw.service' "$fx/calls" \
   && [ "$(line_of 'compose .* down')" -lt "$(line_of 'iptables -t filter -D INPUT')" ]; then
  ok "R13 rollback: containers first, then MPDASH-FW jumps and chains (IPv4, IPv6) and mpdash-fw.service removed"
else bad "R13"; cat "$fx/out"; fi
good_host; run_up || bad "R14 setup"; iptables -w -t filter -A MPDASH-FW -j ACCEPT; : >"$fx/calls"
if ! "$shared/rollback.sh" --keep-caddy >"$fx/out" 2>&1 && grep -q 'differ from' "$fx/out" && [ "$(njumps)" = 18 ] && [ -f "$MPDASH_FW_UNIT" ]; then
  ok "R14 rollback: MPDASH-FW edited by hand -> rules and unit left as is, exit 1"
else bad "R14"; cat "$fx/out"; fi
good_host; iptables -w -t filter -N MPDASH-FW; iptables -w -t filter -I INPUT 1 -i br-mpd-int -j MPDASH-FW; : >"$fx/calls"
"$shared/rollback.sh" --keep-caddy >"$fx/out" 2>&1 || true
if [ "$(njumps)" = 1 ] && ! grep -qE '^ip6?tables' "$fx/calls" && grep -q 'none removed' "$fx/out"; then ok "R15 rollback: unrecorded MPDASH-FW not touched"; else bad "R15"; cat "$fx/out"; fi

# smoke: mpdash-fw active, bridges, every host listener unreachable from worker, api and bot, egress.
smoke_out() { "$shared/smoke.sh" 2>&1 || true; }
# probed SVC – SVC's TCP probe got the Tailscale listeners, IPv4 and IPv6.
# Order-independent: smoke sorts targets with the caller's locale (en_US puts the IPv6 one first, C last).
probed() { grep "exec -T $1 node -e " "$fx/calls" | grep -q "192.0.2.10:9201" && grep "exec -T $1 node -e " "$fx/calls" | grep -qF "[fd00:db8::10]:50001"; }
good_host; busy_ss; out="$(smoke_out)"
grep -q 'FAIL  mpdash-fw: absent' <<<"$out" && ok "S2 smoke: mpdash-fw not installed -> FAIL" || { bad "S2"; grep mpdash-fw <<<"$out"; }
good_host; busy_ss; "$shared/mpdash-fw.sh" install >/dev/null 2>&1; echo n1 >"$fx/nets"; : >"$fx/calls"; out="$(smoke_out)"
if grep -q 'OK    mpdash-fw: 18 jump rules' <<<"$out" && grep -q 'OK    every network of mpdash on a br-mpd\* bridge' <<<"$out" \
   && grep -q 'OK    isolation: from worker no host listener answers (.*172.30.0.1:22.*192.0.2.10:9101.*)' <<<"$out" \
   && grep -q 'OK    isolation: from api no host listener answers' <<<"$out" \
   && grep -q 'OK    isolation: from bot no host listener answers (.*172.30.0.1:22.*192.0.2.10:9101.*)' <<<"$out" \
   && grep -q 'OK    worker egress' <<<"$out" \
   && probed worker && probed api && probed bot && ! grep -q '127\.0\.0\.53' "$fx/calls" \
   && ! grep -qE '^FAIL  (mpdash-fw|isolation|worker egress|networks)' <<<"$out"; then
  ok "S3 smoke: every host listener (Tailscale IP, wildcard via the bridge gateway) probed from worker, api and bot, none answers; egress ok"
else
  # The probe calls too (script cut out): the output alone cannot show why a check on them failed.
  bad "S3"; grep -E 'mpdash-fw|isolation|egress|bridge' <<<"$out"
  grep ' node -e ' "$fx/calls" | sed -E 's/(exec -T [a-z-]+ node -e) .*\); \} /\1 <probe> /' || true
fi
echo 192.0.2.10:9102 >"$fx/probe-open-api"; out="$(smoke_out)"
grep -q 'FAIL  isolation: api reaches host listeners 192.0.2.10:9102' <<<"$out" && ok "S4 smoke: a listener answers from api -> FAIL" || { bad "S4"; grep isolation <<<"$out"; }
rm -f "$fx/probe-open-api"; echo 172.30.0.1:22 >"$fx/probe-open-bot"; out="$(smoke_out)"
grep -q 'FAIL  isolation: bot reaches host listeners 172.30.0.1:22' <<<"$out" && grep -q '^smoke: FAIL' <<<"$out" \
  && ok "S4b smoke: a listener answers from bot -> FAIL" || { bad "S4b"; grep isolation <<<"$out"; }
rm -f "$fx/probe-open-bot"; touch "$fx/egress-down"; out="$(smoke_out)"
grep -q 'FAIL  worker egress' <<<"$out" && ok "S5 smoke: worker cannot reach WB / Ozon -> FAIL" || { bad "S5"; grep egress <<<"$out"; }
rm -f "$fx/egress-down"; echo 'br-1234' >"$fx/bridge-n1"; out="$(smoke_out)"
grep -q 'FAIL  networks not on a br-mpd\* bridge' <<<"$out" && ok "S6 smoke: network on a generated bridge -> FAIL" || { bad "S6"; grep bridge <<<"$out"; }
rm -f "$fx/bridge-n1"

# Review #2: no host listener list, no gateway, an unknown probe error -> FAIL, never OK.
: >"$fx/ss"; out="$(smoke_out)"
grep -q 'FAIL  isolation: no non-loopback listener' <<<"$out" && ! grep -q '^OK    isolation' <<<"$out" \
  && ok "S7 smoke: empty listener list (ss) -> isolation FAIL" || { bad "S7"; grep isolation <<<"$out"; }
busy_ss; touch "$fx/ss-fail"; out="$(smoke_out)"
grep -q 'FAIL  isolation: cannot list the host.s listeners' <<<"$out" && ! grep -q '^OK    isolation' <<<"$out" \
  && ok "S8 smoke: ss fails -> isolation FAIL" || { bad "S8"; grep isolation <<<"$out"; }
rm -f "$fx/ss-fail"; touch "$fx/no-gw"; out="$(smoke_out)"
grep -q 'FAIL  isolation: no gateway address of the mpdash networks – wildcard listeners .*0.0.0.0:22.* not probed' <<<"$out" \
  && ! grep -q '^OK    isolation' <<<"$out" \
  && ok "S9 smoke: wildcard listeners, no bridge gateway -> isolation FAIL" || { bad "S9"; grep isolation <<<"$out"; }
rm -f "$fx/no-gw"; echo EACCES >"$fx/probe-code"; out="$(smoke_out)"
grep -q 'FAIL  isolation: probe in worker: unexpected result .*closed(EACCES) 192.0.2.10:9101' <<<"$out" \
  && ! grep -q '^OK    isolation' <<<"$out" \
  && ok "S10 smoke: probe error other than timeout / refused / unreachable -> FAIL, printed" || { bad "S10"; grep isolation <<<"$out"; }
echo ECONNREFUSED >"$fx/probe-code"; out="$(smoke_out)"
[ "$(grep -c '^OK    isolation: from' <<<"$out")" = 3 ] && ok "S11 smoke: ECONNREFUSED counts as blocked" || { bad "S11"; grep isolation <<<"$out"; }
rm -f "$fx/probe-code"; touch "$fx/probe-crash"; out="$(smoke_out)"
[ "$(grep -c 'FAIL  isolation: probe in [a-z]* did not run: .*executable file not found' <<<"$out")" = 3 ] && ! grep -q '^OK    isolation' <<<"$out" \
  && ok "S12 smoke: node missing in the container -> FAIL with the error" || { bad "S12"; grep isolation <<<"$out"; }
rm -f "$fx/probe-crash"

# Review #1: docker.service requires mpdash-fw.service (drop-in), so docker does not
# start mpdash's containers at boot when mpdash-fw failed.
grep -q 'OK    mpdash-fw boot: docker.service requires mpdash-fw.service' <<<"$out" \
  && ok "S13 smoke: the docker.service drop-in is reported" || { bad "S13"; grep 'mpdash-fw' <<<"$out"; }
mv "$MPDASH_FW_DROPIN" "$fx/dropin.saved" 2>/dev/null || true; out="$(smoke_out)"
grep -q 'FAIL  mpdash-fw boot: absent' <<<"$out" && ok "S14 smoke: drop-in missing -> FAIL" || { bad "S14"; grep 'mpdash-fw' <<<"$out"; }
mv "$fx/dropin.saved" "$MPDASH_FW_DROPIN" 2>/dev/null || true
unset MPDASH_PREFLIGHT MPDASH_SMOKE

if grep -q 'mpdash-fw.service' "$doc" && grep -q 'MPDASH-FW' "$doc" && grep -q 'rollback.sh' "$doc" && grep -q 'br-mpd-egress' "$doc"; then
  ok "D2 runbook: mpdash-fw rules, unit and their removal described"
else bad "D2 runbook: mpdash-fw not described"; fi

echo
if [ "$failures" -eq 0 ]; then echo "test-shared-scripts: PASS"; else echo "test-shared-scripts: FAIL ($failures)"; exit 1; fi
