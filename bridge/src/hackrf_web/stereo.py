"""FM stereo, piece by piece without seams.

A station sends left+right as mono radios hear it, left-right on a suppressed carrier at
38 kHz, and a pilot tone at half of that, 19 kHz, from which the carrier is made again.
sdr_dsp's fm_stereo_decode does this for a whole recording; the tests compare with it.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import numpy as np
from sdr_dsp.core import design_lowpass
from sdr_dsp.stream import StreamingFIR, StreamingMixer

from .channel import down

PILOT = 19_000.0
THIN = 50                       # the pilot's phase needs only every 50th sample
WEAK, GOOD = 0.95, 0.99         # how much of what is at 19 kHz is a steady tone
LEAST = 0.02                    # of the full deviation. Stations send 0.08 to 0.1


class Difference:
    """What the FM demodulator gives in; left+right and left-right out, in step."""

    def __init__(self, rate: int = 250_000) -> None:
        self._shift = StreamingMixer(rate, -PILOT)
        self._thin = down(rate, THIN, 500.0, rate / THIN - 500.0)[0]
        near = design_lowpass(rate / THIN, 150.0, num_taps=101)
        self._near = StreamingFIR(near)
        first = int(np.ceil(3.3 * rate / (rate / THIN - 1000.0))) | 1       # as down() makes it
        # both filters' delay, and one sample more: the phase is read between two of them
        self._delay = (first - 1) // 2 + THIN * (len(near) - 1) // 2 + THIN
        n = np.arange(rate // 1000)                 # 38 whole turns in a millisecond
        self._carrier = np.exp(2j * np.pi * 2 * PILOT * n / rate)
        self._held = np.zeros(self._delay)
        self._pilot = np.zeros(0, np.complex128)
        self._first = 0                             # the number of the pilot sample at [0]
        self._at = 0                                # samples so far
        self.blend = 0.0                            # 0: mono, 1: stereo

    def __call__(self, x: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        late = np.concatenate([self._held, x])
        both, self._held = late[:len(x)], late[len(x):]
        new = self._near(self._thin(self._shift(x)))
        self._pilot = np.concatenate([self._pilot, new])
        i = np.arange(self._at, self._at + len(x))
        where = np.maximum(i / THIN - 1 - self._first, 0)
        k = np.minimum(where.astype(int), max(0, len(self._pilot) - 2))
        p = self._pilot[k] + (self._pilot[k + 1] - self._pilot[k]) * (where - k)
        turn = -(p / np.maximum(np.abs(p), 1e-12)) ** 2     # sin(wt) mixed down is -j/2
        carrier = np.imag(self._carrier[(i - self._delay) % len(self._carrier)] * turn)
        was, self.blend = self.blend, _clear(new)
        self._at += len(x)
        drop = max(0, self._at // THIN - 1 - self._first)   # not needed by the next piece
        self._pilot, self._first = self._pilot[drop:], self._first + drop
        return both, 2 * both * carrier * np.linspace(was, self.blend, len(x))


def _clear(pilot: np.ndarray) -> float:
    """1 with a clean pilot, 0 without; in between, less stereo is less noise."""
    strength = float(np.mean(np.abs(pilot) ** 2)) ** 0.5
    if 2 * strength < LEAST:
        return 0.0
    # a station may be a hertz off: take out its slow turning
    turn = np.angle(np.sum(pilot[1:] * np.conj(pilot[:-1])))
    still = pilot * np.exp(-1j * turn * np.arange(len(pilot)))
    steady = float(abs(np.mean(still))) / strength
    return min(1.0, max(0.0, (steady - WEAK) / (GOOD - WEAK)))
