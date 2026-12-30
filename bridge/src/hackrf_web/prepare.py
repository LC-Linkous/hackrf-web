"""What is going to be sent, as a file of its own, so that what was looked at is what goes out."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import itertools
import os
import shutil
import tempfile
from typing import Any

import numpy as np

from .params import BridgeError, integer, number, switch
from .replay import find
from .signals import look, make, to_int8

PIECE = 4_000_000               # samples at a time
TAIL = 3.0                      # seconds of silence after something that is sent once
LAUNCH = 1.5                    # seconds that starting hackrf_transfer may take
_ids = itertools.count(1)


class Prepared:
    """One file of int8 samples, and what a page is told about it."""

    def __init__(self, folder: str, record_dir: str, p: dict[str, Any], most: float) -> None:
        self.id = next(_ids)
        self.path = os.path.join(folder, f"send-{self.id}.iq")
        self.once, pause = switch(p, "once"), number(p, "pause", 0, 60, 0)
        self.whole = False                          # is all of the sample rate in use?
        extra: dict[str, Any] = {}
        try:
            with open(self.path, "wb") as f:
                if isinstance(p.get("signal"), dict):
                    x, self.rate, made = make(p["signal"])
                    made["amplitude"] = integer(p, "amplitude", 1, 127, 64)
                    first = to_int8(x, made["amplitude"])
                    first.tofile(f)
                    count = len(x)
                elif isinstance(p.get("file"), str):
                    count, first, made, extra = self._recording(f, record_dir, p, most)
                else:
                    raise BridgeError("bad_request", "signal or file is required")
                self.seconds = count / self.rate
                quiet = TAIL if self.once else pause
                if quiet:
                    if shutil.disk_usage(folder).free < 4 * quiet * self.rate:
                        raise OSError("the disk is full")
                    np.zeros(2 * int(quiet * self.rate), np.int8).tofile(f)
        except BaseException as e:
            self.drop()
            if isinstance(e, OSError):
                raise BridgeError("environment", f"can't prepare it: {e}") from e
            raise
        self.made = made
        self.look = {**look(first, self.rate), **extra}
        half = self.rate / 2
        # What the limits look at. Every HackRF leaks a carrier at the frequency it is tuned to,
        # so that counts, also when the signal is beside it.
        self.lo: float = -half if self.whole else min(0.0, self.look["from"])
        self.hi: float = half if self.whole else max(0.0, self.look["to"])
        self.pause = 0.0 if self.once else pause

    def _recording(self, f: Any, record_dir: str, p: dict[str, Any],
                   most: float) -> tuple[int, np.ndarray, dict[str, Any], dict[str, Any]]:
        try:
            path, about = find(record_dir, p["file"])
        except (OSError, ValueError) as e:
            raise BridgeError("bad_request", str(e)) from e
        self.rate, self.whole = float(about["sample_rate"]), True
        start = number(p, "from", 0, 1e6, 0)
        total = os.path.getsize(path) // 2
        begin = int(start * self.rate)
        count = min(total - begin, int(number(p, "seconds", 0.01, 600, most) * self.rate),
                    int(most * self.rate))
        if count < 256:
            raise BridgeError("bad_request", "there is nothing of the recording left there")
        if shutil.disk_usage(os.path.dirname(self.path)).free < 4 * count + 1e9:
            raise OSError("the disk is nearly full")
        codes = np.memmap(path, np.int8, "r", offset=2 * begin, shape=(2 * count,))
        middle, scale = np.zeros(2), 1.0
        pieces = range(0, 2 * count, 2 * PIECE)
        if switch(p, "remove_dc"):                  # or the receiver's own spike is sent, too
            sums = [codes[i:i + 2 * PIECE].reshape(-1, 2).sum(axis=0, dtype=np.int64)
                    for i in pieces]
            middle = np.sum(sums, axis=0) / count
        if p.get("amplitude") is not None:
            peak = max(float(np.abs(codes[i:i + 2 * PIECE].reshape(-1, 2) - middle).max())
                       for i in pieces)
            scale = integer(p, "amplitude", 1, 127) / max(1.0, peak)
        first = np.empty(0, np.int8)
        for i in pieces:
            part = np.asarray(codes[i:i + 2 * PIECE]).reshape(-1, 2)
            if scale != 1.0 or middle.any():
                part = np.clip(np.rint((part - middle) * scale), -127, 127).astype(np.int8)
            part.tofile(f)
            if not len(first):
                first = part.reshape(-1).copy()
        del codes
        made = {"kind": "recording", "name": about["name"], "from": start,
                "sample_rate": self.rate, "amplitude": p.get("amplitude"),
                "remove_dc": bool(middle.any())}
        return count, first, made, {"center": about["center"]}

    def about(self) -> dict[str, Any]:
        return {"id": self.id, "sample_rate": self.rate, "seconds": round(self.seconds, 4),
                "once": self.once, "pause": self.pause, "made": self.made,
                "reach": [self.lo, self.hi], **self.look}

    def drop(self) -> None:
        try:
            os.remove(self.path)
        except OSError:
            pass


class Shelf:
    """The newest prepared file of each page, in a folder that goes with the bridge."""

    def __init__(self) -> None:
        self._folder: tempfile.TemporaryDirectory[str] | None = None
        self._of: dict[object, Prepared] = {}

    @property
    def folder(self) -> str:
        if self._folder is None:
            self._folder = tempfile.TemporaryDirectory(prefix="hackrf-web-",
                                                       ignore_cleanup_errors=True)
        return self._folder.name

    def put(self, owner: object, made: Prepared) -> None:
        self.forget(owner)
        self._of[owner] = made

    def get(self, owner: object, id: Any) -> Prepared:
        made = self._of.get(owner)
        if made is None or id != made.id or isinstance(id, bool):
            raise BridgeError("bad_request", "prepare it first (tx.prepare): what is sent must be "
                                             "what was looked at")
        return made

    def forget(self, owner: object) -> None:
        old = self._of.pop(owner, None)
        if old is not None:
            old.drop()
