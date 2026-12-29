"""The IQ pipeline: hackrfpy blocks in, sdr_dsp stages and taps along the way.

    source -> [record] -> [latest] -> [listen] -> [health] -> dc removal -> [spectrum]

The recorder comes first so that a recording is always the raw stream. No math
happens in this file: it decides when sdr_dsp runs, and on which samples.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import time
from typing import Any, Callable, Iterator

import numpy as np
from sdr_dsp.core import capture_health, get_window, psd, remove_dc
from sdr_dsp.stream import Pipeline

BLOCK = 65536                   # samples per read
HEALTH_SAMPLES = 262144         # contiguous samples per health check
HEALTH_EVERY = 2.0              # seconds
WINDOWS = ("hann", "hamming", "blackman", "rect")
OVERLAPS = {0: 1, 50: 2, 75: 4}  # percent: how many times over the samples are used


def noise_width(window: str) -> float:
    """How many bins wide the noise in one bin is."""
    w = get_window(window, 2048)
    return round(len(w) * float(np.sum(w ** 2)) / float(np.sum(w)) ** 2, 2)


class HackRFSource:
    """An sdr_dsp IQSource over hackrfpy's PersistentReceiver."""

    def __init__(self, rx: Any, sample_rate: float, center_freq: float,
                 block_size: int = BLOCK) -> None:
        self.rx = rx
        self.sample_rate = float(sample_rate)
        self.center_freq = float(center_freq)
        self.block_size = int(block_size)

    def blocks(self) -> Iterator[np.ndarray]:
        while True:
            block = self.rx.read(self.block_size)
            if len(block):
                yield block
            if len(block) < self.block_size:
                return                              # the stream ended

    def __repr__(self) -> str:
        return (f"HackRFSource({self.center_freq / 1e6:g} MHz, "
                f"{self.sample_rate / 1e6:g} Msps, blocks of {self.block_size})")


class DcRemoval:
    """remove_dc, with a switch that can be flipped while running."""

    def __init__(self, on: bool = False) -> None:
        self.on = on

    def __call__(self, block: np.ndarray) -> np.ndarray:
        return remove_dc(block) if self.on else block


def spectrum(iq: np.ndarray, rate: float, nfft: int, window: str, overlap: int = 0,
             highest: bool = False) -> np.ndarray:
    """dBFS per bin: the average of all FFTs that fit into iq, or the highest of them.

    psd() puts its FFTs side by side. Overlap is the same again on a later start, so
    that what falls between two windows is in the middle of another.
    """
    times = OVERLAPS[overlap]
    starts = [k * nfft // times for k in range(times)]
    many = [psd(iq[a:], rate, nfft=nfft, window=window, scaling="dbfs",
                average="max" if highest else "mean")[1] for a in starts if len(iq) - a >= nfft]
    if len(many) == 1:
        return many[0]
    if highest:
        out: np.ndarray = np.max(many, axis=0)
        return out
    level: np.ndarray = 10 * np.log10(np.mean([10 ** (m / 10) for m in many], axis=0))
    return level


class SpectrumTap:
    """Hands on_spectrum a dBFS spectrum at most `fps` times a second.

    Each one is spectrum() over about avg * nfft contiguous samples. Only those samples
    are transformed: doing every sample of a 20 Msps stream would take most of
    a core to make spectra nobody sees.
    """

    def __init__(self, nfft: int, avg: int, fps: float, sample_rate: float,
                 on_spectrum: Callable[[np.ndarray], None], window: str = "hann",
                 overlap: int = 0) -> None:
        self.rate, self.nfft, self.window, self.overlap = sample_rate, nfft, window, overlap
        self.need = nfft * avg + nfft - nfft // OVERLAPS[overlap]
        self._parts: list[np.ndarray] = []
        self.period = 1.0 / fps
        self.on_spectrum = on_spectrum
        self.skipped = 0                # blocks that no spectrum used
        self._have = 0
        self._due = 0.0

    def __call__(self, block: np.ndarray) -> None:
        now = time.monotonic()
        if not self._have and now < self._due:
            self.skipped += 1
            return
        part = block[:self.need - self._have]
        self._parts.append(part)
        self._have += len(part)
        if self._have < self.need:
            return
        out = spectrum(np.concatenate(self._parts), self.rate, self.nfft, self.window,
                       self.overlap)
        self._parts, self._have = [], 0
        # keep to the beat, unless we have fallen a whole frame behind
        self._due = max(self._due + self.period, now)
        self.on_spectrum(out)


class Arrivals:
    """How much of the board's samples reach us: 1.0 if they come as fast as they are made.

    What the board drops because the computer reads too slowly is never seen here, only
    that less comes than should. Pauses even out over the seconds between two looks.
    """

    def __init__(self, sample_rate: float) -> None:
        self.sample_rate = sample_rate
        self._since: float | None = None
        self._samples = 0

    def __call__(self, block: np.ndarray) -> None:
        if self._since is None:                     # the first ones waited in the pipe
            self._since = time.monotonic()
        else:
            self._samples += len(block)

    def share(self) -> float | None:
        """Since the last time this was asked. None if that is too short to tell."""
        now = time.monotonic()
        if self._since is None or now - self._since < 1.0:
            return None
        share = self._samples / self.sample_rate / (now - self._since)
        self._since, self._samples = now, 0
        return min(1.0, share)


class HealthTap:
    """Runs capture_health on a fresh stretch of the raw stream every 2 s.

    No channel width is passed. The bridge can't know which part of the span
    matters, and a check around the centre would measure the DC spike. So
    channel_excess_db stays None and "no_carrier" is never returned.
    """

    def __init__(self, sample_rate: float,
                 on_result: Callable[[dict[str, Any]], None] | None = None) -> None:
        self.sample_rate, self.on_result = sample_rate, on_result
        self.arrivals = Arrivals(sample_rate)
        self.last: dict[str, Any] | None = None
        self._parts: list[np.ndarray] = []
        self._have = 0
        self._due = 0.0

    def __call__(self, block: np.ndarray) -> None:
        self.arrivals(block)
        now = time.monotonic()
        if not self._have and now < self._due:
            return
        self._parts.append(block)
        self._have += len(block)
        if self._have < HEALTH_SAMPLES:
            return
        self.last = {**capture_health(np.concatenate(self._parts), sample_rate=self.sample_rate),
                     "arriving": self.arrivals.share()}
        self._parts, self._have = [], 0
        self._due = now + HEALTH_EVERY
        if self.on_result is not None:
            self.on_result(self.last)


def build(source: HackRFSource, *, record: Callable[[np.ndarray], None],
          latest: Callable[[np.ndarray], None], listen: Callable[[np.ndarray], None],
          health: HealthTap, dc: DcRemoval,
          spectrum: Callable[[np.ndarray], None]) -> Pipeline:
    return (Pipeline(source)
            .tap(record, "record")
            .tap(latest, "latest block (snapshots)")
            .tap(listen, "listen, monitor")
            .tap(health, "health")
            .add(dc, "dc removal")
            .tap(spectrum, "spectrum"))
