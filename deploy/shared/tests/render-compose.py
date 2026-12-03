#!/usr/bin/env python3
"""Render compose.yml without Docker: ${VAR}, ${VAR:-default}, ${VAR-default} (an empty value stays
empty), ${VAR:?message}, also nested; comments and blank lines dropped. The environment wins over the env file, as in `docker compose --env-file`.

Usage: render-compose.py compose.yml stack.env
"""
import os
import re
import sys


def env_file(path: str) -> dict[str, str]:
    """KEY=VALUE lines of an env file."""
    out: dict[str, str] = {}
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if re.match(r"[A-Za-z_][A-Za-z0-9_]*=", line):
                key, value = line.rstrip("\n").split("=", 1)
                out[key] = value
    return out


def render(compose: str, env: str) -> str:
    """The interpolated text of the compose file."""
    values = {**env_file(env), **{k: v for k, v in os.environ.items() if k.startswith("MPDASH_")}}

    def one(m: re.Match[str]) -> str:
        name, op, arg = m.group(1), m.group(2), m.group(3) or ""
        value = values.get(name, arg if op == "-" else "")
        if op == ":?" and not value:
            raise SystemExit(f"render-compose: {name} is empty {arg}")
        return value or (arg if op == ":-" else "")

    out = []
    with open(compose, encoding="utf-8") as fh:
        for line in fh:
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            # From the inside out: the default of one variable may name another.
            while (new := re.sub(r"\$\{([A-Z0-9_]+)(?:(:-|-|:\?)([^{}]*))?\}", one, line)) != line:
                line = new
            out.append(line)
    return "".join(out)


if __name__ == "__main__":
    sys.stdout.write(render(sys.argv[1], sys.argv[2]))
