#!/usr/bin/env bash
# Prints the path of the official Caddy 2.6.2 binary (the package version of Ubuntu 24.04,
# docs/deploy-shared.md) for this machine, downloaded once into a cache and checked against
# the pinned sha256 of the release archive. The sha256 values were computed on 2026-11-28
# from archives whose sha512 matched caddy_2.6.2_checksums.txt of the GitHub release.
#
# Usage: deploy/shared/tests/caddy-pinned.sh   -> /path/caddy on stdout, exit 1 on any problem
#   MPDASH_TOOLS_CACHE: cache dir (default ${XDG_CACHE_HOME:-$HOME/.cache}/mpdash-tools)
set -euo pipefail

version="2.6.2"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) plat=mac_arm64; sha=5cefeedec33aa732f3e04c2640c0c053afd7cf702d7e2afd1daa11f0595bfece ;;
  Darwin-x86_64) plat=mac_amd64; sha=f76109aebdab187b41e54e0bb761f00cdf973037ed7663b839c5ca859b52403f ;;
  Linux-x86_64) plat=linux_amd64; sha=5af0ee65a0220108b7b96322b0418abcda526d5f7fec5afaea029f1aebcca62a ;;
  Linux-aarch64 | Linux-arm64) plat=linux_arm64; sha=0d9bd8c3aef3b2ed6d73bfd39fa908c46ae3944b2f6399c6a8957c45609b33ce ;;
  *) echo "caddy-pinned: no pinned Caddy $version for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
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
