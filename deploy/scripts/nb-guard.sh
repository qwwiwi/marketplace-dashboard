#!/usr/bin/env bash
# Run one heavy step of mpdash under the neighbour latency guard (lib.sh nb_guard):
# image pull, first start, first backup. Kills the step and stops only mpdash when the neighbour's
# stall time (PSI some avg10 of MPDASH_NB_CGROUP) goes over MPDASH_NB_PSI_MAX.
#
# Usage: deploy/scripts/nb-guard.sh CMD [ARG...]
#   e.g. deploy/scripts/nb-guard.sh systemctl --user start --wait mpdash-backup.service
set -euo pipefail

# shellcheck source=deploy/scripts/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_mpdash_user
[ $# -gt 0 ] || die "usage: nb-guard.sh CMD [ARG...]"
nb_guard "$@"
