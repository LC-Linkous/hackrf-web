"""Measuring a signal: how far it is from where it should be, and how strong.

The first is to correct the board's clock.

Every frequency the board makes comes from one crystal. If that is 10 millionths too
fast, everything is received 10 ppm lower than it is, at any frequency.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import threading
from typing import Any, Protocol

import numpy as np
from sdr_dsp.core import estimate_cfo, estimate_fm_cfo, fm_pilot_excess_db, psd

from .channel import Channel, on_grid
from .params import BridgeError

RATE = 500e3                    # samples a second of the channel that is looked at
HALF = 100e3                    # Hz to each side of where it should be
SECONDS = 2.0
KINDS = ("fm", "carrier")       # a broadcast station, or a tone that never stops


class Meter(Protocol):
    """Takes blocks until it has enough."""

    ready: threading.Event

    def __call__(self, block: np.ndarray) -> None: ...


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
        self._beside = on_grid(rate, freq - center) - (freq - center)   # Hz, of the oscillator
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
        offset = float(offset) + self._beside
        return {"offset": round(float(offset), 1),
                "ppm": round(-float(offset) / self.freq * 1e6, 2)}


DC = 50e3                       # Hz to each side of the centre that the spike may take
EDGE = 0.4                      # of the sample rate: beyond it the board's filter falls off
BLOCKS = 60                     # looked at in one measurement, however long it takes


def tuned_for(rate: float, freq: float, width: float) -> float:
    """Where to tune so that a channel is clear of the spike in the centre."""
    beside = max(width / 2 + 2 * DC, 0.15 * rate)
    return freq - beside if freq - beside >= 1e6 else freq + beside


def check_channel(rate: float, center: float, freq: float, width: float) -> None:
    if not 1e6 <= center <= 6e9 or abs(freq - center) + width / 2 > EDGE * rate:
        raise BridgeError("bad_request", f"a channel {width / 1e3:g} kHz wide at "
                                         f"{freq / 1e6:g} MHz does not fit beside the centre at "
                                         f"{rate / 1e6:g} Msps")
    if width < 8 * rate / 65536:
        raise BridgeError("bad_request", f"at {rate / 1e6:g} Msps a channel must be at least "
                                         f"{8 * rate / 65536e3:.2g} kHz wide")


class ChannelMeter:
    """How strong a channel is, how much noise it would hold, and how full the converter is.

    The noise is what the rest of the span has, in the middle: other signals there don't count
    as long as they take less than half of it.
    """

    def __init__(self, rate: float, center: float, freq: float, width: float,
                 seconds: float) -> None:
        check_channel(rate, center, freq, width)
        self.rate, self.offset, self.width = rate, freq - center, width
        self._need, self._seen = max(1, round(seconds * rate)), 0
        self._every = max(1.0, self._need / 65536 / BLOCKS)     # looks at each n-th block
        self._parts: list[np.ndarray] = []
        self._count = 0
        self.ready = threading.Event()

    def __call__(self, block: np.ndarray) -> None:
        if self.ready.is_set():
            return
        if self._count >= len(self._parts) * self._every:
            self._parts.append(block.copy())
        self._count += 1
        self._seen += len(block)
        if self._seen >= self._need:
            self.ready.set()

    def result(self) -> dict[str, Any]:
        iq = np.concatenate(self._parts)
        bins = 1024
        while bins < 65536 and bins * self.width < 8 * self.rate:
            bins *= 2
        freqs, density = psd(iq, sample_rate=self.rate, nfft=bins)
        power = 10 ** (density / 10)                # of full scale, in each hertz
        beside = np.abs(freqs - self.offset)
        noise = float(np.median(power[(beside > self.width) & (np.abs(freqs) > DC)
                                      & (np.abs(freqs) < EDGE * self.rate)])) * self.width
        level = float(power[beside <= self.width / 2].mean()) * self.width
        clear = (level - noise) / noise if noise > 0 else 0.0
        counts = np.maximum(np.abs(iq.real), np.abs(iq.imag)) * 128
        return {"level": _db(level), "noise": _db(noise),
                "snr": _db(clear) if clear > 0.1 else None,     # less than that is chance
                "peak": round(float(counts.max())), "clipped": float(np.mean(counts >= 127))}


def _db(power: float) -> float | None:
    return round(10 * float(np.log10(power)), 2) if power > 0 else None
