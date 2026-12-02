#!/usr/bin/env python3
"""Check that a candidate Caddy JSON config only ADDS to the active one.

Usage: caddy-config-diff.py ACTIVE.json CANDIDATE.json [ADDITIONS_OUT]

ACTIVE is the config the running Caddy reports through its admin endpoint; CANDIDATE is
`caddy adapt` of the Caddyfile with mpdash's vhost and import line. Nothing of the active
config may be removed or changed: every object key must stay with a value that is again
"only added to", every list must keep its items in order (new items may appear anywhere),
every scalar must stay equal. The additions must mention mpdash's hosts. Exit 0 if so,
1 otherwise (with the first difference), 2 on bad input. The additions are written as
JSON lines to ADDITIONS_OUT for the root's review; nothing is printed of the values.
"""

from __future__ import annotations

import json
import logging
import re
import sys
from pathlib import Path
from typing import Any

MPDASH_HOSTS = ("mpdash.example.com", "mpdash-mcp.example.com")
# Additions without a mpdash host that a site `log` directive makes: the new logger itself
# and its exclusion from the default logger.
LOG_SPOTS = re.compile(r"^/logging(/logs(/[^/]+)?(/exclude(\[\d+\])?)?)?$")

log = logging.getLogger("caddy-config-diff")


def only_added(active: Any, cand: Any, path: str, added: list[tuple[str, Any]]) -> str | None:
    """Return None if CAND only adds to ACTIVE, else a description of the first change.

    Args:
        active: Part of the active config.
        cand: The same part of the candidate config.
        path: JSON path of this part, for messages.
        added: Collects (path, value) of every addition.

    Returns:
        None when nothing was removed or changed, else a short reason.
    """
    if isinstance(active, dict):
        if not isinstance(cand, dict):
            return f"{path}: object became {type(cand).__name__}"
        for key, value in active.items():
            if key not in cand:
                return f"{path}/{key}: removed"
            reason = only_added(value, cand[key], f"{path}/{key}", added)
            if reason:
                return reason
        for key in cand.keys() - active.keys():
            added.append((f"{path}/{key}", cand[key]))
        return None
    if isinstance(active, list):
        if not isinstance(cand, list):
            return f"{path}: list became {type(cand).__name__}"
        j = 0
        for i, item in enumerate(active):
            while j < len(cand):
                trial: list[tuple[str, Any]] = []
                if only_added(item, cand[j], f"{path}[{j}]", trial) is None:
                    added.extend(trial)
                    j += 1
                    break
                added.append((f"{path}[{j}]", cand[j]))
                j += 1
            else:
                return f"{path}[{i}]: removed or changed"
        for k in range(j, len(cand)):
            added.append((f"{path}[{k}]", cand[k]))
        return None
    if active != cand:
        return f"{path}: changed"
    return None


def by_listen(config: Any) -> Any:
    """Key HTTP servers by their listen addresses instead of srv0, srv1, ...

    The Caddyfile adapter numbers servers in address order, so a new address (e.g. mpdash on
    :443 next to a neighbour server on another port) renames the existing servers. Keying
    by the addresses compares each existing server with itself.

    Args:
        config: A Caddy JSON config.

    Returns:
        The same config with apps.http.servers keyed by sorted, comma-joined listen addresses.
    """
    servers = (((config or {}).get("apps") or {}).get("http") or {}).get("servers")
    if isinstance(servers, dict):
        config["apps"]["http"]["servers"] = {
            ",".join(sorted(srv.get("listen") or [name])): srv for name, srv in servers.items()
        }
    return config


def main(argv: list[str]) -> int:
    """Compare the two config files given on the command line."""
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    if len(argv) not in (3, 4):
        log.error("usage: caddy-config-diff.py ACTIVE.json CANDIDATE.json [ADDITIONS_OUT]")
        return 2
    try:
        active = by_listen(json.loads(Path(argv[1]).read_text()))
        cand = by_listen(json.loads(Path(argv[2]).read_text()))
    except (OSError, ValueError) as err:
        log.error("cannot read the configs: %s", err)
        return 2
    added: list[tuple[str, Any]] = []
    reason = only_added(active, cand, "", added)
    if reason:
        log.error("FAIL: the candidate changes the active config: %s", reason)
        return 1
    if not added:
        log.error("FAIL: the candidate adds nothing (mpdash's vhost not imported?)")
        return 1
    text = json.dumps([value for _, value in added])
    if not all(host in text for host in MPDASH_HOSTS):
        log.error("FAIL: the additions do not contain mpdash's hosts %s", ", ".join(MPDASH_HOSTS))
        return 1
    # Each single addition must be mpdash's own (mention one of its hosts, or be keyed by one:
    # logs/logger_names/<mpdash host> of a server whose neighbour site has a `log`)
    # or one of the few logging spots the Caddyfile adapter fills for a site log: anything
    # else (a new key in a neighbour route, a handler before its proxy, subjects of a
    # catch-all TLS policy) would change neighbour even though nothing was removed.
    for where, value in added:
        own = where.rsplit("/", 1)[-1] in MPDASH_HOSTS or any(host in json.dumps(value) for host in MPDASH_HOSTS)
        if not own and not LOG_SPOTS.match(where):
            log.error("FAIL: addition at %s is not mpdash's (no mpdash host, not a logging spot)", where)
            return 1
    if len(argv) == 4:
        with Path(argv[3]).open("w") as out:
            for where, value in added:
                out.write(json.dumps({"path": where, "value": value}) + "\n")
    log.info("PASS: candidate only adds to the active config (%d additions)", len(added))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
