"""Check that an image archive from `docker save` names exactly one image (deploy/shared/up.sh).

Usage: python3 -I image-tar-check.py ARCHIVE REPO:TAG
Exit 0 when manifest.json lists exactly one image tagged REPO:TAG and an OCI index.json, if
present, names nothing else; otherwise exit 1 with the reason on stderr. Reads only.
"""

import json
import logging
import sys
import tarfile


def check(archive: str, want: str) -> str | None:
    """Returns None when the archive holds exactly `want`, else the reason."""
    with tarfile.open(archive) as tar:
        names = tar.getnames()
        if "manifest.json" not in names:
            return "no manifest.json"
        member = tar.extractfile("manifest.json")
        if member is None:
            return "manifest.json is not a file"
        manifest = json.load(member)
        tags = [t for entry in manifest for t in (entry.get("RepoTags") or [])]
        if len(manifest) != 1 or tags != [want]:
            return f"manifest.json names {tags!r}, want exactly [{want!r}]"
        if "index.json" in names:
            member = tar.extractfile("index.json")
            index = json.load(member) if member is not None else {}
            for entry in index.get("manifests", []):
                notes = entry.get("annotations") or {}
                name = notes.get("io.containerd.image.name")
                ref = notes.get("org.opencontainers.image.ref.name")
                if name not in (None, want, f"docker.io/library/{want}") or ref not in (None, want.split(":", 1)[1]):
                    return f"index.json names {name!r} / {ref!r}, want {want!r}"
    return None


def main() -> int:
    """Entry point."""
    logging.basicConfig(format="image-tar-check: %(message)s")
    if len(sys.argv) != 3:
        logging.error("usage: image-tar-check.py ARCHIVE REPO:TAG")
        return 2
    reason = check(sys.argv[1], sys.argv[2])
    if reason:
        logging.error("%s", reason)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
