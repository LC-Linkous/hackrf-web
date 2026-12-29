"""How far a known signal is from where it should be, to correct the board's clock.

Every frequency the board makes comes from one crystal. If that is 10 millionths too
fast, everything is received 10 ppm lower than it is, at any frequency.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import threading
from typing import Any

import numpy as np
from sdr_dsp.core import estimate_cfo, estimate_fm_cfo, fm_pilot_excess_db, psd

from .channel import Channel
from .params import BridgeError

RATE = 500e3                    # samples a second of the channel that is looked at
HALF = 100e3                    # Hz to each side of where it should be
SECONDS = 2.0
KINDS = ("fm", "carrier")       # a broadcast station, or a tone that never stops


class OffsetMeter:
    """Takes blocks until it has enough, and says how far off the signal is."""

    def __init__(self, rate: float, center: float, freq: float, kind: str) -> None:
        if kind not in KINDS:
            raise BridgeError("bad_request", "kind must be 'fm' or 'carrier'")
        if rate % RATE:
            raise BridgeError("unsupported", "this needs a sample rate that is a multiple of "
                                             f"0.5 MHz, not {rate / 1e6:g} Msps")
        beside = abs(freq - center)
        if beside > 0.4 * rate or beside < 1.5 * HALF:
            raise BridgeError("bad_request", f"{freq / 1e6:g} MHz must be in the span, and at "
                              "least 0.15 MHz beside its centre, where the DC spike is")
        self.freq, self.kind = freq, kind
        self._channel = Channel(rate, freq - center, round(rate / RATE), HALF, 1.5 * HALF)
        self._parts: list[np.ndarray] = []
        self._have = 0
        self.ready = threading.Event()

    def __call__(self, block: np.ndarray) -> None:
        if self.ready.is_set():
            return
        self._parts.append(self._channel(block))
        self._have += len(self._parts[-1])
        if self._have >= (SECONDS + 0.05) * RATE:
            self.ready.set()

    def result(self) -> dict[str, Any]:
        iq = np.concatenate(self._parts)[int(0.05 * RATE):]     # the filters have settled
        if self.kind == "fm":
            pilot = fm_pilot_excess_db(iq, RATE)
            offset = estimate_fm_cfo(iq, RATE)
            if pilot is None or pilot < 6 or offset is None:
                raise BridgeError("bad_request", "there is no clear FM radio station there")
        else:
            freqs, level = psd(iq, sample_rate=RATE, nfft=4096, scaling="dbfs")
            inside = np.abs(freqs) < HALF
            if level[inside].max() - np.median(level[inside]) < 15:
                raise BridgeError("bad_request", "nothing stands out there like a carrier")
            offset = estimate_cfo(iq, RATE, nfft=131072)
        return {"offset": round(float(offset), 1),
                "ppm": round(-float(offset) / self.freq * 1e6, 2)}
