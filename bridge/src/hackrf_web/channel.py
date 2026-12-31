"""Cutting one channel out of the span: shift it to the middle, filter, keep fewer samples."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Callable

import numpy as np
from sdr_dsp.core import design_lowpass, frequency_shift
from sdr_dsp.stream import StreamingFIR

from .pipeline import BLOCK

Step = Callable[[np.ndarray], np.ndarray]


def oscillator(rate: float, offset: float) -> np.ndarray:
    """What to multiply each block with, to bring `offset` to 0 Hz.

    An offset that fits a whole number of times into a block makes this the same
    for each block, so it is computed only once. That moves the channel by at
    most 150 Hz: see on_grid().
    """
    return frequency_shift(np.ones(BLOCK), rate, -on_grid(rate, offset))


def on_grid(rate: float, offset: float) -> float:
    """The offset that oscillator() really has. Whoever measures a frequency has to know."""
    step = rate / BLOCK
    return round(offset / step) * step


class Thin:
    """StreamingFIR and then StreamingDecimator, without working out what is thrown away.

    The same numbers come out. It exists for its speed: at 20 Msps the first filter
    is most of the work of listening.
    """

    def __init__(self, taps: np.ndarray, factor: int) -> None:
        self._taps = np.asarray(taps, np.float32)[::-1].copy()
        self._factor = factor
        self._skip = 0                              # samples until the next one to keep
        self._tail: np.ndarray | None = None

    def __call__(self, block: np.ndarray) -> np.ndarray:
        n = len(self._taps)
        kind = np.complex64 if np.iscomplexobj(block) else np.float32
        if self._tail is None:
            self._tail = np.zeros(n - 1, kind)
        x = np.concatenate([self._tail, block.astype(kind)])
        self._tail = x[len(x) - n + 1:]
        many = max(0, -(-(len(block) - self._skip) // self._factor))
        first = self._skip
        self._skip += many * self._factor - len(block)
        if not many:
            return np.empty(0, kind)
        parts = 2 if kind is np.complex64 else 1    # I and Q side by side, as plain numbers
        flat = x.view(np.float32).reshape(-1, parts)
        rows = np.lib.stride_tricks.as_strided(
            flat[first:], (many, n * parts),
            (self._factor * flat.strides[0], flat.itemsize), writeable=False)
        if parts == 1:
            out: np.ndarray = rows @ self._taps
            return out
        pair = np.zeros((n * 2, 2), np.float32)
        pair[0::2, 0] = pair[1::2, 1] = self._taps
        out = (np.ascontiguousarray(rows) @ pair).view(np.complex64)[:, 0]
        return out


def down(rate: float, factor: int, passband: float, stop: float) -> list[Step]:
    """Lowpass and keep every factor-th sample. The taps follow from passband to stop."""
    count = int(np.ceil(3.3 * rate / (stop - passband))) | 1        # a Hamming window's rule
    taps = design_lowpass(rate, (passband + stop) / 2, num_taps=count)
    return [Thin(taps, factor)] if factor > 1 else [StreamingFIR(taps)]


def narrow_down(rate: float, factor: int, passband: float) -> list[Step]:
    """Keep every factor-th sample, in two steps: the first sees all of them, so it is short."""
    first = max(k for k in range(1, max(1, factor // 8) + 1) if factor % k == 0)
    steps: list[Step] = []
    for part in (first, factor // first):
        if part > 1:
            rate /= part
            steps += down(rate * part, part, passband, rate - passband)
    return steps


class Channel:
    """Blocks of the span in, samples of one channel out, without seams.

    Several filters: only the first sees every sample, and it can be short, because
    it only has to stop what would land on the channel. The last gives the shape.
    """

    def __init__(self, rate: float, offset: float, factor: int, passband: float,
                 stop: float) -> None:
        self.rate = rate / factor
        self._oscillator = oscillator(rate, offset)
        self._steps = narrow_down(rate, factor, passband)
        self._steps += down(self.rate, 1, passband, stop)[:1]

    def __call__(self, block: np.ndarray) -> np.ndarray:
        x: np.ndarray = block * self._oscillator
        for step in self._steps:
            x = step(x)
        return x
