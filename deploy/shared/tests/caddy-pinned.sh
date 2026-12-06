#!/usr/bin/env bash
# Prints the path of an official Caddy binary of a pinned version for this machine, downloaded
# once into a cache and checked against the pinned sha256 of the release archive.
#   2.6.2  – the package version of Ubuntu 24.04 (docs/deploy-shared.md): deploy/shared/caddy.
#            The sha256 values were computed on 2026-11-28 from archives whose sha512 matched
#            caddy_2.6.2_checksums.txt of the GitHub release.
#   2.11.9 – the version deploy/caddy/mpdash.caddy is routed on ({client_ip} needs >= 2.7).
#            The sha256 values were computed from archives whose sha512 matched
#            caddy_2.11.9_checksums.txt of the GitHub release.
#
# Usage: deploy/shared/tests/caddy-pinned.sh [VERSION]   -> /path/caddy on stdout, exit 1 on any problem
#   VERSION: 2.6.2 (default) or 2.11.9
#   MPDASH_TOOLS_CACHE: cache dir (default ${XDG_CACHE_HOME:-$HOME/.cache}/mpdash-tools)
set -euo pipefail

version="${1:-2.6.2}"
sys="$(uname -s)-$(uname -m)"
case "$version-$sys" in
  2.6.2-Darwin-arm64) plat=mac_arm64; sha=5cefeedec33aa732f3e04c2640c0c053afd7cf702d7e2afd1daa11f0595bfece ;;
  2.6.2-Darwin-x86_64) plat=mac_amd64; sha=f76109aebdab187b41e54e0bb761f00cdf973037ed7663b839c5ca859b52403f ;;
  2.6.2-Linux-x86_64) plat=linux_amd64; sha=5af0ee65a0220108b7b96322b0418abcda526d5f7fec5afaea029f1aebcca62a ;;
  2.6.2-Linux-aarch64 | 2.6.2-Linux-arm64) plat=linux_arm64; sha=0d9bd8c3aef3b2ed6d73bfd39fa908c46ae3944b2f6399c6a8957c45609b33ce ;;
  2.11.9-Darwin-arm64) plat=mac_arm64; sha=d075afc620376679a77b453399bf7ada264cab3280b2833e4ed1372abc0c1c13 ;;
  2.11.9-Darwin-x86_64) plat=mac_amd64; sha=22af256a2cc45606f6bfa8786cd89130529331319665926f4e972234a658fb30 ;;
  2.11.9-Linux-x86_64) plat=linux_amd64; sha=5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb ;;
  2.11.9-Linux-aarch64 | 2.11.9-Linux-arm64) plat=linux_arm64; sha=5e377cff994fc9362a6fcf695c53f226cfca3a3ef85bd3a3687cf252d6310165 ;;
  2.6.2-* | 2.11.9-*) echo "caddy-pinned: no pinned Caddy $version for $sys" >&2; exit 1 ;;
  *) echo "caddy-pinned: unknown version '$version' (pinned: 2.6.2, 2.11.9)" >&2; exit 1 ;;
esac

cache="${MPDASH_TOOLS_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/mpdash-tools}"
dir="$cache/caddy-$version-$plat"
bin="$dir/caddy"
if [ -x "$bin" ] && [ -f "$dir/.archive-sha256" ] && [ "$(cat "$dir/.archive-sha256")" = "$sha" ]; then
  printf '%s\n' "$bin"
  exit 0
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
mkdir -p "$cache"
work="$(mktemp -d "$cache/.caddy-dl.XXXXXX")"
trap 'rm -rf "$work"' EXIT
archive="$work/caddy.tar.gz"
url="https://github.com/caddyserver/caddy/releases/download/v$version/caddy_${version}_${plat}.tar.gz"
echo "caddy-pinned: download $url" >&2
curl -fsSL --max-time 120 -o "$archive" "$url" || { echo "caddy-pinned: download failed" >&2; exit 1; }
got="$(sha256_of "$archive")"
[ "$got" = "$sha" ] || { echo "caddy-pinned: sha256 mismatch: got $got, want $sha" >&2; exit 1; }
mkdir -p "$work/x"
tar -xzf "$archive" -C "$work/x" caddy
rm -rf "$dir"
mkdir -p "$dir"
mv "$work/x/caddy" "$bin"
chmod 755 "$bin"
printf '%s\n' "$sha" >"$dir/.archive-sha256"
"$bin" version | grep -q "^v$version " || { echo "caddy-pinned: $bin is not v$version" >&2; exit 1; }
printf '%s\n' "$bin"
