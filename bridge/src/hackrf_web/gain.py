"""Auto gain: sdr_dsp decides where to look, this opens the board for each look.

The RF amplifier is never switched on or off here. It can be damaged by a strong
signal, so that stays a person's decision.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Any, Callable

import numpy as np
from sdr_dsp.core import psd, remove_dc
from sdr_dsp.core.gain_search import search_gain

from .device import Job
from .params import BridgeError

BUSY_TRIES = 6              # the board can stay claimed for a moment after a child has gone

SETTLE = 0.02               # seconds thrown away after each opening
WARM_UP = 0.3                   # seconds for an amplifier that the board powers
SAMPLES = 262144            # looked at per try, as in the health check
STANDS_OUT = 6              # dB over the noise before we call it a signal


def is_busy(text: str) -> bool:
    return "Resource busy" in text or "(-1000)" in text


def patiently(job: Job, start: Callable[[], Any]) -> Any:
    """start(), tried again for about a second while the board is still claimed."""
    for left in range(BUSY_TRIES - 1, -1, -1):
        try:
            return start()
        except Exception as e:
            if not left or not is_busy(str(e)) or job.stop.wait(0.25):
                raise
    raise AssertionError


def _signal(iq: np.ndarray, rate: float) -> float:
    """How far the strongest thing in the span stands above the noise, in whole dB.

    Whole, so that a chance tenth of a dB can't argue for more gain: on a tie
    the search takes less. The DC spike and the filter's edges don't count.
    """
    nfft = 1024 if rate <= 4e6 else 4096            # so that the spike stays that narrow
    freqs, level = psd(remove_dc(iq), sample_rate=rate, nfft=nfft, window="hann",
                       scaling="dbfs")
    away = np.abs(freqs)
    seen = level[(away > min(rate / 200, 12e3)) & (away < 0.4 * rate)]
    return float(round(float(seen.max() - np.median(seen))))


def find_gain(dev: Any, job: Job, center: float, rate: float, amp: bool,
              tell: Callable[[dict[str, Any]], None], ppm: float = 0.0,
              bias_tee: bool = False) -> dict[str, Any]:
    """Device thread: try settings until the signal fills the converter well."""
    tries = 0

    def look(lna: int, vga: int) -> np.ndarray:
        if job.stop.is_set():
            raise BridgeError("busy", "stopped while looking for the gain")
        rx = dev.open_receiver(center, rate, lna=lna, vga=vga, amp=amp, ppm=ppm,
                               bias_tee=bias_tee, settle_secs=WARM_UP if bias_tee else None)
        job.force = rx.stop
        try:
            rx.read(int(rate * SETTLE))
            iq: np.ndarray = rx.read(SAMPLES)
        finally:
            rx.close()
        if len(iq) < SAMPLES:
            raise RuntimeError("receive stream ended while looking for the gain")
        return iq

    def probe(lna: int, vga: int, _amp: bool) -> np.ndarray:
        nonlocal tries
        tries += 1
        tell({"try": tries, "lna": lna, "vga": vga})
        iq: np.ndarray = patiently(job, lambda: look(lna, vga))
        return iq

    found = search_gain(probe, use_amp=False, quality=lambda iq: _signal(iq, rate),
                        min_quality_db=STANDS_OUT)
    if found["status"] == "too_weak" and (found["quality_db"] or 0) < STANDS_OUT:
        found["status"] = "nothing"
    return {"lna": int(found["lna"]), "vga": int(found["vga"]), "status": found["status"],
            "counts": found["counts"], "signal_db": found["quality_db"], "tries": tries}
