"""Stub hackrf_sweep: CSV rows with the real tool's awkward parts kept.

Those are: the span is rounded up to whole 20 MHz steps, the 5 MHz segments
of a step come out of order, the bin width is adjusted to what the FFT allows,
and every row has its own timestamp.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import math
import sys
import time
from datetime import datetime, timedelta

import numpy as np

from .common import SIGNALS, Unplug, keyed_on, on_interrupt, open_board, parser, write_all

STEP = 20_000_000
SEGMENTS = (0, 10_000_000, 5_000_000, 15_000_000)
FLOOR_DB = -82.0


def fft_size(bin_width: float) -> int:
    n = math.ceil(STEP / bin_width)
    while (n + 4) % 8:
        n += 1
    return n


def levels(low: float, width: float, bins: int, rng: np.random.Generator) -> np.ndarray:
    f = low + width * (np.arange(bins) + 0.5)
    db = FLOOR_DB + f / 3e9 + rng.normal(0, 1.2, bins)
    for fc, level, kind, bw in SIGNALS:
        if kind == "ook" and not keyed_on():
            continue
        d = (f - fc) / max(bw / 2, width)
        db = np.maximum(db, level - 10 * np.log10(1 + 3 * d ** 4))
    return db


def main() -> None:
    ap = parser("hackrf_sweep")
    ap.add_argument("-f", dest="span", default="0:6000")
    ap.add_argument("-w", dest="width", type=int, default=1_000_000)
    ap.add_argument("-1", dest="once", action="store_true")
    ap.add_argument("-N", dest="passes", type=int)
    for name in ("-l", "-g", "-a", "-p"):
        ap.add_argument(name, type=int)
    args = ap.parse_args()
    if not 2445 <= args.width <= 5_000_000:
        ap.error("bin width must be between 2445 and 5000000")
    lo, hi = (int(x) * 1_000_000 for x in args.span.split(":"))
    open_board(args)
    on_interrupt(lambda: None)
    unplug, rng = Unplug("hackrf_sweep"), np.random.default_rng()
    n = fft_size(args.width)
    width, bins, steps = STEP / n, n // 4, math.ceil((hi - lo) / STEP)
    left = 1 if args.once else args.passes
    clock = datetime.now()
    while left is None or left > 0:
        started = time.monotonic()
        for i in range(steps):
            unplug.check()
            rows = []
            for seg in SEGMENTS:
                low = lo + i * STEP + seg
                # Counted, not read: the Windows clock can stand still for 15 ms.
                clock = max(clock + timedelta(microseconds=100), datetime.now())
                stamp = clock.strftime("%Y-%m-%d, %H:%M:%S.%f")
                db = ", ".join(f"{v:.2f}" for v in levels(low, width, bins, rng))
                rows.append(f"{stamp}, {low}, {low + STEP // 4}, {width:.2f}, {n}, {db}\n")
            write_all(sys.stdout.fileno(), "".join(rows).encode())
        # about 8 GHz a second, and no faster than 50 passes
        time.sleep(max(0.0, started + max(0.02, steps * 0.0025) - time.monotonic()))
        if left is not None:
            left -= 1


if __name__ == "__main__":
    main()
