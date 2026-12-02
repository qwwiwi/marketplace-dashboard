#!/usr/bin/env bash
# Invariants of the root/server procedure: docs/deploy-rootless.md and the root scripts in
# deploy/root/ it calls. Review findings this guards: order of the Docker pin, AppArmor only
# from root's own copy and add-only, package scripts unable to (re)start services, phase
# scripts that really stop, Caddy only through the checked reload, gateway ACLs
# instead of a group and no Caddy restart, rollback only of journaled objects.
#
# Usage: deploy/tests/test-deploy-doc.sh [plan-file]
# `cond && ok ... || bad ...` is intended: ok() only echoes and always returns 0.
# shellcheck disable=SC2015,SC2016
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
doc="${1:-$here/../../docs/deploy-rootless.md}"
root="$here/../root"
[ -f "$doc" ] || { echo "FAIL: plan $doc not found"; exit 1; }

failures=0
ok()  { echo "ok   - $*"; }
bad() { echo "FAIL - $*"; failures=$((failures + 1)); }
first() { grep -nE "$1" "$doc" | head -1 | cut -d: -f1 || true; }
p1="$root/phase1-system.sh"
p3="$root/phase3-caddy.sh"

unset_ctx="$(first '^unset DOCKER_CONTEXT$')"
export_host="$(first '^export DOCKER_HOST=unix:///run/user/1002/docker\.sock$')"
first_docker="$(first '^(docker |dockerd-rootless-setuptool\.sh|systemctl --user enable --now docker)')"
[ -n "$unset_ctx" ] && [ -n "$export_host" ] && [ -n "$first_docker" ] \
  && [ "$unset_ctx" -lt "$first_docker" ] && [ "$export_host" -lt "$first_docker" ] \
  && ok "P1 DOCKER_CONTEXT unset and DOCKER_HOST exported before the first docker command" \
  || bad "P1 docker pin order: unset=${unset_ctx:-none} export=${export_host:-none} first docker=${first_docker:-none}"
preflight_line="$(first '^cd ~/app && deploy/scripts/preflight\.sh')"
run_line="$(first '^docker run ')"
[ -n "$preflight_line" ] && [ -n "$run_line" ] && [ "$preflight_line" -lt "$run_line" ] \
  && ok "P2 the first docker run comes after preflight" || bad "P2 docker run before preflight"
net_line="$(first '^  > ~/.config/systemd/user/docker.service.d/net.conf$')"
inst_line="$(first '^dockerd-rootless-setuptool\.sh install$')"
[ -n "$net_line" ] && [ -n "$inst_line" ] && [ "$net_line" -lt "$inst_line" ] \
  && ok "P2b net.conf written before the rootless installer starts the daemon" || bad "P2b net.conf after the installer"

grep -h 'apparmor_parser -r' "$doc" "$p1" | grep -qv 'без `apparmor_parser -r`' && bad "P3 apparmor_parser -r (replace)" \
  || ok "P3 no apparmor_parser -r (would replace another service's profile)"
grep -q 'apparmor_parser -a "/etc/apparmor.d/$name"' "$p1" && grep -q '"$MPDASH_STAGE_DIR/rootlesskit.apparmor"' "$p1" \
  && grep -q '^  deploy/apparmor/rootlesskit.apparmor ' "$doc" && grep -q '^cd /root/mpdash-m1 && stage/phase1-system.sh apparmor$' "$doc" \
  && ok "P4 AppArmor profile from the sha256-checked stage copy, add-only (phase1-system.sh apparmor)" || bad "P4 AppArmor not from stage or not add-only"

# F9: policy-rc.d only if absent, created via link(2), removed by an EXIT/INT/TERM trap only
# when inode and sha256 still match; PID/start-time diff around apt.
grep -q 'absent "$MPDASH_POLICY_RC"' "$p1" && grep -q "trap 'policy_rc_cleanup' EXIT" "$p1" && grep -q "trap 'policy_rc_cleanup; exit 130' INT TERM" "$p1" \
  && grep -q 'policy_rc_ours="$(stat -c' "$p1" && grep -q 'pids-before-apt.txt" "$MPDASH_M1_DIR/pids-after-apt.txt"' "$p1" \
  && ! grep -q 'policy-rc.d' <(grep -E '^(printf|rm|test|install) ' "$doc") \
  && ok "P5 apt: policy-rc.d only if absent, trap cleanup by inode+hash, PID diff; not by hand in the plan" \
  || bad "P5 policy-rc.d handling"

grep -qE '^rm -f /etc/caddy/sites/mpdash\.caddy' "$doc" && bad "P6 rollback removes mpdash.caddy unconditionally" \
  || ok "P6 rollback removes mpdash.caddy only when the deployment installed it"
grep -qE '^sed -i .*import sites/mpdash' "$doc" && bad "P7 rollback removes the import line unconditionally" \
  || ok "P7 rollback removes the import line only when the deployment added it"
grep -q 'journal_add caddyfile-import' "$p3" && grep -q 'new_file "$MPDASH_STAGE_DIR/mpdash.caddy" "$vhost"' "$p3" \
  && ok "P8 phase 3 records what it added (journal: vhost with hash, import line)" || bad "P8 phase 3 does not record its changes"
p0="$root/phase0-snapshot.sh"
grep -q 'system.control/user-$MPDASH_UID.slice.d' "$p0" && grep -q 'mpdash already appears in /etc/caddy' "$p0" \
  && grep -q 'stops+=("$p already exists' "$p0" && grep -q '^/root/mpdash-m1/stage/phase0-snapshot.sh' <(sed 's/^MPDASH_NB_UNITS="[^"]*" //' "$doc") \
  && ok "P9 phase 0 stops when slice drop-ins, mpdash or any path of the deployment already exist" || bad "P9 phase 0 stop conditions"

# Gateway: ACL instead of a group, two dirs, root publishes a checked hard link.
grep -qF "setfacl -m 'u:caddy:rx,g::---,m::rx,o::---' \"\$MPDASH_GW_PUBLIC_DIR\"" "$p1" \
  && grep -qF "setfacl -m 'd:u::rwx,d:u:caddy:rw-,d:g::---,d:m::rw-,d:o::---' \"\$MPDASH_GW_PRIVATE_DIR\"" "$p1" \
  && grep -q 'new_dir "$MPDASH_GW_PUBLIC_DIR" 700 root:root' "$p1" && grep -q 'new_dir "$MPDASH_GW_PRIVATE_DIR" 700 "$MPDASH_USER:$MPDASH_USER"' "$p1" \
  && grep -q '^stage/phase1-system.sh gateway$' "$doc" \
  && ok "P10 public dir root 0700 + u:caddy:rx, private dir 0700 + default ACL, by mkdir (new_dir), journaled" \
  || bad "P10 gateway dirs / ACLs not as documented"
grep -qE '^(rm -rf? /srv/mpdash-gw|rmdir /srv/mpdash-gw)' "$doc" && bad "P11 the plan removes the gateway dirs by hand" \
  || { grep -q 'socket) if \[ -S "$path" \] && \[ "$(stat -c' "$root/rollback.sh" && grep -q 'rmdir -- "$path"' "$root/rollback.sh" \
       && ok "P11 rollback removes only journaled dirs (rmdir) and a socket link of UID 1002" || bad "P11 rollback of the gateway"; }
grep -nE '127\.0\.0\.1:18000|:18000\\b' "$doc" | grep -v 'ssh -L 127.0.0.1:18000:/srv/mpdash-gw-private/gw.sock' \
  && bad "P12 the plan still uses a host TCP port 18000 for the gateway" \
  || ok "P12 no host TCP port for the gateway (18000 only as the local end of the SSH tunnel)"
grep -q 'publish-gw-socket.sh' "$doc" && grep -q 'ln -P -T' "$root/publish-gw-socket.sh" \
  && grep -q 'mv -T -f' "$root/publish-gw-socket.sh" \
  && ok "P13 the socket is published by root as a checked hard link (ln -P -T), replaced atomically (mv -T)" \
  || bad "P13 no hard-link publication of the gateway socket"
leftover="$(grep -rnE '(^|[^a-z_-])(groupadd|gpasswd|groupdel)([^a-z_-]|$)|systemctl restart caddy|restart caddy' \
  "$doc" "$here/../scripts" "$root" "$here/../caddy" "$here/../../scripts" "$here"/test-*.sh 2>/dev/null \
  | grep -v "^$here/test-deploy-doc.sh:" || true)"
[ -z "$leftover" ] && ok "P14 no groupadd/gpasswd/groupdel and no Caddy restart in plan, scripts or tests" \
  || bad "P14 leftovers: $leftover"
# Caddy changes only through phase3-caddy.sh.
grep -q '^stage/phase3-caddy.sh check' "$doc" && grep -q '^stage/phase3-caddy.sh apply' "$doc" \
  && grep -q 'MPDASH_CADDY_WINDOW_OK' "$p3" && grep -q 'caddy-config-diff.py' "$p3" && grep -q 'ExecReload' "$p3" \
  && grep -q '"$here/phase3-caddy.sh" undo-check' "$root/rollback.sh" \
  && ! grep -nE '(^|&& |; )systemctl reload caddy' "$doc" \
  && ok "P15 Caddy only via phase3-caddy.sh (check/apply, undo-check before undo in rollback), no bare reload" \
  || bad "P15 Caddy reload outside phase3-caddy.sh or a safeguard missing"

# A stop really stops – no `|| echo "СТОП` / `&& echo "СТОП` that goes on, in the
# plan or in any script; every root script runs under set -euo pipefail.
echo_stop="$(grep -rnE '(\|\||&&) *echo "СТОП' "$doc" "$root" "$here/../scripts" || true)"
[ -z "$echo_stop" ] && ok "P16 no 'echo СТОП' that lets a step go on" || bad "P16 echo-only stops: $echo_stop"
missing_strict=""
for f in "$root"/*.sh; do grep -q '^set -euo pipefail$' "$f" || missing_strict="$missing_strict $(basename "$f")"; done
[ -z "$missing_strict" ] && ok "P17 every root script: set -euo pipefail" || bad "P17 without set -euo pipefail:$missing_strict"
# Rollback: user part first, explicit project and profile, volumes kept; root part verifies the journal.
ru="$here/../scripts/rollback-user.sh"
grep -q '^compose --project-name mpdash --profile admin down$' "$ru" && grep -q '^unset DOCKER_CONTEXT$' "$ru" \
  && grep -q 'systemctl --user stop mpdash-backup.service' "$ru" && ! grep -qE 'down.*(-v|--volumes)' "$ru" \
  && grep -q '^~/app/deploy/scripts/rollback-user.sh$' "$doc" && grep -q '^stage/rollback.sh ' "$doc" \
  && ok "P18 rollback: user script (timer+service stopped, no context, -p mpdash --profile admin, volumes kept), then root" \
  || bad "P18 rollback procedure"

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "test-deploy-doc: PASS"
else
  echo "test-deploy-doc: FAIL ($failures)"
  exit 1
fi
