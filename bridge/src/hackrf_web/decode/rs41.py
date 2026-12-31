"""Weather balloons: Vaisala RS41 radiosondes, 400 to 406 MHz.

The format is known from the work of the radiosonde hobbyists (rs1729/RS). There is
an error correction in it too, which is not used here: a block that is damaged is
left out.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import binascii
import math
import struct
from typing import Any

import numpy as np

from .narrow import RATE, Levels, Once, Phases, Slice, Voice, packet

BITS = 4800
FRAME = 320                                 # bytes; 518 with extra instruments
HEADER = "0000100001101101010100111000100001000100011010010100100000011111"
MASK = bytes.fromhex("96833e51b14908983205590ef944c6262160c2ea795d6da15469470cdce85cf1"
                     "f776827f0799a22c937c3063f5102e61d0bcb4b606aaf423786e3baebf7b4cc1")
A, E2 = 6378137.0, 6.69437999014e-3         # the WGS84 ellipsoid


def _block(frame: bytes, at: int, kind: int) -> bytes | None:
    """A block's contents, if it is of this kind and its checksum is right."""
    if frame[at] != kind:
        return None
    size = frame[at + 1]
    data = frame[at + 2:at + 2 + size]
    if binascii.crc_hqx(data, 0xFFFF) != int.from_bytes(frame[at + 2 + size:at + 4 + size],
                                                        "little"):
        return None
    return data


def _place(x: float, y: float, z: float) -> tuple[float, float, float]:
    """Latitude, longitude and height from the centre-of-the-earth coordinates of GPS."""
    lon, p = math.atan2(y, x), math.hypot(x, y)
    lat = math.atan2(z, p * (1 - E2))
    for _ in range(5):
        n = A / math.sqrt(1 - E2 * math.sin(lat) ** 2)
        lat = math.atan2(z + E2 * n * math.sin(lat), p)
    n = A / math.sqrt(1 - E2 * math.sin(lat) ** 2)
    return math.degrees(lat), math.degrees(lon), p / math.cos(lat) - n


def read(frame: bytes) -> tuple[str, dict[str, Any]] | None:
    """Serial number and position; None if not even the number is readable."""
    status = _block(frame, 0x39, 0x79)
    if status is None or len(status) < 11:
        return None
    who = status[2:10].decode("ascii", "replace").strip("\0 ")
    facts: dict[str, Any] = {"frame": int.from_bytes(status[:2], "little"),
                             "battery": f"{status[10] / 10:g} V"}
    fix = _block(frame, 0x112, 0x7B)
    if fix is not None and len(fix) > 18:
        *pos, vx, vy, vz = struct.unpack("<3i3h", fix[:18])
        if any(pos):
            lat, lon, high = _place(*(v / 100 for v in pos))
            f, m = math.radians(lat), math.radians(lon)
            v = [k / 100 for k in (vx, vy, vz)]
            north = -(v[0] * math.cos(m) + v[1] * math.sin(m)) * math.sin(f) + v[2] * math.cos(f)
            east = -v[0] * math.sin(m) + v[1] * math.cos(m)
            up = (v[0] * math.cos(m) + v[1] * math.sin(m)) * math.cos(f) + v[2] * math.sin(f)
            facts |= {"position": f"{lat:.5f}, {lon:.5f}", "altitude": f"{high:.0f} m",
                      "climb": f"{up:.1f} m/s", "speed": f"{math.hypot(north, east):.1f} m/s",
                      "satellites": fix[18]}
    return who, facts


class Frames:
    """The demodulated signal in, frames out."""

    def __init__(self) -> None:
        samples = RATE // BITS
        self._levels = Levels(samples, 100)
        self._phases = Phases(samples, FRAME * 8 + 64)
        self._once = Once(0.05)
        self.bad = 0

    def feed(self, x: np.ndarray) -> list[tuple[float, bytes, str, dict[str, Any]]]:
        ph, out = self._phases, []
        ph.feed(self._levels(x))
        for i in range(len(ph.bits)):
            for flip in (False, True):
                bits = ph.bits[i].translate({48: 49, 49: 48}) if flip else ph.bits[i]
                at = bits.find(HEADER)
                if at < 0:
                    continue
                if len(bits) < at + FRAME * 8:
                    ph.drop(i, at)
                    break
                raw = np.packbits(np.frombuffer(bits[at:at + FRAME * 8].encode(), np.uint8) - 48,
                                  bitorder="little").tobytes()
                frame = bytes(b ^ MASK[k % 64] for k, b in enumerate(raw))
                got, when = read(frame), ph.time(i, at)
                if got is not None and self._once(when, frame[0x39:0x65]):
                    out.append((when, frame, *got))
                ph.drop(i, at + FRAME * 8)
                break
            else:
                ph.drop(i, max(0, len(ph.bits[i]) - 64))
        return out


class SondeDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        self.freq = want["freq"] or 403e6
        self._slice = Slice(rate, center, self.freq, "A weather balloon")
        self._voice, self._frames = Voice(0, 8e3, "fm"), Frames()

    @property
    def bad(self) -> int:
        return self._frames.bad

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        x = self._slice(iq)
        return [] if x is None else [
            packet(at, "RS41", who, "", facts, self.freq, self._voice.level, frame[0x39:])
            for at, frame, who, facts in self._frames.feed(self._voice(x))]
