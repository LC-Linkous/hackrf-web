"""Binary frames: uint32 LE header length, UTF-8 JSON header, payload (PROTOCOL.md)."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import math
import struct
from typing import Any

import numpy as np


def clean(x: Any) -> Any:
    """x with infinities and NaN as None: JSON has no way to write them."""
    if isinstance(x, dict):
        return {k: clean(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [clean(v) for v in x]
    if isinstance(x, np.bool_):
        return bool(x)
    if isinstance(x, (float, np.floating)):
        return float(x) if math.isfinite(x) else None
    return x


def pack_frame(header: dict[str, Any], payload: bytes) -> bytes:
    h = json.dumps(header, separators=(",", ":")).encode("utf-8")
    return struct.pack("<I", len(h)) + h + payload


def spectrum_frame(level: np.ndarray, *, start: float, stop: float, bin_width: float,
                   settings: dict[str, Any], **header: Any) -> bytes:
    return pack_frame({"kind": "spectrum", "start": start, "stop": stop, "points": len(level),
                       "bin_width": bin_width, "unit": settings["unit"],
                       "level_unit": "dBFS",            # what a v1 page expects to read
                       "mode": settings["mode"], "settings": settings, **header},
                      np.ascontiguousarray(level, dtype=np.float32).tobytes())
