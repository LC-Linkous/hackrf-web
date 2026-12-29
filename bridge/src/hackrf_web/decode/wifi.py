"""Wi-Fi beacons: the announcement each network sends about ten times a second.

Two kinds: the old 1 and 2 Mbit/s ones (802.11b, most of what is on 2.4 GHz) and
6 Mbit/s OFDM (802.11a/g, all of 5 GHz). Nothing else is read, and what phones and
computers send is skipped: beacons are meant for everybody, the rest is not.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import zlib
from typing import Any

import numpy as np
from sdr_dsp.core import power_dbfs

from ..params import BridgeError
from ..pipeline import BLOCK
from . import viterbi
from .narrow import packet

RATE = 20_000_000
SHORTEST = 25               # cells: 100 microseconds. No beacon is shorter; most of the rest is
CELL = 80                   # samples: power is looked at in steps of 4 microseconds
LONGEST = 90_000            # samples of the longest beacon worth waiting for, 4.5 ms

# ---- 802.11b: every symbol is the same 11 chips, 1 microsecond, turned by its bits
BARKER = np.array([1, -1, 1, 1, -1, 1, 1, 1, -1, -1, -1], np.float32)
_CHIPS = BARKER[(np.arange(20) * 11 + 5) // 20]
SFD = np.array([0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 0, 1, 1, 1, 1], np.uint8)     # 0xF3A0

# ---- OFDM: 64 carriers, 52 used, a symbol of 80 samples of which 16 are a copy
_USED = np.r_[-26:0, 1:27]
_PILOTS = np.array([-21, -7, 7, 21])
_DATA = np.setdiff1d(_USED, _PILOTS)
_LONG = np.array([1, 1, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 1, 1, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1,
                  1, 1, -1, -1, 1, 1, -1, 1, -1, 1, -1, -1, -1, -1, -1, 1, 1, -1, -1, 1, -1, 1, -1,
                  1, 1, 1, 1], np.float32)
_ORDER = np.array([3 * (k % 16) + k // 16 for k in range(48)])      # the interleaver of BPSK
_SIX = 0b1011               # "6 Mbit/s" in the header


def _scrambler(state: int, count: int) -> np.ndarray:
    out = np.zeros(count, np.uint8)
    for i in range(count):
        bit = (state >> 6 ^ state >> 3) & 1
        state = (state << 1 | bit) & 127
        out[i] = bit
    return out


_SCRAMBLE = {tuple(_scrambler(s, 7)): _scrambler(s, 127) for s in range(1, 128)}
_POLARITY = 1.0 - 2.0 * _scrambler(127, 127)


_WHEN = np.exp(-2j * np.pi * np.outer(np.arange(64), _USED) / 64)    # 64 samples to 52 carriers
# the long training symbol, conjugated (_LONG is real)
_LONG_TIME = (_WHEN @ _LONG / 64).astype(np.complex64)


def good(frame: bytes) -> bool:
    return len(frame) > 4 and zlib.crc32(frame[:-4]) == int.from_bytes(frame[-4:], "little")


def _header_ok(bits: np.ndarray) -> bool:
    """The CRC-16 over the 32 bits of an 802.11b header."""
    crc = 0xFFFF
    for bit in bits[:32]:
        crc = (crc << 1 ^ (0x1021 if (crc >> 15 ^ int(bit)) & 1 else 0)) & 0xFFFF
    return bool(crc ^ 0xFFFF == int("".join(map(str, bits[32:48])), 2))


def _despread(x: np.ndarray) -> np.ndarray:
    """One complex number for each microsecond. The clocks drift, so in steps of 100."""
    corr = np.convolve(x, _CHIPS[::-1], "valid")
    whole = len(corr) // 20
    table = corr[:whole * 20].reshape(whole, 20)
    out, phase = [], -1
    for i in range(0, whole, 100):
        power = (np.abs(table[max(0, i - 50):i + 150]) ** 2).sum(axis=0)
        best = int(np.argmax(power))
        if phase < 0:
            phase = best
        phase += (best - phase + 10) % 20 - 10      # may leave 0..19 by a little: that's drift
        at = np.arange(i, min(whole, i + 100)) * 20 + phase
        out.append(corr[np.clip(at, 0, len(corr) - 1)])
    return np.concatenate(out) if out else np.zeros(0, np.complex64)


def read_dsss(x: np.ndarray) -> tuple[int, bytes] | None:
    """x: from a little before the start of a transmission. -> its length in samples, frame."""
    # 50 microseconds tell whether the chips are there at all
    quick = np.convolve(x[160:1179], _CHIPS[::-1], "valid")
    power = (np.abs(quick[:1000].reshape(-1, 20)) ** 2).sum(axis=0) if len(quick) == 1000 else [0]
    if np.max(power) < 2.2 * np.mean(power):
        return None
    s = _despread(x[:20 * 260])
    if len(s) < 200:
        return None
    turn = s[1:] * np.conj(s[:-1])
    # A carrier that is 60 kHz off turns it 22 degrees each time. Take that out.
    drift = np.exp(-0.5j * np.angle((turn[20:120] ** 2).sum()))
    for flip in (1, -1):
        raw = ((turn * drift * flip).real < 0).astype(np.uint8)
        bits = raw[7:] ^ raw[3:-4] ^ raw[:-7]
        found = np.flatnonzero((np.lib.stride_tricks.sliding_window_view(bits, 16) == SFD)
                               .all(axis=1))
        for at in found[:2] + 16:
            head = bits[at:at + 48]
            if len(head) < 48 or not _header_ok(head):
                continue
            speed = int(np.packbits(head[:8], bitorder="little")[0])
            micros = int.from_bytes(np.packbits(head[16:32], bitorder="little").tobytes(), "little")
            first = int(at) + 7 + 48            # index in `turn` of the first bit of the frame
            samples = (first + micros + 2) * 20
            if speed not in (10, 20) or samples > len(x) + 40:
                return samples, b""
            s = _despread(x[:samples + 40])
            turn = s[1:] * np.conj(s[:-1])
            turn = turn[first - 7:first + micros] * drift * flip
            if speed == 10:
                raw = (turn.real < 0).astype(np.uint8)
            else:                               # 2 Mbit/s: a quarter turn for each pair of bits
                quarter = np.round(np.angle(turn) / (np.pi / 2)).astype(int) % 4
                pairs = np.array([[0, 0], [0, 1], [1, 1], [1, 0]], np.uint8)[quarter]
                pairs[:7] = np.array([[0, 0], [1, 1]], np.uint8)[(turn[:7].real < 0).astype(int)]
                raw = np.r_[(turn[:7].real < 0).astype(np.uint8), pairs[7:].reshape(-1)]
            data = raw[7:] ^ raw[3:-4] ^ raw[:-7]
            return samples, np.packbits(data[:len(data) // 8 * 8], bitorder="little").tobytes()
    return None


def _bits(carriers: np.ndarray) -> np.ndarray:
    """Symbols to bits. Wi-Fi sends the 133 half of each pair first, the other way round."""
    pairs = carriers[..., _ORDER].reshape(-1, 2)
    return viterbi.decode(pairs[:, ::-1], from_zero=True)


def read_ofdm(x: np.ndarray) -> tuple[int, bytes] | None:
    """x: from up to 160 samples before the start. -> its length in samples, frame."""
    if len(x) < 900:
        return None
    # The first 160 samples repeat every 16
    same = x[16:700] * np.conj(x[:684])
    run = np.convolve(same, np.ones(96), "valid")
    power = np.convolve(np.abs(x[16:700]) ** 2, np.ones(96), "valid") + 1e-12
    sure = np.abs(run) / power
    start = int(np.argmax(sure > 0.7))
    if sure[start] <= 0.7:
        return None
    coarse = np.angle(run[start:start + 40].sum()) / 16
    y = x[start:start + 700] * np.exp(-1j * coarse * np.arange(len(x[start:start + 700])))
    match = np.abs(np.convolve(y[:460], _LONG_TIME[::-1], "valid"))
    pairs = match[:-64] * match[64:]
    long = int(np.argmax(pairs))                                    # first of the two long symbols
    if pairs[long] < 12 * np.median(pairs) or long + 128 + 80 > len(y):
        return None
    fine = np.angle((y[long + 64:long + 128] * np.conj(y[long:long + 64])).sum()) / 64
    first = start + long - 6                    # a little early: inside the copy, not the next one
    if first < 0:
        return None
    turn = coarse + fine
    y = x[first:first + 208] * np.exp(-1j * turn * np.arange(208))
    channel = (y[:64] + y[64:128]) @ _WHEN / 2 * _LONG
    weight = np.conj(channel)

    def symbols(at: int, count: int, number: int) -> np.ndarray:
        """Soft bits of `count` symbols; `number` is that of the first, for its pilots."""
        n = first + at + np.arange(count)[:, None] * 80 + 16 + np.arange(64)
        part = x[n] * np.exp(-1j * turn * (n - first))
        got = (part @ _WHEN) * weight
        sign = _POLARITY[(number + np.arange(count)) % 127][:, None] * np.array([1, 1, 1, -1])
        pilots = got[:, np.searchsorted(_USED, _PILOTS)] * sign
        got = got * np.exp(-1j * np.angle(pilots.sum(axis=1)))[:, None]
        # a clock that is off tilts the carriers a little more with every symbol
        right, left = pilots[:, 2:].sum(axis=1), pilots[:, :2].sum(axis=1)
        tilt = np.angle(np.cumsum(right * np.conj(left))) / 28
        got = got * np.exp(-1j * tilt[:, None] * _USED)
        out: np.ndarray = got[:, np.searchsorted(_USED, _DATA)].real
        return out

    if first + 128 + 80 > len(x):
        return None
    head = _bits(symbols(128, 1, 0))
    if head[:18].sum() % 2 or head[18:].any():
        return None
    speed = int(head[0]) | int(head[1]) << 1 | int(head[2]) << 2 | int(head[3]) << 3
    length = int(np.packbits(head[5:17], bitorder="little")[:2].view("<u2")[0])
    if speed != _SIX:
        per = {0b1111: 36, 0b1010: 48, 0b1110: 72, 0b1001: 96, 0b1101: 144, 0b1000: 192,
               0b1100: 216}.get(speed)
        return (first + 208 + 80 * -(-(22 + 8 * length) // per), b"") if per else None
    count = -(-(22 + 8 * length) // 24)
    samples = first + 208 + 80 * count
    if samples > len(x) or not 28 <= length <= 1500:
        return samples, b""
    # Is it a beacon? The first few symbols tell, for a tenth of the work.
    few = _unscramble(_bits(symbols(208, 3, 1)))
    if few is None or few[2] != 0x80:
        return samples, b""
    data = _unscramble(_bits(symbols(208, count, 1)))
    return samples, data[2:2 + length] if data is not None else b""


def _unscramble(bits: np.ndarray) -> bytes | None:
    key = _SCRAMBLE.get(tuple(bits[:7]))
    if key is None:
        return None
    whole = len(bits) // 8 * 8
    return np.packbits(bits[:whole] ^ np.resize(key, whole), bitorder="little").tobytes()


# ------------------------------------------------------------------ what a beacon says
_KEYS = {2: "WPA2", 6: "WPA2", 8: "WPA3", 9: "WPA3", 24: "WPA3", 25: "WPA3", 18: "OWE",
         1: "WPA2 Enterprise", 5: "WPA2 Enterprise", 3: "WPA2 Enterprise",
         11: "WPA3 Enterprise", 12: "WPA3 Enterprise", 13: "WPA3 Enterprise"}


def _security(body: bytes) -> list[str]:
    """The key agreements in an RSN element, in order, each once."""
    at = 8 + 4 * int.from_bytes(body[6:8], "little")                # after version and ciphers
    many = int.from_bytes(body[at:at + 2], "little")
    kinds = [body[at + 2 + 4 * i:at + 6 + 4 * i] for i in range(min(many, 8))]
    return list(dict.fromkeys(_KEYS.get(k[3], "other") for k in kinds
                              if len(k) == 4 and k[:3] == b"\x00\x0f\xac"))


def read_beacon(frame: bytes) -> tuple[str, str, dict[str, Any]] | None:
    """A frame without its checksum -> address, name, facts. None if it isn't a beacon."""
    if len(frame) < 36 or frame[0] != 0x80:
        return None
    who = ":".join(f"{b:02X}" for b in frame[16:22])
    private = frame[34] >> 4 & 1
    name, kind = "", ""
    facts: dict[str, Any] = {}
    keys: list[str] = []
    at = 36
    while at + 2 <= len(frame):
        number, size = frame[at], frame[at + 1]
        body = frame[at + 2:at + 2 + size]
        at += 2 + size
        if len(body) < size:
            break
        if number == 0:
            name = body.decode("utf-8", "replace") if any(body) else ""
        elif number == 3 and size == 1:
            facts["channel"] = body[0]
        elif number == 61 and size and "channel" not in facts:
            facts["channel"] = body[0]
        elif number == 7 and size >= 3 and body[:2].isalpha():
            facts["country"] = body[:2].decode("ascii", "replace")
        elif number == 48 and size >= 8:
            keys += _security(body)
        elif number == 221 and body[:4] == b"\x00\x50\xf2\x01":
            keys.append("WPA")
        elif number == 45:
            kind = kind or "Wi-Fi 4"
        elif number == 191:
            kind = "Wi-Fi 5"
        elif number == 255 and size and body[0] == 35:
            kind = "Wi-Fi 6"
        elif number == 255 and size and body[0] == 106:
            kind = "Wi-Fi 7"
    facts["security"] = "/".join(dict.fromkeys(keys)) or ("WEP" if private else "open")
    if kind:
        facts["kind"] = kind
    if not name:
        facts["name"] = "hidden"
    facts["every"] = f"{int.from_bytes(frame[32:34], 'little') * 1.024:.0f} ms"
    return who, name, facts


class WifiDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        if rate != RATE:
            raise BridgeError("unsupported", "Wi-Fi needs a sample rate of 20 MHz")
        if want["freq"] is not None and abs(want["freq"] - center) > 1000:
            raise BridgeError("bad_request", "a Wi-Fi channel is as wide as the span: tune to its "
                                             "middle")
        self.center = center
        self.bad = 0
        self._have = np.zeros(0, np.complex64)
        self._from = 0                              # number of its first sample
        self._next = 0                              # block expected
        self._busy = 0                              # a transmission goes on until this sample
        self._floor = 0.0

    knows_gaps = True                               # its times go by the number of the block

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        if number != self._next:                    # one was lost
            self._have = self._have[:0]
        if not len(self._have):
            self._from = number * BLOCK
        self._next = number + 1
        x = np.concatenate([self._have, iq.astype(np.complex64)])
        cells = (np.abs(x[:len(x) // CELL * CELL]) ** 2).reshape(-1, CELL).mean(axis=1)
        quiet = float(np.percentile(cells, 10)) + 1e-12
        self._floor = quiet if not self._floor else min(quiet, self._floor * 1.05)
        loud = cells > 3 * self._floor
        # also where a strong one begins during a weak one
        starts = np.flatnonzero(loud & np.r_[True, cells[1:] > 3 * cells[:-1]])
        out: list[dict[str, Any]] = []
        keep = len(x) - 2 * CELL
        for cell in starts:
            at = max(0, int(cell) * CELL - CELL)
            if self._from + at + CELL < self._busy:
                continue
            if cell + SHORTEST > len(loud):         # can't tell yet
                keep = min(keep, at)
                break
            if loud[cell:cell + SHORTEST].mean() < 0.8:
                continue
            part = x[at:at + LONGEST]
            got = read_ofdm(part[:20_000]) or read_dsss(part)
            if got is None and len(part) < 20 * 260:
                keep = min(keep, at)            # not all of its preamble is here
                break
            if got is None:
                continue
            samples, frame = got
            if at + samples > len(x) and samples < LONGEST:
                keep = min(keep, at)                           # the rest comes with the next block
                break
            self._busy = self._from + at + samples
            if not frame or frame[0] != 0x80:
                continue
            if not good(frame):
                self.bad += 1
                continue
            told = read_beacon(frame[:-4])
            if told:
                who, name, facts = told
                out.append(packet((self._from + at) / RATE, "beacon", who, name, facts, self.center,
                                  power_dbfs(part[:samples]), frame[:-4]))
        keep = max(keep, len(x) - LONGEST - BLOCK)
        self._have = x[keep:]
        self._from += keep
        return out
