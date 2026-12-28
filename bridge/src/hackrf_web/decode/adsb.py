"""ADS-B and the other Mode S messages of aircraft, at 1090 MHz.

Pulses of half a microsecond, so all the demodulator needs is the power in each.
The formulas are in "The 1090 Megahertz Riddle" (J. Sun, TU Delft).
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import math
from typing import Any

import numpy as np

from ..channel import Channel
from ..params import BridgeError

FREQ = 1090e6
CHIP_RATE = 2_000_000                       # two chips to a bit
LONG, SHORT = 112, 56                       # bits
SPAN = 16 + 2 * LONG                        # chips, with the preamble
HIGH, LOW = [0, 2, 7, 9], [1, 3, 4, 5, 6, 8, 10, 11, 12, 13, 14, 15]
REMEMBER = 60.0                             # seconds an address is believed without a checksum
PAIR = 10.0                                 # seconds between the two halves of a position
LETTERS = "#ABCDEFGHIJKLMNOPQRSTUVWXYZ##### ###############0123456789######"


def _remainders(bits: int) -> np.ndarray:
    """What each bit adds to the checksum: one row of 24 for each bit."""
    out = np.zeros((bits, 24), np.uint8)
    for i in range(bits):
        r = 1 << (bits - 1 - i)
        for k in range(bits - 1, 23, -1):
            if r >> k & 1:
                r ^= 0x1FFF409 << (k - 24)
        out[i] = [r >> (23 - j) & 1 for j in range(24)]
    return out


_LONG, _SHORT = _remainders(LONG), _remainders(SHORT)
_WEIGHT = 1 << np.arange(23, -1, -1)


def remainder(bits: np.ndarray) -> np.ndarray:
    """Checksum over messages, one in each row. 0 is right, for a message that names its sender."""
    table = _LONG if bits.shape[1] == LONG else _SHORT
    left: np.ndarray = (bits.astype(np.int32) @ table % 2) @ _WEIGHT
    return left


def _zones(lat: float) -> int:
    """How many longitude zones there are at this latitude."""
    if abs(lat) >= 87:
        return 1 if abs(lat) > 87 else 2
    a = 1 - math.cos(math.pi / 30)
    return int(2 * math.pi / math.acos(1 - a / math.cos(math.radians(lat)) ** 2))


def position(even: tuple[int, int], odd: tuple[int, int], newest_odd: bool
             ) -> tuple[float, float] | None:
    """Latitude and longitude from an even and an odd message; None if they don't match."""
    (y0, x0), (y1, x1) = even, odd
    j = math.floor((59 * y0 - 60 * y1) / 2 ** 17 + 0.5)
    lat0, lat1 = 6 * (j % 60 + y0 / 2 ** 17), 360 / 59 * (j % 59 + y1 / 2 ** 17)
    lat0, lat1 = (v - 360 if v >= 270 else v for v in (lat0, lat1))
    if not (-90 <= lat0 <= 90 and -90 <= lat1 <= 90) or _zones(lat0) != _zones(lat1):
        return None
    lat, x = (lat1, x1) if newest_odd else (lat0, x0)
    zones = _zones(lat)
    n = max(zones - newest_odd, 1)
    m = math.floor((x0 * (zones - 1) - x1 * zones) / 2 ** 17 + 0.5)
    lon = 360 / n * (m % n + x / 2 ** 17)
    return lat, lon - 360 if lon >= 180 else lon


def _altitude(code: int) -> int | None:
    """Feet, from 12 bits. The old 100 ft code (Q = 0) is left out."""
    return ((code >> 5 << 4) | (code & 15)) * 25 - 1000 if code & 16 else None


def _squawk(code: int) -> str:
    b = [code >> (12 - i) & 1 for i in range(13)]       # C1 A1 C2 A2 C4 A4 X B1 D1 B2 D2 B4 D4
    return "".join(str(4 * b[i] + 2 * b[j] + b[k])
                   for i, j, k in ((5, 3, 1), (11, 9, 7), (4, 2, 0), (12, 10, 8)))


class Aircraft:
    def __init__(self) -> None:
        self.heard = -1e9
        self.callsign = ""
        self.halves: dict[bool, tuple[float, tuple[int, int]]] = {}


class AdsbDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        if rate < 8e6 or rate % CHIP_RATE:         # below that the pulses blur into each other
            raise BridgeError("unsupported", "ADS-B needs a sample rate of 8 MHz or more, in "
                                             "steps of 2 MHz")
        if abs(FREQ - center) > rate / 2 - 0.8e6:
            raise BridgeError("bad_request", "ADS-B is at 1090 MHz, and that is not in the span")
        per_chip = round(rate / CHIP_RATE)
        factor = next(k for k in range(1, per_chip + 1)
                      if per_chip % k == 0 and per_chip // k <= 5)
        self.cut = Channel(rate, FREQ - center, factor, 1.8e6, 3.5e6)
        self.rate, self.k = self.cut.rate, per_chip // factor
        self.bad = 0
        self._failed = -1.0                         # when a checksum was wrong last
        self.aircraft: dict[str, Aircraft] = {}
        self._kept = np.empty(0)
        self._seen = 0
        self._after = 0                             # nothing new starts before this sample

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        x = self.cut(iq)
        power = np.concatenate([self._kept, x.real.astype(float) ** 2 + x.imag.astype(float) ** 2])
        k, need = self.k, SPAN * self.k
        n = len(power) - need - k                   # starts that are complete
        if n <= 0:
            self._kept = power
            return []
        total = np.concatenate([[0.0], np.cumsum(power)])
        chip = (total[k:] - total[:-k]) / k         # power of the chip that starts here
        high = np.stack([chip[j * k:j * k + n] for j in HIGH])
        low = sum(chip[j * k:j * k + n] for j in LOW) / len(LOW)
        starts = np.flatnonzero((high.min(axis=0) > 2 * low) & (high.mean(axis=0) > 4 * low))
        out = []
        if len(starts):
            at = starts[:, None] + k * (16 + 2 * np.arange(LONG))
            bits = (chip[at] > chip[at + k]).astype(np.uint8)
            left_long, left_short = remainder(bits), remainder(bits[:, :SHORT])
            kinds = bits[:, :5] @ (16, 8, 4, 2, 1)
            for i, s in enumerate(starts):
                if self._seen + s < self._after:
                    continue
                long = kinds[i] >= 16
                got = self._message(int(kinds[i]), bits[i, :LONG if long else SHORT],
                                    int((left_long if long else left_short)[i]),
                                    (self._seen + int(s)) / self.rate)
                if got is not None:
                    self._after = self._seen + int(s) + (16 + 2 * (LONG if long else SHORT)) * k
                    got["level"] = 10 * float(np.log10(high[:, s].mean() + 1e-20))
                    out.append(got)
        self._seen += n
        self._kept = power[n:]
        return out

    def _message(self, kind: int, bits: np.ndarray, left: int, now: float
                 ) -> dict[str, Any] | None:
        raw = np.packbits(bits).tobytes()
        if kind in (11, 17, 18):                    # names its sender; the checksum must be right
            if left:
                # The same message is tried at a few neighbouring samples: count it once.
                if kind == 17 and now - self._failed > 120e-6:
                    self.bad, self._failed = self.bad + 1, now
                return None
            if now - self._failed < 120e-6:
                self.bad, self._failed = self.bad - 1, -1.0
            who = raw[1:4].hex().upper()
        elif kind in (0, 4, 5, 16, 20, 21):         # the address is folded into the checksum:
            who = f"{left:06X}"                     # believe it only if we know it already
            if now - self.aircraft.get(who, Aircraft()).heard > REMEMBER:
                return None
        else:
            return None
        plane = self.aircraft.setdefault(who, Aircraft())
        plane.heard = now
        if len(self.aircraft) > 5000:
            self.aircraft = {a: p for a, p in self.aircraft.items() if now - p.heard < REMEMBER}
        what, facts = self._read(kind, int.from_bytes(raw, "big"), len(bits), plane, now)
        return {"at": now, "type": what, "who": who, "name": plane.callsign, "freq": FREQ,
                "info": ", ".join(f"{v}" if k in ("callsign", "position") else f"{k} {v}"
                                  for k, v in facts.items()),
                "facts": facts, "raw": raw.hex()}

    def _read(self, kind: int, word: int, size: int, plane: Aircraft, now: float
              ) -> tuple[str, dict[str, Any]]:
        def field(first: int, count: int) -> int:           # bits are counted from 1
            return word >> (size - first - count + 1) & ((1 << count) - 1)

        if kind == 11:
            return "all-call reply", {}
        if kind in (5, 21):
            return "identity reply", {"squawk": _squawk(field(20, 13))}
        if kind in (0, 4, 16, 20):
            code = field(20, 13)                            # one more bit in it: M, for metres
            feet = _altitude(code >> 7 << 6 | code & 63) if not code & 64 else None
            return "altitude reply", {} if feet is None else {"altitude": f"{feet} ft"}
        if kind == 18 and field(6, 3) not in (0, 1, 6):
            return "extended squitter", {}
        code = field(33, 5)
        if 1 <= code <= 4:
            plane.callsign = "".join(LETTERS[field(41 + 6 * i, 6)] for i in range(8)).strip("# ")
            return "identification", {"callsign": plane.callsign}
        if 5 <= code <= 8:
            return "on the ground", {}
        if 9 <= code <= 18 or 20 <= code <= 22:
            facts: dict[str, Any] = {}
            feet = _altitude(field(41, 12)) if code <= 18 else None
            if feet is not None:
                facts["altitude"] = f"{feet} ft"
            odd = bool(field(54, 1))
            plane.halves[odd] = (now, (field(55, 17), field(72, 17)))
            other = plane.halves.get(not odd)
            if other is not None and now - other[0] < PAIR:
                at = position(plane.halves[False][1], plane.halves[True][1], odd)
                if at is not None:
                    facts["position"] = f"{at[0]:.4f}, {at[1]:.4f}"
            return "position", facts
        if code == 19 and field(38, 3) in (1, 2):
            east, north = field(47, 10) - 1, field(58, 10) - 1
            if min(east, north) < 0:
                return "velocity", {}
            scale = 4 if field(38, 3) == 2 else 1
            east, north = (-v * scale if west else v * scale
                           for v, west in ((east, field(46, 1)), (north, field(57, 1))))
            facts = {"speed": f"{math.hypot(east, north):.0f} kt",
                     "track": f"{math.degrees(math.atan2(east, north)) % 360:.0f}°"}
            climb = field(70, 9)
            if climb:
                facts["climb"] = f"{(climb - 1) * 64 * (-1 if field(69, 1) else 1)} ft/min"
            return "velocity", facts
        return {19: "airspeed", 28: "status", 29: "target state", 31: "operational status"}.get(
            code, f"type {code}"), {}
