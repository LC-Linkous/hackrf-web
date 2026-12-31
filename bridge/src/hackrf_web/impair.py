"""Bad conditions, added on purpose: noise, a wrong frequency, fading, somebody else's carrier.

For trying out receivers. Everything goes round with the loop it is added to, so that nothing
jumps where it starts again.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Any

import numpy as np

from .params import BridgeError, number
from .signals import _band_of_noise, _cycles

NOISE = 2_000_000                # samples, over and over
PATHS = 8                       # waves that arrive together, which is what fading is


class Impairments:
    """Made for a loop of n samples whose signal is from lo to hi Hz; then called with its pieces.

    power: the signal's mean power while it is on, which the ratios are measured against.
    """

    def __init__(self, p: dict[str, Any], rate: float, n: int, lo: float, hi: float,
                 power: float) -> None:
        self.rate, self.n = rate, n
        self.made: dict[str, Any] = {}
        t = 2 * np.pi / rate
        self._turn = self._other = 0.0              # radians a sample
        self._waves: list[tuple[float, float]] = []
        self._noise = np.empty(0, np.complex64)
        if p.get("cfo") is not None:
            f = _cycles(number(p, "cfo", -200e3, 200e3), rate, n)
            self._turn, self.made["cfo"] = t * f, f
        if p.get("fading") is not None:             # Hz: how fast it comes and goes
            speed = number(p, "fading", 0.1, 500)
            if speed * n / rate < 1:
                raise BridgeError("bad_request", "that fading is too slow for so short a signal")
            rng = np.random.default_rng(4)
            angles = np.pi * (np.arange(PATHS) + 0.5) / PATHS       # from all around (Clarke 1968)
            self._waves = [(t * _cycles(speed * float(np.cos(a)), rate, n), float(phase))
                           for a, phase in zip(angles, rng.uniform(0, 2 * np.pi, PATHS),
                                               strict=True)]
            # In a short loop several of them get the same frequency, and don't average out
            sums: dict[float, complex] = {}
            for w, phase in self._waves:
                sums[w] = sums.get(w, 0j) + complex(np.exp(1j * phase))
            self._even = sum(abs(v) ** 2 for v in sums.values()) ** -0.5
            self.made["fading"] = speed
        if p.get("interferer") is not None:         # dB against the signal
            level = number(p, "interferer", -60, 20)
            f = _cycles(number(p, "interferer_offset", -0.4 * rate, 0.4 * rate, (lo + hi) / 2),
                        rate, n)
            self._other, self._loud = t * f, (power * 10 ** (level / 10)) ** 0.5
            self.made.update(interferer=level, interferer_offset=f)
        if p.get("snr") is not None:                # dB, in the band the signal is in
            snr = number(p, "snr", -30, 60)
            width = min(max(1.2 * (hi - lo), rate / 1000), 0.8 * rate)
            x, width = _band_of_noise(width, rate, min(n, NOISE), 5)
            middle = _cycles((lo + hi) / 2, rate, len(x))
            x = x * np.exp(1j * t * middle * np.arange(len(x)))
            level = (power * 10 ** (-snr / 10) / float(np.mean(np.abs(x) ** 2))) ** 0.5
            self._noise = (x * level).astype(np.complex64)
            self.made.update(snr=snr, noise_width=width)

    def __call__(self, x: np.ndarray, at: int) -> np.ndarray:
        """x: the samples of the loop from number `at` on."""
        k = np.arange(at, at + len(x), dtype=np.float64)
        if self._turn:
            x = x * np.exp(1j * self._turn * k)
        if self._waves:
            x = x * (sum(np.exp(1j * (w * k + phase)) for w, phase in self._waves) * self._even)
        if "interferer" in self.made:
            x = x + self._loud * np.exp(1j * self._other * k)
        if len(self._noise):
            x = x + self._noise.take(np.arange(at, at + len(x)), mode="wrap")
        return np.asarray(x, np.complex64)
