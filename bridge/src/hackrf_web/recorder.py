"""Writes the raw stream to an .iq file with a SigMF sidecar."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import os
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import numpy as np
from hackrfpy import encode_iq
from hackrfpy.sigmf import write_sigmf_meta

from . import labels
from .files import create


class Recorder:
    def __init__(self, folder: str, settings: dict[str, Any], max_seconds: float,
                 extra: dict[str, Any] | None = None, tag: str = "") -> None:
        self.settings, self.extra = dict(settings), extra or {}
        self.sample_rate = float(settings["sample_rate"])
        self.max_seconds = max_seconds
        self.samples = 0
        self.start_time: datetime | None = None
        self._limit = int(max_seconds * self.sample_rate)
        self._lock = threading.Lock()               # a write against a close
        self._fh = create(os.path.join(folder, time.strftime("hackrf-%Y-%m-%d-%H-%M-%S") + tag),
                          ".iq")
        self.path: str = self._fh.name

    def write(self, block: np.ndarray) -> None:
        self.write_codes(encode_iq(block[:max(0, self._limit - self.samples)]), time.time(),
                         len(block))

    def write_codes(self, codes: Any, when: float, whole: int | None = None) -> None:
        """int8 as it goes into the file. when: the time its last sample came in."""
        data = memoryview(codes).cast("B")
        with self._lock:
            if self._fh.closed:
                return
            if self.start_time is None:             # when this block's first sample came in
                self.start_time = datetime.fromtimestamp(when, timezone.utc) - timedelta(
                    seconds=(whole or len(data) // 2) / self.sample_rate)
            data = data[:2 * max(0, self._limit - self.samples)]
            self._fh.write(data)
            if not self.samples:                    # now, in case we never get to close it
                self.write_sidecar()
            self.samples += len(data) // 2

    @property
    def full(self) -> bool:
        return self.samples >= self._limit

    def close(self) -> None:
        with self._lock:
            try:
                self._fh.close()
            finally:
                # A full disk can cut a write short, even mid-sample.
                self.samples = min(self.samples, os.path.getsize(self.path) // 2)
                os.truncate(self.path, 2 * self.samples)
        self.write_sidecar()

    def write_sidecar(self, **extra: Any) -> None:
        s, kept = self.settings, labels.raw(self.path)
        write_sigmf_meta(self.path, s["center"], self.sample_rate, lna=s["lna"], vga=s["vga"],
                         amp=s["amp"], start_time=self.start_time,
                         extra={"hackrf-web:bridge": True,
                                **({"hackrf:bias_tee": True} if s.get("antenna_power") else {}),
                                **self.extra,
                                **{f"hackrf-web:{k}": v for k, v in extra.items()}})
        labels.put_back(self.path, kept)

    def read_sidecar(self) -> Any:
        with open(os.path.splitext(self.path)[0] + ".sigmf-meta", encoding="utf-8") as fh:
            return json.load(fh)

    def status(self, active: bool) -> dict[str, Any]:
        d = {"active": active, "path": self.path, "bytes": 2 * self.samples,
             "seconds": round(self.samples / self.sample_rate, 3)}
        if active:
            d["max_seconds"] = self.max_seconds
        return d
