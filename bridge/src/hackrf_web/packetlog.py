"""What the monitor finds, counted, and written to a file as it comes.

A page can only hold so many packets. The file has all of them, also those that came
too fast for a page, and it is still there tomorrow.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import csv
import os
import shutil
import time
from datetime import datetime, timezone
from typing import Any, TextIO

MOST_KEYS = 200_000             # different packets that are counted at a time
KEEP_FREE = 1_000_000_000       # bytes left on the disk
NEW_TIME = ("wifi",)            # each copy has the time in it, so the bytes never repeat

PACKETS = ("time_utc", "seen", "type", "from", "name", "says", "freq_hz", "level_dbfs", "raw_hex")
BURSTS = ("time_utc", "freq_hz", "width_hz", "seconds", "level_dbfs", "above_noise_db", "steady")


class Seen:
    """How often the same packet has come: the same bytes, or if it has none, the same words."""

    def __init__(self, decode: str) -> None:
        self._words = decode in NEW_TIME
        self._counts: dict[tuple[str, str], int] = {}

    def __call__(self, p: dict[str, Any]) -> int:
        what = p["raw"] if p["raw"] and not self._words else f"{p['type']}|{p['name']}|{p['info']}"
        key = (p["who"], what)
        count = self._counts.pop(key, 0) + 1        # back in at the end: the oldest is first
        self._counts[key] = count
        if len(self._counts) > MOST_KEYS:
            del self._counts[next(iter(self._counts))]
        return count


class PacketLog:
    """One CSV file. Nothing is written, and no file made, before the first packet."""

    def __init__(self, folder: str, decode: str) -> None:
        self.bursts = decode == "bursts"
        stem = os.path.join(folder, time.strftime(f"monitor-{decode}-%Y-%m-%d-%H-%M-%S"))
        self._stem, self.path = stem, stem + ".csv"
        self.count = 0
        self.problem = ""                           # why it ended, if it did
        self._file: TextIO | None = None
        self._over = False

    def _open(self) -> TextIO:
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        n = 1
        while True:                                 # never overwrite one
            try:
                f = open(self.path, "x", newline="", encoding="utf-8")
                break
            except FileExistsError:
                n += 1
                self.path = f"{self._stem}-{n}.csv"
        csv.writer(f).writerow(BURSTS if self.bursts else PACKETS)
        return f

    def write(self, found: list[dict[str, Any]]) -> None:
        if self.problem or self._over or not found:
            return
        try:
            if self._file is None:
                self._file = self._open()
            if shutil.disk_usage(os.path.dirname(self.path) or ".").free < KEEP_FREE:
                raise OSError("less than 1 GB is free on the disk")
            csv.writer(self._file).writerows(map(self._row, found))
            self._file.flush()
            self.count += len(found)
        except OSError as e:
            self.problem = str(e)
            self.close()

    def _row(self, p: dict[str, Any]) -> list[Any]:
        when = datetime.fromtimestamp(p["t"], timezone.utc).isoformat(timespec="milliseconds")
        if self.bursts:
            return [when, round(p["freq"]), round(p["width"]), f"{p['seconds']:.6f}",
                    f"{p['level']:.1f}", f"{p['above']:.1f}", p["steady"]]
        # A name from the air must not become a formula when a spreadsheet opens this
        who, name, says = ("'" + x if x[:1] in ("=", "+", "-", "@") else x
                           for x in (p["who"], p["name"], p["info"]))
        return [when, p["seen"], p["type"], who, name, says, round(p["freq"]),
                f"{p['level']:.1f}", p["raw"]]

    def close(self) -> None:
        self._over = True
        if self._file is not None:
            try:
                self._file.close()
            except OSError:
                pass
            self._file = None

    def status(self) -> dict[str, Any]:
        return {"path": self.path, "packets": self.count, "problem": self.problem}
