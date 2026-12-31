"""One channel seen from close by: its own fine spectrum, an eye diagram of its bits, its
constellation, and what is in the channels beside it.

For each page that looks at one. Like listening it works on a thread of its own, on
samples of the channel only.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import threading
import time
from typing import Any, Callable

import numpy as np
from sdr_dsp.core import design_lowpass, psd, resample_poly
from sdr_dsp.stream import StreamingFMDemod

from .channel import Channel, oscillator
from .frames import clean, pack_frame
from .params import BridgeError, choice, number
from .pipeline import BLOCK, spectrum
from .quality import MODULATIONS, adjacent, constellation, within
from .worker import BlockWorker

KINDS = ("fm", "am", "iq")      # what carries the bits: the frequency, the strength, or both
SLOWER = 0.6                    # seconds between two constellations: they take a while
SIDES = 2                       # channels to each side, as far as they are received
EVERY, LOOK = 0.15, 0.3         # seconds: between two frames, and looked at for each
BINS = 1024
SYMBOLS = 200                   # drawn over each other
FINE = 16                       # samples in a symbol, at least
CLEAR = 10.0                    # dB: a clock less clear than this is chance
CUTS = (0.5, 0.125, 0.06, 0.03)     # of the sample rate: filters tried to find a clock in noise
SOFT = 0.8                      # of the symbol rate: the filter for what is drawn


def wanted(p: dict[str, Any], rate: float, center: float) -> dict[str, Any]:
    freq, width = number(p, "freq", 1e6, 6e9), number(p, "width", 1e3, 1e7, 200e3)
    if width > rate / 2 or abs(freq - center) + width / 2 > rate / 2:
        raise BridgeError("bad_request", f"{width / 1e3:g} kHz at {freq / 1e6:g} MHz is not "
                                         "inside what is being received, or wider than half of it")
    symbols = None if p.get("symbol_rate") is None else number(p, "symbol_rate", 50, 1e7)
    if symbols is not None and symbols > width:
        raise BridgeError("bad_request", "symbol_rate must not be above the width")
    spacing = None if p.get("spacing") is None else number(p, "spacing", width, 2e7)
    if spacing is not None and abs(freq - center) + spacing + width / 2 > rate / 2:
        raise BridgeError("bad_request", "the channels beside it are not inside what is being "
                                         "received: tune closer to it, or raise the sample rate")
    return {"freq": freq, "width": width, "kind": choice(p, "kind", KINDS, "fm"),
            "symbol_rate": symbols, "spacing": spacing,
            "modulation": choice(p, "modulation", tuple(MODULATIONS), "qpsk"),
            "rolloff": number(p, "rolloff", 0.05, 1, 0.35)}


class Zoom:
    def __init__(self, rate: float, center: float, want: dict[str, Any], *,
                 send: Callable[[bytes], None], fail: Callable[[Exception], None]) -> None:
        self.want, self.send = want, send
        width, self._around = want["width"], 0
        if want["spacing"]:                         # as many neighbours as there are on both sides
            room = rate / 2 - abs(want["freq"] - center)
            self._around = 2 if 2 * want["spacing"] + width / 2 <= room else 1
            width = 2 * self._around * want["spacing"] + width
        self._shown = width
        factor = max((k for k in range(1, int(rate / (2 * width)) + 1) if rate % k == 0),
                     default=1)
        self.rate = rate / factor
        if width > rate / 2:                        # wide neighbours: only moved, no filter
            turn = oscillator(rate, want["freq"] - center)
            self._channel: Callable[[np.ndarray], np.ndarray] = lambda b: b * turn[:len(b)]
        else:
            self._channel = Channel(rate, want["freq"] - center, factor, width / 2, 0.75 * width)
        step = rate / BLOCK                         # where the oscillator really is
        self.freq = center + round((want["freq"] - center) / step) * step
        self._bins = BINS                           # the narrow channel has to have some, too
        while want["spacing"] and self._bins < 16384 and (
                self._bins * want["width"] < 10 * self.rate):
            self._bins *= 2
        self._keep = max(self._bins, round(LOOK * self.rate))
        self._have = np.empty(0, np.complex64)
        self._new, self._next, self._seq = 0, 0, 0
        self._demod = StreamingFMDemod(self.rate, 1.0)      # in Hz
        self.worker = BlockWorker("zoom", rate, self._block, fail)
        self.worker.start()

    def stop(self) -> None:
        self.worker.stop()

    def _block(self, number: int, block: np.ndarray) -> None:
        if number != self._next:                    # some were lost: don't join across it
            self._have = self._have[:0]
        self._next = number + 1
        x = self._channel(block)
        self._have = np.concatenate([self._have, x])[-self._keep:]
        self._new += len(x)
        every = SLOWER if self.want["kind"] == "iq" else EVERY
        if self.worker.ended.is_set() or (
                self._new < every * self.rate or len(self._have) < self._bins):
            return
        self._new, self._seq = 0, self._seq + 1
        self.send(self._frame(self._have))

    def _frame(self, x: np.ndarray) -> bytes:
        level = spectrum(x, self.rate, self._bins, "hann", 50)
        bw, half = self.rate / self._bins, self._shown / 2
        at = (np.arange(self._bins) - self._bins // 2) * bw
        power = within(level, at, self.want["width"])
        inside = np.flatnonzero(np.abs(at) <= half)
        level, at = level[inside].astype("<f4"), at[inside]
        eye = points = beside = None
        wave = np.empty(0, "<f4")
        if self.want["spacing"]:
            beside = clean(adjacent(level, at, self.want["width"], self.want["spacing"]))
        elif self.want["kind"] == "iq":
            # QAM goes up and down by itself: look at the strength of about ten symbols at a time
            part = _strongest(x, self.rate, 0.25, 14 / self.want["width"])
            points = constellation(part, self.rate, self.want["modulation"],
                                   self.want["symbol_rate"], self.want["rolloff"])
            if points is not None:
                points["offset"] += self.freq - self.want["freq"]
                wave = points.pop("symbols").astype("<c8").view("<f4")
        else:
            eye = eye_of(x, self.rate, self.want["kind"], self.want["symbol_rate"])
            wave = wave if eye is None else eye.pop("wave").astype("<f4")
        return pack_frame({
            "kind": "zoom", "seq": self._seq, "t": time.time(), "freq": self.want["freq"],
            "width": self.want["width"], "wave": self.want["kind"], "sample_rate": self.rate,
            "start": self.freq + at[0] - bw / 2, "stop": self.freq + at[-1] + bw / 2,
            "points": len(level), "rbw": 1.5 * bw, "power": clean(power),
            "lost": self.worker.lost, "eye": eye, "points_iq": clean(points),
            "beside": beside}, level.tobytes() + wave.tobytes())


def _strongest(x: np.ndarray, rate: float, share: float = 0.5, over: float = 2e-4
               ) -> np.ndarray:
    """The longest stretch in which something is sent."""
    size = np.abs(x)
    n = max(3, int(rate * over)) | 1
    if len(size) > 4 * n:
        size = np.convolve(size, np.ones(n) / n, "same")
    on = np.flatnonzero(np.diff(np.concatenate(
        [[0], (size > share * np.percentile(size, 98)).astype(np.int8), [0]])))
    if not len(on):
        return x
    starts, ends = on[0::2], on[1::2]
    k = int(np.argmax(ends - starts))
    part: np.ndarray = x[starts[k] + n // 2:ends[k] - n // 2]   # without its soft edges
    return part


def eye_of(x: np.ndarray, rate: float, kind: str,
           symbol_rate: float | None) -> dict[str, Any] | None:
    """A piece of the wave with fine steps, and where its symbols begin. None without a clock."""
    if kind == "fm":
        x = _strongest(x, rate)
        if len(x) < 64:
            return None
        wave = StreamingFMDemod(rate, 1.0)(x)
    else:
        wave = np.abs(x).astype(np.float64)
    if symbol_rate is None:                         # with as much noise taken out as helps
        clear, f = max(_line(_steps(_smooth(wave, cut)), rate, None) for cut in CUTS)
        if clear < CLEAR:
            return None
    else:
        clear, f = _line(_steps(_smooth(wave, SOFT * symbol_rate / rate)), rate, symbol_rate)
    wave = _smooth(wave, SOFT * f / rate)
    steps = _steps(wave)
    if len(steps) < 16 or not np.any(steps):
        return None
    n = np.arange(len(steps)) + 0.5

    def turn(at: float, count: int = len(steps)) -> complex:
        return complex(np.sum(steps[:count] * np.exp(-2j * np.pi * at / rate * n[:count])))
    if symbol_rate is None:                         # between the bins
        by = rate / len(steps)
        for _ in range(3):
            tries = f + by * np.linspace(-1, 1, 11)
            f = float(tries[np.argmax([abs(turn(a)) for a in tries])])
            by /= 5
    count = min(len(wave), int(SYMBOLS * rate / f) + 1)
    phase = float(np.angle(turn(f, count - 1))) / (2 * np.pi)
    up = min(32, max(1, int(np.ceil(FINE * f / rate))))
    part = wave[:count]
    middle = float(part.mean())
    fine = part if up == 1 else resample_poly(part - middle, up, 1) + middle
    return {"wave": np.asarray(fine)[:count * up], "count": min(len(fine), count * up),
            "symbol_rate": round(f, 2), "per_symbol": rate * up / f, "first": phase % 1,
            "symbols": int(count * f / rate), "clear": round(clear, 1),
            "found": symbol_rate is None}


def _smooth(wave: np.ndarray, cut: float) -> np.ndarray:
    """Lowpass at `cut` times the sample rate, without a delay."""
    if cut >= 0.45:
        return wave
    taps = design_lowpass(1.0, cut, num_taps=int(2.2 / cut) | 1)
    if len(wave) < 2 * len(taps):
        return wave
    out: np.ndarray = np.convolve(wave, taps, "valid")
    return out


def _steps(wave: np.ndarray) -> np.ndarray:
    """A step from one level to another happens at the edge of a symbol. So the size of the
    steps has a line at the symbol rate, whatever the bits are."""
    steps = np.diff(wave) ** 2
    steps = np.minimum(steps, 6 * np.mean(steps))   # clicks are not steps
    out: np.ndarray = steps - steps.mean()
    return out


def _line(steps: np.ndarray, rate: float, symbol_rate: float | None) -> tuple[float, float]:
    """How far the line of the symbol clock stands out, in dB, and where it is."""
    size = 1 << int(np.log2(len(steps)))
    freqs, level = psd(steps.astype(np.complex64), rate, nfft=size)
    if symbol_rate is not None:
        near = np.abs(freqs - symbol_rate) < 2 * rate / size
        return float(level[near].max() - np.median(level)) if near.any() else 0.0, symbol_rate
    can = (freqs > 12 * rate / size) & (freqs < 0.45 * rate)
    freqs, level = freqs[can], level[can]
    if not len(freqs):
        return 0.0, 1.0
    # how far each stands above its surroundings: a slope from low to high is no line
    n = max(5, len(level) // 24) | 1
    around = np.array([np.median(level[max(0, i - n):i + n + 1]) for i in
                       range(0, len(level), max(1, n // 4))])
    over = level - np.interp(np.arange(len(level)), np.arange(len(around)) * max(1, n // 4), around)
    k = int(np.argmax(over))
    for part in (4, 3, 2):                          # the line of a multiple can be stronger
        lower = np.flatnonzero(np.abs(freqs - freqs[k] / part) < 1.5 * rate / size)
        if len(lower) and over[lower].max() > max(CLEAR, over[k] - 10):
            k = int(lower[np.argmax(over[lower])])
            break
    # noise alone reaches about 10 log10(ln(bins)) + 1.6 dB above its median
    chance = 10 * np.log10(np.log(max(3, len(level)))) + 1.6
    return float(over[k] - chance), float(freqs[k])


class Zooms:
    """One for each page that asked, up to a few."""

    MOST = 4

    def __init__(self) -> None:
        self._all: dict[object, Zoom] = {}
        self._lock = threading.Lock()

    def put(self, owner: object, zoom: Zoom) -> None:
        with self._lock:
            if owner not in self._all and len(self._all) >= self.MOST:
                zoom.stop()
                raise BridgeError("busy", f"{self.MOST} pages look at a channel already")
            old, self._all[owner] = self._all.get(owner), zoom
        if old is not None:
            old.stop()

    def drop(self, owner: object) -> None:
        with self._lock:
            old = self._all.pop(owner, None)
        if old is not None:
            old.stop()

    def clear(self) -> None:
        with self._lock:
            all_, self._all = list(self._all.values()), {}
        for z in all_:
            z.stop()

    def push(self, block: np.ndarray) -> None:
        for z in list(self._all.values()):
            z.worker.push(block)
