"""Test signals to send: what they are made of, and a look at them before they go on air.

The modulators are sdr_dsp's. A signal is one loop that is sent over and over, so it is made to
fit: frequencies move by a few Hz so that whole cycles are in it.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from fractions import Fraction
from typing import Any

import numpy as np
from sdr_dsp.core import (
    am_modulate,
    bpsk_modulate,
    cw_encode,
    fm_modulate,
    frequency_shift,
    fsk_modulate,
    gfsk_modulate,
    lfsr_sequence,
    msk_modulate,
    ook_modulate,
    power_dbfs,
    psd,
    qam16_modulate,
    qpsk_modulate,
    resample_poly,
)

from .params import BridgeError, choice, number

KINDS = ("two_tone", "chirp", "noise", "am", "fm", "digital", "morse")
MODULATIONS = {"ook": 1, "fsk": 1, "gfsk": 1, "msk": 1, "bpsk": 1, "qpsk": 2, "qam16": 4}
PATTERNS = {"prbs9": (9, 5), "prbs15": (15, 14)}        # as in ITU-T O.150
MOST = 24_000_000               # samples in a loop
EXTRA = 16                      # symbols before and after, so that filters see the loop go on
BINS = 1024
LOOK = 1024 * BINS               # samples at a time


def _cycles(f: float, rate: float, n: int) -> float:
    """f, moved to the nearest frequency with whole cycles in n samples."""
    return round(f * n / rate) * rate / n


def _soften(keyed: np.ndarray, over: int) -> np.ndarray:
    """Round the steps of something that goes on and off, `over` samples long. It is a loop."""
    half = max(1, over // 2)
    x = np.concatenate([keyed[-2 * half:], keyed]).astype(np.float64)
    for _ in range(2):                              # two running means
        total = np.concatenate([[0.0], np.cumsum(x)])
        x = (total[half:] - total[:-half]) / half
    return x[-len(keyed):].astype(np.complex128)


def _bits(p: dict[str, Any], each: int) -> np.ndarray:
    pattern = p.get("pattern", "prbs9")
    if pattern in PATTERNS:
        order = PATTERNS[pattern][0]
        one = np.asarray(lfsr_sequence(2 ** order - 1, PATTERNS[pattern]))
    else:
        text = pattern.replace(" ", "") if isinstance(pattern, str) else ""
        if text.lower().startswith("0x") and 0 < len(text) - 2 <= 1024:
            try:
                one = np.unpackbits(np.frombuffer(bytes.fromhex(text[2:]), np.uint8))
            except ValueError:
                one = np.empty(0, np.uint8)
        else:
            good = 0 < len(text) <= 8192 and not text.strip("01")
            one = np.array([int(c) for c in text] if good else [], np.uint8)
        if not len(one):
            raise BridgeError("bad_request", "pattern must be 'prbs9', 'prbs15', bits like 1011, "
                                             "or bytes like 0xA53C")
    return np.tile(one, each // int(np.gcd(len(one), each)))    # whole symbols, whole patterns


def _digital(p: dict[str, Any], rate: float) -> tuple[np.ndarray, dict[str, Any]]:
    mod = choice(p, "modulation", tuple(MODULATIONS), "gfsk")
    baud = number(p, "symbol_rate", 100, rate / 4, 10e3)
    sps = max(4, round(rate / baud))
    bits = _bits(p, MODULATIONS[mod])
    each, symbols = MODULATIONS[mod], len(bits) // MODULATIONS[mod]
    again = -(-int(0.1 * rate) // (symbols * sps))              # a tenth of a second at least
    if symbols * sps * again > MOST:
        raise BridgeError("bad_request", "that pattern is too long at this symbol rate: use a "
                                         "shorter one, a higher symbol rate or a lower sample rate")
    bits = np.tile(bits, again)
    n = symbols * again * sps
    pad = np.arange(-EXTRA * each, len(bits) + EXTRA * each) % len(bits)
    b = bits[pad]
    shift = number(p, "deviation", 10, rate / 4, baud / 2)
    if mod == "ook":
        x = _soften(np.asarray(ook_modulate(b, sps)).real, sps // 4)     # or it is far too wide
    elif mod == "fsk":
        x = fsk_modulate(b, rate, sps, shift)
    elif mod == "gfsk":
        x = gfsk_modulate(b, rate, sps, shift)
    elif mod == "msk":
        x = msk_modulate(b, rate, sps)
    else:
        shaped: Any = {"bpsk": bpsk_modulate, "qpsk": qpsk_modulate, "qam16": qam16_modulate}
        x = shaped[mod](b, samples_per_symbol=sps, pulse_shaping=True)
    x = np.asarray(x)
    start = (len(x) - n) // 2
    made = {"modulation": mod, "symbol_rate": rate / sps, "bits": len(bits) // again,
            "pattern": p.get("pattern", "prbs9")}
    if mod in ("fsk", "gfsk"):
        made["deviation"] = shift
    if mod in ("fsk", "gfsk", "msk"):               # a few Hz, so that the phase comes round
        turn = np.angle(x[start + n] * np.conj(x[start]))
        return x[start:start + n] * np.exp(-1j * turn * np.arange(n) / n), made
    return x[start:start + n], made


def make(p: dict[str, Any]) -> tuple[np.ndarray, float, dict[str, Any]]:
    """One loop of a signal, its peak at 1; the sample rate; and what it really is."""
    kind = choice(p, "kind", KINDS, None)
    if kind is None:
        raise BridgeError("bad_request", f"kind must be one of {', '.join(KINDS)}")
    rate = number(p, "sample_rate", 2e6, 20e6, 2e6)
    made: dict[str, Any] = {}
    n = int(round(rate / 10))
    t = np.arange(n) / rate
    if kind == "two_tone":
        apart = _cycles(number(p, "spacing", 10, 0.8 * rate, 10e3) / 2, rate, n)
        x = np.cos(2 * np.pi * apart * t).astype(np.complex128)
        made["spacing"] = 2 * apart
    elif kind == "chirp":
        width = number(p, "width", 100, 0.8 * rate, 100e3)
        n = max(64, int(round(number(p, "period", 1e-4, 2, 0.01) * rate)))
        if n > MOST:
            raise BridgeError("bad_request", "that sweep takes too long at this sample rate: "
                                             "choose a lower rate or a shorter time")
        # up through the whole width; its phase comes back to where it began
        f = _cycles(width, rate, n) * (np.arange(n) / n - 0.5 + 0.5 / n)
        x = np.exp(2j * np.pi * np.cumsum(f) / rate)
        made.update(width=width, period=n / rate)
    elif kind == "noise":
        width = number(p, "width", rate / 2000, 0.8 * rate, 100e3)
        # White noise at a rate as low as the width, brought up to the rate of the board
        ratio = Fraction(rate / width).limit_denominator(40)
        up, low = ratio.numerator, ratio.denominator
        pieces = -(-n // up)
        rng = np.random.default_rng(1)                  # the same each time
        slow = rng.standard_normal((pieces * low, 2)) @ np.array([1, 1j])
        edge = min(pieces, 40)                          # it is a loop, for the filter too
        long = np.concatenate([slow[-edge * low:], slow, slow[:edge * low]])
        x = resample_poly(long, up, low)[edge * up:(edge + pieces) * up]
        made["width"] = rate * low / up
    elif kind in ("am", "fm"):
        tone = _cycles(number(p, "tone", 10, 100e3, 1e3), rate, n)
        audio = np.sin(2 * np.pi * tone * t)
        made["tone"] = tone
        if kind == "am":
            made["depth"] = number(p, "depth", 0.01, 1, 0.5)
            x = am_modulate(audio, made["depth"])
        else:
            made["deviation"] = number(p, "deviation", 10, 0.35 * rate, 5e3)
            x = fm_modulate(audio, rate, made["deviation"])
    elif kind == "morse":
        text, speed = p.get("text", ""), number(p, "wpm", 5, 40, 15)
        if not isinstance(text, str) or not 0 < len(text.strip()) <= 60:
            raise BridgeError("bad_request", "text must have 1 to 60 characters")
        dot = int(1.2 / speed * rate)
        try:
            keyed = np.asarray(cw_encode(text.strip(), dot), np.float64)
        except ValueError as e:
            raise BridgeError("bad_request", str(e)) from e
        if len(keyed) + 7 * dot > MOST:
            raise BridgeError("bad_request", "that takes too long: send less, faster, or at a "
                                             "lower sample rate")
        # 5 ms from off to on, or it clicks beside the frequency
        x = _soften(np.concatenate([keyed, np.zeros(7 * dot)]), int(0.005 * rate))
        made.update(text=text.strip(), wpm=speed)
    else:
        x, made = _digital(p, rate)
    offset = number(p, "offset", -0.4 * rate, 0.4 * rate, 0)
    if offset:
        offset = _cycles(offset, rate, len(x))
        x = frequency_shift(x, rate, offset)
    peak = float(np.max(np.abs(x)))
    return (np.asarray(x) / (peak or 1.0)).astype(np.complex64), rate, {
        "kind": kind, "sample_rate": rate, "offset": offset, **made}


def to_int8(x: np.ndarray, amplitude: int) -> np.ndarray:
    """Interleaved I and Q as the HackRF wants them, `amplitude` (1 to 127) at the peak."""
    out = np.empty(2 * len(x), np.int8)
    out[0::2] = np.rint(x.real * amplitude)
    out[1::2] = np.rint(x.imag * amplitude)
    return out


def look(codes: np.ndarray, rate: float) -> dict[str, Any]:
    """What a page shows of it before it is sent. codes: interleaved int8."""
    # Every sample counts, because the limits go by this: a sweep is at each frequency only once.
    # The FFTs start half of one apart, or what is at the edge of a window would hardly show,
    # and they go on into the loop's beginning, so that nothing is left over at its end.
    count, power = len(codes) // 2, np.zeros(BINS)
    for at in range(0, count, LOOK):
        size = -(-min(LOOK, count - at) // BINS) * BINS + BINS // 2
        part = codes.reshape(-1, 2).take(np.arange(at, at + size), axis=0, mode="wrap")
        x = (part[:, 0].astype(np.float32) + 1j * part[:, 1].astype(np.float32)) / 128
        for piece in (x[:-BINS // 2], x[BINS // 2:]):
            _, level = psd(piece, rate, nfft=BINS, scaling="dbfs", average="max")
            power = np.maximum(power, 10 ** (level / 10))
    level = 10 * np.log10(power + 1e-20)
    codes = codes[:2 * 8_000_000]                       # for the rest that is enough
    x = (codes[0::2].astype(np.float32) + 1j * codes[1::2].astype(np.float32)) / 128
    total = np.cumsum(power) / power.sum()
    lo, hi = int(np.searchsorted(total, 0.005)), int(np.searchsorted(total, 0.995))
    began = int(np.argmax(np.abs(x) > 0.5 * np.abs(x).max()))
    part = codes[2 * began:2 * (began + 2048)]
    return {"occupied": (hi - lo + 1) * rate / BINS,
            "from": (lo - BINS // 2) * rate / BINS, "to": (hi + 1 - BINS // 2) * rate / BINS,
            "peak": int(np.abs(codes.astype(np.int16)).max()),
            "clipped": float(np.mean(np.abs(codes.astype(np.int16)) >= 127)),
            "mean_dbfs": round(power_dbfs(x), 1),
            "spectrum": [round(float(v), 1) for v in level], "iq": part.tolist()}
