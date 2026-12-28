"""Cutting one channel out of the span: shift it to the middle, filter, keep fewer samples."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Callable

import numpy as np
from sdr_dsp.core import design_lowpass, frequency_shift
from sdr_dsp.stream import StreamingDecimator, StreamingFIR

from .pipeline import BLOCK

Step = Callable[[np.ndarray], np.ndarray]


def oscillator(rate: float, offset: float) -> np.ndarray:
    """What to multiply each block with, to bring `offset` to 0 Hz.

    An offset that fits a whole number of times into a block makes this the same
    for each block, so it is computed only once. That moves the channel by at
    most 150 Hz.
    """
    step = rate / BLOCK
    return frequency_shift(np.ones(BLOCK), rate, -round(offset / step) * step)


def down(rate: float, factor: int, passband: float, stop: float) -> list[Step]:
    """Lowpass and keep every factor-th sample. The taps follow from passband to stop."""
    taps = int(np.ceil(3.3 * rate / (stop - passband))) | 1         # a Hamming window's rule
    return [StreamingFIR(design_lowpass(rate, (passband + stop) / 2, num_taps=taps)),
            StreamingDecimator(factor)]


class Channel:
    """Blocks of the span in, samples of one channel out, without seams.

    Several filters: only the first sees every sample, and it can be short, because
    it only has to stop what would land on the channel. The last gives the shape.
    """

    def __init__(self, rate: float, offset: float, factor: int, passband: float,
                 stop: float) -> None:
        self.rate = rate / factor
        self._oscillator = oscillator(rate, offset)
        self._steps: list[Step] = []
        first = max(k for k in range(1, max(1, factor // 8) + 1) if factor % k == 0)
        for part in (first, factor // first):
            if part > 1:
                rate /= part
                self._steps += down(rate * part, part, passband, rate - passband)
        self._steps += down(self.rate, 1, passband, stop)[:1]

    def __call__(self, block: np.ndarray) -> np.ndarray:
        x: np.ndarray = block * self._oscillator
        for step in self._steps:
            x = step(x)
        return x
