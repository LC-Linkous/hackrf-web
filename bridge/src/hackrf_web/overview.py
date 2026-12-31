"""A small waterfall of a whole recording, however long it is."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os

import numpy as np
from sdr_dsp.core import psd

EACH = 32                       # spectra looked at for one row, evenly spread; the highest counts


def overview(path: str, rate: float, start: float, seconds: float, rows: int, bins: int
             ) -> tuple[np.ndarray, float, bool]:
    """Rows of dBFS, how many seconds they cover, and whether every sample was looked at."""
    total = os.path.getsize(path) // 2
    begin = min(int(start * rate), max(0, total - bins))
    count = min(total - begin, int(seconds * rate))
    rows = max(1, min(rows, count // bins))
    codes = np.memmap(path, np.int8, "r", offset=2 * begin, shape=(2 * count,))
    slot = count // rows
    many = min(EACH, slot // bins)
    out = np.empty((rows, bins), np.float32)
    starts = (np.arange(many) * (slot - bins) / max(1, many - 1)).astype(np.int64)
    at = (starts[:, None] + np.arange(bins)).reshape(-1)
    pairs = codes.reshape(-1, 2)
    for i in range(rows):
        part = pairs[i * slot + at].astype(np.float32)
        x = (part[:, 0] + 1j * part[:, 1]) / 128
        _, out[i] = psd(x, rate, nfft=bins, scaling="dbfs", average="max")
    return out, count / rate, slot // bins <= EACH


def packed(level: np.ndarray) -> bytes:
    """One byte for each: 0 is -127.5 dBFS, 255 is 0 dBFS."""
    return np.clip(np.rint((level + 127.5) * 2), 0, 255).astype(np.uint8).tobytes()
