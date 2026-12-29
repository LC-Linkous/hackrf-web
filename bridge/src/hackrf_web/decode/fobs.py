"""Key fobs and small sensors: a carrier switched on and off, around 315 and 433.92 MHz.

Fobs: fixed codes (PT2262, EV1527 and their many copies) and rolling codes (KeeLoq,
HCS200 to HCS301). Of a rolling code only the serial number, the button and the battery
are told: the rest is encrypted, and different every time.
Sensors: Acurite tower, LaCrosse TX141TH, Nexus and Prologue, with all their copies.

What the pulses mean depends only on their lengths. Fobs and most sensors repeat
themselves, and that is the checksum of those that have none.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from collections import Counter
from typing import Any

import numpy as np

from .narrow import SLICE, Slice, packet

REST = 0.02                 # seconds of silence that end a transmission
MOST = 1.5                  # seconds of one that are looked at together
SMOOTH = 8                  # samples: 32 microseconds
DEAF = 40e-6                # seconds: a shorter pulse is noise
FAINT = 0.25                # of the strongest pulse: anything below is noise, or somebody else

Rows = list[tuple[np.ndarray, np.ndarray]]


class Pulses:
    """A slice of the span in, transmissions out: lengths of pulses and of the gaps after them."""

    def __init__(self) -> None:
        self._left = np.zeros(0, np.float32)
        self._from = 0                              # number of its first sample
        self._floor = 0.0

    @property
    def seconds(self) -> float:
        return self._from / SLICE

    def __call__(self, x: np.ndarray) -> list[tuple[float, np.ndarray, np.ndarray, float]]:
        """-> start (s), pulses (s), gaps (s, the last one is REST), level of the first."""
        size = np.concatenate([self._left, np.abs(x).astype(np.float32)])
        smooth = np.convolve(size, np.ones(SMOOTH, np.float32) / SMOOTH, "same")
        quiet = float(np.percentile(smooth, 20)) + 3e-4
        self._floor = quiet if not self._floor else min(quiet, self._floor * 1.5)
        # Half of the strongest within 10 ms, so that one signal's edges stay where they are
        cell = SLICE // 100
        cells = np.pad(smooth, (0, -len(smooth) % cell)).reshape(-1, cell).max(axis=1)
        near = np.maximum(cells, np.maximum(np.r_[cells[1:], 0], np.r_[0, cells[:-1]]))
        level = np.maximum(np.repeat(near, cell)[:len(smooth)] * 0.45, self._floor * 3.5)
        on = smooth > level
        edge = np.flatnonzero(np.diff(np.r_[False, on, False].astype(np.int8)))
        start, stop = edge[0::2], edge[1::2]
        real = stop - start > DEAF * SLICE
        start, stop = start[real], stop[real]
        out = []
        rest = int(REST * SLICE)
        keep = len(size) - SMOOTH
        if len(start):
            cuts = np.flatnonzero(start[1:] - stop[:-1] > rest) + 1
            for a, b in zip(np.r_[0, cuts], np.r_[cuts, len(start)], strict=True):
                begin, end = start[a], stop[b - 1]
                if len(size) - end <= rest and len(size) - begin < MOST * SLICE:
                    keep = max(0, int(begin) - rest)        # it may go on
                    break
                # Noise that runs into a signal is no part of it, nor is one further away
                first, last = start[a:b], stop[a:b]
                peak = np.maximum.reduceat(np.r_[smooth, 0], np.c_[first, last].ravel())[::2]
                while len(first) >= 12:
                    mine = peak > FAINT * peak.max()
                    s, e = first[mine], last[mine]
                    if len(s) >= 12:
                        low = np.r_[s[1:] - e[:-1], rest] / SLICE
                        loud = float(np.mean(size[s[0]:e[0]] ** 2))
                        out.append(((self._from + int(s[0])) / SLICE, (e - s) / SLICE, low, loud))
                    first, last, peak = first[~mine], last[~mine], peak[~mine]
        self._left = size[keep:]
        self._from += keep
        return out


def split(high: np.ndarray, low: np.ndarray, longest: float) -> Rows:
    """The rows between gaps longer than that."""
    cuts = np.flatnonzero(low > longest) + 1
    return [(high[a:b], low[a:b]) for a, b in zip(np.r_[0, cuts], np.r_[cuts, len(high)],
                                                  strict=True) if b > a]


def widths(high: np.ndarray, low: np.ndarray, short: float) -> str | None:
    """Bits sent as the length of the pulse: 1 for a long one. short: its share of the period."""
    if len(high) < 8:
        return None
    period = high[:-1] + low[:-1]
    usual = float(np.median(period))
    share = high / usual
    if np.mean(np.abs(period / usual - 1) < 0.2) < 0.93:
        return None
    if np.any(np.minimum(np.abs(share - short), np.abs(share - 1 + short)) > 0.16):
        return None
    return "".join("1" if s > 0.5 else "0" for s in share)


def gaps(high: np.ndarray, low: np.ndarray, zero: float, one: float) -> str | None:
    """Bits sent as the length of the gap after a pulse of about half a millisecond."""
    low = low[:-1]                                  # the last pulse only ends the last bit
    if np.any(np.abs(high / 0.0005 - 1) > 0.5):
        return None
    far = np.minimum(np.abs(low / zero - 1), np.abs(low / one - 1))
    if not len(low) or np.any(far > 0.25):
        return None
    return "".join("1" if g > (zero + one) / 2 else "0" for g in low)


def _number(bits: str) -> int:
    return int(bits, 2)


def _signed(bits: str) -> int:
    return int(bits, 2) - (1 << len(bits) if bits[0] == "1" else 0)


def _again(rows: list[str], times: int) -> list[str]:
    """The rows that came that often. Two senders at a time can both get through."""
    return [row for row, count in Counter(rows).items() if count >= times]


Found = tuple[str, str, str, dict[str, Any]]        # type, who, bits (or ""), facts


def fixed(high: np.ndarray, low: np.ndarray) -> list[Found]:
    rows = []
    for h, g in split(high, low, 3 * float(np.median(high + low))):
        bits = widths(h[:24], np.r_[g[:23], 1.0], 0.25) if len(h) in (24, 25) else None
        if bits:
            rows.append(bits)
    return [("fixed code", f"{_number(row[:20]):05X}", row, {"button": _number(row[20:])})
            for row in _again(rows, 2) if len(set(row)) > 1]


def rolling(high: np.ndarray, low: np.ndarray) -> list[Found]:
    # the last one: the first often comes before the fob has looked at its battery
    for h, g in reversed(split(high, low, 2.6 * float(np.median(high + low)))):
        if not 66 <= len(h) <= 69:
            continue
        bits = widths(h, g, 1 / 3)
        if bits is None:
            continue
        sent = "".join("1" if b == "0" else "0" for b in bits)      # a short pulse is a 1
        serial = _number(sent[32:60][::-1])
        if serial in (0, 0xFFFFFFF):
            continue
        # the buttons come as S3, S0, S1, S2
        facts = {"button": _number(sent[60] + sent[63] + sent[62] + sent[61]),
                 "battery": "low" if sent[64] == "1" else "ok"}
        return [("rolling code", f"{serial:07X}", "", facts)]
    return []


def acurite(high: np.ndarray, low: np.ndarray) -> list[Found]:
    # 56 bits after four pulses of 0.6 ms
    out: list[Found] = []
    for at in range(len(high) - 59):
        if not np.all(np.abs(high[at:at + 4] / 0.0006 - 1) < 0.25):
            continue
        h = high[at + 4:at + 60]
        if np.any(h > 0.0005):
            continue
        bits = "".join("1" if x > 0.0003 else "0" for x in h)
        b = [_number(bits[i:i + 8]) for i in range(0, 56, 8)]
        if sum(b[:6]) & 255 != b[6] or b[2] & 0x3F != 4 or any(x.bit_count() & 1 for x in b[2:6]):
            continue
        heat = ((b[4] & 0x7F) << 7 | b[5] & 0x7F) / 10 - 100
        out.append(("sensor", f"Acurite {(b[0] & 0x3F) << 8 | b[1]}", bits, {
            "channel": "C?BA"[b[0] >> 6], "temperature": f"{heat:.1f} °C",
            "humidity": f"{b[3] & 0x7F} %", "battery": "ok" if b[2] & 0x40 else "low"}))
    return out


def _digest(data: list[int]) -> int:
    """The checksum of LaCrosse: a key, turned with every bit, added where the bit is 1."""
    out, key = 0, 0xF4
    for byte in reversed(data):
        for i in range(8):
            if byte >> i & 1:
                out ^= key
            key = key << 1 & 0xFF | (key >> 7) if key & 0x80 == 0 else (key << 1 & 0xFF) ^ 0x31
    return out


def lacrosse(high: np.ndarray, low: np.ndarray) -> list[Found]:
    # 40 bits after four pulses of 0.83 ms
    out: list[Found] = []
    for at in range(len(high) - 43):
        if not np.all(np.abs(high[at:at + 4] / 0.00083 - 1) < 0.25):
            continue
        h = high[at + 4:at + 44]
        if len(h) < 40 or np.any(h > 0.0006):
            continue
        bits = "".join("1" if x > 0.00031 else "0" for x in h)
        b = [_number(bits[i:i + 8]) for i in range(0, 40, 8)]
        if not any(b) or _digest(b[:4]) != b[4]:
            continue
        heat = (_number(bits[12:24]) - 500) / 10
        out.append(("sensor", f"LaCrosse {b[0]}", bits, {
            "channel": _number(bits[10:12]), "temperature": f"{heat:.1f} °C",
            "humidity": f"{b[3]} %", "battery": "low" if bits[8] == "1" else "ok"}))
    return out


def _weather(name: str, who: int, channel: str, heat: str, wet: str, battery: str,
             row: str) -> list[Found]:
    warm, damp = _signed(heat) / 10, _number(wet)
    if not -50 < warm < 80:
        return []
    facts = {"channel": _number(channel) + 1, "temperature": f"{warm:.1f} °C"}
    if 0 < damp <= 100:                             # some have no such sensor, or a checksum there
        facts["humidity"] = f"{damp} %"
    return [("sensor", f"{name} {who}", row,
             facts | {"battery": "ok" if battery == "1" else "low"})]


def nexus(high: np.ndarray, low: np.ndarray) -> list[Found]:
    rows = [gaps(h, g, 0.001, 0.002) for h, g in split(high, low, 0.003)]
    return [f for r in _again([r for r in rows if r and len(r) == 36], 3) if r[24:28] == "1111"
            for f in _weather("Nexus", _number(r[:8]), r[10:12], r[12:24], r[28:], r[8], r)]


def prologue(high: np.ndarray, low: np.ndarray) -> list[Found]:
    rows = [gaps(h, g, 0.002, 0.004) for h, g in split(high, low, 0.006)]
    return [f for r in _again([r[:36] for r in rows if r and len(r) in (36, 37)], 3)
            if _number(r[:4]) in (5, 9)
            for f in _weather("Prologue", _number(r[4:12]), r[14:16], r[16:28], r[28:], r[12], r)]


KINDS = (rolling, fixed, acurite, lacrosse, nexus, prologue)


class FobDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        self.freq = want["freq"] or center
        self._slice = Slice(rate, center, self.freq, "Key fobs")
        self._pulses = Pulses()
        self._told: dict[tuple[str, str, str], float] = {}
        self.bad = 0                                # most have no checksum to be wrong

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        x = self._slice(iq)
        return [] if x is None else self.feed(x)

    def feed(self, x: np.ndarray) -> list[dict[str, Any]]:
        out = []
        for at, high, low, loud in self._pulses(x):
            found = next((f for f in (kind(high, low) for kind in KINDS) if f), [])
            for name, who, bits, facts in found:
                key = (name, who, str(facts | {"battery": ""}))
                # A button held down goes on for as long as it is held: once is enough
                new = at - self._told.get(key, -9.0) > 1.0
                self._told[key] = at + float(high.sum() + low.sum())
                if new:
                    size = -(-len(bits) // 8)
                    raw = _number(bits.ljust(size * 8, "0")).to_bytes(size, "big") if bits else b""
                    out.append(packet(at, name, who, "", facts, self.freq,
                                      10 * float(np.log10(loud + 1e-20)), raw))
        self._told = {k: t for k, t in self._told.items() if self._pulses.seconds - t < 10}
        return out
