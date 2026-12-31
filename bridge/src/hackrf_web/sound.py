"""Sound to send: a WAV file as FM, AM or SSB, the way a voice channel carries it."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import wave
from fractions import Fraction
from typing import Any

import numpy as np
from sdr_dsp.core import (
    am_modulate,
    design_bandpass,
    fir_apply_centered,
    fm_modulate,
    resample_poly,
    ssb_modulate,
)

from .params import BridgeError, choice, number

AUDIO = 50_000                  # samples a second it is worked on at
RATE = 2_000_000
# Highest sound frequency, and the deviation for FM
KINDS = {"nfm": (3e3, 2.5e3), "fm": (15e3, 75e3), "am": (5e3, 0.0), "usb": (3e3, 0.0),
         "lsb": (3e3, 0.0)}


def read_wav(path: str, start: float, seconds: float) -> tuple[np.ndarray, int, float]:
    """Mono samples from -1 to 1, their rate, and how long the whole file is."""
    try:
        with wave.open(path, "rb") as f:
            rate, width, channels = f.getframerate(), f.getsampwidth(), f.getnchannels()
            total = f.getnframes() / rate
            if width not in (1, 2, 3, 4) or not 4000 <= rate <= 192_000:
                raise BridgeError("bad_request", "that WAV file has an unusual format")
            f.setpos(min(f.getnframes(), int(start * rate)))
            raw = f.readframes(int(seconds * rate))
    except (wave.Error, EOFError, ZeroDivisionError) as e:
        raise BridgeError("bad_request", f"that is not a WAV file that can be read: {e}") from e
    b = np.frombuffer(raw[:len(raw) // (width * channels) * width * channels], np.uint8)
    if width == 1:
        x = b.astype(np.float64) / 128 - 1
    else:                                           # the top bytes of a 32-bit number
        wide = np.zeros((len(b) // width, 4), np.uint8)
        wide[:, 4 - width:] = b.reshape(-1, width)
        x = wide.view("<i4")[:, 0] / 2.0 ** 31
    return x.reshape(-1, channels).mean(axis=1), rate, total


def modulate(path: str, p: dict[str, Any], most: float) -> tuple[np.ndarray, dict[str, Any]]:
    """The whole of it at 2 Msps, complex64, its peak at 1."""
    kind = choice(p, "mode", tuple(KINDS), "nfm")
    start = number(p, "from", 0, 1e5, 0)
    x, rate, _ = read_wav(path, start, min(most, number(p, "seconds", 0.1, 60, 60)))
    if len(x) < rate / 10:
        raise BridgeError("bad_request", "there is less than a tenth of a second of sound there")
    top, deviation = KINDS[kind]
    ratio = Fraction(AUDIO, rate).limit_denominator(500)    # 4 millionths off at most
    x = np.asarray(resample_poly(x, ratio.numerator, ratio.denominator)).real
    low = 200.0 if kind in ("nfm", "usb", "lsb") else 30.0
    x = np.asarray(fir_apply_centered(x, design_bandpass(AUDIO, low, top, num_taps=801))).real
    x = x / (float(np.abs(x).max()) or 1.0)
    soft = np.sin(np.pi / 2 * (np.arange(AUDIO // 50) + 0.5) / (AUDIO // 50)) ** 2
    x[:len(soft)] *= soft                           # 20 ms, or it clicks beside the frequency
    x[-len(soft):] *= soft[::-1]
    made: dict[str, Any] = {"kind": "sound", "mode": kind, "from": start}
    if p.get("ctcss") is not None:
        if kind != "nfm":
            raise BridgeError("bad_request", "only narrow FM has a squelch tone")
        tone = number(p, "ctcss", 60, 260)
        x = 0.85 * x + 0.15 * np.sin(2 * np.pi * tone * np.arange(len(x)) / AUDIO)
        made["ctcss"] = tone
    if deviation:
        four = np.asarray(resample_poly(x, 5, 1)).real      # room for 75 kHz to each side
        slow, up = fm_modulate(four / max(1.0, float(np.abs(four).max())), 5 * AUDIO,
                               deviation), RATE // AUDIO // 5
        made["deviation"] = deviation
    elif kind == "am":
        slow, up = am_modulate(x, 0.8), RATE // AUDIO
    else:
        slow, up = ssb_modulate(x, kind), RATE // AUDIO
    y = np.asarray(resample_poly(np.asarray(slow, np.complex64), up, 1))
    return (y / float(np.abs(y).max() or 1.0)).astype(np.complex64), made
