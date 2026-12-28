"""ACARS: text messages between aircraft and airlines, AM around 131 MHz. ARINC 618."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Any

import numpy as np
from sdr_dsp.core import design_iir
from sdr_dsp.stream import StreamingIIR

from .narrow import RATE, REACH, Once, Phases, Slice, Tones, Voice, packet

CHANNELS = (129.125e6, 130.025e6, 130.425e6, 130.45e6, 131.125e6, 131.45e6, 131.475e6, 131.525e6,
            131.55e6, 131.725e6, 131.825e6, 136.7e6, 136.75e6, 136.8e6)
START = "".join(f"{b:08b}"[::-1] for b in (0x16, 0x16, 0x01))      # SYN SYN SOH, as sent
LONGEST = 260                               # characters


def crc(data: bytes) -> int:
    reg = 0
    for byte in data:
        reg ^= byte
        for _ in range(8):
            reg = (reg >> 1) ^ (0x8408 if reg & 1 else 0)
    return reg


class Channel:
    """One channel's audio in, messages out."""

    def __init__(self) -> None:
        samples = RATE // 2400
        # The carrier is a constant here, and half a wave of 1200 Hz is not blind to that.
        self._carrier = StreamingIIR(design_iir(RATE, 300.0, order=2, btype="highpass"))
        self._tones = Tones(2400, 1200, samples)
        self._phases = Phases(samples, (LONGEST + 8) * 8, tries=10)
        self._last = [0] * 10
        self._raw = Phases(samples, 0, tries=10)
        self._once = Once(0.05)
        self.bad = 0

    def feed(self, audio: np.ndarray) -> list[tuple[float, bytes]]:
        raw, ph, out = self._raw, self._phases, []
        raw.feed(self._tones(self._carrier(audio)))
        for i, new in enumerate(raw.bits):
            if not new:
                continue
            # 2400 Hz: the same bit again. 1200 Hz: the other one.
            change = 49 - np.frombuffer(new.encode(), np.uint8).astype(int)
            level = (self._last[i] + np.cumsum(change)) % 2
            self._last[i] = int(level[-1])
            raw.drop(i, len(new))
            ph.bits[i] += (level.astype(np.uint8) + 48).tobytes().decode()
            out += self._look(i)
        return out

    def _look(self, i: int) -> list[tuple[float, bytes]]:
        ph, out, done = self._phases, [], 0
        for flip in (False, True):                  # which level is a 1 is not known
            bits = ph.bits[i].translate({48: 49, 49: 48}) if flip else ph.bits[i]
            at = bits.find(START)
            while at >= 0:
                body = bits[at + len(START):]
                data = np.packbits(np.frombuffer(body[:len(body) // 8 * 8].encode(), np.uint8)
                                   - 48, bitorder="little").tobytes()
                end = next((k for k, b in enumerate(data) if b & 127 in (3, 23) and k >= 12), None)
                if (end is None or len(data) < end + 3) and len(data) < LONGEST:
                    break                           # the rest is still to come
                if end is not None and len(data) >= end + 3:
                    if crc(data[:end + 3]) == 0:
                        when = ph.time(i, at)
                        if self._once(when, data[:end + 3]):
                            out.append((when, data[:end + 1]))
                        done = max(done, at + 8 * end)
                at = bits.find(START, at + 8)
        ph.drop(i, done)
        return out


def read(data: bytes) -> tuple[str, str, dict[str, Any]]:
    """Registration, flight and the rest of a message (with its parity bits)."""
    text = bytes(b & 127 for b in data).decode("ascii", "replace")
    who = text[1:8].strip(". ")
    facts: dict[str, Any] = {"label": text[9:11].replace("\x7f", "d")}
    flight, body = "", text[12:-1].lstrip("\x02")
    if text[11:12].isdigit() and len(body) >= 10:       # from the aircraft: number, flight
        flight, body = body[4:10].strip(), body[10:]
        facts["flight"] = flight
    body = " ".join("".join(c if c.isprintable() else " " for c in body).split())
    if body:
        facts["says"] = body
    return who, flight, facts


class AcarsDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        middle = want["freq"] or 131.5e6
        self._slice = Slice(rate, center, middle, "ACARS")
        freqs = [f for f in CHANNELS if abs(f - middle) <= REACH - 8e3] or [middle]
        self._channels = [(f, Voice(f - middle, 4.5e3, "am"), Channel()) for f in freqs]

    @property
    def bad(self) -> int:
        return sum(c.bad for _, _, c in self._channels)

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        x = self._slice(iq)
        out: list[dict[str, Any]] = []
        for freq, voice, channel in self._channels if x is not None else ():
            assert x is not None
            for at, data in channel.feed(voice(x)):
                who, flight, facts = read(data)
                out.append(packet(at, "message", who, flight, facts, freq, voice.level, data))
        return out
