"""The monitor: every burst in the span, with its time, frequency, width, length and level.

That says that something was sent, not what; for some protocols decode/ says that
too. The spectrogram is sdr_dsp's; this file finds the cells that stand out and
joins neighbours into bursts.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import logging
import struct
import time
from typing import Any, Callable

import numpy as np
from sdr_dsp.core import remove_dc, spectrogram

from .decode import DECODERS, Decoder
from .packetlog import PacketLog, Seen
from .pipeline import BLOCK
from .worker import BlockWorker

log = logging.getLogger("hackrf_web")
NFFT = 1024
ROWS = 2                    # spectra averaged into one: far fewer false alarms from noise
JOIN_HZ = 40e3              # nearer than this at the same moment: one signal
SKIRT = 100.0               # its edges are where it is 20 dB below its strongest bin
STEADY = 1.0                # seconds. Longer is not a burst; it is told once, as steady
TELL_EVERY = 0.25           # seconds between events
MOST = 200                  # bursts or packets in one event; the rest are only counted


class Burst:
    __slots__ = ("lo", "hi", "spectrum", "start", "end", "peak", "told")

    def __init__(self, lo: int, hi: int, at: float) -> None:
        self.lo, self.hi, self.start, self.end = lo, hi, at, at
        self.peak = 0.0
        self.spectrum = np.zeros(NFFT)              # all of it, added up
        self.told = False


class BurstFinder:
    """Blocks in, finished bursts out. Times are seconds since the first block."""

    knows_gaps = True                               # its times go by the number of the block

    def __init__(self, rate: float, center: float, above: float, gap: float,
                 f_min: float | None = None, f_max: float | None = None) -> None:
        self.rate, self.center, self.above, self.gap = rate, center, above, gap
        self.bin_width = rate / NFFT
        self.cell = ROWS * NFFT / rate              # seconds
        self._join = max(3, round(JOIN_HZ / self.bin_width))
        freqs = center + (np.arange(NFFT) - NFFT // 2) * self.bin_width
        self._outside = ((freqs < (f_min or 0)) | (freqs > (f_max or 1e12)))
        self._floor: float | None = None
        self._open: list[Burst] = []
        self.bad = 0

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        _, _, db = spectrogram(remove_dc(iq), sample_rate=self.rate, nfft=NFFT, overlap=0.0,
                               window="hann")
        power = 10 ** (db / 10) * self.bin_width    # a density before: now power per bin
        power = power[:len(power) // ROWS * ROWS].reshape(-1, ROWS, NFFT).mean(axis=1)
        floor = float(np.median(power)) + 1e-20
        self._floor = floor if self._floor is None else min(floor, 0.9 * self._floor + 0.1 * floor)
        hit = power > self._floor * 10 ** (self.above / 10)
        hit[:, self._outside] = False
        hit[:, NFFT // 2 - 2:NFFT // 2 + 3] = False         # what is left of the DC spike
        t0 = number * BLOCK / self.rate
        self._steady(hit, power, t0)
        for row in np.flatnonzero(hit.any(axis=1)):
            at = t0 + row * self.cell
            found = np.flatnonzero(hit[row])
            for part in np.split(found, np.flatnonzero(np.diff(found) > self._join) + 1):
                self._add(int(part[0]), int(part[-1]), at, power[row])
        now = t0 + len(power) * self.cell
        out = []
        for b in self._open:
            if not b.told and (now - b.end > self.gap or b.end - b.start > STEADY):
                b.told = True
                out.append(self._describe(b))
        self._open = [b for b in self._open if now - b.end <= self.gap]
        return out

    def _steady(self, hit: np.ndarray, power: np.ndarray, t0: float) -> None:
        """What is on all through the block, in one go. Takes it out of `hit`.

        A band full of radio stations would otherwise be thousands of pieces a second.
        """
        rows = len(hit)
        busy = np.flatnonzero(hit.mean(axis=0) > 0.25)
        if not len(busy) or rows * self.cell <= self.gap:
            return
        for part in np.split(busy, np.flatnonzero(np.diff(busy) > self._join) + 1):
            lo, hi = max(0, int(part[0]) - self._join), min(NFFT - 1, int(part[-1]) + self._join)
            region = hit[:, lo:hi + 1]
            on = np.flatnonzero(region.any(axis=1))
            pauses = np.diff(np.concatenate([[-1], on, [rows]]))
            if (pauses.max() - 1) * self.cell > self.gap:
                continue
            cells = np.where(region, power[:, lo:hi + 1], 0.0)
            used = np.flatnonzero(region.any(axis=0)) + lo
            b = self._joined(int(used[0]), int(used[-1]), t0 + int(on[0]) * self.cell)
            b.end = max(b.end, t0 + (int(on[-1]) + 1) * self.cell)
            b.peak = max(b.peak, float(cells.sum(axis=1).max()))
            b.spectrum[lo:hi + 1] += cells.sum(axis=0)
            region[:] = False

    def _add(self, lo: int, hi: int, at: float, power: np.ndarray) -> None:
        b = self._joined(lo, hi, at)
        cells = power[lo:hi + 1]
        b.end = max(b.end, at + self.cell)
        b.peak = max(b.peak, float(cells.sum()))
        b.spectrum[lo:hi + 1] += cells

    def _joined(self, lo: int, hi: int, at: float) -> Burst:
        """The burst that lo to hi belongs to at this time: an open one, or a new one."""
        same = [b for b in self._open
                if b.lo - self._join <= hi and lo <= b.hi + self._join and at - b.end <= self.gap]
        b = same[0] if same else Burst(lo, hi, at)
        if not same:
            self._open.append(b)
        for other in same[1:]:                      # this joins what looked like two
            b.lo, b.hi = min(b.lo, other.lo), max(b.hi, other.hi)
            b.start, b.peak = min(b.start, other.start), max(b.peak, other.peak)
            b.spectrum += other.spectrum
            b.told = b.told or other.told
            self._open.remove(other)
        b.lo, b.hi = min(b.lo, lo), max(b.hi, hi)
        return b

    def _describe(self, b: Burst) -> dict[str, Any]:
        assert self._floor is not None
        inside = np.flatnonzero(b.spectrum > float(np.max(b.spectrum)) / SKIRT)
        width = int(inside[-1] - inside[0]) + 1
        middle = float(b.spectrum[inside] @ inside) / float(b.spectrum[inside].sum())
        noise = self._floor * width
        return {"at": float(b.start), "seconds": float(b.end - b.start),
                "freq": self.center + (middle - NFFT // 2) * self.bin_width,
                "width": width * self.bin_width,
                "level": 10 * float(np.log10(b.peak)),
                "above": 10 * float(np.log10(b.peak / noise)),
                "steady": bool(b.end - b.start > STEADY)}


class Monitor:
    """Either lists bursts, or decodes one protocol. Tells what it finds in bundles."""

    def __init__(self, rate: float, center: float, want: dict[str, Any], *,
                 folder: str, tell: Callable[[str, dict[str, Any]], None],
                 fail: Callable[[Exception], None],
                 before: tuple[Seen, PacketLog | None] | None = None,
                 details: dict[str, Any] | None = None,
                 clock: Callable[[], float] = time.time) -> None:
        self.want, self.total, self._rate = want, 0, rate
        self._tell, self._t0 = tell, clock()
        self._new: Callable[[], Decoder] = lambda: (
            BurstFinder(rate, center, want["above"], want["gap_ms"] / 1000,
                        want["f_min"], want["f_max"])
            if want["decode"] == "bursts" else DECODERS[want["decode"]](rate, center, want))
        self._finder = self._new()
        self._bad = self._trips = 0
        self._handled = 0                           # blocks it was given
        self._waiting: list[dict[str, Any]] = []
        self._seen, old = before or (Seen(want["decode"]), None)
        self.log = PacketLog(folder, want["decode"], old, details,
                             want.get("spreadsheet_safe", True)) if want["log"] else None
        self._to_log: list[dict[str, Any]] = []
        self._told = time.monotonic()
        self.worker = BlockWorker("monitor", rate, self._block, fail)
        self.worker.start()

    def _block(self, number: int, iq: np.ndarray) -> None:
        # Most decoders count the samples they got. Those that were lost took time, too.
        late = 0.0 if getattr(self._finder, "knows_gaps", False) else (
            (number - self._handled) * BLOCK / self._rate)
        self._handled += 1
        try:
            found = self._finder.block(number, iq)
            self._trips = 0
        except (ArithmeticError, LookupError, ValueError, struct.error):
            # What is on the air can be malformed in ways nobody thought of. That costs this
            # packet, not the whole run. A new one starts, as the old one may be stuck on it
            self._trips += 1
            if self._trips > 5:
                raise
            log.warning("%s: a packet could not be read", self.want["decode"], exc_info=True)
            self._bad += 1 + getattr(self._finder, "bad", 0)
            self._finder, self._handled, found = self._new(), 0, []
        for b in found:
            self.total += 1
            b["t"] = self._t0 + b.pop("at") + late
            if self.want["decode"] != "bursts":
                b["seen"] = self._seen(b)
            if self.log is not None:
                self._to_log.append(b)
            if len(self._waiting) < MOST:
                self._waiting.append(b)
        now = time.monotonic()
        if self._waiting and now - self._told >= TELL_EVERY:
            self._told = now
            self._write()
            kind = "bursts" if self.want["decode"] == "bursts" else "packets"
            d = {kind: self._waiting, "total": self.total, "lost": self.worker.lost}
            if self.log is not None:
                d["log"] = self.log.status()
            if kind == "packets":
                d |= {"decode": self.want["decode"], "bad": self._bad + self._finder.bad}
            self._tell(kind, d)
            self._waiting = []

    @property
    def kept(self) -> tuple[Seen, PacketLog | None]:
        """What a later one with the same decode needs to go on from here."""
        return self._seen, self.log

    def _write(self) -> None:
        if self.log is not None:
            waiting, self._to_log = self._to_log, []
            self.log.write(waiting)

    def stop(self) -> None:
        """No more blocks; what was found is in the file before this returns."""
        self.worker.stop()
        self.worker.join(2.0)
        self._write()
        if self.log is not None:
            self.log.close()
