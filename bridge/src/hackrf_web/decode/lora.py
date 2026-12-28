"""LoRa: packets of Semtech's chirp modulation, with explicit header.

The steps after the demodulator (Gray code, interleaving, Hamming code, whitening)
are those that others found out: Knight & Seeber 2016, and gr-lora_sdr.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import binascii
from typing import Any

import numpy as np
from sdr_dsp.core import psd

from ..channel import Channel
from ..params import BridgeError
from .narrow import packet

WIDTHS = (125e3, 250e3, 500e3)
FACTORS = range(7, 13)
RUN = 5                                     # chirps in a row that make a preamble
STANDS_OUT = 10.0                           # peak over the mean of the bins, in a preamble
CODES = (0, 23, 45, 58, 78, 89, 99, 116, 139, 156, 166, 177, 197, 210, 232, 255)
CODES_5 = (0, 24, 40, 48, 72, 80, 96, 120, 136, 144, 160, 184, 192, 216, 232, 240)
NETWORKS = {0x34: "LoRaWAN", 0x2B: "Meshtastic", 0x12: "private"}
MESSAGES = ("join request", "join accept", "data up", "data down", "data up", "data down",
            "rejoin request", "proprietary")


def _whitening() -> bytes:
    out, x = bytearray(), 0xFF
    for _ in range(255):
        out.append(x)
        x = (x << 1 | (x >> 7 ^ x >> 5 ^ x >> 4 ^ x >> 3) & 1) & 255
    return bytes(out)


WHITE = _whitening()


def _nibbles(symbols: list[int], bits: int, code: int) -> list[int]:
    """One interleaved block: 4 + code symbols of `bits` bits become `bits` nibbles."""
    size = 4 + code
    words = [0] * bits
    for i, s in enumerate(symbols):
        gray = s ^ (s >> 1)
        for j in range(bits):
            if gray >> (bits - 1 - j) & 1:
                words[(i - j - 1) % bits] |= 1 << (size - 1 - i)
    table = [c >> (8 - size) for c in (CODES_5 if code == 1 else CODES)]
    out = []
    for w in words:
        best = min(range(16), key=lambda n: (w ^ table[n]).bit_count())
        out.append(int(f"{best:04b}"[::-1], 2))
    return out


def header(n: list[int]) -> tuple[int, int, bool] | None:
    """Length, code and whether there is a checksum; None if this is no header."""
    a, b, c = ([v >> 3 & 1, v >> 2 & 1, v >> 1 & 1, v & 1] for v in n[:3])
    check = [a[0] ^ a[1] ^ a[2] ^ a[3], a[0] ^ b[0] ^ b[1] ^ b[2] ^ c[3],
             a[1] ^ b[0] ^ b[3] ^ c[0] ^ c[2], a[2] ^ b[1] ^ b[3] ^ c[1] ^ c[2] ^ c[3],
             a[3] ^ b[2] ^ c[0] ^ c[1] ^ c[2] ^ c[3]]
    if (n[3] & 1) << 4 | n[4] != int("".join(map(str, check)), 2):
        return None
    length, code = n[0] << 4 | n[1], n[2] >> 1
    return (length, code, bool(n[2] & 1)) if length and 1 <= code <= 4 else None


def checksum(data: bytes) -> int:
    crc = binascii.crc_hqx(data[:-2], 0) if len(data) > 2 else 0
    return crc ^ data[-1] ^ (data[-2] << 8 if len(data) > 1 else 0)


def read(data: bytes, sync: int) -> tuple[str, str, dict[str, Any]]:
    """What can be read without a key: type, sender and facts."""
    facts: dict[str, Any] = {"network": NETWORKS.get(sync, f"0x{sync:02X}")}
    if sync == 0x2B and len(data) >= 16:
        to, who, number = (int.from_bytes(data[i:i + 4], "little") for i in (0, 4, 8))
        facts |= {"to": "everyone" if to == 0xFFFFFFFF else f"!{to:08x}", "id": f"{number:08x}",
                  "hops left": data[12] & 7, "channel": f"0x{data[13]:02X}",
                  "encrypted": f"{len(data) - 16} bytes"}
        return "Meshtastic", f"!{who:08x}", facts
    if sync == 0x34 and len(data) >= 12 and data[0] & 3 == 0:
        kind = data[0] >> 5
        if 2 <= kind <= 5:
            options = data[5] & 15
            facts |= {"counter": int.from_bytes(data[6:8], "little")}
            if len(data) > 12 + options:
                facts |= {"port": data[8 + options], "encrypted": f"{len(data) - 13 - options} "
                                                                  "bytes"}
            return MESSAGES[kind], f"{int.from_bytes(data[1:5], 'little'):08X}", facts
        if kind == 0 and len(data) == 23:
            return MESSAGES[0], data[9:17][::-1].hex().upper(), facts | {
                "join": data[1:9][::-1].hex().upper()}
        return MESSAGES[kind], "", facts
    text = data.decode("ascii", "replace")
    facts["says" if text.isprintable() and "\ufffd" not in text else "data"] = (
        text if text.isprintable() and "\ufffd" not in text else data.hex())
    return "packet", "", facts


class _More(Exception):
    """The rest of the packet has not come in yet; `args[0]` is where it ends, in samples."""


class _Factor:
    """Looks for packets of one spreading factor. Two samples to a chip."""

    def __init__(self, sf: int, width: float) -> None:
        self.sf, self.n, self.width = sf, 1 << sf, width
        self.size = 2 * self.n                      # samples of a chirp
        t = np.arange(self.size) / 2
        self.up = np.exp(1j * np.pi * (t * t / self.n - t)).astype(np.complex64)
        self.slow = self.n / width > 16e-3          # these leave out two bits, to be sure
        self.at = 0
        self._run: list[float] = []
        self._until = 0                             # not worth another try before this sample
        self.bad = 0

    def _peak(self, part: np.ndarray, chirp: np.ndarray, zoom: int = 1) -> tuple[float, float]:
        """Where the strongest bin is, 0 to n, and how far it stands out."""
        x = part * chirp
        if zoom > 1:
            x = np.concatenate([x, np.zeros((zoom - 1) * self.size, np.complex64)])
        _, level = psd(x, sample_rate=1.0, nfft=len(x), window=None)
        power = 10 ** (level / 10)
        half = len(power) // 2                      # a chirp wraps round: its tone is in two places
        both = power[:half] + power[half:]
        k = int(np.argmax(both))
        return k / zoom, float(both[k] / both.mean())

    def look(self, x: np.ndarray, before: int) -> tuple[int, dict[str, Any]] | None:
        """The next packet and where it began, or None. Leaves `at` where to go on."""
        down = np.conj(self.up)
        while max(self._until, self.at + self.size) <= before + len(x):
            where, strong = self._peak(x[self.at - before:self.at - before + self.size], down)
            if strong < STANDS_OUT * (1 if self.sf > 7 else 0.8):
                self._run = []
            elif self._run and min(abs(where - self._run[-1]),
                                   self.n - abs(where - self._run[-1])) > 1.5:
                self._run = [where]
            else:
                self._run.append(where)
            if len(self._run) >= RUN:
                try:
                    got = self._packet(x, before, where)
                except _More as e:                  # `at` stays: once more, with more samples
                    self._until = before + e.args[0]
                    self._run.pop()
                    return None
                start = self.at
                self._run = []
                self.at += self.size if got is None else got.pop("samples")
                if got is not None:
                    return start, got
                continue
            self.at += self.size
        return None

    def _packet(self, x: np.ndarray, before: int, where: float) -> dict[str, Any] | None:
        down, size, n = np.conj(self.up), self.size, self.n
        at = self.at - before + round(2 * (n - where)) % size      # a chirp begins here, about
        sync: list[float] = []
        for _ in range(24):                         # to the end of the preamble
            if at + 13 * size > len(x):             # with the header, for there is one or nothing
                raise _More(at + 13 * size)
            up, a = self._peak(x[at:at + size], down)
            _, b = self._peak(x[at:at + size], self.up)
            if b > a:
                break
            sync.append(up)
            at += size
        else:
            return None
        if len(sync) < 3:
            return None
        # A late start moves an upchirp and a downchirp in opposite directions, a wrong
        # frequency moves them in the same one.
        ups = [self._peak(x[at - (3 + k) * size:at - (2 + k) * size], down, 4)[0]
               for k in range(min(3, len(sync) - 2)) if at - (3 + k) * size >= 0]
        if not ups:
            return None
        centred = [(u + n / 2) % n - n / 2 for u in ups]
        rise = float(np.median(centred))
        fall = (self._peak(x[at + size // 4:at + size // 4 + size], self.up, 4)[0] + n / 4
                + n / 2) % n - n / 2
        offset, late = (rise + fall) / 2, (rise - fall) / 2
        if abs(offset) > n / 4:                     # both are known but for half a chirp
            offset -= n / 2 if offset > 0 else -n / 2
            late -= n / 2 if late > 0 else -n / 2
        at = at - round(2 * late)
        # Samples are half a chip apart. What is left of the start time looks like frequency
        # to every upchirp, so measure it again, now with the chirps in their places.
        near = [(self._peak(x[at - (3 + k) * size:at - (2 + k) * size], down, 8)[0] + n / 2) % n
                - n / 2 for k in range(len(ups))]
        found, offset = offset, float(np.median(near))
        word = [round((self._peak(x[at - (2 - k) * size:at - (1 - k) * size], down, 4)[0]
                       - offset) % n / 8) & 15 for k in range(2)]
        at += size * 9 // 4
        begin = at

        def symbols(count: int, slow: bool) -> list[int]:
            nonlocal at
            out = []
            if at + count * size > len(x):
                raise _More(at + count * size)
            for _ in range(count):
                k = (self._peak(x[at:at + size], down, 4)[0] - offset - 1) % n
                out.append(round(k / 4) % (n // 4) if slow else round(k) % n)
                at += size
            return out

        got = _nibbles(symbols(8, True), self.sf - 2, 4)
        head = header(got)
        if head is None:
            return None
        length, code, has_check = head
        need = 2 * length + 4 * has_check
        bits = self.sf - 2 * self.slow
        body = got[5:]
        rest = max(0, -((len(body) - need) // bits)) * (4 + code)
        every = symbols(rest, bool(self.slow))
        for i in range(0, rest, 4 + code):
            body += _nibbles(every[i:i + 4 + code], bits, code)
        raw = bytes(body[2 * i] | body[2 * i + 1] << 4 for i in range(need // 2))
        data = bytes(b ^ w for b, w in zip(raw[:length], WHITE, strict=False))
        if has_check and checksum(data) != int.from_bytes(raw[length:], "little"):
            self.bad += 1
            return None
        power = float(np.mean(np.abs(x[begin:at]) ** 2))
        return {"samples": at + before - self.at, "data": data, "sync": word[0] << 4 | word[1],
                "code": code, "checked": has_check, "offset": found * self.width / n,
                "level": 10 * float(np.log10(power + 1e-20))}


class LoraDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        self.freq, width = want["freq"] or 906.875e6, want["width"]
        if rate % (2 * width):
            raise BridgeError("unsupported", "LoRa needs a sample rate that is a multiple of twice "
                                             "its bandwidth")
        if abs(self.freq - center) > (rate - width) / 2:
            raise BridgeError("bad_request", f"LoRa at {self.freq / 1e6:g} MHz is not in the span")
        self._cut = Channel(rate, self.freq - center, round(rate / (2 * width)), 0.55 * width,
                            0.95 * width)
        self.rate, self.width = 2 * width, width
        self._factors = [_Factor(sf, width) for sf in FACTORS if want["sf"] in (0, sf)]
        self._x = np.empty(0, np.complex64)
        self._before = 0
        self._parts: list[np.ndarray] = []

    @property
    def bad(self) -> int:
        return sum(f.bad for f in self._factors)

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        self._parts.append(self._cut(iq))
        if sum(map(len, self._parts)) < self.rate / 10:
            return []
        self._x = np.concatenate([self._x, *self._parts])
        self._parts = []
        out = []
        for f in self._factors:
            while (got := f.look(self._x, self._before)) is not None:
                start, p = got
                kind, who, facts = read(p["data"], p["sync"])
                facts |= {"spreading": f"SF{f.sf}", "code": f"4/{4 + p['code']}"}
                if not p["checked"]:
                    facts["checksum"] = "none"
                out.append(packet(start / self.rate, kind, who, "", facts,
                                  self.freq + p["offset"], p["level"], p["data"]))
        # What nobody needs any more. A packet may begin a preamble before `at`.
        done = min(f.at - (RUN + 1) * f.size for f in self._factors) - self._before
        if done > 0:
            self._x, self._before = self._x[done:], self._before + done
        return out
