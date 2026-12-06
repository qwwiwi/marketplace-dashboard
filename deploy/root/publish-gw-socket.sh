#!/usr/bin/env bash
# Publish the gateway socket for Caddy. Root, after every (re)creation of the
# api-gw container: Envoy makes a new socket inode in /srv/mpdash-gw-private on each start, the
# old link then points to a dead inode and Caddy answers 502 until this runs again.
#
#   1. hard-link the private gw.sock under a temp name INSIDE the public dir (root:root 0700,
#      ACL u:caddy:rx) with `ln -P -T`: -P links the name itself, never the target of a
#      symlink; -T treats the temp name as a file, never as a dir;
#   2. check the link where mpdash can no longer change it: a socket, not a
#      symlink, owner UID 1002, ACL u:caddy:rw- only (nothing for group and others);
#   3. rename(2) it over gw.sock (`mv -T`): Caddy sees the old or the new socket, never a
#      missing or foreign one. Until the first successful run there is no gw.sock at all:
#      the public proxy is closed (502).
#   4. unless --no-http: HTTP via the published socket as caddy (200 with MPDASH_ANON_KEY from
#      config.env, the public anon key; any HTTP answer without it), and as nobody: no answer
#      (EACCES).
#
# Usage: deploy/root/publish-gw-socket.sh [--no-http]
set -euo pipefail

# shellcheck source=deploy/root/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_root

priv="$MPDASH_GW_PRIVATE_DIR"
pub="$MPDASH_GW_PUBLIC_DIR"
cuid="$(caddy_uid)" || stop "user $MPDASH_CADDY_USER not found"
[[ "$cuid" =~ ^[0-9]+$ ]] || stop "user $MPDASH_CADDY_USER has no numeric uid"

# The dirs as phase 1 made them (owner, type, one file system for the hard link).
if ! { [ -d "$pub" ] && [ ! -L "$pub" ] && [ "$(stat -c '%u' -- "$pub")" = "$MPDASH_GW_PUBLIC_UID" ]; }; then stop "$pub is not a plain dir of uid $MPDASH_GW_PUBLIC_UID"; fi
[ "$(acl_of "$pub" || true)" = "$(gw_public_acl "$cuid")" ] || stop "ACL of $pub differs from phase 1"
if ! { [ -d "$priv" ] && [ ! -L "$priv" ] && [ "$(stat -c '%u' -- "$priv")" = "$MPDASH_UID" ]; }; then stop "$priv is not a plain dir of uid $MPDASH_UID"; fi
[ "$(stat -c '%d' -- "$pub")" = "$(stat -c '%d' -- "$priv")" ] || stop "$pub and $priv are on different file systems"

tmp="$pub/.gw.sock.new.$$"
absent "$tmp"
trap 'rm -f -- "$tmp"' EXIT
ln -P -T -- "$priv/gw.sock" "$tmp" 2>/dev/null || stop "no $priv/gw.sock to publish (is api-gw running?)"
IFS='|' read -r t_type t_uid t_ino <<<"$(stat -c '%F|%u|%i' -- "$tmp")"
if ! { [ "$t_type" = "socket" ] && [ ! -L "$tmp" ]; }; then stop "$priv/gw.sock is a $t_type, not a socket – not published"; fi
[ "$t_uid" = "$MPDASH_UID" ] || stop "$priv/gw.sock belongs to uid $t_uid, not $MPDASH_UID – not published"
[ "$(acl_of "$tmp" || true)" = "$(gw_socket_acl "$cuid")" ] || stop "ACL of $priv/gw.sock is not u:caddy:rw- only – not published"
mv -T -f -- "$tmp" "$pub/gw.sock"
trap - EXIT
IFS='|' read -r p_type p_ino <<<"$(stat -c '%F|%i' -- "$pub/gw.sock")"
if ! { [ "$p_type" = "socket" ] && [ "$p_ino" = "$t_ino" ]; }; then stop "$pub/gw.sock is not the checked socket inode $t_ino"; fi
journal_has socket "$pub/gw.sock" || journal_add socket "$pub/gw.sock"
say "published $pub/gw.sock -> inode $t_ino of $priv/gw.sock"

if [ "${1:-}" != "--no-http" ]; then
  if [ -n "${MPDASH_ANON_KEY:-}" ]; then want=200; else want=any; fi
  # The (public) anon key goes to curl via stdin, never argv.
  code="$(printf 'apikey: %s\n' "${MPDASH_ANON_KEY:-none}" | runuser -u "$MPDASH_CADDY_USER" -- \
    curl -s -o /dev/null -w '%{http_code}' -H @- --unix-socket "$pub/gw.sock" http://localhost/auth/v1/health || true)"
  if [ "$want" = 200 ]; then [ "$code" = 200 ] || stop "as $MPDASH_CADDY_USER via $pub/gw.sock: HTTP $code, want 200"
  else [[ "$code" =~ ^[1-5][0-9][0-9]$ ]] || stop "as $MPDASH_CADDY_USER via $pub/gw.sock: no HTTP answer ($code)"; fi
  say "as $MPDASH_CADDY_USER: HTTP $code via $pub/gw.sock"
  rc=0
  runuser -u nobody -- curl -s -o /dev/null --unix-socket "$pub/gw.sock" http://localhost/auth/v1/health 2>/dev/null || rc=$?
  [ "$rc" = 7 ] || stop "as nobody via $pub/gw.sock: curl exit $rc, want 7 (connection refused by permissions)"
  say "as nobody: no connection (EACCES)"
fi
