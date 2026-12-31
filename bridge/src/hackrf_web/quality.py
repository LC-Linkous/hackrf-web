"""How good a signal is: its constellation and error vector, and what it spills beside its channel.

The constellation needs no training and no known bits. The clock comes from the strength of the
signal, the frequency and phase from a power of the symbols that takes the bits away, and then
from the nearest points themselves.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from fractions import Fraction
from typing import Any

import numpy as np
from sdr_dsp.core import decide_symbols, fir_apply_centered, psd, resample_poly, rrc_taps

# name: bits to a symbol, and the power that takes the bits away
MODULATIONS = {"bpsk": (1, 2), "qpsk": (2, 4), "pi4dqpsk": (2, 4), "psk8": (3, 8),
               "qam16": (4, 4), "qam64": (6, 4), "qam256": (8, 4)}
MOST = 4000                     # symbols looked at
LEAST = 100
SHOWN = 1500                    # points sent to a page
FINE = 16                       # samples in a symbol, where the clock is found
CLOSE = 1 / 16                  # of the symbol rate: how well the spectrum tells the frequency
TRACK = 33                      # symbols: how fast the phase may wander and still be followed


def ideal(modulation: str) -> np.ndarray:
    """Where the points should be, with a mean power of 1."""
    bits = MODULATIONS[modulation][0]
    if modulation.startswith("qam"):
        n = 1 << bits // 2
        axis = 2.0 * np.arange(n) - n + 1
        points = (axis[:, None] + 1j * axis).reshape(-1)
        out: np.ndarray = points / np.sqrt(np.mean(np.abs(points) ** 2))
        return out
    n = 1 << bits
    turned = np.pi / n if n == 4 else 0.0
    return np.asarray(np.exp(1j * (2 * np.pi * np.arange(n) / n + turned)))


def _peak(x: np.ndarray, near: float, by: float) -> float:
    """The frequency (in cycles a sample) of the strongest line within `by` of `near`."""
    n = np.arange(len(x))
    for _ in range(5):
        tries = near + by * np.linspace(-1, 1, 11)
        near = float(tries[np.argmax([abs(np.sum(x * np.exp(-2j * np.pi * f * n)))
                                      for f in tries])])
        by /= 5
    return near


def _line(x: np.ndarray, lo: float, hi: float) -> tuple[float, float]:
    """The strongest line from lo to hi, cycles a sample, and how far it stands out in dB."""
    size = 1 << int(np.log2(len(x)))
    freqs, level = psd(x.astype(np.complex64), 1.0, nfft=size)
    can = (freqs >= lo) & (freqs <= hi)
    if can.sum() < 8:
        return 0.0, 0.0
    k = int(np.argmax(level[can]))
    return (_peak(x, float(freqs[can][k]), 1 / size),
            float(level[can][k] - np.median(level[can])))


def clock_of(x: np.ndarray, rate: float) -> float | None:
    """The symbol rate, from the line that the strength of any shaped signal has there."""
    power = np.abs(x[:1 << 16]) ** 2
    f, clear = _line(power - power.mean(), 0.02, 0.48)
    return f * rate if clear > 15 else None


def _middle(x: np.ndarray, rate: float, width: float) -> float:
    """Where the middle of its spectrum is, in Hz: near enough for the matched filter."""
    freqs, level = psd(x, rate, nfft=512 if len(x) >= 512 else 64)
    power = 10 ** (level / 10)
    power = np.maximum(power - 2 * np.percentile(power, 10), 0)
    f = 0.0
    for reach in (rate, 1.5 * width):               # then only near it: what is beside pulls less
        near = np.abs(freqs - f) <= reach
        f = float(np.sum(freqs[near] * power[near]) / max(1e-30, np.sum(power[near])))
    return f


def _is_carrier(x: np.ndarray, rate: float, f: float) -> bool:
    """Is most of the power in one place? Then nothing is spread, whatever the points look like."""
    size = 1 << int(np.clip(np.log2(16 * rate / f), 6, 14))
    if len(x) < size:
        return False
    _, level = psd(x, rate, nfft=size)
    power = 10 ** (level / 10)
    k = int(np.argmax(power))
    return bool(power[max(0, k - 2):k + 3].sum() > 0.6 * power.sum())


def constellation(x: np.ndarray, rate: float, modulation: str, symbol_rate: float | None,
                  rolloff: float) -> dict[str, Any] | None:
    """The symbols and how far they are from where they should be. None if there are too few.

    EVM is the root mean square of the errors against that of the ideal points.
    """
    f = clock_of(x, rate) if symbol_rate is None else symbol_rate
    if f is None or f * (1 + rolloff) > rate:
        return None
    x = x[:int(MOST * rate / f)]
    ratio = Fraction(FINE * f / rate).limit_denominator(24)
    if len(x) * f / rate < LEAST or not ratio:
        return None
    carrier = _is_carrier(x, rate, f)
    middle = _middle(x, rate, f)
    n = np.arange(len(x))
    bits, order = MODULATIONS[modulation]
    points = ideal(modulation)
    per = rate * ratio.numerator / ratio.denominator / f            # samples in a symbol
    tail = int(np.clip(np.ceil(1.6 / rolloff), 5, 32)) if rolloff else 32       # symbols

    def symbols(at: float) -> np.ndarray:
        y = np.asarray(resample_poly(x * np.exp(-2j * np.pi * at / rate * n),
                                     ratio.numerator, ratio.denominator))
        return _sampled(np.asarray(fir_apply_centered(y, rrc_taps(FINE, 2 * tail, rolloff))),
                        per, tail)

    s = symbols(middle)
    if len(s) < LEAST or not np.any(s):
        return None
    if modulation == "pi4dqpsk":
        s = s * np.exp(-1j * np.pi / 4 * np.arange(len(s)))
    # Not further than the middle of its spectrum can be off. A line a part of the symbol rate
    # away fits as well, but is a wrong one
    line, _ = _line(s ** order, -order * CLOSE, order * CLOSE)
    # In a few symbols the middle is uncertain. Then try the next ones too: only with the right
    # one the filter leaves no trace of the neighbours
    near = [line / order]
    if len(s) < 1000 and abs(line) > 0.2 and order == 8:
        near.append((line - np.sign(line)) / order)
    best = None
    for k in near:
        s = symbols(middle + k * f)
        if len(s) < LEAST or not np.any(s):
            continue
        if modulation == "pi4dqpsk":                # every other symbol is turned by an eighth
            s = s * np.exp(-1j * np.pi / 4 * (np.arange(len(s)) % 2))
        s = _aligned(s, points, order)
        chosen = np.asarray(decide_symbols(s, points))
        away = np.abs(s - chosen)
        evm = float(np.sqrt(np.mean(away ** 2)))
        if best is None or evm < best[0]:
            best = evm, middle + k * f, s, chosen, away
    if best is None:
        return None
    evm, at, s, chosen, away = best
    apart = float(np.min(np.abs(points[1:] - points[0])))
    used = len(np.unique(chosen))
    # so many of n points come up by chance in so many symbols
    enough = used >= 0.6 * len(points) * (1 - np.exp(-len(s) / len(points)))
    # Points with no order at all are 0.41 of that distance from their nearest one. And fewer
    # points than it should have are another modulation: QPSK looks like the corners of 16-QAM
    return {"symbols": s[:SHOWN].astype(np.complex64), "count": len(s),
            "evm": evm, "peak": float(away.max()), "mer": -20 * float(np.log10(evm + 1e-9)),
            "offset": at, "symbol_rate": f, "found": symbol_rate is None,
            "used": used, "points": len(points),
            "locked": bool(evm < 0.27 * apart and enough and not carrier
                           and abs(at - middle) < 1.5 * CLOSE * f),
            "modulation": modulation}


def _sampled(fine: np.ndarray, per: float, tail: int = 5) -> np.ndarray:
    """One sample for each symbol, at the instant the strength says. The clock may drift."""
    k = np.arange(len(fine))
    beat = np.abs(fine) ** 2 * np.exp(-2j * np.pi * k / per)
    many = max(1, min(16, int(len(fine) / per / 150)))
    edges = np.linspace(0, len(fine), many + 1).astype(int)
    sums = np.array([beat[a:b].sum() for a, b in zip(edges[:-1], edges[1:], strict=True)])
    phase = np.unwrap(np.angle(sums)) / (2 * np.pi)
    middles = (edges[:-1] + edges[1:]) / 2
    if many > 2:
        slope, first = np.polyfit(middles, phase, 1)
    else:
        slope, first = 0.0, float(np.angle(sums.sum())) / (2 * np.pi)
    step = 1 / (1 / per + slope)                    # samples from one symbol to the next
    begin = -first * step
    begin += np.ceil((tail * per - begin) / step) * step           # the filter's ends are left out
    at = np.arange(begin, len(fine) - tail * per, step)
    # Straight lines between 16 samples would be off by half a percent. A cubic is not
    i = np.clip(np.floor(at).astype(int), 1, len(fine) - 3)
    t = at - i
    a, b, c, d = (fine[i + j] for j in (-1, 0, 1, 2))
    out: np.ndarray = b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d
                                                  + t * (3 * (b - c) + d - a)))
    return out


def _aligned(s: np.ndarray, points: np.ndarray, order: int) -> np.ndarray:
    """Turned and scaled onto the ideal points, following a phase that wanders slowly."""
    s = s / np.sqrt(np.mean(np.abs(s) ** 2))
    turn = np.angle(np.mean(s ** order) * np.conj(np.mean(points ** order))) / order
    s = s * np.exp(-1j * turn)
    for _ in range(4):
        chosen = np.asarray(decide_symbols(s, points))
        error = s * np.conj(chosen)
        n = min(TRACK, len(s) // 4 * 2 + 1)
        wander = np.convolve(np.pad(error, n // 2, "reflect"), np.ones(n) / n, "valid")
        s = s * np.exp(-1j * np.angle(wander))
        chosen = np.asarray(decide_symbols(s, points))
        s = s / (np.real(np.vdot(chosen, s)) / np.real(np.vdot(chosen, chosen)))
    return s


def within(level: np.ndarray, at: np.ndarray, width: float, middle: float = 0.0) -> float | None:
    """The power in a channel in dBFS, from a spectrum. None if not all of it is there."""
    power, bw = 10 ** (level / 10), float(at[1] - at[0])
    if middle - width / 2 < at[0] - bw or middle + width / 2 > at[-1] + bw:
        return None
    # A bin at the edge counts for the part of it that is inside. 1.5: a Hann window's
    share = np.clip((width / 2 + bw / 2 - np.abs(at - middle)) / bw, 0, 1)
    return 10 * float(np.log10(np.sum(power * share) / 1.5 + 1e-20))


def adjacent(level: np.ndarray, at: np.ndarray, width: float, spacing: float
             ) -> dict[str, Any]:
    """Power in the channel and in its neighbours, from a spectrum in dBFS around its middle.

    The neighbours are as wide as the channel. Theirs is in dB against the channel (dBc).
    """
    main = within(level, at, width)
    main = -200.0 if main is None else main
    out = []
    for k in (-2, -1, 1, 2):
        b = within(level, at, width, k * spacing)
        out.append(None if b is None else round(b - main, 1))
    return {"main": main, "beside": out, "spacing": spacing}
