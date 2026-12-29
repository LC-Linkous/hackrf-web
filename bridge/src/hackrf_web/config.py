"""Preferences from bridge/.env: the defaults for the command line.

The command line wins over environment variables, and those over the file.
Only this checkout's own .env is read, never one in the current folder: it can
name the folder that programs are run from.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
from pathlib import Path

ENV_FILE = Path(__file__).resolve().parents[2] / ".env"
PREFIX = "HACKRF_WEB_"
# What may be set. Not here on purpose: the token, which is new at each launch,
# and --allow-tx, which should be a decision each time.
NAMES = ("PAGE", "OPEN", "PORT", "TOOLS_DIR", "RECORD_DIR", "FPS", "ALLOW_ORIGIN", "NO_TX",
         "TX_MAX_SECONDS", "TX_RANGES", "TX_MAX_GAIN", "TX_AMP", "TX_ANYWHERE", "SERIAL")
SWITCH = {"1": True, "true": True, "yes": True, "on": True,
          "0": False, "false": False, "no": False, "off": False}


class ConfigError(ValueError):
    pass


def read_env_file(path: Path) -> dict[str, str]:
    """KEY=value lines. Backslashes are left alone, so Windows paths need no care."""
    try:
        text = path.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeError) as e:
        raise ConfigError(f"can't read {path}: {e}") from None
    found = {}
    for n, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, eq, value = line.partition("=")
        key, value = key.strip(), value.strip()
        if not eq or key.removeprefix(PREFIX) not in NAMES or not key.startswith(PREFIX):
            raise ConfigError(f"{path}, line {n}: {key!r} is not a setting. Known: "
                              + ", ".join(PREFIX + k for k in NAMES))
        if value[:1] in ("'", '"'):
            end = value.find(value[0], 1)
            if end < 0:
                raise ConfigError(f"{path}, line {n}: the quote is not closed")
            value = value[1:end]
        else:
            value = value.split(" #", 1)[0].rstrip()
        found[key.removeprefix(PREFIX)] = value
    return found


def load() -> dict[str, str]:
    """The settings that have a value, by name without the prefix."""
    found = read_env_file(ENV_FILE)
    found.update({k: os.environ[PREFIX + k] for k in NAMES if PREFIX + k in os.environ})
    return {k: v for k, v in found.items() if v}


def switch(settings: dict[str, str], name: str, default: bool) -> bool:
    v = settings.get(name)
    if v is None:
        return default
    if v.lower() not in SWITCH:
        raise ConfigError(f"{PREFIX}{name} must be yes or no, got {v!r}")
    return SWITCH[v.lower()]
