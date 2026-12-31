"""A part of a recording, and one channel of it, ready to be sent again."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import numpy as np
from sdr_dsp.stream import StreamingResampler

from .channel import down, on_grid, oscillator
from .params import BridgeError, number
from .pipeline import BLOCK

LEAST = 2e6                     # samples a second a HackRF needs


class Cut:
    """One channel of a recording: brought to 0 Hz, everything else removed, put at `to`.

    What comes out has the lowest sample rate that a HackRF can send and that it fits in: `rate`.
    """

    def __init__(self, p: Any, rate: float) -> None:
        if not isinstance(p, dict):
            raise BridgeError("bad_request", "channel must be { offset, width, to }")
        self.offset = number(p, "offset", -rate / 2, rate / 2, 0)
        self.width = number(p, "width", 1e3, 0.9 * rate)
        self.to = number(p, "to", -0.4 * rate, 0.4 * rate, 0)
        if abs(self.offset) + self.width / 2 > rate / 2:
            raise BridgeError("bad_request", "that channel is not all in the recording")
        half = self.width / 2
        fits = [f for f in range(1, 11) if rate % f == 0 and rate / f >= LEAST
                and abs(self.to) + half <= 0.45 * rate / f]
        if not fits:
            raise BridgeError("bad_request", "it would not fit there at this sample rate")
        self.rate = rate / max(fits)
        soft = min(max(0.25 * self.width, 2e3), self.rate / 2 - half, 0.1 * self.rate)
        self._in, self._out = oscillator(rate, self.offset), oscillator(self.rate, -self.to)
        self._late, self._at = 0, 0
        # What the two leave over, because they go round once in a block
        self._rest = (self.to - on_grid(self.rate, self.to)) - (
            self.offset - on_grid(rate, self.offset))
        # Narrow filters are long. At a lower rate they are short, so go there and back
        self.factor = max(fits) * max((f for f in (1, 2, 4, 5, 8, 10, 16, 20, 25)
                                       if self.rate / f > 5 * (half + soft)), default=1)
        again = self.factor // max(fits)
        low = rate / self.factor
        self._down = down(rate, self.factor, half, low - half) if self.factor > 1 else []
        self._shape = down(low, 1, half, half + soft)[0]
        self._up = StreamingResampler(again, 1) if again > 1 else None
        self.made = {"offset": self.offset, "width": self.width, "to": self.to}

    def __call__(self, block: np.ndarray) -> np.ndarray:
        x = block * self._in[:len(block)]
        for step in self._down:
            x = step(x)
        x = self._shape(x)
        if self._up is not None:
            x = np.asarray(self._up(x))
        turn = self._out.take(np.arange(self._late, self._late + len(x)), mode="wrap")
        self._late = (self._late + len(x)) % BLOCK
        if self._rest:
            k = np.arange(self._at, self._at + len(x), dtype=np.float64)
            turn = turn * np.exp(2j * np.pi * self._rest / self.rate * k)
            self._at += len(x)
        out: np.ndarray = (x * turn).astype(np.complex64)
        return out


def faded(pieces: Iterator[np.ndarray], count: int, over: int) -> Iterator[np.ndarray]:
    """The first and last `over` samples rise from and fall to nothing."""
    at = 0
    for x in pieces:
        k = np.arange(at, at + len(x))
        near = np.minimum(k + 0.5, count - k - 0.5) / max(1, over)
        at += len(x)
        yield x if near.min() >= 1 else (
            x * np.sin(np.pi / 2 * np.clip(near, 0, 1)) ** 2).astype(np.complex64)
