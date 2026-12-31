"""Records only while something is sent on one channel, from a moment before it began.

The device thread holds on to the raw blocks for a while. A thread of its own looks at the
channel in every one of them, and only then is it decided what is written and what is let go.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import threading
import time
from collections import deque
from typing import Any, Callable

import numpy as np
from hackrfpy import encode_iq

from .channel import Channel
from .params import BridgeError, integer, number
from .pipeline import BLOCK
from .recorder import Recorder
from .worker import BlockWorker

PIECE = 1e-3                    # seconds: the strength is that of so long a piece
LEARN = 0.5                     # seconds, until it knows how strong nothing is
MEMORY = 10.0                   # seconds of quiet it goes by
LATE = 1.5                      # seconds the looking may be behind; then it goes on without


def wanted(p: dict[str, Any], rate: float, center: float) -> dict[str, Any]:
    want: dict[str, Any] = {
        "freq": number(p, "freq", 1e6, 6e9), "width": number(p, "width", 1e3, 1e7, 25e3),
        "above": number(p, "above", 3, 60, 10), "before": number(p, "before", 0, 2, 0.2),
        "after": number(p, "after", 0, 30, 0.5), "max_seconds": number(p, "max_seconds", 0.1, 600,
                                                                      30),
        "count": integer(p, "count", 1, 1000, 20), "within": number(p, "within", 1, 86400, 3600)}
    if want["width"] > rate / 2 or abs(want["freq"] - center) + want["width"] / 2 > rate / 2:
        raise BridgeError("bad_request", f"{want['width'] / 1e3:g} kHz at {want['freq'] / 1e6:g} "
                                         "MHz is not inside what is being received, or wider "
                                         "than half of it")
    return want


class Ear:
    """Which blocks have something in the channel."""

    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        width = want["width"]
        factor = max(k for k in range(1, int(rate / (2 * width)) + 1) if rate % k == 0)
        self._channel = Channel(rate, want["freq"] - center, factor, width / 2, 0.75 * width)
        # long enough that noise alone doesn't look strong by chance
        self._size = max(1, round(max(PIECE, 8 / width) * rate / factor))
        self._raw = self._size * factor                     # the same, in samples of the span
        self._left = np.empty(0, np.complex64)
        self._quiet: deque[float] = deque(maxlen=max(1, int(MEMORY * rate / BLOCK)))
        self._learn = int(LEARN * rate / BLOCK) + 1
        self._ratio, self._busy = 10 ** (want["above"] / 10), 0
        self._most = int((want["max_seconds"] + want["after"]) * rate / BLOCK) + 1
        self._at = 0                                # samples of the span that were looked at
        self.noise = self.level = -200.0

    def __call__(self, number: int, block: np.ndarray) -> tuple[int, int] | None:
        """From which sample to which, counted from the first block, or None."""
        x = np.concatenate([self._left, self._channel(block)])
        many = len(x) // self._size
        self._left = x[many * self._size:]
        begin = (number + 1) * BLOCK - (len(x) * self._raw) // self._size
        if not many:
            return None
        power = np.mean(np.abs(x[:many * self._size].reshape(many, -1)) ** 2, axis=1)
        usual = float(np.median(power))
        self.level = 10 * float(np.log10(power.max() + 1e-20))
        if len(self._quiet) >= self._learn:
            quiet = float(np.percentile(np.array(self._quiet), 10))
            self.noise = 10 * float(np.log10(quiet + 1e-20))
            loud = np.flatnonzero(power > quiet * self._ratio)
            if len(loud):
                self._busy += 1
                if self._busy > self._most:         # so long: that is what quiet is like now
                    self._quiet.clear()
                return (max(0, begin + int(loud[0]) * self._raw),
                        begin + int(loud[-1] + 1) * self._raw)
        self._busy = 0
        self._quiet.append(usual)
        return None


class Trigger:
    def __init__(self, rate: float, center: float, want: dict[str, Any], *,
                 begin: Callable[[], Recorder], end: Callable[[Recorder, int, int], None],
                 fail: Callable[[Exception], None]) -> None:
        """begin() opens a file; end(file, from sample, to sample) closes and labels it."""
        self.want, self._begin, self._end = want, begin, end
        self._ear = Ear(rate, center, want)
        self._before = int(np.ceil(want["before"] * rate / BLOCK))
        self._after = int(np.ceil(want["after"] * rate / BLOCK))
        self._late = int(np.ceil(LATE * rate / BLOCK))
        self._held: deque[tuple[int, Any, float]] = deque()
        self._loud: deque[tuple[int, int, int]] = deque()       # block, from sample, to sample
        self._looked, self._count = -1, 0
        self._rec: Recorder | None = None
        self._first, self._marks = 0, (0, 0)
        self._rest = False                          # the file was full: wait for silence
        self._until = time.monotonic() + want["within"]
        self.recorded, self.over = 0, ""
        self._lock = threading.Lock()
        self._worker = BlockWorker("trigger", rate, self._look, fail)
        self._worker.start()

    def _look(self, number: int, block: np.ndarray) -> None:
        found = self._ear(number, block)
        with self._lock:
            if found is not None:
                self._loud.append((number, *found))
            self._looked = number

    def push(self, block: np.ndarray) -> None:
        """Device thread, each block."""
        self._held.append((self._count, encode_iq(block), time.time()))
        self._count += 1
        self._worker.push(block)
        self._decide()
        if not self.over and time.monotonic() > self._until:
            self.over = "its time is over"

    def _decide(self, all_of_it: bool = False) -> None:
        with self._lock:
            looked = self._looked
        while self._held and not self.over:
            k, codes, when = self._held[0]
            if not (all_of_it or looked >= k + self._before
                    or len(self._held) > self._before + self._late):
                return
            self._held.popleft()
            with self._lock:                        # what is over for good goes: a signal can last
                while self._loud and self._loud[0][0] < k - self._after:
                    self._loud.popleft()
                near = next((m for m in self._loud if m[0] <= k + self._before), None)
                last = next((m for m in reversed(self._loud) if m[0] <= k + self._before), None)
            if near is None or last is None:
                self._rest = False
                self._close()
                continue
            if self._rest:
                continue
            if self._rec is None:
                self._rec, self._first = self._begin(), k * BLOCK
                self._marks = near[1], near[2]
            self._marks = (self._marks[0], max(self._marks[1], last[2]))
            self._rec.write_codes(codes, when)
            if self._rec.full:
                self._rest = True
                self._close()

    def _close(self) -> None:
        rec, self._rec = self._rec, None
        if rec is None:
            return
        first = max(0, self._marks[0] - self._first)
        self._end(rec, min(first, rec.samples - 1),
                  min(rec.samples, max(first + 1, self._marks[1] - self._first)))
        self.recorded += 1
        if self.recorded >= self.want["count"]:
            self.over = "it has all the recordings it was asked for"

    def finish(self) -> None:
        """The session ends, or somebody stopped it. What is being written is kept."""
        self._worker.stop()
        try:
            if self._rec is not None:
                self._decide(True)
        finally:                                    # also if the disk is full
            self._held.clear()
            self._close()

    @property
    def writing(self) -> Recorder | None:
        return self._rec

    def status(self) -> dict[str, Any]:
        return {"on": True, "recording": self._rec is not None, "recorded": self.recorded,
                "noise": round(self._ear.noise, 1), "level": round(self._ear.level, 1),
                "learning": self._ear.noise <= -200, "lost": self._worker.lost,
                "seconds_left": round(max(0.0, self._until - time.monotonic())), **self.want}
