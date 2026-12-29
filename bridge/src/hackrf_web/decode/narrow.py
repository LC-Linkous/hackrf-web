"""What the narrow protocols share: a slice of the span, its channels, bits and frames."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Any

import numpy as np
from sdr_dsp.core import am_demod, power_dbfs
from sdr_dsp.stream import StreamingFIR, StreamingFMDemod, StreamingMixer, StreamingResampler

from ..channel import Channel, Step, down
from ..params import BridgeError

SLICE = 250_000             # samples a second of the slice that all channels are cut from
REACH = 110e3               # Hz to each side of its middle
RATE = 48_000               # samples a second in one channel
FLAG = "01111110"


class Slice:
    """250 kHz around one frequency, handed on a tenth of a second at a time."""

    def __init__(self, rate: float, center: float, freq: float, what: str) -> None:
        if rate % SLICE:
            raise BridgeError("unsupported", f"{what} needs a sample rate that is a multiple of "
                                             "250 kHz")
        if abs(freq - center) > rate / 2 - 125e3:
            raise BridgeError("bad_request", f"{what} at {freq / 1e6:g} MHz is not in the span")
        self._cut = Channel(rate, freq - center, round(rate / SLICE), REACH, 124e3)
        self._parts: list[np.ndarray] = []
        self._have = 0
        self.given = 0                              # samples handed on

    def __call__(self, block: np.ndarray) -> np.ndarray | None:
        part = self._cut(block)
        self._parts.append(part)
        self._have += len(part)
        if self._have < SLICE // 10:
            return None
        out = np.concatenate(self._parts)
        self.given += len(out)
        self._parts, self._have = [], 0
        return out


class Voice:
    """One channel of a slice: shifted, filtered and demodulated, 48,000 samples a second."""

    def __init__(self, offset: float, half: float, kind: str) -> None:
        self._shift = StreamingMixer(SLICE, -offset)
        # to 50,000 first: the long filter and the odd ratio then see a fifth of the samples
        self._steps: list[Step] = [*down(SLICE, 5, half, 50e3 - half),
                                   down(50e3, 1, half, half + 6e3)[0],
                                   StreamingResampler(RATE, 50_000)]
        self._fm = StreamingFMDemod(RATE, 1000.0) if kind == "fm" else None     # kHz, or AM
        self.level = -200.0

    def __call__(self, x: np.ndarray) -> np.ndarray:
        x = self._shift(x)
        for step in self._steps:
            x = step(x)
        self.level = power_dbfs(x)
        out: np.ndarray = self._fm(x) if self._fm is not None else am_demod(x, dc_block=False)
        return out


class Tones:
    """Which of two tones is louder, over the length of one bit: positive for the first."""

    def __init__(self, first: float, second: float, samples: int) -> None:
        self._mix = [StreamingMixer(RATE, -f) for f in (first, second)]
        self._sum = [StreamingFIR(np.ones(samples) / samples) for _ in range(2)]

    def __call__(self, audio: np.ndarray) -> np.ndarray:
        a, b = (np.abs(s(m(audio))) for m, s in zip(self._mix, self._sum, strict=True))
        out: np.ndarray = a - b
        return out


class Levels:
    """The two levels of a frequency-shift signal, smoothed, around their own mean."""

    def __init__(self, samples: float, mean_bits: int = 48) -> None:
        n = max(2, int(samples * 3 / 5))
        self._smooth = StreamingFIR(np.ones(n) / n)
        m = int(samples * mean_bits)
        self._mean = StreamingFIR(np.ones(m) / m)
        self._wait = np.zeros(m // 2)

    def __call__(self, x: np.ndarray) -> np.ndarray:
        x = np.clip(x, -10, 10)                     # clicks between transmissions
        late = np.concatenate([self._wait, x])
        self._wait = late[len(x):]
        out: np.ndarray = self._smooth(late[:len(x)] - self._mean(x))
        return out


class Phases:
    """Turns a continuous signal into strings of bits, sampled at several places in the bit.

    No clock to lock: a frame that is right at one of them has a good checksum.
    """

    def __init__(self, samples: float, keep: int, tries: int = 5) -> None:
        self.samples, self.keep = samples, keep     # keep: bits to hold on to, for a long frame
        self.starts = [int(i * samples / tries) for i in range(tries)]
        self._taken = [0] * tries                   # bits so far
        self.bits = [""] * tries
        self.before = [0] * tries                   # bits dropped so far
        self._count = 0

    def feed(self, soft: np.ndarray) -> None:
        for i in range(len(self.bits)):
            first = self.starts[i] - self._count + self._taken[i] * self.samples
            many = max(0, int(np.ceil((len(soft) - 0.5 - first) / self.samples)))
            got = soft[np.rint(first + np.arange(many) * self.samples).astype(np.intp)] > 0
            self._taken[i] += many
            self.bits[i] += (got.astype(np.uint8) + 48).tobytes().decode()
        self._count += len(soft)

    def drop(self, i: int, count: int) -> None:
        """The first `count` bits at this place are done with."""
        count = max(count, len(self.bits[i]) - self.keep)
        self.bits[i] = self.bits[i][count:]
        self.before[i] += count

    def time(self, i: int, bit: int) -> float:
        return (self.starts[i] + (self.before[i] + bit) * self.samples) / RATE


class Once:
    """The same frame is often found at more than one place in the bit: tell it once."""

    def __init__(self, within: float) -> None:
        self.within = within
        self._seen: list[tuple[float, bytes]] = []

    def __call__(self, at: float, frame: bytes) -> bool:
        self._seen = [s for s in self._seen if at - s[0] < 10]
        new = not any(f == frame and abs(at - t) < self.within for t, f in self._seen)
        if new:
            self._seen.append((at, frame))
        return new


def undo_nrzi(bits: str, last: str) -> str:
    """0 where the level changed, 1 where it stayed."""
    x = np.frombuffer((last + bits).encode(), np.uint8)
    return ((x[1:] == x[:-1]).astype(np.uint8) + 48).tobytes().decode()


def crc_ccitt(data: bytes, start: int = 0) -> int:
    """The 16-bit checksum of ACARS, AX.25 and AIS, lowest bit first."""
    crc = start
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ (0x8408 if crc & 1 else 0)
    return crc


def crc_x25(data: bytes) -> int:
    """0x0F47 over a frame with its checksum, if that is right (0xF0B8 before inverting)."""
    return crc_ccitt(data, 0xFFFF) ^ 0xFFFF


class Hdlc:
    """Frames between flags, as in AX.25 and AIS: NRZI, stuffed zeros, a 16-bit checksum."""

    def __init__(self, samples: int, longest: int, shortest: int = 8) -> None:
        self._phases = Phases(samples, longest * 10)
        self._last = ["0"] * len(self._phases.bits)
        self._raw = Phases(samples, 0)
        self._shortest = shortest
        self._once = Once(0.05)

    def feed(self, soft: np.ndarray) -> list[tuple[float, bytes]]:
        raw, ph, out = self._raw, self._phases, []
        raw.feed(soft)
        for i, new in enumerate(raw.bits):
            if not new:
                continue
            ph.bits[i] += undo_nrzi(new, self._last[i])
            self._last[i] = new[-1]
            raw.drop(i, len(new))
            bits = ph.bits[i]
            start = bits.find(FLAG)
            while start >= 0:
                end = bits.find(FLAG, start + 7)
                if end < 0:
                    break
                # flags may share their zero
                part = bits[start + 8:end] if end >= start + 8 else ""
                if len(part) >= 8 * self._shortest and "111111" not in part:
                    part = part.replace("111110", "11111")
                    if len(part) % 8 == 0:
                        frame = np.packbits(np.frombuffer(part.encode(), np.uint8) - 48,
                                            bitorder="little").tobytes()
                        at = ph.time(i, start)
                        if crc_x25(frame) == 0x0F47 and self._once(at, frame):
                            out.append((at, frame[:-2]))
                start = end
            ph.drop(i, max(start, 0) if start >= 0 else max(0, len(bits) - 7))
        return out


def packet(at: float, kind: str, who: str, name: str, facts: dict[str, Any], freq: float,
           level: float, raw: bytes, info: str | None = None) -> dict[str, Any]:
    return {"at": at, "type": kind, "who": who, "name": name, "facts": facts, "freq": freq,
            "info": ", ".join(f"{k} {v}" for k, v in facts.items()) if info is None else info,
            "level": level, "raw": raw.hex()}
