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
    dbpsk_modulate,
    dqpsk_modulate,
    fm_modulate,
    frequency_shift,
    fsk_modulate,
    fsk_modulate_nlevel,
    gaussian_taps,
    lfsr_sequence,
    msk_modulate,
    nask_modulate,
    ook_modulate,
    power_dbfs,
    psd,
    psk8_modulate,
    qpsk_modulate,
    resample_poly,
    rrc_taps,
)

from . import content
from .params import BridgeError, choice, integer, number

KINDS = ("carrier", "two_tone", "comb", "chirp", "noise", "pulse", "am", "fm", "digital", "ofdm",
         "morse", *content.KINDS)
# Bits to a symbol
MODULATIONS = {"ook": 1, "ask4": 2, "fsk": 1, "fsk4": 2, "gfsk": 1, "gmsk": 1, "msk": 1, "bpsk": 1,
               "dbpsk": 1, "qpsk": 2, "oqpsk": 2, "dqpsk": 2, "pi4dqpsk": 2, "psk8": 3, "qam16": 4,
               "qam64": 6, "qam256": 8}
DIFFERENTIAL = ("dbpsk", "dqpsk", "pi4dqpsk")
BY_FREQUENCY = ("fsk", "fsk4", "gfsk", "gmsk", "msk")   # its level never changes
SHIFTED = ("fsk", "fsk4", "gfsk")                       # with a deviation to choose
PATTERNS = {"prbs9": (9, 5), "prbs15": (15, 14)}        # as in ITU-T O.150
MOST = 24_000_000               # samples in a loop
EXTRA = 32                      # symbols before and after, so that filters see the loop go on
BINS = 1024
# How far below the peak something still counts for the limits: for those a person set, and where
# lives depend on it. 99% of the power would not do: that leaves out a carrier 20 dB lower
STRONG, FAINT = 30.0, 45.0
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
    if isinstance(pattern, str) and pattern in PATTERNS:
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


def qam(bits: np.ndarray, each: int) -> np.ndarray:
    """QPSK and square QAM: half of the bits for I, half for Q, neighbours one bit apart."""
    half = each // 2
    n = 1 << half
    order = np.empty(n, int)
    order[np.arange(n) ^ np.arange(n) >> 1] = np.arange(n)          # Gray code to level
    weight = 1 << np.arange(half)[::-1]
    axes = bits.reshape(-1, 2, half) @ weight
    level = (2.0 * order[axes] - n + 1) / (2 * (n * n - 1) / 3) ** 0.5
    out: np.ndarray = level[:, 0] + 1j * level[:, 1]
    return out


def _turns(bits: np.ndarray) -> np.ndarray:
    """Pi/4-DQPSK, as in TETRA: each symbol turns by an odd number of eighths."""
    turn = np.array([1, 3, -1, -3])[2 * bits[0::2] + bits[1::2]]
    out: np.ndarray = np.exp(1j * np.pi / 4 * np.cumsum(turn))
    return out


def _ofdm(p: dict[str, Any], rate: float) -> tuple[np.ndarray, dict[str, Any]]:
    """Many slow carriers side by side, each with its own symbols and a guard before each."""
    width, count = number(p, "width", 10e3, 0.8 * rate, 1e6), integer(p, "carriers", 4, 256, 52)
    mod = choice(p, "modulation", ("qpsk", "qam16", "qam64"), "qpsk")
    size = max(2 * count, round(rate * (count + 1) / width))        # samples of one symbol
    if count * size > 8_000_000:
        raise BridgeError("bad_request", "that is too narrow for so many carriers at this sample "
                                         "rate")
    guard, each = size // 4, MODULATIONS[mod]
    symbols = max(2, -(-int(0.1 * rate) // (size + guard)))
    if symbols * (size + guard) > MOST:
        raise BridgeError("bad_request", "that is too narrow for so many carriers")
    rng = np.random.default_rng(1)
    points = qam(rng.integers(0, 2, symbols * count * each), each).reshape(symbols, count)
    number_of = np.arange(count) - count // 2
    number_of[number_of >= 0] += 1                                  # none in the middle
    waves = np.exp(2j * np.pi * np.outer(number_of, np.arange(-guard, size)) / size)
    x = np.concatenate([part @ waves for part in np.array_split(points, -(-symbols // 64))])
    return x.reshape(-1), {"width": rate / size * (count + 1), "carriers": count,
                           "modulation": mod, "symbol_rate": rate / (size + guard)}


def _band_of_noise(width: float, rate: float, n: int, seed: int, steep: int = 10
                   ) -> tuple[np.ndarray, float]:
    """A loop of white noise as wide as that, and how wide it really is."""
    # Made at a rate as low as the width, and brought up to the rate of the board
    ratio = Fraction(rate / width).limit_denominator(40)
    up, low = ratio.numerator, ratio.denominator
    pieces = -(-n // up)
    rng = np.random.default_rng(seed)                   # the same each time
    slow = rng.standard_normal((pieces * low, 2)) @ np.array([1, 1j])
    edge = min(pieces, 4 * steep)                       # it is a loop, for the filter too
    long = np.concatenate([slow[-edge * low:], slow, slow[:edge * low]])
    x = resample_poly(long, up, low, half_len=steep)[edge * up:(edge + pieces) * up]
    return np.asarray(x), rate * low / up


def _filtered(x: np.ndarray, pulse: np.ndarray, sps: int, late: int) -> np.ndarray:
    """The impulses x, sps samples apart, through a filter: one sample of the symbol at a time.

    The same as a convolution, and at low symbol rates thousands of times as fast. late: the
    place in the pulse that belongs to the time of its impulse.
    """
    pulse = np.concatenate([np.zeros(-late % sps), pulse])
    late = -(-late // sps)
    out = np.empty((len(x), sps), np.complex128 if np.iscomplexobj(x) else np.float64)
    for k in range(sps):
        out[:, k] = np.convolve(x, pulse[k::sps])[late:late + len(x)]
    return out.reshape(-1)


def _pulsed(points: np.ndarray, sps: int, beta: float) -> np.ndarray:
    """Symbols with a root raised cosine. The steeper it is, the longer: 8 symbols do for 0.35."""
    span = 2 * int(np.clip(np.ceil(1.6 / beta - 1e-9), 4, EXTRA))
    taps = np.asarray(rrc_taps(sps, span, beta))
    return _filtered(points, taps, sps, (len(taps) - 1) // 2)


def _gaussian(bits: np.ndarray, rate: float, sps: int, deviation: float, bt: float) -> np.ndarray:
    """What sdr_dsp's gfsk_modulate gives, in a time that doesn't grow with the length of a bit."""
    bell = np.asarray(gaussian_taps(sps, bt))
    total = np.concatenate([[0.0], np.cumsum(bell), np.full(sps - 1, bell.sum())])
    k = np.arange(1, len(bell) + sps)               # each bit lasts sps samples: a running sum
    pulse = total[k] - total[np.maximum(k - sps, 0)]
    smooth = _filtered(np.where(bits == 1, 1.0, -1.0), pulse, sps, (len(bell) - 1) // 2)
    return np.asarray(np.exp(2j * np.pi * deviation * np.cumsum(smooth) / rate))


def _digital(p: dict[str, Any], rate: float) -> tuple[np.ndarray, dict[str, Any]]:
    mod = choice(p, "modulation", tuple(MODULATIONS), "gfsk")
    baud = number(p, "symbol_rate", 100, rate / 4, 10e3)
    sps = max(4, round(rate / baud))
    bits = _bits(p, MODULATIONS[mod])
    each, symbols = MODULATIONS[mod], len(bits) // MODULATIONS[mod]
    again = -(-int(0.1 * rate) // (symbols * sps))              # a tenth of a second at least
    if mod in DIFFERENTIAL:                     # its phase goes on, and comes round after eight
        again = -(-again // 8) * 8
    if symbols * sps * again > MOST:
        raise BridgeError("bad_request", "that pattern is too long at this symbol rate: use a "
                                         "shorter one, a higher symbol rate or a lower sample rate")
    bits = np.tile(bits, again)
    n = symbols * again * sps
    pad = np.arange(-EXTRA * each, len(bits) + EXTRA * each) % len(bits)
    b = bits[pad]
    shift = number(p, "deviation", 10, rate / 4, baud / 2)
    beta = number(p, "rolloff", 0.05, 1, 0.35)
    if mod == "ook":
        x = _soften(np.asarray(ook_modulate(b, sps)).real, sps // 4)     # or it is far too wide
    elif mod == "fsk":
        x = fsk_modulate(b, rate, sps, shift)
    elif mod == "gfsk":
        x = _gaussian(b, rate, sps, shift, 0.5)
    elif mod == "msk":
        x = msk_modulate(b, rate, sps)
    elif mod == "gmsk":                         # as in GSM, but for the BT there
        x = _gaussian(b, rate, sps, rate / sps / 4, 0.3)
    elif mod == "fsk4":                         # the levels as in P25 and DMR: 01 is the highest
        level = np.array([2, 3, 1, 0])[2 * b[0::2] + b[1::2]]
        x = fsk_modulate_nlevel(level, rate, sps, np.array([-1, -1 / 3, 1 / 3, 1]) * shift)
    elif mod == "ask4":
        steps = nask_modulate(np.array([0, 1, 3, 2])[2 * b[0::2] + b[1::2]], sps)
        x = _soften(np.asarray(steps).real, sps // 4)
    elif mod in ("bpsk", "dbpsk", "qpsk", "dqpsk", "psk8"):
        shaped: Any = {"bpsk": bpsk_modulate, "dbpsk": dbpsk_modulate, "qpsk": qpsk_modulate,
                       "dqpsk": dqpsk_modulate, "psk8": psk8_modulate}
        points = np.asarray(shaped[mod](b, samples_per_symbol=1, pulse_shaping=False))
        x = _pulsed(points, sps, beta)
    else:
        points = _turns(b) if mod == "pi4dqpsk" else qam(b, each)
        x = _pulsed(points, sps, beta)
        if mod == "oqpsk":                      # Q half a symbol later: it never crosses the middle
            x = x.real + 1j * np.roll(x.imag, sps // 2)
    x = np.asarray(x)
    start = (len(x) - n) // 2
    made = {"modulation": mod, "symbol_rate": rate / sps, "bits": len(bits) // again,
            "pattern": p.get("pattern", "prbs9")}
    if mod in SHIFTED:
        made["deviation"] = shift
    elif mod not in (*BY_FREQUENCY, "ook", "ask4"):
        made["rolloff"] = beta
    if mod in BY_FREQUENCY:               # a few Hz, so that the phase comes round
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
    if kind == "carrier":
        x = np.ones(n, np.complex128)
    elif kind == "two_tone":
        spacing = number(p, "spacing", 10, 0.8 * rate, 10e3)
        n = round(rate * max(0.1, 10 / spacing))        # long enough for five cycles of each
        t = np.arange(n) / rate
        apart = _cycles(spacing / 2, rate, n)
        x = np.cos(2 * np.pi * apart * t).astype(np.complex128)
        made["spacing"] = 2 * apart
    elif kind == "chirp":
        width = number(p, "width", 100, 0.8 * rate, 100e3)
        n = max(64, int(round(number(p, "period", 1e-4, 2, 0.01) * rate)))
        if n > MOST:
            raise BridgeError("bad_request", "that sweep takes too long at this sample rate: "
                                             "choose a lower rate or a shorter time")
        # up through the whole width; as far below the middle as above, so its phase comes back
        f = width * (np.arange(n) / n - 0.5 + 0.5 / n)
        x = np.exp(2j * np.pi * np.cumsum(f) / rate)
        made.update(width=width, period=n / rate)
    elif kind == "noise":
        width = number(p, "width", rate / 2000, 0.8 * rate, 100e3)
        notch = number(p, "notch", 0, 0.8 * width, 0)
        if not notch:
            x, made["width"] = _band_of_noise(width, rate, n, 1)
        else:                                           # two bands, with nothing in the middle
            if notch < width / 100:
                raise BridgeError("bad_request", "the notch must be at least a hundredth of the "
                                                 "width")
            # As steep as it takes for their slopes to end before the middle of the notch
            steep = int(np.clip(3 * width / notch, 20, 150))
            low, half = _band_of_noise((width - notch) / 2, rate, n, 1, steep)
            high, _ = _band_of_noise((width - notch) / 2, rate, n, 2, steep)
            aside = _cycles((notch + half) / 2, rate, len(low))
            x = frequency_shift(low, rate, -aside) + frequency_shift(high, rate, aside)
            made.update(width=notch + 2 * half, notch=notch)
    elif kind == "comb":
        count = integer(p, "carriers", 2, 200, 11)
        apart = _cycles(number(p, "spacing", 100, 0.8 * rate, 10e3), rate, n)
        if apart * (count - 1) > 0.8 * rate or not apart:
            raise BridgeError("bad_request", "so many carriers don't fit at that distance")
        x = np.zeros(n, np.complex128)
        for k in range(count):          # phases that keep the peak low (Schroeder 1970)
            x += np.exp(2j * np.pi * (apart * (k - (count - 1) / 2) * t - k * k / (2 * count)))
        if count % 2 == 0:              # half a distance: an even number has no line in the middle
            x *= np.exp(2j * np.pi * (_cycles(apart / 2, rate, n) - apart / 2) * t)
        made.update(carriers=count, spacing=apart)
    elif kind == "pulse":
        long, every = number(p, "length", 1e-6, 0.5, 1e-4), number(p, "period", 1e-5, 2, 1e-2)
        if long > 0.9 * every:
            raise BridgeError("bad_request", "a pulse must be shorter than 90% of the time from "
                                             "one to the next")
        size = max(1, -(-int(0.1 * rate) // round(every * rate))) * round(every * rate)
        if size > MOST:
            raise BridgeError("bad_request", "that takes too long at this sample rate")
        on = np.arange(size) % round(every * rate) < max(2, round(long * rate))
        x = _soften(on.astype(np.float64), max(2, min(round(long * rate / 8), int(rate * 1e-5))))
        made.update(length=max(2, round(long * rate)) / rate, period=round(every * rate) / rate)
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
            dots = np.asarray(cw_encode(text.strip(), 1), np.float64)
        except ValueError as e:
            raise BridgeError("bad_request", str(e)) from e
        if (len(dots) + 7) * dot > MOST:            # before it is made: it could fill the memory
            raise BridgeError("bad_request", "that takes too long: send less, faster, or at a "
                                             "lower sample rate")
        keyed = np.repeat(dots, dot)
        # 5 ms from off to on, or it clicks beside the frequency
        x = _soften(np.concatenate([keyed, np.zeros(7 * dot)]), int(0.005 * rate))
        made.update(text=text.strip(), wpm=speed)
    elif kind == "ofdm":
        x, made = _ofdm(p, rate)
    elif kind in content.KINDS:
        x, rate, made = content.make(kind, p)
    else:
        x, made = _digital(p, rate)
    offset = number(p, "offset", -0.4 * rate, 0.4 * rate, 0)
    half = max(made.get("width", 0.0), made.get("spacing", 0.0) * (made.get("carriers", 2) - 1)) / 2
    if kind != "lora" and abs(offset) + half > rate / 2:
        raise BridgeError("bad_request", "with that offset part of it would be outside the sample "
                                         "rate, and come out on the other side")
    if offset:
        offset = _cycles(offset, rate, len(x))
        x = frequency_shift(x, rate, offset)
    peak = float(np.max(np.abs(x)))
    if not peak:
        raise BridgeError("bad_request", "there is nothing in that signal but silence")
    return (np.asarray(x) / (peak or 1.0)).astype(np.complex64), rate, {
        "kind": kind, "sample_rate": rate, "offset": offset, **made}


def to_int8(x: np.ndarray, amplitude: int) -> np.ndarray:
    """Interleaved I and Q as the HackRF wants them, `amplitude` (1 to 127) at the peak."""
    out = np.empty(2 * len(x), np.int8)
    out[0::2] = np.rint(x.real * amplitude)
    out[1::2] = np.rint(x.imag * amplitude)
    return out


def _loudness(x: np.ndarray) -> float:
    """The effective value while it is on: silence between bursts does not count."""
    level = np.abs(x)
    on = level[level > 0.05 * level.max()] if level.any() else np.ones(1)
    return float(np.sqrt(np.mean(on.astype(np.float64) ** 2)))


def edges(level: np.ndarray, rate: float) -> dict[str, float]:
    """Where 99% of the power is, from a spectrum in dBFS."""
    power = 10 ** (np.asarray(level) / 10)
    total = np.cumsum(power) / power.sum()
    lo, hi = int(np.searchsorted(total, 0.005)), int(np.searchsorted(total, 0.995))
    return {"occupied": (hi - lo + 1) * rate / BINS,
            "from": (lo - BINS // 2) * rate / BINS, "to": (hi + 1 - BINS // 2) * rate / BINS}


def reaches(level: np.ndarray, rate: float, below: float) -> list[float]:
    """From where to where there is anything less than `below` dB under the peak."""
    on = np.flatnonzero(np.asarray(level) >= np.max(level) - below)
    return [(int(on[0]) - BINS // 2) * rate / BINS, (int(on[-1]) + 1 - BINS // 2) * rate / BINS]


def look(codes: np.ndarray, rate: float, loop: bool = True) -> dict[str, Any]:
    """What a page shows of it before it is sent. codes: interleaved int8.

    loop: does the beginning follow the end? If not, half an FFT at the end is left out.
    """
    # Every sample counts, because the limits go by this: a sweep is at each frequency only once.
    # The FFTs start half of one apart, or what is at the edge of a window would hardly show,
    # and they go on into the loop's beginning, so that nothing is left over at its end.
    count, power = len(codes) // 2, np.zeros(BINS)
    for at in range(0, count, LOOK):
        size = -(-min(LOOK, count - at) // BINS) * BINS + BINS // 2
        if not loop and count > 2 * BINS:
            size = min(size, (count - at) // BINS * BINS - BINS // 2)
            if size < BINS:
                break
        part = codes.reshape(-1, 2).take(np.arange(at, at + size), axis=0, mode="wrap")
        x = (part[:, 0].astype(np.float32) + 1j * part[:, 1].astype(np.float32)) / 128
        for piece in (x[:-BINS // 2], x[BINS // 2:]):
            _, level = psd(piece, rate, nfft=BINS, scaling="dbfs", average="max")
            power = np.maximum(power, 10 ** (level / 10))
    level = 10 * np.log10(power + 1e-20)
    codes = codes[:2 * 8_000_000]                       # for the rest that is enough
    x = (codes[0::2].astype(np.float32) + 1j * codes[1::2].astype(np.float32)) / 128
    began = int(np.argmax(np.abs(x) > 0.5 * np.abs(x).max()))
    part = codes[2 * began:2 * (began + 2048)]
    return {**edges(level, rate), "strong": reaches(level, rate, STRONG),
            "faint": reaches(level, rate, FAINT), "peak": int(np.abs(codes.astype(np.int16)).max()),
            "clipped": float(np.mean(np.abs(codes.astype(np.int16)) >= 127)),
            "mean_dbfs": round(power_dbfs(x), 1),
            "crest": round(float(20 * np.log10(np.abs(x).max() / _loudness(x))), 1)
            if x.any() else 0.0,
            "spectrum": [round(float(v), 1) for v in level], "iq": part.tolist()}
