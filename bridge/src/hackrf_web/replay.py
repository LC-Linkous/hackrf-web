"""Recordings: what is in the folder, and playing one in place of the board.

The playing itself is done by the stand-in hackrf_transfer (stubtools/), below
hackrfpy, so everything above it is the code that a real board goes through.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
from contextlib import contextmanager
from typing import Any, Iterator

from sdr_dsp.sources import FileSource

from . import labels
from .details import of_recording


def about_recording(path: str) -> dict[str, Any]:
    """What a page is told about it. Raises OSError or ValueError if it can't be played."""
    source = FileSource(path)                   # reads the sidecar; says what is missing
    rate, count = float(source.sample_rate or 0), source.n_samples
    if source.datatype != "ci8":
        raise ValueError(f"its samples are {source.datatype}, not the HackRF's ci8")
    if not 2e6 <= rate <= 20e6 or not 1e6 <= float(source.center_freq or 0) <= 6e9:
        raise ValueError("its sample rate or frequency is not one a HackRF has")
    if count < rate / 10:
        raise ValueError("it is shorter than a tenth of a second")
    return {"name": os.path.basename(path), "center": float(source.center_freq),
            "sample_rate": rate, "seconds": round(count / rate, 1)}


def _is_one(folder: str, entry: os.DirEntry[str]) -> bool:
    stem, ext = os.path.splitext(entry.name)
    return ext.lower() in (".iq", ".sigmf-data") and entry.is_file() and os.path.exists(
        os.path.join(folder, stem + ".sigmf-meta"))


def where(folder: str, name: Any) -> str:
    """The path of one of recordings(). Never any other file."""
    for entry in os.scandir(folder) if os.path.isdir(folder) else ():
        if entry.name == name and _is_one(folder, entry):
            return entry.path
    raise ValueError(f"there is no recording called {name}")


def recordings(folder: str) -> list[dict[str, Any]]:
    """Every recording in the folder, newest first. `problem` says why one can't be played."""
    out = []
    for entry in os.scandir(folder) if os.path.isdir(folder) else ():
        if not _is_one(folder, entry):
            continue
        try:
            stat = entry.stat()
        except OSError:                             # deleted since
            continue
        about: dict[str, Any] = {"name": entry.name, "bytes": stat.st_size, "t": stat.st_mtime}
        try:
            about |= about_recording(entry.path)
            made = of_recording(entry.path)
            title = made.get("experiment", {}).get("name") if made else None
            about |= {"details": bool(made), "title": title if isinstance(title, str) else "",
                      "labels": len(labels.raw(entry.path))}
        except Exception as e:      # a sidecar can have anything in it, and must not hide the rest
            about["problem"] = str(e) or type(e).__name__
        out.append(about)
    return sorted(out, key=lambda a: -a["t"])


def find(folder: str, name: Any) -> tuple[str, dict[str, Any]]:
    """The path of one of recordings(), and what about_recording() says."""
    path = where(folder, name)
    try:
        return path, about_recording(path)
    except Exception as e:
        raise ValueError(f"can't play {name}: {e}") from e


@contextmanager
def playing(path: str, first_sample: int) -> Iterator[None]:
    """While this lasts, a stand-in hackrf_transfer that starts plays this file."""
    names = {"HACKRF_WEB_STUB_REPLAY": path, "HACKRF_WEB_STUB_REPLAY_FROM": str(first_sample)}
    before = {k: os.environ.get(k) for k in names}
    os.environ.update(names)
    try:
        yield
    finally:
        for k, v in before.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
