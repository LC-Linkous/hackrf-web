"""SAME: the data bursts before and after a NOAA weather alert. NWS Instruction 10-1712."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import re
from collections import Counter
from typing import Any

import numpy as np

from .narrow import RATE, Slice, Tones, Voice, packet

CHANNELS = tuple(162.4e6 + 25e3 * k for k in range(7))
SAMPLES = 92                                # 520.83 bits a second: 92.16 samples
MARK, SPACE = 2083.3, 1562.5
EVENTS = {"RWT": "Required weekly test", "RMT": "Required monthly test", "TOR": "Tornado warning",
          "TOA": "Tornado watch", "SVR": "Severe thunderstorm warning",
          "SVA": "Severe thunderstorm watch", "SVS": "Severe weather statement",
          "SPS": "Special weather statement", "FFW": "Flash flood warning",
          "FFA": "Flash flood watch", "FFS": "Flash flood statement", "FLW": "Flood warning",
          "FLA": "Flood watch", "FLS": "Flood statement", "WSW": "Winter storm warning",
          "WSA": "Winter storm watch", "BZW": "Blizzard warning", "HWW": "High wind warning",
          "HWA": "High wind watch", "HUW": "Hurricane warning", "HUA": "Hurricane watch",
          "TRW": "Tropical storm warning", "TRA": "Tropical storm watch",
          "CFW": "Coastal flood warning", "CFA": "Coastal flood watch", "SMW": "Special marine "
          "warning", "SQW": "Snow squall warning", "EWW": "Extreme wind warning",
          "TSW": "Tsunami warning", "TSA": "Tsunami watch", "FRW": "Fire warning",
          "CAE": "Child abduction emergency", "CEM": "Civil emergency message",
          "EVI": "Evacuate immediately", "DMO": "Practice or demonstration",
          "ADR": "Administrative message", "EAN": "National emergency", "NPT": "National test"}
STATES = dict(zip(
    "01 02 04 05 06 08 09 10 11 12 13 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 "
    "35 36 37 38 39 40 41 42 44 45 46 47 48 49 50 51 53 54 55 56 72".split(),
    "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ "
    "NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR".split(), strict=True))
HEADER = re.compile(r"ZCZC-[A-Z]{3}-([A-Z?]{3})((?:-\d{6}){1,31})\+(\d{4})-(\d{7})-(.{1,8})-")


def _pattern(text: str) -> str:
    return "".join(f"{ord(c):08b}"[::-1] for c in text)


class Channel:
    """One channel's audio in; alerts out, after the three copies of each have been compared."""

    def __init__(self) -> None:
        self._tones = Tones(MARK, SPACE, SAMPLES)
        self._soft = np.empty(0)
        self._before = 0
        self._copies: list[tuple[float, str]] = []
        self.bad = 0

    def feed(self, audio: np.ndarray) -> list[tuple[float, str]]:
        self._soft = np.concatenate([self._soft, self._tones(audio)])
        bit = RATE / (3125 / 6)
        longest = int(bit * 8 * 270)
        now = (self._before + len(self._soft)) / RATE
        done = 0
        start = _pattern("ZCZC-")
        for phase in range(0, SAMPLES, SAMPLES // 6):
            at = (phase + np.arange(int((len(self._soft) - phase) / bit)) * bit).astype(int)
            bits = ((self._soft[at] > 0).astype(np.uint8) + 48).tobytes().decode()
            k = bits.find(start)
            while k >= 0:
                text, end = self._follow(phase + k * bit)
                got = HEADER.match(text)
                when = (self._before + phase + k * bit) / RATE
                if got and not any(abs(when - t) < 0.1 for t, _ in self._copies):
                    self._copies.append((when, got[0]))
                if got:
                    done = max(done, end)
                k = bits.find(start, k + 8)
        keep = max(done, len(self._soft) - longest)
        self._soft, self._before = self._soft[keep:], self._before + keep
        out = []
        # Three copies, about a second apart. Tell it once the last has had its time.
        if self._copies and now - self._copies[-1][0] > 4.5:
            texts = [t for _, t in self._copies]
            size = Counter(map(len, texts)).most_common(1)[0][0]
            same = [t for t in texts if len(t) == size]
            best = "".join(Counter(c).most_common(1)[0][0] for c in zip(*same, strict=True))
            out.append((self._copies[0][0], best))
            self._copies = []
        return out


    def _follow(self, at: float) -> tuple[str, int]:
        """The letters from here on, keeping in step with a clock that may be a little off."""
        up, letters, bit = self._soft > 0, "", RATE / (3125 / 6)
        change = np.flatnonzero(up[1:] != up[:-1]) + 1
        for _ in range(268):
            byte = 0
            for k in range(8):
                if at + bit > len(up):
                    return letters, int(at)
                byte |= int(up[int(at)]) << k
                # the levels change half a bit after the middle of one
                near = int(np.searchsorted(change, at))
                if near < len(change) and change[near] < at + bit:
                    at += 0.15 * (change[near] - (at + bit / 2))
                at += bit
            if not 32 <= byte <= 126:
                break
            letters += chr(byte)
        return letters, int(at)


def read(text: str) -> tuple[str, str, dict[str, Any]]:
    """Station, event and the rest."""
    got = HEADER.match(text)
    assert got is not None
    event, places, lasts, issued, station = got.groups()
    where = [f"{STATES.get(p[1:3], p[1:3])} county {p[3:]}" if p[3:] != "000" else
             f"all of {STATES.get(p[1:3], p[1:3])}" for p in places[1:].split("-")]
    facts = {"for": "; ".join(where), "lasts": f"{int(lasts[:2])} h {lasts[2:]} min",
             "issued": f"day {int(issued[:3])}, {issued[3:5]}:{issued[5:]} UTC"}
    return station.strip(), EVENTS.get(event, event), facts


class SameDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        self.bad = 0
        self._slice = Slice(rate, center, 162.475e6, "Weather radio")
        self._channels = [(f, Voice(f - 162.475e6, 7.5e3, "fm"), Channel()) for f in CHANNELS]

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        x = self._slice(iq)
        out: list[dict[str, Any]] = []
        for freq, voice, channel in self._channels if x is not None else ():
            assert x is not None
            for at, text in channel.feed(voice(x)):
                station, event, facts = read(text)
                out.append(packet(at, event, station, "", facts, freq, voice.level,
                                  text.encode()))
        return out
