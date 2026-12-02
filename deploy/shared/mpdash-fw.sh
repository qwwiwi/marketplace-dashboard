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
#   filter: -I INPUT 1 -i br-mpd+ -j MPDASH-FW
#   mangle: -I PREROUTING 1 -i br-mpd+ -m addrtype --dst-type LOCAL -j MPDASH-FW
#   mangle: -I FORWARD 1 -i br-mpd+ -o tailscale0 -j MPDASH-FW   (no new connection into the tailnet)
# RETURN, not ACCEPT: these chains only ever drop; everything else stays with the host's rules.
# The chains are not Docker's (Docker never flushes them), so they can be put in place before
# docker.service starts: mpdash-fw.service runs `apply` at boot, Before=docker.service.
# Fail-closed: a drop-in docker.service.d/mpdash-fw.conf (Requires= / After=mpdash-fw.service) keeps
# Docker down when mpdash-fw.service fails – meant for a host whose Docker runs only mpdash, so no mpdash
# container ever runs without the rules (restart: unless-stopped would bring them back otherwise).
#
# Usage: deploy/shared/mpdash-fw.sh status | boot | apply | install | remove
#   status  – read-only; one line "STATE detail"; exit 0 for active / absent / partial / outdated, 1 otherwise
#   boot    – read-only; one line "STATE detail" about the drop-in; exit 0 only for required
#   apply   – put the rules in place, idempotent (mpdash-fw.service; install)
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
# fw_jump TABLE – the jump rules of TABLE as `-S` prints them. mangle FORWARD: new connections
# routed out of tailscale0 (the worker's masquerade would show the tailnet this host's address).
fw_jump() {
  case "$1" in
    filter) echo "-A INPUT -i $MPDASH_FW_IFACE -j $C" ;;
    mangle)
      echo "-A PREROUTING -i $MPDASH_FW_IFACE -m addrtype --dst-type LOCAL -j $C"
      echo "-A FORWARD -i $MPDASH_FW_IFACE -o $MPDASH_FW_TAILNET_IF -j $C" ;;
  esac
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
    rc=0; ipt "$fam" -t filter -C INPUT -i "$MPDASH_FW_IFACE" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN >/dev/null 2>&1 || rc=$?
    [ "$rc" -le 1 ] || { echo "$fam: filter / conntrack not usable (exit $rc)"; return 1; }
    rc=0; ipt "$fam" -t mangle -C PREROUTING -i "$MPDASH_FW_IFACE" -m addrtype --dst-type LOCAL -j RETURN >/dev/null 2>&1 || rc=$?
    [ "$rc" -le 1 ] || { echo "$fam: mangle / addrtype not usable (exit $rc)"; return 1; }
  done
}
unit_ours() { [ -f "$MPDASH_FW_UNIT_RECORD" ] && [ "$(sha256_file "$MPDASH_FW_UNIT")" = "$(cat "$MPDASH_FW_UNIT_RECORD")" ]; }
dropin_ours() { [ -f "$MPDASH_FW_DROPIN_RECORD" ] && [ "$(sha256_file "$MPDASH_FW_DROPIN")" = "$(cat "$MPDASH_FW_DROPIN_RECORD")" ]; }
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
  spec="$(fw_spec | sort)"
  rec=""; [ -f "$MPDASH_FW_RECORD" ] && rec="$(sort "$MPDASH_FW_RECORD")"
  if [ -z "$live" ]; then echo "absent no $C rules in place"; return 0; fi
  if [ -z "$rec" ]; then echo "foreign $C rules exist but $MPDASH_FW_RECORD does not record them"; return 1; fi
  if [ "$live" != "$rec" ]; then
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

# fw_delete_jumps FILE – delete every recorded jump line of FILE that is in place.
fw_delete_jumps() {
  local fam t kind rest words
  while read -r fam t kind rest; do
    [ "$kind" = jump ] || continue
    read -ra words <<<"$rest"
    while ipt "$fam" -t "$t" -C "${words[@]:1}" >/dev/null 2>&1; do ipt "$fam" -t "$t" -D "${words[@]:1}"; done
  done <"$1"
}

unit_text() {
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

fw_install() {
  local st new reload=0
  st="$(fw_status)" || die "mpdash-fw: $st – nothing changed by mpdash-fw; check by hand"
  # The record first: a half-done apply is still known as ours. Old jumps (older version) go.
  if [ "${st%% *}" = outdated ]; then fw_delete_jumps "$MPDASH_FW_RECORD"; fi
  fw_spec >"$MPDASH_FW_RECORD.tmp"
  chmod 600 "$MPDASH_FW_RECORD.tmp"
  mv -f "$MPDASH_FW_RECORD.tmp" "$MPDASH_FW_RECORD"
  fw_apply || die "mpdash-fw: applying the rules failed – containers NOT started; rollback.sh removes what is recorded"
  st="$(fw_status)" || true
  [ "${st%% *}" = active ] || die "mpdash-fw: after apply: $st – containers NOT started"
  log "mpdash-fw: $st"
  new="$MPDASH_STATE_DIR/mpdash-fw.service.new"
  unit_text >"$new"
  if cmp -s "$new" "$MPDASH_FW_UNIT"; then
    rm -f "$new"
  else
    chmod 644 "$new"
    mv -f "$new" "$MPDASH_FW_UNIT"
    sha256_file "$MPDASH_FW_UNIT" >"$MPDASH_FW_UNIT_RECORD"
    reload=1
    log "mpdash-fw: unit written: $MPDASH_FW_UNIT"
  fi
  # The drop-in after the unit (it requires it). Recorded before it is in place: a drop-in that
  # exists without our record would read as foreign on the next run.
  new="$MPDASH_STATE_DIR/mpdash-fw.conf.new"
  dropin_text >"$new"
  if cmp -s "$new" "$MPDASH_FW_DROPIN"; then
    rm -f "$new"
  else
    chmod 644 "$new"
    mkdir -p "$(dirname "$MPDASH_FW_DROPIN")"
    sha256_file "$new" >"$MPDASH_FW_DROPIN_RECORD"
    mv -f "$new" "$MPDASH_FW_DROPIN"
    reload=1
    log "mpdash-fw: docker.service drop-in written: $MPDASH_FW_DROPIN (Requires= / After=mpdash-fw.service)"
  fi
  # Also after a run that died between writing a file and the reload.
  if [ "$reload" -eq 1 ] || ! dropin_loaded; then systemctl daemon-reload; fi
  dropin_loaded || die "mpdash-fw: docker.service does not require mpdash-fw.service after daemon-reload (Docker's unit is not docker.service?) – containers NOT started"
  systemctl enable mpdash-fw.service >/dev/null 2>&1 || die "mpdash-fw: systemctl enable mpdash-fw.service failed – the rules are in place now but would be lost on reboot"
  # Run the unit once now (start, never restart: Requires= would restart Docker too): a unit that
  # cannot run under systemd shows here, not at the next boot as a Docker that does not start.
  systemctl start mpdash-fw.service || die "mpdash-fw: systemctl start mpdash-fw.service failed (journalctl -u mpdash-fw) – Docker would not start at the next boot; containers NOT started"
  log "mpdash-fw: mpdash-fw.service enabled and started (runs before docker.service at boot; docker.service requires it)"
}

fw_remove() {
  local live rec fam t rc=0 reload=0
  # A drop-in we did not write may require our unit: rules, unit and drop-in all stay (consistent).
  if [ -e "$MPDASH_FW_DROPIN" ] && ! dropin_ours; then
    log "mpdash-fw: $MPDASH_FW_DROPIN is not the drop-in up.sh wrote – left alone; MPDASH-FW rules and $MPDASH_FW_UNIT kept too, check by hand"
    return 1
  fi
  if [ ! -f "$MPDASH_FW_RECORD" ]; then log "mpdash-fw: no $MPDASH_FW_RECORD – no rule is known as ours, none removed"; else
    live="$(fw_live)" || { log "mpdash-fw: cannot read the iptables tables – left as is"; return 1; }
    rec="$(sort "$MPDASH_FW_RECORD")"
    if [ -n "$live" ] && ! fw_subset "$live" "$rec"; then
      log "mpdash-fw: the $C rules differ from $MPDASH_FW_RECORD – rules and unit left as is, check by hand (iptables -S; ip6tables -S)"
      return 1
    fi
    fw_delete_jumps "$MPDASH_FW_RECORD"
    while read -r fam t _; do
      if ipt "$fam" -t "$t" -S "$C" >/dev/null 2>&1; then ipt "$fam" -t "$t" -F "$C"; ipt "$fam" -t "$t" -X "$C"; fi
    done < <(awk '$3 == "chain"' "$MPDASH_FW_RECORD")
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
      systemctl disable mpdash-fw.service >/dev/null 2>&1 || log "mpdash-fw: systemctl disable failed"
      rm -f "$MPDASH_FW_UNIT" "$MPDASH_FW_UNIT_RECORD"
      reload=1
      log "mpdash-fw: unit removed: $MPDASH_FW_UNIT"
    else
      log "mpdash-fw: $MPDASH_FW_UNIT is not the unit up.sh wrote – left alone"
      rc=1
    fi
  fi
  if [ "$reload" -eq 1 ]; then systemctl daemon-reload; fi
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
