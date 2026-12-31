"""What is in something that is about to be sent, as far as the Monitor's decoders can tell.

It only informs: nothing here decides what may be sent. That is up to the person who sends it,
within the limits in txlimits.py. Finding nothing does not mean that nothing is there.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import struct
import time
from collections.abc import Callable
from typing import Any

import numpy as np

from .decode import DECODERS
from .params import BridgeError
from .pipeline import BLOCK

# Where each is worth a try, in Hz. The same as NEAR in web/js/ui/monitors.js
NEAR: dict[str, tuple[tuple[float, float], ...]] = {
    "ble": ((2400e6, 2484e6),), "zigbee": ((2403e6, 2482e6),),
    "wifi": ((2402e6, 2483e6), (5170e6, 5835e6)),
    "fobs": ((300e6, 350e6), (418e6, 440e6), (863e6, 870e6)),
    "lora": ((430e6, 436e6), (863e6, 870e6), (902e6, 928e6)), "adsb": ((1088e6, 1092e6),),
    "acars": ((129e6, 137e6),), "ais": ((161.95e6, 162.05e6),), "same": ((162.39e6, 162.56e6),),
    "sonde": ((400e6, 406.1e6),), "aprs": ((144e6, 146e6),),
    "pager": ((137.9e6, 174e6), (439.9e6, 470e6), (929e6, 932e6))}
MOST = 20                       # packets told
PATIENCE = 20.0                 # seconds of work, all decoders together


def identify(path: str, count: int, rate: float, center: float, lo: float, hi: float,
             given_up: Callable[[], bool] = lambda: False) -> dict[str, Any]:
    """Look through the first `count` samples of an int8 file.

    center: where 0 Hz of it was when it was received, because decoders go by the frequency.
    lo, hi: where its signals are, beside that.
    given_up: asked now and then whether anybody still wants to know.
    """
    codes = np.memmap(path, np.int8, "r", shape=(2 * count,))
    middle, ends = center + (lo + hi) / 2, time.monotonic() + PATIENCE
    found: list[dict[str, Any]] = []
    looked, skipped, seconds = [], [], count / rate
    for name, bands in NEAR.items():
        if not any(a < center + hi and b > center + lo for a, b in bands):
            continue
        tries = [125e3, 250e3, 500e3] if name == "lora" else [125e3]
        for width in tries:
            # What a pager message says is not told: it is somebody's
            want = {"freq": middle if name in ("lora", "fobs", "pager", "sonde", "acars") else None,
                    "width": width, "sf": 0, "text": False}
            try:
                decoder = DECODERS[name](rate, center, want)
            except BridgeError as e:
                skipped.append({"decode": name, "why": e.message})
                break
            if name not in looked:
                looked.append(name)
            # The decoders work in blocks, and need some silence to see the end of a packet
            for number in range(-(-count // BLOCK) + 4):
                if time.monotonic() > ends or given_up():
                    seconds = min(seconds, number * BLOCK / rate)
                    break
                part = np.asarray(codes[2 * number * BLOCK:2 * (number + 1) * BLOCK], np.float32)
                x = np.zeros(BLOCK, np.complex64)
                x[:len(part) // 2] = (part[0::2] + 1j * part[1::2]) / 128
                try:
                    found += [{k: p[k] for k in ("at", "type", "who", "name", "info", "freq")}
                              | {"decode": name} for p in decoder.block(number, x)]
                except (ArithmeticError, LookupError, ValueError, struct.error) as e:
                    skipped.append({"decode": name, "why": f"it could not read something: {e}"})
                    break
    del codes
    found.sort(key=lambda p: p["at"])
    return {"found": found[:MOST], "total": len(found), "looked": looked, "skipped": skipped,
            "seconds": round(seconds, 3)}
