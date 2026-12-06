#!/usr/bin/env bash
# Prints the path of an official Caddy binary of a pinned version for this machine, downloaded
# once into a cache. Two pinned sha256 values per version and platform:
#   sha  – the release archive (checked after the download);
#   bsha – the `caddy` binary inside it (checked after the extraction and on EVERY cache hit, so an
#          executable swapped in the cache is never run, whatever marker sits next to it).
#   2.6.2  – the package version of Ubuntu 24.04 (docs/deploy-shared.md): deploy/shared/caddy.
#            The sha256 values were computed on 2026-11-28 from archives whose sha512 matched
#            caddy_2.6.2_checksums.txt of the GitHub release.
#   2.11.9 – the version deploy/caddy/mpdash.caddy is routed on ({client_ip} needs >= 2.7).
#            The sha256 values were computed from archives whose sha512 matched
#            caddy_2.11.9_checksums.txt of the GitHub release.
#   bsha of every entry: sha256 of the `caddy` file extracted from that checksum-verified archive.
#
# Usage: deploy/shared/tests/caddy-pinned.sh [VERSION]   -> /path/caddy on stdout, exit 1 on any problem
#   VERSION: 2.6.2 (default) or 2.11.9
#   MPDASH_TOOLS_CACHE: cache dir (default ${XDG_CACHE_HOME:-$HOME/.cache}/mpdash-tools)
# The marker $dir/.archive-sha256 is written last, only after the archive, the binary and its
# version were validated; an entry without a valid marker and a matching binary is fetched again.
set -euo pipefail

version="${1:-2.6.2}"
sys="$(uname -s)-$(uname -m)"
case "$version-$sys" in
  2.6.2-Darwin-arm64) plat=mac_arm64; sha=5cefeedec33aa732f3e04c2640c0c053afd7cf702d7e2afd1daa11f0595bfece; bsha=e441a0775e159817f2e049110858811a1b6ee00b5a6b25e2bdaa5c8a1c2712f0 ;;
  2.6.2-Darwin-x86_64) plat=mac_amd64; sha=f76109aebdab187b41e54e0bb761f00cdf973037ed7663b839c5ca859b52403f; bsha=db9c0ac853a8345da7c82cbb5685f07c46ed14c0c957652d80b2ee58f8f078f5 ;;
  2.6.2-Linux-x86_64) plat=linux_amd64; sha=5af0ee65a0220108b7b96322b0418abcda526d5f7fec5afaea029f1aebcca62a; bsha=04f4755f82f0e8af8e0b388342ccd06b2a913f84722b6a60d24f3d6c6bb1daad ;;
  2.6.2-Linux-aarch64 | 2.6.2-Linux-arm64) plat=linux_arm64; sha=0d9bd8c3aef3b2ed6d73bfd39fa908c46ae3944b2f6399c6a8957c45609b33ce; bsha=065b445f814d512288453beaedfcddb102e02db363e3ec967637eab594012e5b ;;
  2.11.9-Darwin-arm64) plat=mac_arm64; sha=d075afc620376679a77b453399bf7ada264cab3280b2833e4ed1372abc0c1c13; bsha=151fe2febcc0e7baf8a88d2e206953b813975aca3b0e35dd5573d826972caecd ;;
  2.11.9-Darwin-x86_64) plat=mac_amd64; sha=22af256a2cc45606f6bfa8786cd89130529331319665926f4e972234a658fb30; bsha=f5651143d1f06167ff9d8c8b5090a012307a10ddc49c72e50c11145eaa1bf673 ;;
  2.11.9-Linux-x86_64) plat=linux_amd64; sha=5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb; bsha=a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf ;;
  2.11.9-Linux-aarch64 | 2.11.9-Linux-arm64) plat=linux_arm64; sha=5e377cff994fc9362a6fcf695c53f226cfca3a3ef85bd3a3687cf252d6310165; bsha=762d7763ed8e303d50bf11fb0274627266907ea8c170720d7d9a6fd0b9bf5c65 ;;
  2.6.2-* | 2.11.9-*) echo "caddy-pinned: no pinned Caddy $version for $sys" >&2; exit 1 ;;
  *) echo "caddy-pinned: unknown version '$version' (pinned: 2.6.2, 2.11.9)" >&2; exit 1 ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

cache="${MPDASH_TOOLS_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/mpdash-tools}"
dir="$cache/caddy-$version-$plat"
bin="$dir/caddy"
if [ -x "$bin" ] && [ -f "$dir/.archive-sha256" ] && [ "$(cat "$dir/.archive-sha256")" = "$sha" ]; then
  if [ "$(sha256_of "$bin")" = "$bsha" ]; then
    printf '%s\n' "$bin"
    exit 0
  fi
  echo "caddy-pinned: cached $bin does not match the pinned sha256 – fetching it again" >&2
fi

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
got="$(sha256_of "$work/x/caddy")"
[ "$got" = "$bsha" ] || { echo "caddy-pinned: binary sha256 mismatch: got $got, want $bsha" >&2; exit 1; }
chmod 755 "$work/x/caddy"
# Validate before anything is published: the binary runs and is the pinned version.
"$work/x/caddy" version | grep -q "^v$version " || { echo "caddy-pinned: the downloaded caddy is not v$version" >&2; exit 1; }
rm -rf "$dir"
mkdir -p "$dir"
mv "$work/x/caddy" "$bin"
printf '%s\n' "$sha" >"$dir/.archive-sha256"
printf '%s\n' "$bin"
