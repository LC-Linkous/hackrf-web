"""AIS: ships, on 161.975 and 162.025 MHz. ITU-R M.1371."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Any

import numpy as np

from .narrow import RATE, Hdlc, Levels, Slice, Voice, packet

CHANNELS = (161.975e6, 162.025e6)
BITS = 9600
STATUS = ("under way", "at anchor", "not under command", "restricted", "constrained by draught",
          "moored", "aground", "fishing", "sailing")
KINDS = {3: "special craft", 4: "high-speed craft", 6: "passenger", 7: "cargo", 8: "tanker"}


class _Fields:
    def __init__(self, data: bytes) -> None:
        self.bits = "".join(f"{b:08b}" for b in data)

    def u(self, first: int, count: int) -> int:
        return int(self.bits[first:first + count].ljust(count, "0"), 2)

    def i(self, first: int, count: int) -> int:
        v = self.u(first, count)
        return v - (1 << count) if v >> (count - 1) else v

    def text(self, first: int, letters: int) -> str:
        codes = (self.u(first + 6 * k, 6) for k in range(letters))
        return "".join(chr(c + 64 if c < 32 else c) for c in codes).split("@")[0].strip()


def _place(f: _Fields, lon: int, facts: dict[str, Any]) -> None:
    x, y = f.i(lon, 28) / 600000, f.i(lon + 28, 27) / 600000
    if abs(x) <= 180 and abs(y) <= 90:
        facts["position"] = f"{y:.5f}, {x:.5f}"


def _motion(f: _Fields, speed: int, course: int, facts: dict[str, Any]) -> None:
    if f.u(speed, 10) < 1023:
        facts["speed"] = f"{f.u(speed, 10) / 10:g} kt"
    if f.u(course, 12) < 3600:
        facts["course"] = f"{f.u(course, 12) / 10:g}°"


def _kind(code: int) -> str | None:
    return {30: "fishing", 31: "towing", 36: "sailing", 37: "pleasure craft", 50: "pilot",
            51: "search and rescue", 52: "tug"}.get(code) or KINDS.get(code // 10)


def read(data: bytes) -> tuple[str, str, str, dict[str, Any]]:
    """Type, MMSI, name and what else a message says."""
    f = _Fields(data)
    kind, who, name = f.u(0, 6), f"{f.u(8, 30):09d}", ""
    facts: dict[str, Any] = {}
    label = f"message {kind}"
    if kind in (1, 2, 3):
        label = "position"
        if f.u(38, 4) < len(STATUS):
            facts["status"] = STATUS[f.u(38, 4)]
        _place(f, 61, facts)
        _motion(f, 50, 116, facts)
    elif kind == 4:
        label = "base station"
        _place(f, 79, facts)
    elif kind == 5:
        label, name = "voyage", f.text(112, 20)
        for k, v in (("callsign", f.text(70, 7)), ("kind", _kind(f.u(232, 8))),
                     ("to", f.text(302, 20))):
            if v:
                facts[k] = v
        size = f.u(240, 9) + f.u(249, 9)
        if size:
            facts["length"] = f"{size} m"
        if f.u(294, 8):
            facts["draught"] = f"{f.u(294, 8) / 10:g} m"
    elif kind in (18, 19):
        label = "position (class B)"
        _place(f, 57, facts)
        _motion(f, 46, 112, facts)
        if kind == 19:
            name = f.text(143, 20)
    elif kind == 21:
        label, name = "navigation aid", f.text(43, 20)
        _place(f, 164, facts)
    elif kind == 24:
        label = "static data (class B)"
        if f.u(38, 2) == 0:
            name = f.text(40, 20)
        elif f.text(90, 7):
            facts["callsign"] = f.text(90, 7)
    return label, who, name, facts


class AisDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        self.bad = 0
        self._slice = Slice(rate, center, 162e6, "AIS")
        samples = RATE // BITS
        self._channels = [(f, Voice(f - 162e6, 9e3, "fm"), Levels(samples), Hdlc(samples, 140, 11))
                          for f in CHANNELS]
        self._names: dict[str, str] = {}

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        x = self._slice(iq)
        out: list[dict[str, Any]] = []
        for freq, voice, levels, frames in self._channels if x is not None else ():
            assert x is not None
            for at, data in frames.feed(levels(voice(x))):
                # on the air each byte goes least significant bit first
                kind, who, name, facts = read(data)
                if name:
                    self._names[who] = name
                out.append(packet(at, kind, who, self._names.get(who, ""), facts, freq,
                                  voice.level, data))
        return out
