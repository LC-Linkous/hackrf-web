"""Signals that say something: a stereo station, and packets that the Monitor can read again.

Left out on purpose: anything that aircraft, ships, emergency services, weather warnings, pagers,
satellite navigation or key fobs would take for real. What is here is harmless if it gets out:
a packet of text, a name.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import re
from typing import Any

import numpy as np
from sdr_dsp.core import (
    design_lowpass,
    fir_apply_centered,
    fm_modulate,
    gfsk_modulate,
    resample_poly,
)

from .decode import ble, lora, narrow, rds
from .params import BridgeError, choice, integer, number

KINDS = ("stereo", "aprs", "lora", "ble")
RATE = 2_000_000
CALL = r"[A-Z0-9]{3,6}(-(1[0-5]|[0-9]))?"


def _text(p: dict[str, Any], name: str, most: int, default: str) -> str:
    v = p.get(name, default)
    if not isinstance(v, str) or not v.isascii() or not v.isprintable() or not (
            0 < len(v.encode()) <= most):
        raise BridgeError("bad_request", f"{name} must be 1 to {most} plain letters")
    return v


def _spaced(x: np.ndarray, rate: float, p: dict[str, Any], least: float
            ) -> tuple[np.ndarray, float]:
    """A packet, and silence until the next one."""
    every = number(p, "every", least, 10, max(least, 1.0))
    size = max(round(every * rate), len(x) + round(0.02 * rate))
    return np.concatenate([x, np.zeros(size - len(x), x.dtype)]), size / rate


# ---------------------------------------------------------------- a station in stereo
def rds_bits(pi: int, name: str, text: str) -> list[int]:
    """The name and a text, as groups 0A and 2A."""
    out: list[int] = []

    def group(b: int, c: int, d: int) -> None:
        for word, offset in zip((pi, b, c, d), (0x0FC, 0x198, 0x168, 0x1B4), strict=True):
            block = word << 10 | (rds._check(word) ^ offset)
            out.extend(block >> (25 - i) & 1 for i in range(26))
    name = name.ljust(8)
    text = text + "\r"
    text = text.ljust(-(-len(text) // 4) * 4)
    for i in range(max(8, len(text) // 4)):
        j = i % (len(text) // 4)
        w = [ord(c) for c in text[4 * j:4 * j + 4]]
        group(2 << 12 | j, w[0] << 8 | w[1], w[2] << 8 | w[3])
        k = i % 4
        group(k, 0xE0E0, ord(name[2 * k]) << 8 | ord(name[2 * k + 1]))
    return out


def _stereo(p: dict[str, Any]) -> tuple[np.ndarray, float, dict[str, Any]]:
    left, right = number(p, "left", 30, 15e3, 1000), number(p, "right", 30, 15e3, 400)
    name, text = _text(p, "name", 8, "TEST"), _text(p, "text", 48, "hackrf-web test signal")
    bits = rds_bits(0xFFFF, name, text)         # an identity that no station has
    if sum(bits) % 2:                           # sent as changes, so the loop closes only then
        bits = bits * 2
    line = np.cumsum(bits) % 2
    rate = 250_000
    n = round(len(bits) / rds.BITS * rate)
    turns = np.arange(n) / n * len(bits)        # in bits: 16 cycles of the pilot each
    seconds = len(bits) / rds.BITS
    half = np.where(turns % 1 < 0.5, 1.0, -1.0) * (2.0 * line[turns.astype(int)] - 1)
    edge = 400                                  # a loop, for the filter too
    taps = design_lowpass(rate, 2400, num_taps=301)
    data = np.asarray(fir_apply_centered(np.r_[half[-edge:], half, half[:edge]], taps)).real
    at = 2 * np.pi * np.arange(n) / n
    tone = [np.sin(max(1, round(f * seconds)) * at) for f in (left, right)]
    pilot = 2 * np.pi * 16 * turns
    mpx = (0.8 * ((tone[0] + tone[1]) / 2 + (tone[0] - tone[1]) / 2 * np.sin(2 * pilot))
           + 0.09 * np.sin(pilot) + 0.05 * data[edge:-edge] * np.sin(3 * pilot))
    phase = 2 * np.pi * 75e3 * np.cumsum(mpx) / rate
    phase -= phase[-1] / n * np.arange(1, n + 1)
    slow = np.exp(1j * np.r_[phase[-edge:], phase, phase[:edge]])
    up = RATE // rate
    x = np.asarray(resample_poly(slow, up, 1))[edge * up:(edge + n) * up]
    return x, RATE, {"left": left, "right": right, "name": name, "text": text, "deviation": 75e3}


# ---------------------------------------------------------------- packet radio
def hdlc(data: bytes) -> list[int]:
    """Checksum, stuffed zeros, flags and NRZI."""
    crc = narrow.crc_x25(data).to_bytes(2, "little")
    out, ones = [], 0
    for v in np.unpackbits(np.frombuffer(data + crc, np.uint8), bitorder="little"):
        out.append(int(v))
        ones = ones + 1 if v else 0
        if ones == 5:
            out.append(0)
            ones = 0
    flag, level, line = [0, 1, 1, 1, 1, 1, 1, 0], 1, []
    for b in flag * 32 + out + flag * 3:
        level ^= 1 - b
        line.append(level)
    return line


def _aprs(p: dict[str, Any]) -> tuple[np.ndarray, float, dict[str, Any]]:
    """A status text. It has no path, so that no repeater passes it on."""
    call, text = _text(p, "call", 9, "N0CALL").upper(), _text(p, "text", 60, "Test")
    if re.fullmatch(CALL, call) is None:
        raise BridgeError("bad_request", "call must be a call sign, like W1AW or W1AW-9")
    frame = b""
    for i, who in enumerate(("APRS", call)):
        name, _, ssid = who.partition("-")
        frame += bytes(ord(c) << 1 for c in name.ljust(6)) + bytes([0x60 | int(ssid or 0) << 1 | i])
    line = np.array(hdlc(frame + b"\x03\xf0>" + text.encode()))
    bit = (np.arange(int(len(line) * RATE / 1200)) * 1200 / RATE).astype(int)
    audio = np.sin(2 * np.pi * np.cumsum(np.where(line[bit], 1200, 2200)) / RATE)
    x, every = _spaced(np.asarray(fm_modulate(audio, RATE, 3000)), RATE, p, 1.0)
    return x, RATE, {"call": call, "text": text, "every": every, "deviation": 3000}


# ---------------------------------------------------------------- LoRa
def lora_symbols(data: bytes, sf: int, code: int, slow: bool) -> list[int]:
    """Whitening, checksum, Hamming code, interleaving and Gray code: decode/lora.py, backwards."""
    crc = lora.checksum(data)
    white = bytes(b ^ w for b, w in zip(data, lora.WHITE)) + crc.to_bytes(2, "little")
    nibbles = [n for b in white for n in (b & 15, b >> 4)]
    head = [len(data) >> 4, len(data) & 15, code << 1 | 1]
    a, b, c = ([v >> 3 & 1, v >> 2 & 1, v >> 1 & 1, v & 1] for v in head)
    check = [a[0] ^ a[1] ^ a[2] ^ a[3], a[0] ^ b[0] ^ b[1] ^ b[2] ^ c[3],
             a[1] ^ b[0] ^ b[3] ^ c[0] ^ c[2], a[2] ^ b[1] ^ b[3] ^ c[1] ^ c[2] ^ c[3],
             a[3] ^ b[2] ^ c[0] ^ c[1] ^ c[2] ^ c[3]]
    head += [check[0], int("".join(map(str, check[1:])), 2)]
    todo, out, first = head + nibbles, [], True
    while todo:
        bits = sf - 2 if first or slow else sf          # the header is always sent the slow way
        take, rate = todo[:bits], 4 if first else code
        todo = todo[bits:]
        out += [s << 2 | 0 if first or slow else s
                for s in _interleave(take + [0] * (bits - len(take)), bits, rate)]
        first = False
    return [(s + 1) % (1 << sf) for s in out]


def _interleave(nibbles: list[int], bits: int, code: int) -> list[int]:
    size = 4 + code
    table = [c >> (8 - size) for c in (lora.CODES_5 if code == 1 else lora.CODES)]
    words = [table[int(f"{n:04b}"[::-1], 2)] for n in nibbles]
    out = []
    for i in range(size):
        gray = 0
        for j in range(bits):
            gray |= (words[(i - j - 1) % bits] >> (size - 1 - i) & 1) << (bits - 1 - j)
        s = 0
        while gray:                                     # Gray code to number
            s ^= gray
            gray >>= 1
        out.append(s)
    return out


def _lora(p: dict[str, Any]) -> tuple[np.ndarray, float, dict[str, Any]]:
    """A packet of plain text, in no network."""
    text, sf = _text(p, "text", 60, "Hello from hackrf-web"), integer(p, "sf", 7, 12, 9)
    width = choice(p, "width", (125e3, 250e3, 500e3), 125e3)
    code, n = 1, 1 << sf
    symbols = lora_symbols(text.encode(), sf, code, (n / width) > 0.016)
    k = round(RATE / width)
    t = np.arange(n * k) / k

    def up(s: int) -> np.ndarray:
        f = (t + s) % n
        out: np.ndarray = np.exp(2j * np.pi * np.cumsum(f - n / 2) / n / k)
        return out
    down, sync = np.conj(up(0)), 0x12
    x = np.concatenate([*[up(0)] * 8, up(8 * (sync >> 4)), up(8 * (sync & 15)), down, down,
                        down[:n * k // 4], *map(up, symbols)])
    x, every = _spaced(x, RATE, p, 0.5)
    return x, RATE, {"text": text, "sf": sf, "width": width, "every": every}


# ---------------------------------------------------------------- a Bluetooth beacon
def _ble(p: dict[str, Any]) -> tuple[np.ndarray, float, dict[str, Any]]:
    """An advertisement that nothing can connect to, with a name and nothing else."""
    name, channel = _text(p, "text", 20, "hackrf-web"), integer(p, "channel", 37, 39, 37)
    rate, who = 4e6, bytes.fromhex("0100efcdabc0")      # random, fixed: C0:AB:CD:EF:00:01
    said = b"\x02\x01\x04" + bytes([len(name) + 1, 9]) + name.encode()
    pdu = bytes([0x42, len(who + said)]) + who + said
    bits = np.unpackbits(np.frombuffer(pdu + ble.crc24(pdu), np.uint8), bitorder="little")
    bits ^= ble._whitening(channel, len(bits))
    start = np.unpackbits(np.frombuffer(bytes.fromhex("aad6be898e"), np.uint8), bitorder="little")
    x = np.asarray(gfsk_modulate(np.r_[start, bits], rate, 4, 250e3))
    x, every = _spaced(x, rate, {"every": p.get("every", 0.1)}, 0.1)
    return x, rate, {"text": name, "channel": channel, "every": every}


def make(kind: str, p: dict[str, Any]) -> tuple[np.ndarray, float, dict[str, Any]]:
    """One loop of it, its sample rate, and what it really is."""
    makers = {"stereo": _stereo, "aprs": _aprs, "lora": _lora, "ble": _ble}
    x, rate, made = makers[kind](p)
    return x, float(rate), made
