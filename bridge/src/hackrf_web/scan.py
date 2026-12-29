"""Scanning: which channel of the span to listen to next.

It looks at the whole span at once, so an empty channel costs no time. The
levels are sdr_dsp's psd(); this file adds up the bins of each channel.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Any

import numpy as np
from sdr_dsp.core import psd, remove_dc

NFFT = 8192
STANDS_OUT = 10.0           # dB above the noise in a channel, when no squelch is set
DROP = 3.0                  # dB a channel may fall below that before it counts as quiet
QUIET = 2.0                 # seconds of quiet before moving on
PASS = 0.5                  # seconds to spend at least on going through all channels
MAX_CHANNELS = 4000


class ChannelScan:
    def __init__(self, rate: float, center: float, plan: dict[str, Any], width: float,
                 squelch: float | None) -> None:
        self.rate, self.plan, self.squelch = rate, plan, squelch
        if plan.get("freqs"):
            self.freqs = np.array(sorted(plan["freqs"]), float)
        else:
            n = int((plan["f_max"] - plan["f_min"]) / plan["step"] + 1e-6) + 1
            self.freqs = plan["f_min"] + plan["step"] * np.arange(n)
        bin_width = rate / NFFT
        middle = NFFT // 2 + (self.freqs - center) / bin_width
        half = max(1.0, width / 2 / bin_width)
        self._lo = np.clip(np.rint(middle - half), 0, NFFT).astype(int)
        self._hi = np.clip(np.rint(middle + half) + 1, 0, NFFT).astype(int)
        # The channels that overlap each one, or are next to it in a range
        reach = max(width, plan.get("step") or 0) * (1 + 1e-6)
        self._from = np.searchsorted(self.freqs, self.freqs - reach)
        self._to = np.searchsorted(self.freqs, self.freqs + reach)
        self.at: int | None = None                  # where it has stopped, if it has
        self.passes = 0
        self._last = -1
        self._since = self._heard = 0.0
        self._began: float | None = None            # this pass

    def look(self, block: np.ndarray, now: float) -> bool:
        """One look at the span. True if `at` or `passes` has changed."""
        if self._began is None:
            self._began = now
        _, level = psd(remove_dc(block), sample_rate=self.rate, nfft=NFFT, window="hann",
                       scaling="dbfs")
        bins = 10 ** (level / 10) / 1.5             # what a Hann window adds up to too much
        total = np.concatenate([[0.0], np.cumsum(bins)])
        width = self._hi - self._lo
        power = 10 * np.log10(total[self._hi] - total[self._lo] + 1e-20)
        noise = 10 * np.log10(np.percentile(bins, 25) * width + 1e-20)
        limit = np.full(len(power), self.squelch) if self.squelch is not None else (
            noise + STANDS_OUT)

        moved = False
        if self.at is not None:
            if power[self.at] >= limit[self.at] - DROP:
                self._heard = now
            stay = self.plan["stay"]
            if now - self._heard < QUIET and not (stay and now - self._since >= stay):
                return False
            self.at, moved = None, True
        # A strong station spills into the channels beside it: only the strongest counts.
        there = np.array([i for i in np.flatnonzero(power >= limit)
                          if power[i] >= power[self._from[i]:self._to[i]].max()], int)
        later = there[there > self._last]
        if len(later):
            self.at = self._last = int(later[0])
            self._since = self._heard = now
            return True
        if now - self._began >= PASS:               # all the way through; begin again
            self._last, self._began, moved = -1, now, True
            self.passes += 1
        return moved

    def skip(self) -> None:
        """Leave the channel it has stopped on."""
        self._heard = self._since = -1e9
        self.at = None

    @property
    def freq(self) -> float | None:
        return None if self.at is None else float(self.freqs[self.at])
