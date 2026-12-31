"""Checks on what a page sends, before any of it reaches a library or the radio.

Nothing is guessed or converted: a number has to be a number, and a switch has
to be true or false. The text "false" is not false.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import math
from typing import Any


class BridgeError(Exception):
    def __init__(self, code: str, message: str, detail: Any = None) -> None:
        super().__init__(message)
        self.code, self.message, self.detail = code, message, detail


def number(p: dict[str, Any], name: str, lo: float, hi: float,
           default: float | None = None) -> float:
    """p[name] as a float in lo..hi. Without a default it is required."""
    v = p.get(name)
    if v is None and default is not None:
        return float(default)
    if isinstance(v, int) and not isinstance(v, bool) and abs(v) > 10 ** 30:
        raise BridgeError("bad_request", f"{name} must be {lo:g} to {hi:g}")
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        what = "is required and " if v is None else ""
        raise BridgeError("bad_request", f"{name} {what}must be a number, got {v!r}")
    if not lo <= v <= hi:
        raise BridgeError("bad_request", f"{name} must be {lo:g} to {hi:g}, got {v:g}")
    return float(v)


def integer(p: dict[str, Any], name: str, lo: int, hi: int, default: int | None = None) -> int:
    v = number(p, name, lo, hi, default)
    if v != int(v):
        raise BridgeError("bad_request", f"{name} must be a whole number, got {v:g}")
    return int(v)


def choice(p: dict[str, Any], name: str, allowed: tuple[Any, ...], default: Any) -> Any:
    """p[name], which has to be one of `allowed`. null means the default, too."""
    v = p.get(name)
    if v is None:
        return default
    if isinstance(v, bool) or not isinstance(v, (str, int, float)) or v not in allowed:
        raise BridgeError("bad_request", f"{name} must be one of "
                                         f"{', '.join(map(str, allowed))}, got {v!r}")
    return v


def switch(p: dict[str, Any], name: str, usual: bool = False) -> bool:
    v = p.get(name, usual)
    if not isinstance(v, bool):
        raise BridgeError("bad_request", f"{name} must be true or false, got {v!r}")
    return v
