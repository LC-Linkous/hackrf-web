"""What the monitor finds, counted, and written to a file as it comes.

A page can only hold so many packets. The file has all of them, also those that came
too fast for a page, and it is still there tomorrow.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import csv
import json
import os
import re
import shutil
import time
from collections import OrderedDict
from datetime import datetime, timezone
from typing import Any, TextIO

from .details import beside
from .files import create

MOST_KEYS = 100_000             # different packets that are counted at a time
KEEP_FREE = 1_000_000_000       # bytes left on the disk
NEW_TIME = ("wifi",)            # each copy has the time in it, so the bytes never repeat

PACKETS = ("time_utc", "seen", "type", "from", "name", "says", "freq_hz", "level_dbfs", "raw_hex",
           "facts")
BURSTS = ("time_utc", "freq_hz", "width_hz", "seconds", "level_dbfs", "above_noise_db", "steady")
NAME = re.compile(r"monitor-([a-z0-9]+)-\d{4}(?:-\d\d){5}(?:-\d+)?\.csv")


def logs(folder: str) -> list[dict[str, Any]]:
    """Every log in the folder, the last written first."""
    out = []
    for entry in os.scandir(folder) if os.path.isdir(folder) else ():
        m = NAME.fullmatch(entry.name)
        if m and entry.is_file(follow_symlinks=False):
            stat = os.stat(entry.path)          # entry.stat() can be stale on Windows
            out.append({"name": entry.name, "decode": m[1], "bytes": stat.st_size,
                        "t": stat.st_mtime})
    return sorted(out, key=lambda a: -a["t"])


def read(folder: str, name: str, offset: int, length: int) -> bytes:
    """Part of one of logs(). Never any other file."""
    path = os.path.join(folder, name)
    if not NAME.fullmatch(name) or os.path.islink(path) or not os.path.isfile(path):
        raise ValueError(f"there is no log called {name}")
    with open(path, "rb") as f:
        f.seek(offset)
        return f.read(length)


def guarded(x: str) -> str:
    """For a CSV: all of it, with an apostrophe before what a spreadsheet would run as a formula.

    One that has such an apostrophe already gets another, so that taking one off gives it back.
    """
    return "'" + x if re.match(r"'*[=+\-@]", x) else x


class Seen:
    """How often the same packet has come: the same bytes, or if it has none, the same words."""

    def __init__(self, decode: str) -> None:
        self._words = decode in NEW_TIME
        self._counts: OrderedDict[tuple[str, str], int] = OrderedDict()

    def __call__(self, p: dict[str, Any]) -> int:
        what = p["raw"] if p["raw"] and not self._words else f"{p['type']}|{p['name']}|{p['info']}"
        key = (p["who"], what)
        count = self._counts.pop(key, 0) + 1        # back in at the end: the oldest is first
        self._counts[key] = count
        if len(self._counts) > MOST_KEYS:
            self._counts.popitem(last=False)
        return count


class PacketLog:
    """One CSV file. Nothing is written, and no file made, before the first packet.

    after: an earlier log of the same kind. This one goes on in its file, if it has one.
    safe: guarded() against spreadsheets. Without it there is one more column that says so, or
    whoever reads the file would take apostrophes off that belong to a name.
    """

    def __init__(self, folder: str, decode: str, after: PacketLog | None = None,
                 details: dict[str, Any] | None = None, safe: bool = True) -> None:
        self._details, self.safe = details, safe
        self.bursts = decode == "bursts"
        stem = os.path.join(folder, time.strftime(f"monitor-{decode}-%Y-%m-%d-%H-%M-%S"))
        self._stem, self.path = stem, stem + ".csv"
        self.count = 0
        self.made = False                           # is there a file?
        # A turn without a packet made no file: go on in the one before it
        self._after: PacketLog | None = (
            after if after is None or after.made else after._after)
        if self._after is not None and self._after.safe != safe and not self.bursts:
            self._after = None                      # it has other columns
        self.problem = ""                           # why it ended, if it did
        self._file: TextIO | None = None
        self._over = False

    def _open(self) -> TextIO:
        old, self._after = self._after, None
        if old is not None and old.made and os.path.exists(old.path):
            self.path, self.count, self.made = old.path, old.count, True
            return open(self.path, "a", newline="", encoding="utf-8")
        f: TextIO = create(self._stem, ".csv", "x", newline="", encoding="utf-8")
        self.path, self.made = f.name, True
        csv.writer(f).writerow(BURSTS if self.bursts else
                                 PACKETS if self.safe else (*PACKETS, "as_received"))
        if self._details is not None:
            beside(self.path, self._details)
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
        who, name, says = (guarded(p[k]) if self.safe else p[k]
                           for k in ("who", "name", "info"))
        return [when, p["seen"], p["type"], who, name, says, round(p["freq"]),
                f"{p['level']:.1f}", p["raw"], json.dumps(p["facts"], ensure_ascii=False),
                *(() if self.safe else ("yes",))]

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
