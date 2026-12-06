#!/usr/bin/env bash
# Sourced by the tests that start a local server (Caddy, Postgres): pick a block of consecutive
# TCP ports that can be bound right now.
#
# Why not a random port in 40000-49999 (or a connect() probe): that range lies inside the
# kernel's ephemeral range (Linux 32768-60999, macOS/BSD 49152-65535). On a busy host the
# outgoing connections of other processes, and their TIME_WAIT leftovers, hold ports there:
# about 6% of random binds failed, and a connect() probe cannot see such a port (nothing
# listens, the bind still fails). So blocks come from 20000-32767, which no ephemeral range
# reaches, and every block is probed with the bind a server makes (all addresses, SO_REUSEADDR
# as Go and Postgres set it).
#
# free_port_base COUNT   -> prints the first port of a free block of COUNT ports
#   MPDASH_TEST_PORT_BASE: the first candidate (tests); then random blocks.
# Probing and binding are not atomic; the window is a few milliseconds, which is what the probe
# buys over a blind pick.

port_block_is_free() {  # port_block_is_free FIRST COUNT – true when every port of the block can be bound
  python3 -I -c '
import errno, socket, sys

first, count = int(sys.argv[1]), int(sys.argv[2])
families = [(socket.AF_INET, "0.0.0.0")]
if socket.has_ipv6:
    families.append((socket.AF_INET6, "::"))
for port in range(first, first + count):
    for family, addr in families:
        s = socket.socket(family, socket.SOCK_STREAM)
        try:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind((addr, port))
            s.listen(1)
        except OSError as e:
            if e.errno in (errno.EADDRINUSE, errno.EACCES):
                sys.exit(1)
            if family == socket.AF_INET:
                raise
            # IPv6 not usable on this host: the IPv4 probe stands alone.
        finally:
            s.close()
' "$1" "$2"
}

free_port_base() {
  local count="$1" candidate
  command -v python3 >/dev/null 2>&1 || { echo "free_port_base: python3 is needed to probe ports" >&2; return 1; }
  candidate="${MPDASH_TEST_PORT_BASE:-$((20000 + RANDOM % (12768 - count)))}"
  for _ in $(seq 1 100); do
    if port_block_is_free "$candidate" "$count"; then printf '%s\n' "$candidate"; return 0; fi
    candidate=$((20000 + RANDOM % (12768 - count)))
  done
  echo "free_port_base: no free block of $count ports after 100 tries" >&2
  return 1
}
