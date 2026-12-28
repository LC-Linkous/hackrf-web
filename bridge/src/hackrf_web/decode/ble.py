"""Bluetooth Low Energy advertisements (1M PHY, channels 37, 38 and 39).

After sdr_dsp's examples/ble_receiver.py, for a stream instead of a file.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Any

import numpy as np
from sdr_dsp import find_bursts, fsk_demod, sample_symbols

from ..channel import Channel
from ..params import BridgeError
from ..pipeline import BLOCK

CHANNELS = {37: 2402e6, 38: 2426e6, 39: 2480e6}
SYMBOL_RATE = 1_000_000
DEVIATION = 250e3
ACCESS = 0x8E89BED6
SHORTEST, LONGEST = 80e-6, 2.2e-3           # seconds
STANDS_OUT = 10.0                           # dB above the noise in the channel
TYPES = {0: "ADV_IND", 1: "ADV_DIRECT_IND", 2: "ADV_NONCONN_IND", 3: "SCAN_REQ",
         4: "SCAN_RSP", 5: "CONNECT_IND", 6: "ADV_SCAN_IND", 7: "ADV_EXT_IND"}
WITH_DATA = (0, 2, 4, 6)                    # an address, then advertising data
COMPANIES = {0x0006: "Microsoft", 0x004C: "Apple", 0x0059: "Nordic Semiconductor",
             0x0075: "Samsung", 0x0087: "Garmin", 0x009E: "Bose", 0x00E0: "Google",
             0x02E5: "Espressif", 0x0499: "Ruuvi"}
SERVICES = {0x180A: "device information", 0x180D: "heart rate", 0x180F: "battery",
            0x1812: "keyboard or mouse", 0x181A: "environmental sensing",
            0xFD6F: "exposure notification", 0xFEAA: "Eddystone"}


def _whitening(channel: int, bits: int) -> np.ndarray:
    r = [1] + [(channel >> (5 - i)) & 1 for i in range(6)]
    out = np.empty(bits, np.uint8)
    for i in range(bits):
        o = r[6]
        out[i] = o
        r = [o, r[0], r[1], r[2], r[3] ^ o, r[4], r[5]]
    return out


def crc24(pdu: bytes) -> bytes:
    """The three bytes that follow the PDU on the air, each least significant bit first."""
    reg = 0xAAAAAA                                      # 0x555555, mirrored
    for byte in pdu:
        reg ^= byte
        for _ in range(8):
            reg = (reg >> 1) ^ (0xDA6000 if reg & 1 else 0)
    return reg.to_bytes(3, "little")


def _address(b: bytes) -> str:
    return ":".join(f"{x:02X}" for x in b[::-1])


def _number(b: bytes) -> str:
    return f"0x{int.from_bytes(b[:2], 'little'):04X}"


def describe(pdu: bytes) -> dict[str, Any]:
    """What a PDU with a good checksum says."""
    kind, body = pdu[0] & 0x0F, pdu[2:]
    facts: dict[str, Any] = {}
    name = ""
    who = _address(body[:6]) if kind != 7 and len(body) >= 6 else ""
    if who:
        top = int(who[:2], 16) >> 6
        facts["address"] = ("public" if not pdu[0] & 0x40 else
                            {0: "random, changes", 1: "random, changes", 3: "random, fixed"}.get(
                                top, "random"))
    if kind in (1, 3, 5) and len(body) >= 12:
        facts["to"] = _address(body[6:12])
    said = []
    if kind in WITH_DATA:
        data, i = body[6:], 0
        while i + 1 < len(data) and data[i]:
            ad, value = data[i + 1], data[i + 2:i + 1 + data[i]]
            i += 1 + data[i]
            if ad in (0x08, 0x09):
                name = facts["name"] = value.decode("utf-8", "replace")
            elif ad == 0x0A and len(value) == 1:
                facts["sent at"] = f"{int.from_bytes(value, 'big', signed=True)} dBm"
            elif ad == 0xFF and len(value) >= 2:
                company = int.from_bytes(value[:2], "little")
                facts["maker"] = COMPANIES.get(company, _number(value))
                if company == 0x004C and value[2:4] == b"\x02\x15" and len(value) >= 25:
                    u = value[4:20].hex()
                    facts["iBeacon"] = (f"{u[:8]}-{u[8:12]}-{u[12:16]}-{u[16:20]}-{u[20:]} "
                                        f"major {int.from_bytes(value[20:22], 'big')} "
                                        f"minor {int.from_bytes(value[22:24], 'big')}")
                else:
                    facts["data"] = value[2:].hex()
            elif ad in (0x02, 0x03, 0x16) and len(value) >= 2:
                service = int.from_bytes(value[:2], "little")
                facts["service"] = SERVICES.get(service, _number(value))
                if ad == 0x16:
                    facts["service data"] = value[2:].hex()
        said = [f"{k} {v}" for k, v in facts.items() if k not in ("address", "name")]
    elif "to" in facts:
        said = [f"to {facts['to']}"]
    return {"type": TYPES.get(kind, f"type {kind}"), "who": who, "name": name,
            "info": ", ".join(said), "facts": facts}


class _OneChannel:
    def __init__(self, rate: float, offset: float, number: int) -> None:
        factor = max(k for k in range(1, int(rate // 4e6) + 1)
                     if rate % k == 0 and rate / k % SYMBOL_RATE == 0)
        self.number, self.freq = number, CHANNELS[number]
        self.cut = Channel(rate, offset, factor, 0.7e6, min(1.4e6, rate / factor / 2 * 0.98))
        self.rate = self.cut.rate
        self.sps = round(self.rate / SYMBOL_RATE)
        self.names: dict[str, str] = {}
        self.bad = 0
        self._white = _whitening(number, 8 * 260)
        self._sync = 2.0 * np.unpackbits(np.frombuffer(ACCESS.to_bytes(4, "little"), np.uint8),
                                         bitorder="little") - 1
        self._kept = np.empty(0, np.complex64)
        self._seen = 0                              # samples before the kept ones

    def samples(self, block: np.ndarray) -> list[dict[str, Any]]:
        x = np.concatenate([self._kept, self.cut(block)])
        size = np.abs(x)
        floor = float(np.median(size)) or 1e-12
        pad, out = 2 * self.sps, []
        keep_from = max(0, len(x) - pad)
        for a, b in find_bursts(x, threshold=floor * 10 ** (STANDS_OUT / 20),
                                min_gap=4 * self.sps, min_len=int(SHORTEST * self.rate)):
            if b >= len(x) - 4 * self.sps:          # it goes on in the next block
                if b - a < LONGEST * self.rate:
                    keep_from = max(0, a - pad)
                continue
            if b - a > LONGEST * self.rate:
                continue
            got = self._packet(x[max(0, a - pad):b + pad])
            if got is not None:
                got["at"] = (self._seen + a) / self.rate
                got["level"] = 10 * float(np.log10(np.mean(size[a:b] ** 2) + 1e-20))
                out.append(got)
        self._seen += keep_from
        self._kept = x[keep_from:]
        return out

    def _packet(self, burst: np.ndarray) -> dict[str, Any] | None:
        raw = fsk_demod(burst, sample_rate=self.rate, threshold_hz=None,
                        smooth_samples=self.sps // 2,
                        channel_bw_hz=2 * (DEVIATION + SYMBOL_RATE / 2))
        bits = sample_symbols(raw, self.sps)
        if len(bits) < 32 + 16 + 24:
            return None
        match = np.correlate(2.0 * bits - 1, self._sync, mode="valid")
        k = int(np.argmax(match))
        if match[k] < 30:                           # one wrong bit of 32 is allowed
            return None
        body = bits[k + 32:]
        body = body[:len(self._white)] ^ self._white[:len(body)]
        pdu = np.packbits(body[:len(body) // 8 * 8], bitorder="little").tobytes()
        if len(pdu) < 2 or len(pdu) < pdu[1] + 5:
            return None
        end = 2 + pdu[1]
        if crc24(pdu[:end]) != pdu[end:end + 3]:
            self.bad += 1
            return None
        got = describe(pdu[:end])
        if got["name"]:
            self.names[got["who"]] = got["name"]
        got["name"] = self.names.get(got["who"], "")
        return {**got, "freq": self.freq, "channel": self.number,
                "raw": (ACCESS.to_bytes(4, "little") + pdu[:end + 3]).hex()}


class BleDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        if rate < 4e6 or rate % 1e6:
            raise BridgeError("unsupported", "BLE needs a sample rate of 4 MHz or more, in whole "
                                             "MHz")
        self.channels = [_OneChannel(rate, f - center, n) for n, f in CHANNELS.items()
                         if abs(f - center) <= rate / 2 - 0.8e6]
        if not self.channels:
            raise BridgeError("bad_request", "BLE advertises at 2402, 2426 and 2480 MHz, and none "
                                             "of them is in the span")

    @property
    def bad(self) -> int:
        return sum(c.bad for c in self.channels)

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        assert len(iq) == BLOCK
        return [p for c in self.channels for p in c.samples(iq)]
