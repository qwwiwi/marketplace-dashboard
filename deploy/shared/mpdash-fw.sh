#!/usr/bin/env bash
# Host isolation of mpdash's containers. mpdash's compose networks have fixed bridge names
# (br-mpd-int, br-mpd-edge, br-mpd-egress; compose.yml). A container on such a bridge may not
# open a connection to the host itself – any address: loopback, public, a VPN like Tailscale (filter INPUT) –
# nor, through a DNAT of a port another container publishes on a host address, to that container
# (mangle PREROUTING runs before the DNAT). Not affected: replies of connections the host opened
# (Caddy -> 127.0.0.1:1830x via docker-proxy or DNAT), container <-> container on the same bridge,
# traffic to other hosts (worker -> WB / Ozon), Docker's DNS (127.0.0.11 inside the container).
#
# Rules, for iptables and ip6tables (the latter only if the kernel has IPv6), in tables filter
# and mangle, each with its own chain MPDASH-FW:
#   -A MPDASH-FW -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
#   -A MPDASH-FW -j DROP
# and, for each of the three bridges by its full name (a pattern would catch a foreign br-mpd...):
#   filter: -I INPUT 1 -i br-mpd-int -j MPDASH-FW
#   mangle: -I PREROUTING 1 -i br-mpd-int -m addrtype --dst-type LOCAL -j MPDASH-FW
#   mangle: -I FORWARD 1 -i br-mpd-int -o tailscale0 -j MPDASH-FW   (no new connection into the tailnet)
# RETURN, not ACCEPT: these chains only ever drop; everything else stays with the host's rules.
# The chains are not Docker's (Docker never flushes them), so they can be put in place before
# docker.service starts: mpdash-fw.service runs `apply` at boot, Before=docker.service.
# Fail-closed: a drop-in docker.service.d/mpdash-fw.conf (Requires= / After=mpdash-fw.service) keeps
# Docker down when mpdash-fw.service fails – meant for a host whose Docker runs only mpdash, so no mpdash
# container ever runs without the rules (restart: unless-stopped would bring them back otherwise).
#
# A named instance (MPDASH_INSTANCE, lib.sh) has its own chain MPDASH-FW-NAME for its own bridges
# br-NAME-* and its own unit mpdash-fw-NAME.service, also before docker.service – but NO drop-in:
# Docker and the other instances must start even if this one cannot. Two things keep its containers
# from running without the rules, and neither needs the code directory, /srv or lib.sh:
#   - the unit runs mpdash-fw-NAME.sh next to it: the functions fw_apply needs, written out of this file;
#   - if that fails all the same, mpdash-fw-NAME-failed.service (OnFailure=, After=docker.service), one
#     line of shell, stops the containers with the label of this project, and nothing else.
# No script restarts or stops docker.service; `systemctl start` of a oneshot unit does not either.
#
# Usage: deploy/shared/mpdash-fw.sh status | boot | apply | install | remove
#   status  – read-only; one line "STATE detail"; exit 0 for active / absent / partial / outdated, 1 otherwise
#   boot    – read-only; one line "STATE detail" about the drop-in; exit 0 only for required
#   apply   – put the rules in place, idempotent (mpdash-fw.service of the install without a name)
#   install – up.sh, before any container starts: record, apply, write and enable mpdash-fw.service,
#             write the docker.service drop-in
#   remove  – rollback.sh, after the containers are gone: rules, unit and drop-in, only if exactly recorded
set -euo pipefail

# shellcheck source=deploy/shared/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

C="$MPDASH_FW_CHAIN"
FW_RULES=("-A $C -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN" "-A $C -j DROP")

fw_families() {
  echo iptables
  if [ -e "$MPDASH_FW_IPV6_PROC" ]; then echo ip6tables; fi
}
# -w 5: wait at most 5 s for the xtables lock (a hung call must not hold up docker.service at boot).
ipt() { local fam="$1"; shift; "$fam" -w 5 "$@"; }
# fw_jump TABLE – the jump rules of TABLE as `-S` prints them, for each bridge of the instance. mangle
# FORWARD: new connections routed out of tailscale0 (the worker's masquerade would show the tailnet
# this host's address).
fw_jump() {
  local br
  for br in "${MPDASH_BRIDGES[@]}"; do
    case "$1" in
      filter) echo "-A INPUT -i $br -j $C" ;;
      mangle)
        echo "-A PREROUTING -i $br -m addrtype --dst-type LOCAL -j $C"
        echo "-A FORWARD -i $br -o $MPDASH_FW_TAILNET_IF -j $C" ;;
    esac
  done
}
# fw_subset – the live lines are a subset of the record (a half-done apply; ours to finish or undo).
fw_subset() { [ -z "$(comm -23 <(printf '%s\n' "$1") <(printf '%s\n' "$2"))" ]; }
# fw_spec – the wanted state, one line per item: "FAMILY TABLE chain|rule|jump SPEC" (= the record).
fw_spec() {
  local fam t r
  for fam in $(fw_families); do
    for t in filter mangle; do
      echo "$fam $t chain -N $C"
      for r in "${FW_RULES[@]}"; do echo "$fam $t rule $r"; done
      fw_jump "$t" | while IFS= read -r j; do echo "$fam $t jump $j"; done
    done
  done
}
# fw_live – the same lines for what is in the kernel now (sorted); returns 2 if a table cannot be read.
fw_live() {
  local fam t out
  for fam in $(fw_families); do
    for t in filter mangle; do
      out="$(ipt "$fam" -t "$t" -S 2>/dev/null)" || return 2
      awk -v p="$fam $t" -v c="$C" '
        $1 == "-N" && $2 == c { print p " chain " $0 }
        $1 == "-A" && $2 == c { print p " rule " $0 }
        $1 == "-A" && $2 != c && $NF == c && $(NF - 1) == "-j" { print p " jump " $0 }' <<<"$out"
    done
  done | sort
}
# fw_probe – read-only: the matches the rules need are usable (-C of a rule that does not exist
# answers 1; a missing extension or table answers 2 or more).
fw_probe() {
  local fam rc
  for fam in $(fw_families); do
    command -v "$fam" >/dev/null 2>&1 || { echo "$fam not installed"; return 1; }
    rc=0; ipt "$fam" -t filter -C INPUT -i "${MPDASH_BRIDGES[0]}" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN >/dev/null 2>&1 || rc=$?
    [ "$rc" -le 1 ] || { echo "$fam: filter / conntrack not usable (exit $rc)"; return 1; }
    rc=0; ipt "$fam" -t mangle -C PREROUTING -i "${MPDASH_BRIDGES[0]}" -m addrtype --dst-type LOCAL -j RETURN >/dev/null 2>&1 || rc=$?
    [ "$rc" -le 1 ] || { echo "$fam: mangle / addrtype not usable (exit $rc)"; return 1; }
  done
}
unit_ours() { file_ours "$MPDASH_FW_UNIT" "$MPDASH_FW_UNIT_RECORD"; }
dropin_ours() { file_ours "$MPDASH_FW_DROPIN" "$MPDASH_FW_DROPIN_RECORD"; }
failed_unit_ours() { file_ours "$MPDASH_FW_FAILED_UNIT" "$MPDASH_FW_FAILED_RECORD"; }
script_ours() { file_ours "$MPDASH_FW_SCRIPT" "$MPDASH_FW_SCRIPT_RECORD"; }
# docker_requires_fw – Docker of this host is kept down without the rules (the install without a name).
docker_requires_fw() { [ "$MPDASH_INSTANCE" = mpdash ]; }
# dropin_loaded – systemd's loaded docker.service has Requires=mpdash-fw.service (a file on disk
# proves nothing without daemon-reload, or if Docker's unit has another name).
dropin_loaded() {
  local req
  req="$(systemctl show -p Requires --value docker.service 2>/dev/null)" || return 1
  case " $req " in *" mpdash-fw.service "*) return 0 ;; *) return 1 ;; esac
}

# fw_boot – the drop-in that makes docker.service require mpdash-fw.service; "STATE detail",
# returns 0 only for required (drop-in and unit both ours, the requirement loaded by systemd).
fw_boot() {
  if ! docker_requires_fw; then
    if [ ! -e "$MPDASH_FW_UNIT" ]; then echo "absent no $MPDASH_FW_UNIT"; return 1; fi
    if ! { unit_ours && failed_unit_ours && script_ours; }; then
      echo "broken $MPDASH_FW_UNIT, $MPDASH_FW_FAILED_UNIT or $MPDASH_FW_SCRIPT is missing or not the one up.sh wrote"
      return 1
    fi
    if ! systemctl is-enabled "$MPDASH_FW_UNIT_NAME" >/dev/null 2>&1; then echo "disabled $MPDASH_FW_UNIT_NAME is not enabled – the rules would be lost on reboot"; return 1; fi
    echo "enabled $MPDASH_FW_UNIT_NAME runs before docker.service; if it fails, the containers of $MPDASH_PROJECT are stopped, Docker and the other instances run"
    return 0
  fi
  if [ ! -e "$MPDASH_FW_DROPIN" ]; then echo "absent no $MPDASH_FW_DROPIN – docker.service would start even if mpdash-fw.service failed"; return 1; fi
  if ! dropin_ours; then echo "foreign $MPDASH_FW_DROPIN exists and is not the drop-in up.sh wrote"; return 1; fi
  if ! { [ -f "$MPDASH_FW_UNIT" ] && unit_ours; }; then
    echo "broken $MPDASH_FW_DROPIN requires mpdash-fw.service, but $MPDASH_FW_UNIT is missing or not ours – docker.service will not start"
    return 1
  fi
  if ! dropin_loaded; then
    echo "notloaded systemctl show docker.service has no Requires=mpdash-fw.service (daemon-reload missing, or Docker's unit is not docker.service)"
    return 1
  fi
  echo "required docker.service requires mpdash-fw.service ($MPDASH_FW_DROPIN)"
}

# fw_status – prints "STATE detail" and returns 0 (active, absent, outdated) or 1.
fw_status() {
  local why live spec rec
  if ! why="$(fw_probe)"; then echo "unavailable $why"; return 1; fi
  live="$(fw_live)" || { echo "unavailable cannot read the iptables tables"; return 1; }
  if [ -e "$MPDASH_FW_UNIT" ] && ! unit_ours; then echo "foreign $MPDASH_FW_UNIT exists and is not the unit up.sh wrote"; return 1; fi
  if [ -e "$MPDASH_FW_DROPIN" ] && ! dropin_ours; then echo "foreign $MPDASH_FW_DROPIN exists and is not the drop-in up.sh wrote"; return 1; fi
  if ! docker_requires_fw && [ -e "$MPDASH_FW_FAILED_UNIT" ] && ! failed_unit_ours; then echo "foreign $MPDASH_FW_FAILED_UNIT exists and is not the unit up.sh wrote"; return 1; fi
  if ! docker_requires_fw && [ -e "$MPDASH_FW_SCRIPT" ] && ! script_ours; then echo "foreign $MPDASH_FW_SCRIPT exists and is not the script up.sh wrote (delete it, then up.sh writes it again)"; return 1; fi
  spec="$(fw_spec | sort)"
  rec=""; [ -f "$MPDASH_FW_RECORD" ] && rec="$(sort "$MPDASH_FW_RECORD")"
  if [ -z "$live" ]; then echo "absent no $C rules in place"; return 0; fi
  if [ -z "$rec" ]; then echo "foreign $C rules exist but $MPDASH_FW_RECORD does not record them"; return 1; fi
  if [ "$live" != "$rec" ]; then
    if fw_subset "$live" "$rec" && fw_subset "$spec" "$live"; then echo "outdated all rules in place, and leftovers of an older version (up.sh removes them)"; return 0; fi
    if fw_subset "$live" "$rec"; then echo "partial only part of $MPDASH_FW_RECORD in place (up.sh completes it)"; return 0; fi
    echo "changed the $C rules differ from $MPDASH_FW_RECORD"; return 1
  fi
  if [ "$rec" != "$spec" ]; then echo "outdated recorded rules of an older version (up.sh replaces them)"; return 0; fi
  echo "active $(grep -c ' jump ' <<<"$live") jump rules to $C (INPUT, PREROUTING, FORWARD -o $MPDASH_FW_TAILNET_IF; $(fw_families | tr '\n' ' ' | sed 's/ $//'))"
}

fw_apply() {
  local fam t cur want base line words
  want="$(printf '%s\n' "${FW_RULES[@]}")"
  for fam in $(fw_families); do
    for t in filter mangle; do
      ipt "$fam" -t "$t" -S "$C" >/dev/null 2>&1 || ipt "$fam" -t "$t" -N "$C"
      cur="$(ipt "$fam" -t "$t" -S "$C" | grep '^-A ' || true)"
      if [ "$cur" != "$want" ]; then
        ipt "$fam" -t "$t" -F "$C"
        for line in "${FW_RULES[@]}"; do read -ra words <<<"$line"; ipt "$fam" -t "$t" "${words[@]}"; done
      fi
      while IFS= read -r line; do
        read -ra words <<<"$line"
        base="${words[1]}"
        if ! ipt "$fam" -t "$t" -C "${words[@]:1}" >/dev/null 2>&1; then
          ipt "$fam" -t "$t" -I "$base" 1 "${words[@]:2}"
        fi
      done < <(fw_jump "$t")
    done
  done
}

# fw_delete_jumps – delete every jump line on stdin ("FAMILY TABLE jump SPEC") that is in place. A busy
# xtables lock (exit 4 after the 5 s of ipt) looks like "not there": the callers read back what is left.
fw_delete_jumps() {
  local fam t kind rest words
  while read -r fam t kind rest; do
    [ "$kind" = jump ] || continue
    read -ra words <<<"$rest"
    while ipt "$fam" -t "$t" -C "${words[@]:1}" >/dev/null 2>&1; do ipt "$fam" -t "$t" -D "${words[@]:1}" || break; done
  done
}
# script_text – the rules of a named instance as a script that needs nothing but bash and iptables: the
# values and functions of fw_apply as they are in this run. Written again by every up.sh.
script_text() {
  echo "#!/bin/bash"
  echo "# Written by deploy/shared/up.sh, removed by rollback.sh (docs/deploy-shared.md): the $C rules of instance"
  echo "# $MPDASH_INSTANCE, run by $MPDASH_FW_UNIT_NAME before Docker starts. Not to be edited."
  echo "set -euo pipefail"
  declare -p C FW_RULES MPDASH_BRIDGES MPDASH_FW_TAILNET_IF MPDASH_FW_IPV6_PROC
  declare -f fw_families ipt fw_jump fw_apply
  echo fw_apply
}

unit_text() {
  if ! docker_requires_fw; then
    cat <<UNIT
# Written by deploy/shared/up.sh, removed by rollback.sh (docs/deploy-shared.md). Puts the $C
# rules of instance $MPDASH_INSTANCE in place before Docker starts its containers: the bridges
# ${MPDASH_BRIDGES[*]} cannot open connections to services of this host.
# Docker does not depend on this unit, and the unit not on the code directory (scripts of the instance):
# Code: $MPDASH_SHARED_DIR
[Unit]
Description=mpdash $MPDASH_INSTANCE: block its Docker bridges (${MPDASH_BRIDGES[*]}) from host services
After=local-fs.target netfilter-persistent.service ufw.service
Before=docker.service
OnFailure=$MPDASH_FW_FAILED_NAME

[Service]
Type=oneshot
RemainAfterExit=yes
TimeoutStartSec=30
ExecStart=/bin/bash $MPDASH_FW_SCRIPT

[Install]
WantedBy=multi-user.target
UNIT
    return 0
  fi
  cat <<UNIT
# Written by deploy/shared/up.sh, removed by rollback.sh (docs/deploy-shared.md). Puts the
# MPDASH-FW rules in place before Docker starts mpdash's containers: br-mpd* bridges cannot open
# connections to services of this host.
[Unit]
Description=mpdash: block mpdash's Docker bridges (br-mpd*) from host services
After=local-fs.target netfilter-persistent.service ufw.service
Before=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
TimeoutStartSec=30
ExecStart=$MPDASH_SHARED_DIR/mpdash-fw.sh apply

[Install]
WantedBy=multi-user.target
UNIT
}

# failed_unit_text – `$$` is `$` for systemd. All containers of the project, also one that is just being
# started: three passes; docker stop also keeps them down at the next boot (restart: unless-stopped).
# A service that does not react to the stop signal is killed after 5 s, it has no isolation; only the
# database, on the internal network and stopped last, has 30 s for a clean stop.
# Docker not up yet or a failed stop: again in 5 s. Nothing is stopped once the rules are back (up.sh).
failed_unit_text() {
  local project="--filter label=com.docker.compose.project=$MPDASH_PROJECT"
  cat <<UNIT
# Written by deploy/shared/up.sh, removed by rollback.sh. Started by $MPDASH_FW_UNIT_NAME when it fails:
# stops the containers of instance $MPDASH_INSTANCE only, they have no isolation. Needs no file of ours.
[Unit]
Description=mpdash $MPDASH_INSTANCE: stop its containers, they have no host isolation
After=docker.service

[Service]
Type=oneshot
Restart=on-failure
RestartSec=5
ExecStart=/bin/sh -c 'for pass in 1 2 3; do systemctl is-active -q $MPDASH_FW_UNIT_NAME && exit 0; systemctl is-active -q docker.service || exit 1; ids=\$\$(docker ps -aq $project) || exit 1; db=\$\$(docker ps -aq $project --filter label=com.docker.compose.service=db) || exit 1; rest=; for id in \$\$ids; do [ "\$\$id" = "\$\$db" ] || rest="\$\$rest \$\$id"; done; bad=0; [ -z "\$\$rest" ] || docker stop -t 5 \$\$rest || bad=1; [ -z "\$\$db" ] || docker stop -t 30 \$\$db || bad=1; [ \$\$bad = 0 ] || exit 1; sleep 3; done'
UNIT
}

dropin_text() {
  cat <<DROPIN
# Written by deploy/shared/up.sh (mpdash-fw.sh install), removed by rollback.sh (docs/deploy-shared.md).
# For a host whose Docker runs only mpdash: docker.service does not start unless mpdash-fw.service put
# the MPDASH-FW rules in place, so mpdash's containers never run without host isolation.
[Unit]
Requires=mpdash-fw.service
After=mpdash-fw.service
DROPIN
}

# publish_text FUNCTION DEST RECORD – DEST is what FUNCTION prints; returns 1 if it was already.
publish_text() {
  local new
  new="$MPDASH_STATE_DIR/$(basename "$2").new"
  "$1" >"$new"
  if cmp -s "$new" "$2" && file_ours "$2" "$3"; then rm -f "$new"; return 1; fi
  publish_file "$new" "$2" "$3"
  log "mpdash-fw: written: $2"
}

fw_install() {
  local st new reload=0 spec old="" live
  st="$(fw_status)" || die "mpdash-fw: $st – nothing changed by mpdash-fw; check by hand"
  # The record first: a half-done apply is still known as ours. Rules of an older version stay in the
  # record and in place until the new ones are: the containers that run now are isolated all the time.
  spec="$(fw_spec)"
  if [ -f "$MPDASH_FW_RECORD" ]; then old="$(grep -vxF -f <(printf '%s\n' "$spec") "$MPDASH_FW_RECORD" || true)"; fi
  fw_record() { printf '%s\n' "$@" | awk 'NF' >"$MPDASH_FW_RECORD.tmp"; chmod 600 "$MPDASH_FW_RECORD.tmp"; mv -f "$MPDASH_FW_RECORD.tmp" "$MPDASH_FW_RECORD"; }
  fw_record "$spec" "$old"
  if docker_requires_fw; then
    fw_apply || die "mpdash-fw: applying the rules failed – containers NOT started; rollback.sh removes what is recorded"
  else
    # The script that will run at boot puts them in place now: one that does not work is seen before
    # it is published.
    new="$MPDASH_STATE_DIR/$(basename "$MPDASH_FW_SCRIPT").try"
    script_text >"$new"
    bash "$new" || die "mpdash-fw: applying the rules failed – containers NOT started; rollback.sh removes what is recorded"
    rm -f "$new"
  fi
  if [ -n "$old" ]; then
    fw_delete_jumps <<<"$old"
    # The record names the old rules until the kernel no longer has them.
    if ! live="$(fw_live)" || grep -qxF -f <(printf '%s\n' "$old") <<<"$live"; then
      die "mpdash-fw: the old rules could not be removed or read back (is another program changing iptables?); the new ones are in place, the record keeps both – run up.sh again"
    fi
    fw_record "$spec"
  fi
  st="$(fw_status)" || true
  [ "${st%% *}" = active ] || die "mpdash-fw: after apply: $st – containers NOT started"
  log "mpdash-fw: $st"
  if docker_requires_fw; then
    if publish_text unit_text "$MPDASH_FW_UNIT" "$MPDASH_FW_UNIT_RECORD"; then reload=1; fi
    # The drop-in after the unit (it requires it).
    mkdir -p "$(dirname "$MPDASH_FW_DROPIN")"
    if publish_text dropin_text "$MPDASH_FW_DROPIN" "$MPDASH_FW_DROPIN_RECORD"; then reload=1; fi
    dropin_loaded || reload=1
  else
    # What the unit names goes before the unit.
    publish_text script_text "$MPDASH_FW_SCRIPT" "$MPDASH_FW_SCRIPT_RECORD" || true
    if publish_text failed_unit_text "$MPDASH_FW_FAILED_UNIT" "$MPDASH_FW_FAILED_RECORD"; then reload=1; fi
    if publish_text unit_text "$MPDASH_FW_UNIT" "$MPDASH_FW_UNIT_RECORD"; then reload=1; fi
  fi
  # Also after a run that was killed between writing a file and the reload.
  if [ "$(systemctl show -p NeedDaemonReload --value "$MPDASH_FW_UNIT_NAME" 2>/dev/null || true)" = yes ]; then reload=1; fi
  if [ "$reload" -eq 1 ]; then systemctl daemon-reload; fi
  ! docker_requires_fw || dropin_loaded || die "mpdash-fw: docker.service does not require mpdash-fw.service after daemon-reload (Docker's unit is not docker.service?) – containers NOT started"
  systemctl enable "$MPDASH_FW_UNIT_NAME" >/dev/null 2>&1 || die "mpdash-fw: systemctl enable $MPDASH_FW_UNIT_NAME failed – the rules are in place now but would be lost on reboot"
  # Run the unit once now (start, never restart: Requires= would restart Docker too): a unit that
  # cannot run under systemd shows here, not at the next boot as a Docker that does not start.
  if docker_requires_fw; then
    systemctl start mpdash-fw.service || die "mpdash-fw: systemctl start mpdash-fw.service failed (journalctl -u mpdash-fw) – Docker would not start at the next boot; containers NOT started"
    log "mpdash-fw: mpdash-fw.service enabled and started (runs before docker.service at boot; docker.service requires it)"
  else
    systemctl start "$MPDASH_FW_UNIT_NAME" || die "mpdash-fw: systemctl start $MPDASH_FW_UNIT_NAME failed (journalctl -u $MPDASH_FW_UNIT_NAME) – containers NOT started"
    log "mpdash-fw: $MPDASH_FW_UNIT_NAME enabled and started (runs before docker.service at boot; docker.service does not depend on it)"
  fi
}

# fw_unit_stop – after the unit file is gone and systemd has read that: the unit itself would stay loaded
# as active until the next reboot, and a new install could not try it. Its stop would also stop every unit
# that depends on it, Docker directly or over another unit: only if systemd answers and names none. These are
# the dependencies that pass a stop on, seen from our side (Requires=, Requisite=, BindsTo=, PartOf= and
# StopPropagatedFrom= of the other unit).
fw_unit_stop() {
  local by
  if by="$(systemctl show -p RequiredBy,RequisiteOf,BoundBy,ConsistsOf,PropagatesStopTo --value "$MPDASH_FW_UNIT_NAME" 2>/dev/null)" \
     && [ -z "${by//[[:space:]]/}" ] && systemctl stop "$MPDASH_FW_UNIT_NAME"; then return 0; fi
  log "mpdash-fw: $MPDASH_FW_UNIT_NAME stays loaded until the next reboot (docker.service or another unit may still depend on it, or its stop failed); its file and rules are gone"
}

fw_remove() {
  local live rec fam t f rc=0 reload=0 loaded=0
  # A drop-in we did not write may require our unit: rules, unit and drop-in all stay (consistent).
  if [ -e "$MPDASH_FW_DROPIN" ] && ! dropin_ours; then
    log "mpdash-fw: $MPDASH_FW_DROPIN is not the drop-in up.sh wrote – left alone; $C rules and $MPDASH_FW_UNIT kept too, check by hand"
    return 1
  fi
  if [ ! -f "$MPDASH_FW_RECORD" ]; then log "mpdash-fw: no $MPDASH_FW_RECORD – no rule is known as ours, none removed"; else
    live="$(fw_live)" || { log "mpdash-fw: cannot read the iptables tables – left as is"; return 1; }
    rec="$(sort "$MPDASH_FW_RECORD")"
    if [ -n "$live" ] && ! fw_subset "$live" "$rec"; then
      log "mpdash-fw: the $C rules differ from $MPDASH_FW_RECORD – rules and unit left as is, check by hand (iptables -S; ip6tables -S)"
      return 1
    fi
    fw_delete_jumps <"$MPDASH_FW_RECORD"
    while read -r fam t _; do
      if ipt "$fam" -t "$t" -S "$C" >/dev/null 2>&1; then ipt "$fam" -t "$t" -F "$C" || true; ipt "$fam" -t "$t" -X "$C" || true; fi
    done < <(awk '$3 == "chain"' "$MPDASH_FW_RECORD")
    if ! live="$(fw_live)" || [ -n "$live" ]; then
      log "mpdash-fw: some $C rules are still in place or cannot be read (is another program changing iptables?) – the record and the unit stay, run rollback.sh again"
      return 1
    fi
    rm -f "$MPDASH_FW_RECORD"
    log "mpdash-fw: recorded rules removed"
  fi
  # The drop-in before the unit: docker.service must not keep requiring a unit that is gone.
  if [ -e "$MPDASH_FW_DROPIN" ]; then
    rm -f "$MPDASH_FW_DROPIN" "$MPDASH_FW_DROPIN_RECORD"
    reload=1
    log "mpdash-fw: docker.service drop-in removed: $MPDASH_FW_DROPIN"
  else
    rm -f "$MPDASH_FW_DROPIN_RECORD"
  fi
  if [ -e "$MPDASH_FW_UNIT" ]; then
    if unit_ours; then
      systemctl disable "$MPDASH_FW_UNIT_NAME" >/dev/null 2>&1 || log "mpdash-fw: systemctl disable failed"
      rm -f "$MPDASH_FW_UNIT" "$MPDASH_FW_UNIT_RECORD"
      reload=1
      log "mpdash-fw: unit removed: $MPDASH_FW_UNIT"
    else
      log "mpdash-fw: $MPDASH_FW_UNIT is not the unit up.sh wrote – left alone"
      rc=1
    fi
  fi
  # After the unit that names them.
  if ! docker_requires_fw && [ ! -e "$MPDASH_FW_UNIT" ]; then
    if [ ! -e "$MPDASH_FW_FAILED_UNIT" ] || failed_unit_ours; then rm -f "$MPDASH_FW_FAILED_UNIT" "$MPDASH_FW_FAILED_RECORD"; reload=1
    else log "mpdash-fw: $MPDASH_FW_FAILED_UNIT is not the unit up.sh wrote – left alone"; rc=1; fi
    if [ ! -e "$MPDASH_FW_SCRIPT" ] || script_ours; then rm -f "$MPDASH_FW_SCRIPT" "$MPDASH_FW_SCRIPT_RECORD"
    else log "mpdash-fw: $MPDASH_FW_SCRIPT is not the script up.sh wrote – left alone"; rc=1; fi
  fi
  # Temporary files of a killed run (publish_file).
  for f in "$MPDASH_FW_UNIT" "$MPDASH_FW_DROPIN" "$MPDASH_FW_FAILED_UNIT" "$MPDASH_FW_SCRIPT"; do drop_temps "$f"; done
  # Also after a run that was killed between removing the files and this point.
  if [ ! -e "$MPDASH_FW_UNIT" ] && systemctl is-active -q "$MPDASH_FW_UNIT_NAME"; then loaded=1 reload=1; fi
  if [ "$reload" -eq 1 ]; then systemctl daemon-reload; fi
  if [ "$loaded" -eq 1 ]; then fw_unit_stop; fi
  return "$rc"
}

case "${1:-}" in
  status) fw_status ;;
  boot) fw_boot ;;
  apply) fw_apply ;;
  install) fw_install ;;
  remove) fw_remove ;;
  *) echo "usage: $0 status | boot | apply | install | remove" >&2; exit 2 ;;
esac
