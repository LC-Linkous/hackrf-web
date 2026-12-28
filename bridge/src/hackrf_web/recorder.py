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


class Recorder:
    def __init__(self, folder: str, settings: dict[str, Any], max_seconds: float) -> None:
        self.settings = dict(settings)
        self.sample_rate = float(settings["sample_rate"])
        self.max_seconds = max_seconds
        self.samples = 0
        self.start_time: datetime | None = None
        self._limit = int(max_seconds * self.sample_rate)
        self._lock = threading.Lock()               # a write against a close
        os.makedirs(folder, exist_ok=True)
        stem = os.path.join(folder, time.strftime("hackrf-%Y-%m-%d-%H-%M-%S"))
        n = 1
        while True:                                 # never overwrite one
            self.path = stem + (f"-{n}" if n > 1 else "") + ".iq"
            try:
                self._fh = open(self.path, "xb")
                break
            except FileExistsError:
                n += 1

    def write(self, block: np.ndarray) -> None:
        with self._lock:
            if self._fh.closed:
                return
            if self.start_time is None:             # when this block's first sample came in
                self.start_time = (datetime.now(timezone.utc)
                                   - timedelta(seconds=len(block) / self.sample_rate))
            block = block[:self._limit - self.samples]
            self._fh.write(encode_iq(block))
            if not self.samples:                    # now, in case we never get to close it
                self.write_sidecar()
            self.samples += len(block)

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
        s = self.settings
        write_sigmf_meta(self.path, s["center"], self.sample_rate, lna=s["lna"], vga=s["vga"],
                         amp=s["amp"], start_time=self.start_time,
                         extra={"hackrf-web:bridge": True,
                                **{f"hackrf-web:{k}": v for k, v in extra.items()}})

    def read_sidecar(self) -> Any:
        with open(os.path.splitext(self.path)[0] + ".sigmf-meta", encoding="utf-8") as fh:
            return json.load(fh)

    def status(self, active: bool) -> dict[str, Any]:
        d = {"active": active, "path": self.path, "bytes": 2 * self.samples,
             "seconds": round(self.samples / self.sample_rate, 3)}
        if active:
            d["max_seconds"] = self.max_seconds
        return d
