"""A thread that is handed the IQ blocks, for work that must not hold up the board.

The device thread only puts blocks into a short queue. When that is full, this
work loses a block: never the stream, and never a recording.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import queue
import threading
from typing import Callable

import numpy as np

from .pipeline import BLOCK

QUEUE_SECONDS = 0.5


class BlockWorker:
    def __init__(self, name: str, rate: float, handle: Callable[[int, np.ndarray], None],
                 fail: Callable[[Exception], None]) -> None:
        self.lost = 0                               # blocks this computer was too slow for
        self.ended = threading.Event()
        self._handle, self._fail = handle, fail     # handle(number of the block, block)
        self._count = 0
        self._blocks: queue.Queue[tuple[int, np.ndarray] | None] = queue.Queue(
            max(2, int(QUEUE_SECONDS * rate / BLOCK)))
        self._thread = threading.Thread(target=self._work, name=name, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def push(self, block: np.ndarray) -> None:
        """Device thread. Never waits."""
        if len(block) != BLOCK or self.ended.is_set():
            return
        self._count += 1
        try:
            self._blocks.put_nowait((self._count - 1, block))
        except queue.Full:
            self.lost += 1

    def stop(self) -> None:
        self.ended.set()
        try:
            self._blocks.put_nowait(None)           # wake it, if it is waiting
        except queue.Full:
            pass

    @property
    def here(self) -> bool:
        """Is this the worker's own thread?"""
        return self._thread is threading.current_thread()

    def join(self, timeout: float) -> None:
        """Wait for the block it is at. Never from its own thread."""
        if not self.here and self._thread.is_alive():
            self._thread.join(timeout)

    def _work(self) -> None:
        try:
            while not self.ended.is_set():
                item = self._blocks.get()
                if item is None:
                    return
                self._handle(*item)
        except Exception as e:
            self.ended.set()
            self._fail(e)
        finally:                                    # half a second of samples is 80 MB at 20 Msps
            while True:
                try:
                    self._blocks.get_nowait()
                except queue.Empty:
                    break
