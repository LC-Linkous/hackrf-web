"""Recordings that other programs made, brought into the form the HackRF and this page use."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
import shutil
from datetime import datetime, timezone
from fractions import Fraction
from typing import Any, Callable

import numpy as np
from hackrfpy.sigmf import write_sigmf_meta
from sdr_dsp.stream import StreamingResampler

from .files import create
from .params import BridgeError, choice, number

# name: the type of one number, what is zero, and what is full scale
FORMATS: dict[str, tuple[str, float, float]] = {
    "cu8": ("u1", 127.5, 127.5), "cs8": ("i1", 0, 128), "cs16": ("<i2", 0, 32768),
    "cf32": ("<f4", 0, 1)}
ENDINGS = {".cu8": "cu8", ".cs8": "cs8", ".cs16": "cs16", ".cf32": "cf32", ".cfile": "cf32",
           ".fc32": "cf32", ".raw": "cu8", ".wav": "wav"}
PIECE = 1 << 18


def candidates(folder: str) -> list[dict[str, Any]]:
    """Files that could be brought in, or sent as sound, newest first."""
    out = []
    for e in os.scandir(folder) if os.path.isdir(folder) else ():
        kind = ENDINGS.get(os.path.splitext(e.name)[1].lower())
        if kind and e.is_file():
            s = e.stat()
            out.append({"name": e.name, "bytes": s.st_size, "t": s.st_mtime, "format": kind})
    return sorted(out, key=lambda a: -a["t"])


def find_other(folder: str, name: Any) -> tuple[str, str]:
    """The path and the format of one of candidates(). Never any other file."""
    for c in candidates(folder):
        if c["name"] == name:
            return os.path.join(folder, c["name"]), c["format"]
    raise BridgeError("bad_request", f"there is no file called {name} to use")


def _wav(path: str) -> tuple[str, int, int, float]:
    """Where the samples begin and how many bytes there are; `wave` can't read floats."""
    with open(path, "rb") as f:
        head = f.read(12)
        if head[:4] not in (b"RIFF", b"RF64") or head[8:] != b"WAVE":
            raise BridgeError("bad_request", "that is not a WAV file")
        kind, rate = "", 0.0
        while len(h := f.read(8)) == 8:
            size = int.from_bytes(h[4:], "little")
            if h[:4] == b"data":
                left = os.path.getsize(path) - f.tell()
                if not kind:
                    break
                return kind, f.tell(), min(size, left) if head[:4] == b"RIFF" else left, rate
            body = f.read(min(size + size % 2, 4096))
            f.seek(size + size % 2 - len(body), 1)
            if h[:4] == b"fmt ":
                tag, channels, rate, _, _, bits = (
                    int.from_bytes(body[a:b], "little")
                    for a, b in ((0, 2), (2, 4), (4, 8), (8, 12), (12, 14), (14, 16)))
                if tag == 0xFFFE:
                    tag = int.from_bytes(body[24:26], "little")
                kind = {(1, 8): "cu8", (1, 16): "cs16", (3, 32): "cf32"}.get((tag, bits), "")
                if channels != 2 or not kind:
                    raise BridgeError("bad_request", "a recording as WAV has two channels, I and "
                                                     "Q, of 8 or 16 bits or 32-bit float")
    raise BridgeError("bad_request", "there are no samples in that WAV file")


def bring_in(folder: str, p: dict[str, Any],
             given_up: Callable[[], bool] = lambda: False) -> str:
    """Write it again as int8 with a sidecar, at 2 MHz or more. The original stays as it is."""
    path, guess = find_other(folder, p.get("name"))
    kind, offset, size = choice(p, "format", (*FORMATS, "wav"), guess), 0, os.path.getsize(path)
    center, told = number(p, "center", 1e6, 6e9), 0.0
    if kind == "wav":
        kind, offset, size, told = _wav(path)
    rate = number({"sample_rate": told or None, **p} if p.get("sample_rate") is None else p,
                  "sample_rate", 8000, 20e6)
    dtype, zero, full = FORMATS[kind]
    each = 2 * np.dtype(dtype).itemsize
    count = size // each
    if count < rate / 10:
        raise BridgeError("bad_request", "it is shorter than a tenth of a second")
    ratio = Fraction(1)
    if rate < 2e6:                              # to the first multiple of 2 MHz or more
        ratio = Fraction(2_000_000) / Fraction(rate).limit_denominator(1)
        if ratio.numerator > 2000:
            raise BridgeError("bad_request", f"its rate of {rate:g} can't be brought to 2 MHz")
    new = float(round(rate * ratio))
    if shutil.disk_usage(folder).free < 2 * count * float(ratio) + 1e9:
        raise BridgeError("environment", "the disk is nearly full")
    data = np.memmap(path, dtype, "r", offset=offset, shape=(2 * count,))
    size = max(1024, PIECE // -(-ratio.numerator // ratio.denominator))     # as many come out
    pieces, peak = range(0, count, size), 0.0
    for i in pieces:
        if given_up():
            raise BridgeError("busy", "the bridge is ending")
        part = np.abs(data[2 * i:2 * (i + size)].astype(np.float32) - zero)
        peak = max(peak, float(np.nanmax(part)) if not np.isnan(part).all() else 0.0)
    if not np.isfinite(peak) or not peak:
        raise BridgeError("bad_request", "there is nothing in it, or it is not in that format")
    # Whole numbers keep their level. Floats have no fixed full scale: their peak goes near it
    scale = 127 / full if kind != "cf32" else 100 / peak
    up = StreamingResampler(ratio.numerator, ratio.denominator) if ratio != 1 else None
    stem = os.path.join(folder, os.path.splitext(os.path.basename(path))[0] + "-imported")
    out = create(stem, ".iq")
    try:
        with out:
            for i in pieces:
                if given_up():
                    raise BridgeError("busy", "the bridge is ending")
                v = (np.nan_to_num(data[2 * i:2 * (i + size)].astype(np.float32)) - zero) * scale
                x = v[0::2] + 1j * v[1::2]
                if up is not None:
                    x = np.asarray(up(x))
                codes = np.stack([x.real, x.imag], axis=1)
                np.clip(np.rint(codes), -127, 127).astype(np.int8).tofile(out)
        write_sigmf_meta(out.name, center, new, start_time=datetime.fromtimestamp(
            os.path.getmtime(path), timezone.utc))
    except BaseException:
        os.remove(out.name)
        raise
    finally:
        del data
    return os.path.basename(out.name)
