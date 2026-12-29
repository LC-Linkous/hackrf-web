"""A spectrum that misses nothing: the highest level each bin had since the last one.

The usual spectrum looks at a few thousand samples a dozen times a second, which is one
in a hundred at 8 Msps. Whatever is sent in between is not seen. This one looks at all
of them, on a thread of its own, and says how many it managed.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import time
from typing import Callable

import numpy as np

from .pipeline import OVERLAPS, spectrum
from .worker import BlockWorker


class PeakTap:
    """Hands on_spectrum the levels, and the share of the samples that they come from."""

    def __init__(self, nfft: int, fps: float, rate: float, window: str, overlap: int,
                 on_spectrum: Callable[[np.ndarray, float], None],
                 fail: Callable[[Exception], None]) -> None:
        self.rate, self.nfft, self.window, self.overlap = rate, nfft, window, overlap
        self.period, self.on_spectrum = 1.0 / fps, on_spectrum
        self.worker = BlockWorker("peak", rate, self._block, fail)
        self._held: np.ndarray | None = None
        self._tail = np.empty(0, np.complex64)
        self._next = self._since = self._used = 0       # numbers of blocks
        self._due = 0.0
        self.worker.start()

    def __call__(self, block: np.ndarray) -> None:
        self.worker.push(block)

    def stop(self) -> None:
        self.worker.stop()

    def _block(self, number: int, block: np.ndarray) -> None:
        if number != self._next:                    # some were lost: nothing to join on to
            self._tail = self._tail[:0]
        self._next = number + 1
        x = np.concatenate([self._tail, block])
        level = spectrum(x, self.rate, self.nfft, self.window, self.overlap, highest=True)
        step = self.nfft // OVERLAPS[self.overlap]
        self._tail = x[((len(x) - self.nfft) // step + 1) * step:]      # the first that didn't fit
        self._used += 1
        self._held = level if self._held is None else np.maximum(self._held, level)
        now = time.monotonic()
        if now < self._due or self.worker.ended.is_set():
            return
        self._due = max(self._due + self.period, now)
        share = self._used / (self._next - self._since)
        held, self._held, self._used, self._since = self._held, None, 0, self._next
        self.on_spectrum(held, share)
