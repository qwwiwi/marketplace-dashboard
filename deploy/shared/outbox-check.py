"""Check of the directory of a collector before an install changes over to it (leave-demo.sh).

Usage: outbox-check.py DIR GID

The worker reads the directory as a member of the group GID and nothing else. Exit 1 with one line if it
could not read a file, if the directory is open to everybody, or if the data is marked as a trial:
  - the exporter's file `cursor` says {"stub": true} or {"client": "demo"};
  - a batch file N.json says "stub": true or "demo": true.
Exit 0 with the number of whole batches: N.json is a JSON object and N.gz next to it is not empty (a half may
still be on its way, the worker waits for it too). Nothing is changed, and no content of a file is printed.
"""

import json
import os
import re
import stat
import sys
from pathlib import Path

BATCH_FILE = re.compile(r"[1-9][0-9]*\.(json|gz)")
MAX_META_BYTES = 16 * 1024 * 1024


class Refused(Exception):
    """The directory cannot be used; the text says why."""


def check_readable(path: Path, st: os.stat_result, gid: int) -> None:
    """Raise if the file is not a regular one or the group may not read it."""
    if not stat.S_ISREG(st.st_mode):
        raise Refused(f"{path} is not a regular file")
    if not (st.st_gid == gid and st.st_mode & stat.S_IRGRP) and not st.st_mode & stat.S_IROTH:
        raise Refused(f"{path} cannot be read by the group {gid} of the directory – repair: chgrp {gid} and chmod 640 for its files")


def read_json(path: Path, gid: int) -> object:
    """Return the JSON of a regular file the group may read; None if it is not JSON (not all there yet)."""
    check_readable(path, path.lstat(), gid)
    # The directory belongs to another program: no symlink is followed and a pipe does not block.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as fh:
        check_readable(path, os.fstat(fh.fileno()), gid)
        try:
            return json.loads(fh.read(MAX_META_BYTES))
        except ValueError:
            return None


def check(directory: Path, gid: int) -> int:
    """Return the number of batches, or raise Refused."""
    mode = stat.S_IMODE(directory.stat().st_mode)
    if mode & stat.S_IRWXO:
        raise Refused(f"{directory} is open to every user of this server (mode {mode:o}) – repair: chmod 2750 {directory}")
    described: set[str] = set()
    payloads: set[str] = set()
    for name in sorted(os.listdir(directory)):
        path = directory / name
        if name != "cursor" and not BATCH_FILE.fullmatch(name):
            continue
        try:
            if name.endswith(".gz"):
                st = path.lstat()
                check_readable(path, st, gid)
                if st.st_size > 0:
                    payloads.add(path.stem)
                continue
            data = read_json(path, gid)
        except FileNotFoundError:
            continue  # deleted by the exporter meanwhile
        if name == "cursor":
            if not isinstance(data, dict):
                raise Refused(f"{path} cannot be read as JSON, so nobody knows whose data this is – is the exporter writing it right now? Run this again")
            if data.get("stub") or data.get("client") == "demo":
                raise Refused(f"{path} says that this is trial data (stub or client demo), not a shop's")
            continue
        for mark in ("stub", "demo"):
            if isinstance(data, dict) and data.get(mark):
                raise Refused(f"{path} is marked as {mark}: trial data, not a shop's")
        if isinstance(data, dict):
            described.add(path.stem)
    return len(described & payloads)


def main() -> int:
    """Run the check of the command line."""
    try:
        sys.stdout.write(f"{check(Path(sys.argv[1]), int(sys.argv[2]))}\n")
    except (Refused, OSError) as e:
        sys.stdout.write(f"{e}\n")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
