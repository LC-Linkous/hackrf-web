"""Zigbee, Thread and other IEEE 802.15.4 networks at 2.4 GHz, channels 11 to 26."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import binascii
from typing import Any

import numpy as np
from sdr_dsp import find_bursts, instantaneous_frequency

from ..channel import Channel
from ..params import BridgeError
from .narrow import packet

CHANNELS = {n: 2405e6 + 5e6 * (n - 11) for n in range(11, 27)}
CHIP_RATE = 2_000_000
STANDS_OUT = 10.0                           # dB over the noise in the channel
SHORTEST, LONGEST = 300e-6, 4.4e-3          # seconds
FRAMES = ("beacon", "data", "acknowledgement", "command")
FIRST = "11011001110000110101001000101110"  # the 32 chips of symbol 0; the others follow from it


def _chips(symbol: int) -> list[int]:
    turned = FIRST[-4 * (symbol & 7):] + FIRST[:-4 * (symbol & 7)] if symbol & 7 else FIRST
    chips = [int(c) for c in turned]
    if symbol & 8:                          # the Q chips the other way up
        chips = [c ^ (i & 1) for i, c in enumerate(chips)]
    return chips


def _turns(chips: list[int]) -> np.ndarray:
    """Which way the phase turns from each chip to the next: +1 or -1."""
    c = [2 * v - 1 for v in chips]
    return np.array([c[i] * c[i + 1] * (1 if i & 1 == 0 else -1) for i in range(len(c) - 1)], float)


SYMBOLS = np.array([np.append(_turns(_chips(s)), 0) for s in range(16)])
SYNC = np.concatenate([_turns(_chips(0) + _chips(0) + _chips(7) + _chips(10)), [0]])


def read(frame: bytes) -> tuple[str, str, dict[str, Any]]:
    """Type, sender and facts from the MAC header, which is never encrypted."""
    control = int.from_bytes(frame[:2], "little")
    kind = FRAMES[control & 7] if control & 7 < 4 else f"type {control & 7}"
    facts: dict[str, Any] = {}
    to, sender, short = control >> 10 & 3, control >> 14 & 3, control >> 6 & 1
    new = control >> 12 & 3 == 2                    # the frames of 2015 have other rules
    numbered = not (new and control >> 8 & 1)
    at, who, network = 3 if numbered else 2, "", ""
    own = {"to": to and not (new and short and (to == 3 and sender == 3 or not sender)),
           "from": not (to and short) and not (new and (short or to == 3 and sender == 3))}
    if new and short and not to and not sender:     # only the network
        network, at = f"{int.from_bytes(frame[at:at + 2], 'little'):04X}", at + 2
    for name, mode in (("to", to), ("from", sender)):
        if not mode:
            continue
        if own[name]:
            network = f"{int.from_bytes(frame[at:at + 2], 'little'):04X}"
            at += 2
        size = 2 if mode == 2 else 8
        address = frame[at:at + size][::-1].hex().upper()
        at += size
        if name == "from":
            who = address
        else:
            facts["to"] = "everyone" if address == "FFFF" else address
    if network:
        facts["network"] = network
    if kind != "acknowledgement":
        if numbered:
            facts["number"] = frame[2]
        if control >> 3 & 1:
            facts["security"] = "on"
        if len(frame) > at:
            facts["bytes"] = len(frame) - at
    return kind, who, facts


class _OneChannel:
    def __init__(self, rate: float, offset: float, number: int) -> None:
        self.number, self.freq = number, CHANNELS[number]
        self._cut = Channel(rate, offset, round(rate / 4e6), 1.2e6, 1.95e6)
        self._x = np.empty(0, np.complex64)
        self._seen = 0
        self.bad = 0

    def samples(self, block: np.ndarray) -> list[dict[str, Any]]:
        x = np.concatenate([self._x, self._cut(block)])
        size = np.abs(x)
        floor = float(np.median(size)) or 1e-12
        out, keep = [], max(0, len(x) - 16)
        for a, b in find_bursts(x, threshold=floor * 10 ** (STANDS_OUT / 20), min_gap=16,
                                min_len=int(SHORTEST * 4e6)):
            if b >= len(x) - 32:
                if b - a < LONGEST * 4e6:
                    keep = max(0, a - 16)
                continue
            if b - a > LONGEST * 4e6:
                continue
            frame = self._frame(x[max(0, a - 16):b + 16])
            if frame is not None:
                kind, who, facts = read(frame)
                out.append(packet((self._seen + a) / 4e6, kind, who, "",
                                  {**facts, "channel": self.number}, self.freq,
                                  10 * float(np.log10(np.mean(size[a:b] ** 2) + 1e-20)), frame))
        self._seen += keep
        self._x = x[keep:]
        return out

    def _frame(self, burst: np.ndarray) -> bytes | None:
        turn = instantaneous_frequency(burst)
        turn = np.clip(turn - np.median(turn[32:-32]), -1.2, 1.2)
        both = turn[1:] + turn[:-1]                 # over one chip, which is two samples
        best: tuple[float, int, np.ndarray] = (0.0, 0, both)
        for phase in (0, 1):
            soft = both[phase::2]
            if len(soft) < len(SYNC):
                return None
            match = np.correlate(soft[:400 + len(SYNC)], SYNC, mode="valid")
            k = int(np.argmax(match))
            if match[k] > best[0]:
                best = float(match[k]), k, soft
        score, k, soft = best
        if score < 0.45 * np.abs(soft[k:k + len(SYNC)]).sum():
            return None
        body = soft[k + len(SYNC):]
        body = body[:len(body) // 32 * 32].reshape(-1, 32)
        nibbles = np.argmax(body @ SYMBOLS.T, axis=1)
        if len(nibbles) < 2:
            return None
        length = int(nibbles[0] | nibbles[1] << 4) & 127
        if length < 5 or len(nibbles) < 2 + 2 * length:
            return None
        data = (nibbles[2:2 + 2 * length:2] | nibbles[3:3 + 2 * length:2] << 4).astype(
            np.uint8).tobytes()
        if _crc(data):
            self.bad += 1
            return None
        return data[:-2]


def _crc(data: bytes) -> int:
    """0 over a frame with its checksum, if that is right."""
    mirrored = bytes(int(f"{b:08b}"[::-1], 2) for b in data)
    return binascii.crc_hqx(mirrored, 0)


class ZigbeeDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        if rate % 4e6:
            raise BridgeError("unsupported", "Zigbee needs a sample rate that is a multiple of "
                                             "4 MHz")
        self.channels = [_OneChannel(rate, f - center, n) for n, f in CHANNELS.items()
                         if abs(f - center) <= rate / 2 - 1.3e6
                         and want["freq"] in (None, f)]
        if not self.channels:
            raise BridgeError("bad_request", "Zigbee's channels are every 5 MHz from 2405 to 2480 "
                                             "MHz, and none of them is in the span")

    @property
    def bad(self) -> int:
        return sum(c.bad for c in self.channels)

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        return [p for c in self.channels for p in c.samples(iq)]
