#!/usr/bin/env bash
# Shared helpers of the root scripts of mpdash's M1 deployment (docs/deploy-rootless.md).
# Source it, do not run it. Root runs these scripts only from its own copy
# /root/mpdash-m1/stage, checked by sha256 against the reviewed commit – never from
# /home/mpdash, which that user can write.
#
# Rules of every root script:
#   - set -euo pipefail; every failed check calls stop(), which exits non-zero – an echo of
#     "СТОП" never lets the script go on;
#   - nothing is overwritten: a path must be absent (not even a dangling symlink) before it
#     is created, files are created via link(2), which fails if the name exists;
#   - every object the deployment created is written to the journal right after it exists
#     (kind, path, detail); rollback.sh removes only what the journal lists, after checking
#     the whole journal first.
set -euo pipefail

MPDASH_M1_DIR="${MPDASH_M1_DIR:-/root/mpdash-m1}"
MPDASH_STAGE_DIR="${MPDASH_STAGE_DIR:-$MPDASH_M1_DIR/stage}"
MPDASH_JOURNAL="${MPDASH_JOURNAL:-$MPDASH_M1_DIR/journal.tsv}"
MPDASH_USER="${MPDASH_USER:-mpdash}"
MPDASH_UID="${MPDASH_UID:-1002}"
MPDASH_CADDY_USER="${MPDASH_CADDY_USER:-caddy}"
# Gateway socket: same paths as deploy/scripts/lib.sh and deploy/compose.yml.
MPDASH_GW_PRIVATE_DIR="${MPDASH_GW_PRIVATE_DIR:-/srv/mpdash-gw-private}"
MPDASH_GW_PUBLIC_DIR="${MPDASH_GW_PUBLIC_DIR:-/srv/mpdash-gw}"
MPDASH_GW_PUBLIC_UID="${MPDASH_GW_PUBLIC_UID:-0}"

say() { echo "[$(date -u +%H:%M:%S)] $*"; }
stop() { echo "СТОП: $*" >&2; exit 1; }
require_root() { [ "$(id -u)" = "${MPDASH_ROOT_UID:-0}" ] || stop "run as root"; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum -- "$1" | cut -d' ' -f1; else shasum -a 256 -- "$1" | cut -d' ' -f1; fi
}

# Root's settings for this deployment (decisions of the owner: sizes, limits, addresses),
# a root-owned 600 file. A value still holding a placeholder stops the script.
load_config() {
  local f="${MPDASH_M1_CONFIG:-$MPDASH_M1_DIR/config.env}"
  if ! { [ -f "$f" ] && [ ! -L "$f" ]; }; then stop "config $f missing (copy deploy/root/config.env.example, fill in the owner's decisions)"; fi
  [ "$(stat -c '%u %a' -- "$f" 2>/dev/null || stat -f '%u %Lp' -- "$f")" = "${MPDASH_ROOT_UID:-0} 600" ] || stop "config $f must be root's, mode 600"
  if grep -q 'PLACEHOLDER' "$f"; then stop "config $f still has placeholders: $(grep -c PLACEHOLDER "$f")"; fi
  # shellcheck disable=SC1090
  source "$f"
}
# need VAR... – stop unless every VAR is set and not empty.
need() { local v; for v in "$@"; do [ -n "${!v:-}" ] || stop "$v is not set in config.env"; done; }

# --- Journal of created objects ---------------------------------------------------------
journal_add() { printf '%s\t%s\t%s\n' "$1" "$2" "${3:-}" >>"$MPDASH_JOURNAL"; }
journal_has() { [ -f "$MPDASH_JOURNAL" ] && awk -F'\t' -v k="$1" -v p="$2" '$1 == k && $2 == p {f = 1} END {exit !f}' "$MPDASH_JOURNAL"; }

# absent PATH – stop unless nothing at all (not even a dangling symlink) is at PATH.
absent() { if [ -e "$1" ] || [ -L "$1" ]; then stop "$1 already exists – not ours, nothing is overwritten"; fi; }

# new_file SRC DEST MODE – DEST created from SRC, never overwritten: a temp copy in DEST's
# dir is hard-linked to DEST (link(2) fails if the name exists). Journaled with its sha256.
new_file() {
  local src="$1" dest="$2" mode="$3" dir tmp
  dir="$(dirname -- "$dest")"
  if ! { [ -d "$dir" ] && [ ! -L "$dir" ]; }; then stop "$dir is not a plain directory"; fi
  absent "$dest"
  tmp="$(mktemp "$dir/.mpdash-new.XXXXXX")"
  cat -- "$src" >"$tmp"
  chmod "$mode" "$tmp"
  if ! ln -P -T -- "$tmp" "$dest"; then rm -f -- "$tmp"; stop "$dest appeared meanwhile – not overwritten"; fi
  rm -f -- "$tmp"
  journal_add file "$dest" "$(sha256_of "$dest")"
}

# new_dir DIR MODE OWNER:GROUP – mkdir fails if DIR exists (install -d would not).
new_dir() {
  absent "$1"
  mkdir -m "$2" -- "$1"
  journal_add dir "$1"
  chown -- "$3" "$1"
  chmod "$2" "$1"
}

# --- Gateway ACLs, numeric, as getfacl -cpn prints them ---------------------
acl_of() { local out; out="$(getfacl -cpn -- "$1" 2>/dev/null)" || return 1; grep -v '^$' <<<"$out"; }
gw_public_acl() { printf 'user::rwx\nuser:%s:r-x\ngroup::---\nmask::r-x\nother::---\n' "$1"; }
gw_private_acl() {
  printf 'user::rwx\ngroup::---\nother::---\ndefault:user::rwx\ndefault:user:%s:rw-\ndefault:group::---\ndefault:mask::rw-\ndefault:other::---\n' "$1"
}
gw_socket_acl() { printf 'user::rw-\nuser:%s:rw-\ngroup::---\nmask::rw-\nother::---\n' "$1"; }
caddy_uid() { getent passwd "$MPDASH_CADDY_USER" | cut -d: -f3; }
