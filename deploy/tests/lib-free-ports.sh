#!/usr/bin/env bash
# Sourced by the route tests: pick a block of consecutive local TCP ports nobody listens on.
# A random block can hit a listener of another test run on a busy host ("address already in
# use" then looks like a Caddy failure), so every candidate block is probed first.
#
# free_port_base COUNT   -> prints the first port of a free block of COUNT ports
#   MPDASH_TEST_PORT_BASE: the first candidate (tests); then random blocks in 40000-49999.
# Probing and binding are not atomic; the window is a few milliseconds, which is what the
# probe buys over a blind random pick.

port_is_free() {  # port_is_free PORT – true when nothing accepts a connection on 127.0.0.1:PORT
  ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

free_port_base() {
  local count="$1" candidate i busy
  candidate="${MPDASH_TEST_PORT_BASE:-$((40000 + RANDOM % 10000))}"
  for _ in $(seq 1 100); do
    busy=0
    for ((i = 0; i < count; i++)); do
      if ! port_is_free "$((candidate + i))"; then busy=1; break; fi
    done
    if [ "$busy" -eq 0 ]; then printf '%s\n' "$candidate"; return 0; fi
    candidate=$((40000 + RANDOM % 10000))
  done
  echo "free_port_base: no free block of $count ports after 100 tries" >&2
  return 1
}
