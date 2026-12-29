"""Pictures from the Meteor-M weather satellites (LRPT, 137.1 and 137.9 MHz).

The satellite sends 72,000 symbols a second while it passes, ten minutes or so. From
those come frames of 1024 bytes, from the frames packets, and from each packet a strip
of 14 blocks of 8 x 8 pixels, packed much like a JPEG. 14 packets make 8 lines across
the 2,800 km that it sees.

Meteor-M N2-3 and N2-4 use offset QPSK. The older plain QPSK is read too, for
recordings. The 80,000 symbol mode with interleaving is not.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import base64
from functools import reduce
from typing import Any

import numpy as np
from sdr_dsp.core import power_dbfs, psd
from sdr_dsp.stream import StreamingFIR

from . import viterbi
from .narrow import SLICE, Slice, packet

BAUD = 72_000
T = SLICE / BAUD            # samples of a symbol
REACH = 12_000              # Hz: how far off the carrier may be
SYNC = 0x1ACFFC1D
FRAME = 8192                # bits
WIDTH = 1568                # pixels across
CHUNK = 25_000              # samples taken together, 0.1 s


# ------------------------------------------------------------------ signal to soft bits
def _matched(beta: float = 0.6, span: int = 10) -> np.ndarray:
    """The root raised cosine that the satellite shapes its symbols with."""
    n = int(span * T / 2)
    t = np.arange(-n, n + 1) / T
    with np.errstate(divide="ignore", invalid="ignore"):
        h = ((np.sin(np.pi * t * (1 - beta)) + 4 * beta * t * np.cos(np.pi * t * (1 + beta)))
             / (np.pi * t * (1 - (4 * beta * t) ** 2)))
    h[n] = 1 - beta + 4 * beta / np.pi
    out: np.ndarray = h / np.sqrt((h ** 2).sum())
    return out


def _between(y: np.ndarray, at: np.ndarray) -> np.ndarray:
    """y at places between its samples: a cubic through the four around each."""
    i = np.floor(at).astype(np.intp)
    f = at - i
    a, b, c, d = y[i - 1], y[i], y[i + 1], y[i + 2]
    out: np.ndarray = (b + f * ((c - a) / 2 + f * (a - 2.5 * b + 2 * c - d / 2
                                                   + f * ((d - a) / 2 + 1.5 * (b - c)))))
    return out


def _lines(x: np.ndarray, size: int) -> np.ndarray:
    """The size of each of `size` frequencies in x, from 0 up and round to just below 0."""
    whole = np.zeros(size, np.complex128)
    whole[:len(x)] = x * np.hanning(len(x))
    _, db = psd(whole, 1.0, nfft=size, window=None)
    out: np.ndarray = np.roll(10 ** (db / 20), -(size // 2))
    return out


class Symbols:
    """Pairs of soft bits, in chunks. No loops to lock: each chunk is measured by itself.

    Squaring offset QPSK leaves two lines, one symbol rate to each side of twice the
    carrier. Their phases give the carrier's phase and the moment of the symbols.
    For plain QPSK the same comes from the power and the fourth power.
    """

    def __init__(self, offset: bool) -> None:
        self.offset = offset
        self._have = np.zeros(0, np.complex128)     # what is left, and two chunks to work on
        self._from = 0                              # number of its first sample
        self._next = 0.0                            # time of the next symbol, in samples
        self._freq: float | None = None
        self._phase = 0.0
        self.quality = 0.0

    def _measure(self, y: np.ndarray, first: int) -> tuple[float, float, float]:
        """-> carrier (cycles a sample), its phase at sample 0, moment of a symbol."""
        n = np.arange(first, first + len(y))
        size = 1 << 16
        rate = 1 / T
        if self.offset:
            z = _lines(y * y, size)
            shift = round(rate * size)
            both = z[(np.arange(size) + shift) % size] * z[(np.arange(size) - shift) % size]
        else:
            both = _lines(y ** 4, size)
        times = 2 if self.offset else 4
        reach = int(REACH * times / SLICE * size)
        near = np.r_[0:reach, size - reach:size]
        if self._freq is not None:                  # it moves by a few Hz in this time
            where = round(self._freq * times * size)
            close = np.arange(where - 40, where + 41) % size
            if both[close].max() > 0.5 * both[near].max():
                near = close
        peak = int(near[np.argmax(both[near])])
        self.quality = float(both[peak] / np.median(both[near])) if len(near) > 100 else 99.0
        a, b, c = both[peak - 1], both[peak], both[(peak + 1) % size]
        fine = (a - c) / (2 * (a - 2 * b + c)) if a - 2 * b + c else 0.0
        freq = ((peak + fine + size / 2) % size - size / 2) / size / times
        if self.offset:
            z = y * y * np.exp(-4j * np.pi * freq * n)
            turn = np.exp(-2j * np.pi * rate * n)
            up, down = (z * turn).sum(), (z * turn.conj()).sum()
            phase = (np.angle(up) + np.angle(down)) / 4
            moment = (np.angle(down) - np.angle(up)) / (4 * np.pi) * T
            return freq, phase, moment
        line = (np.abs(y) ** 2 * np.exp(-2j * np.pi * rate * n)).sum()
        moment = -np.angle(line) / (2 * np.pi) * T
        phase = np.angle(-(y ** 4 * np.exp(-8j * np.pi * freq * n)).sum()) / 4
        return freq, phase, moment

    def __call__(self, y: np.ndarray) -> np.ndarray | None:
        """-> two rows: the bits of one axis, and those of the other."""
        self._have = np.concatenate([self._have, y])
        if len(self._have) < CHUNK + 16:
            return None
        part = self._have[8:8 + CHUNK]
        first = self._from + 8
        # Times count from the middle of the chunk, where the measurement is best
        middle = first + CHUNK // 2
        freq, phase, moment = self._measure(part, -(CHUNK // 2))
        # which symbol is nearest to the one that is due
        due = self._next - middle
        half = 0.5 if self.offset else 1.0          # half a symbol on is a quarter turn on
        steps = round((due - moment) / (half * T))
        moment += steps * half * T
        if self.offset and steps % 2:
            phase += np.pi / 2
        if abs(moment - due) > 0.45 * T and self._freq is not None:
            moment = due                            # a bad chunk
        # The phase is only known up to a turn that leaves the signal looking the same.
        # The right one is nearest to where the last chunk's carrier has got to by now.
        if self._freq is not None:
            goes = self._phase + 2 * np.pi * (self._freq + freq) / 2 * CHUNK
            same = np.pi if self.offset else np.pi / 2
            phase += round((goes - phase) / same) * same
        self._freq, self._phase = freq, phase
        many = int((CHUNK // 2 - moment - 1) // T) + 1
        at = moment + np.arange(max(many, 0)) * T
        late = T / 2 if self.offset else 0.0

        def axis(when: np.ndarray) -> np.ndarray:
            x = _between(self._have, when + middle - self._from)
            turned: np.ndarray = x * np.exp(-1j * (2 * np.pi * freq * when + phase))
            return turned
        real, imag = axis(at).real, axis(at + late).imag
        size = float(np.mean(np.abs(real)) + np.mean(np.abs(imag))) / 2 + 1e-12
        self._next = middle + float(at[-1]) + T if many > 0 else self._next
        self._have = self._have[CHUNK:]
        self._from += CHUNK
        return np.stack([real, imag]) / size


def _parity(bits: np.ndarray, taps: int) -> np.ndarray:
    out = np.zeros(len(bits) - 6, np.uint8)
    for k in range(7):
        if taps >> (6 - k) & 1:
            out ^= bits[6 - k:len(bits) - k]
    return out


class Bits:
    """Soft bits in, error-corrected bits out. Finds out which axis is which."""

    def __init__(self) -> None:
        self._stream = np.zeros(0, np.float32)      # both axes in the order they were sent
        self._pairs = np.zeros((0, 2), np.float32)
        self._way = (0, 0, 1.0)
        self.errors = 0.5                           # 0 when every bit fits, 0.5 for noise

    def _test(self, x: np.ndarray, skip: int, swap: int) -> float:
        """A coded stream passes a parity test, unless its pairs are taken the wrong way."""
        pairs = (x[skip:skip + (len(x) - skip) // 2 * 2].reshape(-1, 2) > 0).astype(np.uint8)
        a, b = pairs[:, swap], pairs[:, 1 - swap]
        return float(np.mean(_parity(a, 0o133) ^ _parity(b, 0o171)))

    def __call__(self, soft: np.ndarray) -> np.ndarray | None:
        x = soft.T.reshape(-1).astype(np.float32)
        tests = {(skip, swap): self._test(x, skip, swap) for skip in (0, 1) for swap in (0, 1)}
        best = min(tests, key=lambda k: min(tests[k], 1 - tests[k]))
        self.errors = min(tests[best], 1 - tests[best])
        sign = -1.0 if tests[best] > 0.5 else 1.0
        if (*best, sign) != self._way and self.errors < 0.45:
            self._way = (best[0], best[1], sign)
            self._stream = self._stream[:0]
            self._pairs = self._pairs[:0]
            x = x[best[0]:]
        self._stream = np.concatenate([self._stream, x])
        many = len(self._stream) // 2
        pairs = self._stream[:2 * many].reshape(-1, 2)
        self._stream = self._stream[2 * many:]
        if self._way[1]:
            pairs = pairs[:, ::-1]
        self._pairs = np.concatenate([self._pairs, pairs * np.array([1, self._way[2]], np.float32)])
        edge = viterbi.EDGE
        if len(self._pairs) < 4 * edge:
            return None
        out = viterbi.decode(np.clip(self._pairs, -2, 2))[edge:-edge]
        self._pairs = self._pairs[-2 * edge:]
        return out


# ------------------------------------------------------------------ Reed-Solomon, (255, 223)
def _field() -> tuple[np.ndarray, np.ndarray]:
    power, log, x = np.zeros(510, np.int64), np.zeros(256, np.int64), 1
    for i in range(255):
        power[i], log[x] = x, i
        x = x << 1 ^ (0x187 if x & 0x80 else 0)
    power[255:] = power[:255]
    return power, log


_POW, _LOG = _field()
_ROOTS = [(112 + i) * 11 % 255 for i in range(32)]
_CHECK = _POW[np.array(_ROOTS)[:, None] * np.arange(254, -1, -1) % 255]


def _times(a: Any, b: Any) -> np.ndarray:
    return np.where((np.asarray(a) == 0) | (np.asarray(b) == 0), 0,
                    _POW[_LOG[a] + _LOG[b]])


def _value(poly: list[int], x: int) -> int:
    """A polynomial, lowest power first, at x."""
    out = 0
    for c in reversed(poly):
        out = int(_times(out, x)) ^ c
    return out


def repair(word: np.ndarray) -> int | None:
    """255 bytes, put right in place -> how many were wrong. None: more than 16."""
    rest: np.ndarray = reduce(np.bitwise_xor, _times(_CHECK, word.astype(np.int64)).T)
    if not rest.any():
        return 0
    # Berlekamp and Massey: the shortest polynomial whose roots are where the errors are
    where, old, size, gap, last = [1], [1], 0, 1, 1
    for n in range(32):
        off = int(rest[n])
        for i in range(1, size + 1):
            if i < len(where):
                off ^= int(_times(where[i], rest[n - i]))
        if off:
            ratio = int(_POW[_LOG[off] - _LOG[last] + 255])
            new = where + [0] * max(0, len(old) + gap - len(where))
            for i, c in enumerate(old):
                new[i + gap] ^= int(_times(ratio, c))
            if 2 * size <= n:
                old, last, size, gap, where = where, off, n + 1 - size, 0, new
            else:
                where = new
        gap += 1
    if size > 16:
        return None
    # Place p, counted from the end, is wrong if (11 p)th power's inverse is a root
    wrong = [p for p in range(255) if _value(where, int(_POW[-11 * p % 255])) == 0]
    if len(wrong) != size:
        return None
    values = [0] * 32                               # errors times the polynomial
    for i in range(32):
        for j in range(min(i + 1, len(where))):
            values[i] ^= int(_times(where[j], rest[i - j]))
    slope = [c if i % 2 == 0 else 0 for i, c in enumerate(where[1:])]
    for p in wrong:
        back = int(_POW[-11 * p % 255])
        above, below = _value(values, back), _value(slope, back)
        if not below:
            return None
        # the first root is the 112th power, not the first: that much is left over
        extra = 11 * p * (1 - 112) % 255
        word[254 - p] ^= int(_POW[(_LOG[above] - _LOG[below] + extra) % 255]) if above else 0
    return len(wrong)


# ------------------------------------------------------------------ frames and packets
def _noise() -> np.ndarray:
    state, out = 0xFF, []
    for _ in range(255 * 8):
        out.append(state & 1)
        state = state >> 1 | ((state >> 7 ^ state >> 5 ^ state >> 3 ^ state) & 1) << 7
    return np.resize(np.packbits(out), 1020)


_NOISE = _noise()
_SYNC_SIGNS = np.array([int(b) * 2 - 1 for b in f"{SYNC:032b}"], np.int32)


class Frames:
    """Bits in, the 892 good bytes of each frame out."""

    def __init__(self) -> None:
        self._bits = np.zeros(0, np.uint8)
        self._last = 0
        self._locked = 0                            # frames that may be bad before searching again
        self._plain = False                         # not sent as changes: the old satellites
        self._other = np.zeros(0, np.uint8)
        self.bad = 0
        self.fixed = 0

    def __call__(self, bits: np.ndarray) -> list[bytes]:
        change = bits ^ np.r_[np.uint8(self._last), bits[:-1]]
        self._last = int(bits[-1])
        self._bits = np.concatenate([self._bits, change])
        self._other = np.concatenate([self._other, bits])
        out = []
        while len(self._bits) >= FRAME + 32:
            if not self._locked and not self._find():
                self._drop(len(self._bits) - 31)
                break
            if len(self._bits) < FRAME:
                break
            source = self._other if self._plain else self._bits
            head = int("".join(map(str, source[:32])), 2)
            wrong = (head ^ SYNC).bit_count()
            flip = 0xFF if self._plain and wrong > 16 else 0
            if (32 - wrong if flip else wrong) > 8:             # a symbol was lost: look again
                self.bad += 1
                self._locked = 0
                self._drop(1)
                continue
            data = (np.packbits(source[32:FRAME]) ^ _NOISE ^ flip).reshape(255, 4)
            fixes = []
            for lane in range(4):
                word = data[:, lane].copy()
                fixes.append(repair(word))
                data[:, lane] = word
            if None in fixes:
                self.bad += 1
                self._locked -= 1
            else:
                self._locked = 4
                self.fixed += sum(f or 0 for f in fixes)
                out.append(data.reshape(-1)[:892].tobytes())
            self._drop(FRAME)
        return out

    def _drop(self, count: int) -> None:
        self._bits, self._other = self._bits[count:], self._other[count:]

    def _find(self) -> bool:
        best = None
        for plain, x in ((False, self._bits), (True, self._other)):
            match = np.correlate(x.astype(np.int32) * 2 - 1, _SYNC_SIGNS, "valid")
            match = np.abs(match) if plain else match
            at = int(np.argmax(match))
            if match[at] >= 32 - 2 * 3 and (best is None or match[at] > best[0]):
                best = (match[at], plain, at)
        if best is None:
            return False
        self._plain, self._locked = best[1], 1
        self._drop(best[2])
        return True


class Packets:
    """Frames in, the packets that run across them out: (kind, number, data)."""

    def __init__(self) -> None:
        self._count = -1
        self._have = b""
        self._sure = False                          # _have starts with a packet's header

    def __call__(self, frame: bytes) -> list[tuple[int, int, bytes]]:
        if frame[0] >> 6 != 1 or frame[1] & 63 != 5:            # filling, or something else
            return []
        count = int.from_bytes(frame[2:5], "big")
        pointer = int.from_bytes(frame[8:10], "big") & 0x7FF
        zone = frame[10:]
        if self._count >= 0 and count != (self._count + 1) & 0xFFFFFF:
            self._sure = False
        self._count = count
        if not self._sure:
            if pointer >= len(zone):
                return []
            self._have, self._sure = zone[pointer:], True
        else:
            self._have += zone
        out = []
        while len(self._have) >= 6:
            size = int.from_bytes(self._have[4:6], "big") + 7
            if self._have[0] >> 5:                  # not a header: lost the thread
                self._sure = False
                break
            if len(self._have) < size:
                break
            head = int.from_bytes(self._have[:2], "big")
            out.append((head & 0x7FF, int.from_bytes(self._have[2:4], "big") & 0x3FFF,
                        self._have[6:size]))
            self._have = self._have[size:]
        return out


# ------------------------------------------------------------------ pictures
def _codes(counts: list[int], values: list[int]) -> dict[str, int]:
    """The code words of a JPEG table, from how many there are of each length."""
    out, code, at = {}, 0, 0
    for size, many in enumerate(counts, 1):
        for _ in range(many):
            out[f"{code:0{size}b}"] = values[at]
            code, at = code + 1, at + 1
        code <<= 1
    return out


# The tables for brightness of the JPEG standard, K.3 and K.5
_STEP = _codes([0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], list(range(12)))
_AC = _codes([0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125], list(bytes.fromhex(
    "0102030004110512213141061351610722711432819 1a1082342b1c11552d1f02433627282090a161718191a"
    "25262728292a3435363738393a434445464748494a535455565758595a636465666768696a73747576777879"
    "7a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9"
    "cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9fa".replace(" ", ""))))
_FINE = np.array([
    [16, 11, 10, 16, 24, 40, 51, 61], [12, 12, 14, 19, 26, 58, 60, 55],
    [14, 13, 16, 24, 40, 57, 69, 56], [14, 17, 22, 29, 51, 87, 80, 62],
    [18, 22, 37, 56, 68, 109, 103, 77], [24, 35, 55, 64, 81, 104, 113, 92],
    [49, 64, 78, 87, 103, 121, 120, 101], [72, 92, 95, 98, 112, 100, 103, 99]])
_ZIGZAG = sorted(range(64), key=lambda i: (
    i // 8 + i % 8, i // 8 if (i // 8 + i % 8) % 2 else i % 8))
_COS = np.array([[np.sqrt((1 if k == 0 else 2) / 8) * np.cos((2 * n + 1) * k * np.pi / 16)
                  for n in range(8)] for k in range(8)])


def unpack(data: bytes, quality: int) -> np.ndarray | None:
    """14 blocks, side by side: 8 x 112 pixels."""
    if not 0 < quality < 101:
        return None
    bits = f"{int.from_bytes(data, 'big'):0{8 * len(data)}b}"
    blocks = np.zeros((14, 64))
    at, level = 0, 0

    def word(table: dict[str, int], longest: int) -> int | None:
        nonlocal at
        for size in range(2, longest + 1):
            got = table.get(bits[at:at + size])
            if got is not None:
                at += size
                return got
        return None

    def number(size: int) -> int:
        nonlocal at
        if not size:
            return 0
        x = bits[at:at + size]
        at += size
        value = int(x or "0", 2)
        return value if x[:1] == "1" else value - (1 << size) + 1

    for block in blocks:
        size = word(_STEP, 9)
        if size is None:
            return None
        level += number(size)
        block[0] = level
        place = 1
        while place < 64:
            code = word(_AC, 16)
            if code is None:
                return None
            if code == 0:
                break
            place += code >> 4
            if place > 63:
                break
            if code & 15:
                block[_ZIGZAG[place]] = number(code & 15)
            place += 1
    scale = 5000 / quality if quality < 50 else 200 - 2 * quality
    table = np.maximum(1, np.floor(_FINE * scale / 100 + 0.5))
    pixels = _COS.T @ (blocks.reshape(14, 8, 8) * table) @ _COS + 128
    out: np.ndarray = np.rint(pixels).clip(0, 255).astype(np.uint8).transpose(1, 0, 2).reshape(
        8, 112)
    return out


class Picture:
    """Puts strips together: 8 lines of one channel at a time."""

    def __init__(self) -> None:
        self._rows: dict[int, tuple[int, np.ndarray, int]] = {}     # channel: time, pixels, count
        self._first: int | None = None

    def add(self, kind: int, data: bytes) -> tuple[int, int, np.ndarray] | None:
        """-> channel, time (ms), 8 lines, when a new strip shows that the last is done."""
        if not 64 <= kind <= 69 or len(data) < 15:
            return None
        # A day has 86.4 million: enough to tell strips apart, and the days don't matter
        when = int.from_bytes(data[2:6], "big")
        place, quality = data[8], data[13]
        pixels = unpack(data[14:], quality) if place < 196 else None
        if pixels is None:
            return None
        channel = kind - 63
        done = None
        old = self._rows.get(channel)
        if old is None or old[0] != when:
            done = old
            old = (when, np.zeros((8, WIDTH), np.uint8), 0)
        column = place // 14 * 112
        old[1][:, column:column + 112] = pixels
        self._rows[channel] = (when, old[1], old[2] + 1)
        return (channel, done[0], done[1]) if done else None


class LrptDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        self.freq = want["freq"] or center
        self._slice = Slice(rate, center, self.freq, "Meteor")
        self._filter = StreamingFIR(_matched())
        self._ways = [(Symbols(offset), Bits()) for offset in (True, False)]
        self._one: int | None = None                # which of the two it is
        self._frames, self._packets, self._picture = Frames(), Packets(), Picture()
        self._quiet = 0

    @property
    def bad(self) -> int:
        return self._frames.bad

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        x = self._slice(iq)
        return [] if x is None else self.feed(x)

    def feed(self, x: np.ndarray) -> list[dict[str, Any]]:
        level = power_dbfs(x)
        y = self._filter(x)
        at = self._slice.given / SLICE
        for i, (symbols, bits) in enumerate(self._ways):
            if self._one is not None and i != self._one:
                continue
            soft = symbols(y)
            got = bits(soft) if soft is not None else None
            if got is None:
                continue
            if self._one is None:
                if bits.errors > 0.45:
                    continue
                self._one = i
            elif bits.errors > 0.46:                # gone, or behind the horizon
                self._quiet += 1
                if self._quiet > 50:
                    self._one, self._quiet = None, 0
                continue
            self._quiet = 0
            return self._read(got, at, level)
        return []

    def _read(self, bits: np.ndarray, at: float, level: float) -> list[dict[str, Any]]:
        out = []
        for frame in self._frames(bits):
            for kind, _, data in self._packets(frame):
                done = self._picture.add(kind, data)
                if done is None:
                    continue
                channel, when, pixels = done
                clock = f"{when // 3600000:02d}:{when // 60000 % 60:02d}:{when // 1000 % 60:02d}"
                p = packet(at, "picture", "Meteor-M", f"channel {channel}",
                           {"taken": clock, "lines": 8}, self.freq, level, b"")
                p["picture"] = {"channel": channel, "time": when, "width": WIDTH,
                                "pixels": base64.b64encode(pixels.tobytes()).decode()}
                out.append(p)
        return out
