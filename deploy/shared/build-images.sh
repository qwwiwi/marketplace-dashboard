#!/usr/bin/env bash
# Build the app image OFF the production host (a work computer / build box with Docker + buildx) and
# save it as mpdash-app-<git sha>.tar + .sha256 for `deploy/shared/up.sh --images`.
# Building on the shared host would load its CPU and disk next to the live services.
#
# Usage: deploy/shared/build-images.sh [OUT_DIR]   (default: ./dist)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="${1:-$repo/dist}"

cd "$repo"
[ -z "$(git status --porcelain)" ] || { echo "STOP: working tree not clean – build only a committed state" >&2; exit 1; }
tag="$(git rev-parse --short=12 HEAD)"
image="mpdash-app:$tag"
mkdir -p "$out"

echo "build $image for linux/amd64"
docker buildx build --platform linux/amd64 --load -f deploy/shared/Dockerfile -t "$image" .
tar="$out/mpdash-app-$tag.tar"
docker save -o "$tar" "$image"
if command -v sha256sum >/dev/null 2>&1; then sha256sum "$tar"; else shasum -a 256 "$tar"; fi | awk '{print $1}' >"$tar.sha256"
echo "wrote $tar and $tar.sha256"
echo "on the host first: preflight.sh --archive-size $(wc -c <"$tar" | tr -d ' '); only then copy both to /srv/mpdash/images/ and run up.sh --images /srv/mpdash/images/mpdash-app-$tag.tar (docs/deploy-shared.md, step 4)"
