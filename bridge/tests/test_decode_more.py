"""The narrow protocols and LoRa, Zigbee and RDS, against what others sent or encoded.

Where the reference comes from is said at each. The modulators here follow the
standards, not the decoders.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import binascii
from typing import Any

import numpy as np
import pytest
from conftest import Client
from hackrfpy import encode_iq
from hackrfpy.sigmf import write_sigmf_meta
from sdr_dsp import fm_modulate, gfsk_modulate
from sdr_dsp.core import resample_poly

from hackrf_web.decode import DECODERS, acars, ais, aprs, lora, narrow, rds, rs41, zigbee
from hackrf_web.params import BridgeError
from hackrf_web.pipeline import BLOCK

RATE = 48_000
WANT = {"freq": None, "width": 125e3, "sf": 0}


def on_air(x: np.ndarray, offset: float, rate: float = 2e6, amp: float = 0.1,
           noise: float = 0.01, seed: int = 4) -> np.ndarray:
    """A signal of 48,000 samples a second, in a span, off its frequency a little, with noise."""
    up = resample_poly(np.asarray(x, np.complex64), 125, 24)
    return in_span(resample_poly(up, round(rate / 250e3), 1), offset, rate, amp, noise, seed)


def in_span(x: np.ndarray, offset: float, rate: float, amp: float = 0.1, noise: float = 0.01,
            seed: int = 4) -> np.ndarray:
    x = np.concatenate([x, np.zeros(int(0.35 * rate))])
    x = x[:len(x) // BLOCK * BLOCK] * amp * np.exp(
        2j * np.pi * offset * np.arange(len(x) // BLOCK * BLOCK) / rate)
    rng = np.random.default_rng(seed)
    out: np.ndarray = (x + noise * (rng.standard_normal(len(x)) + 1j * rng.standard_normal(
        len(x)))).astype(np.complex64)
    return out


def decoded(name: str, iq: np.ndarray, rate: float, center: float, **want: Any
            ) -> list[dict[str, Any]]:
    d = DECODERS[name](rate, center, {**WANT, **want})
    return [p for k, b in enumerate(iq.reshape(-1, BLOCK)) for p in d.block(k, b)]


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
    for b in flag * 20 + out + flag * 3:
        level ^= 1 - b
        line.append(level)
    return line


def test_checksums_have_the_published_check_values() -> None:
    assert narrow.crc_x25(b"123456789") == 0x906E
    assert narrow.crc_ccitt(b"123456789") == 0x2189                    # CRC-16/KERMIT
    assert zigbee._crc(b"123456789" + (0x2189).to_bytes(2, "little")) == 0


# ---------------------------------------------------------------- ships
# made with pyais 3.3.1
SHIPS = ["0457461d642007b6ad32d61746d2c8470001800000",
         "1457461d64000000017103c72cf42014823d28135014800000000000003c0a0780000000007ce157"
         "8193d22c000000000000000000",
         "48509d6b0000376accc10172c9e038400000000000",
         "60509d6b004c506010f1c000000000000000000000",
         "54ece8ed00212a7b306e000000000000000000000d5b6ce02e3bf000000000000000000000000000"
         "0000000000"]


@pytest.mark.parametrize("offset", [0, 1500, -2500])
def test_ships(offset: float) -> None:
    parts = [np.zeros(3000)]
    for h in SHIPS:
        parts += [gfsk_modulate(hdlc(bytes.fromhex(h)), RATE, 5, 2400, bt=0.4), np.zeros(2000)]
    got = decoded("ais", on_air(np.concatenate(parts), 161.975e6 - 162.4e6 + offset), 2e6, 162.4e6)
    assert [p["raw"] for p in got] == SHIPS
    a, b, c, d, e = got
    assert a["who"] == "366053209" and a["freq"] == 161.975e6
    assert a["facts"] == {"status": "under way", "position": "40.67890, -74.01230",
                          "speed": "12.3 kt", "course": "211.9°"}
    assert b["name"] == "HARBOR STAR" and b["facts"]["to"] == "NEW YORK"
    assert b["facts"]["length"] == "50 m" and b["facts"]["kind"] == "passenger"
    assert c["facts"]["position"] == "40.50000, -74.10000"
    assert d["name"] == "SEA DOG" and e["name"] == "BUOY 7"


# ---------------------------------------------------------------- amateur radio
def ax25(line: str) -> bytes:
    head, info = line.split(":", 1)
    who, rest = head.split(">")
    to, *path = rest.split(",")
    out = b""
    calls = [to, who, *path]
    for i, call in enumerate(calls):
        name, _, ssid = call.partition("-")
        out += bytes(ord(c) << 1 for c in name.ljust(6))
        out += bytes([0x60 | int(ssid or 0) << 1 | (i == len(calls) - 1)])
    return out + b"\x03\xf0" + info.encode("latin-1")


# the values are what aprslib 0.7.2 reads from the same lines
APRS = [
    ("W1AW-9>APRS,WIDE1-1:!4141.70N/07243.62W>045/030/A=000512Hello", "position",
     {"position": "41.6950, -72.7270", "speed": "30 kt", "course": "45°", "altitude": "512 ft",
      "says": "Hello", "path": "WIDE1-1"}),
    ("N0CALL>APRS:@092345z4903.50N/07201.75W_220/004g005t-07r000p000P000h50b09900", "weather",
     {"position": "49.0583, -72.0292", "wind": "4 mph from 220°", "temperature": "-7 °F",
      "humidity": "50 %", "pressure": "990 hPa", "gusts": "5 mph"}),
    ('WB2OSZ-5>S7RWUX:`c_n"KX>/"4b}hello', "position",
     {"position": "37.4597, -171.1303", "speed": "64 kt", "course": "360°", "altitude": "75 m",
      "says": "hello"}),
    ("N1XYZ>APRS::W1AW-9   :how are you?", "message", {"to": "W1AW-9", "says": "how are you?"}),
    ("AB1CD>APDR16:=/5L!!<*e7>7P[Android", "position",
     {"position": "49.5000, -72.7500", "speed": "36 kt", "course": "88°", "says": "Android"})]


def test_amateur_radio() -> None:
    parts = [np.zeros(3000)]
    for line, _, _ in APRS:
        tone = np.where(np.repeat(hdlc(ax25(line)), 40), 1200, 2200)
        parts += [np.sin(2 * np.pi * np.cumsum(tone) / RATE), np.zeros(4000)]
    x = fm_modulate(np.concatenate(parts), RATE, 3000)
    got = decoded("aprs", on_air(x, -410e3 + 1000, amp=0.02), 2e6, 144.8e6)
    assert [(p["who"], p["type"], p["facts"]) for p in got] == [
        (line.split(">")[0], kind, facts) for line, kind, facts in APRS]


def test_no_packet_can_break_the_readers() -> None:
    rng = np.random.default_rng(6)
    for _ in range(3000):
        raw = rng.integers(0, 256, rng.integers(1, 60), dtype=np.uint8).tobytes()
        ais.read(raw.ljust(12, b"\0"))
        lora.read(raw, 0x34)
        lora.read(raw, 0x2B)
        zigbee.read(raw.ljust(3, b"\0"))
        acars.read(raw.ljust(14, b"\0"))
        try:
            aprs.read("S7RWUX", b"!=@;`:"[raw[0] % 6:raw[0] % 6 + 1] + raw)
        except (ValueError, IndexError):
            pass                            # the decoder shows these as they are


# ---------------------------------------------------------------- aircraft text
# a message of 2014 with its parity and checksum, from the test recording of acarsdec
MESSAGE = ("45ae4cceadc4d9d91551b0b602d33437c1c4d9b038b34a832c5e")


def test_aircraft_text() -> None:
    data = bytes.fromhex(MESSAGE)
    bits = np.unpackbits(np.frombuffer(b"\xff" * 16 + b"\x2b\x2a\x16\x16\x01" + data + b"\x7f",
                                       np.uint8),
                         bitorder="little")
    # MSK: 2400 Hz where a bit is like the one before, 1200 Hz where it is not
    change = np.concatenate([[0], bits[1:] != bits[:-1]])
    tone = np.repeat(np.where(change, 1200, 2400), 20)
    x = 1 + 0.8 * np.sin(2 * np.pi * np.cumsum(tone) / RATE)
    x = np.concatenate([np.zeros(3000), x, np.zeros(3000)])
    got = decoded("acars", on_air(x, 131.55e6 - 132.2e6, amp=0.05), 2e6, 132.2e6)
    assert len(got) == 1 and got[0]["freq"] == 131.55e6
    assert (got[0]["who"], got[0]["name"]) == ("LN-DYY", "DY083J")
    assert got[0]["facts"] == {"label": "Q0", "flight": "DY083J"}


# ---------------------------------------------------------------- weather alerts
ALERT = "ZCZC-WXR-TOR-036061-036047+0045-3622130-KOKX/NWS-"


def alert(text: str, baud: float) -> np.ndarray:
    bits = "".join(f"{b:08b}"[::-1] for b in b"\xab" * 16 + text.encode())
    n = int(len(bits) * RATE / baud)
    at = (np.arange(n) * baud / RATE).astype(int)
    tone = np.where(np.array([c == "1" for c in bits])[at], 6250 / 3, 1562.5)
    return np.concatenate([np.sin(2 * np.pi * np.cumsum(tone) / RATE), np.zeros(RATE)])


@pytest.mark.parametrize("baud", [520.83, 521.7])        # the second as EASGen 0.1.9 sends it
def test_weather_alert_is_told_once(baud: float) -> None:
    hurt = ALERT.replace("TOR", "TOX")                          # one of the three copies
    x = np.concatenate([alert(ALERT, baud), alert(hurt, baud), alert(ALERT, baud)])
    x = np.concatenate([np.zeros(3000), 0.7 * x, np.zeros(5 * RATE)])
    x = fm_modulate(x, RATE, 4000)
    got = decoded("same", on_air(x, 162.55e6 - 163.2e6, amp=0.02), 2e6, 163.2e6)
    assert len(got) == 1 and got[0]["type"] == "Tornado warning" and got[0]["who"] == "KOKX/NWS"
    assert got[0]["facts"] == {"for": "NY county 061; NY county 047", "lasts": "0 h 45 min",
                               "issued": "day 362, 21:30 UTC"}
    assert got[0]["freq"] == 162.55e6


# ---------------------------------------------------------------- weather balloon
# a frame that a balloon over Croatia sent on 17 July 2014
FRAME = ("8635f44093df1a6068df1596bb21cc3d6b51dfafc0071f545d91e4cfb6dde16bdd978db0bca9"
         "3ca77c5775f6aa0f1c2a24b9c0d446cc5b2d0f7928b7134b313933303330381b00000100000b"
         "000000000732303200fa0014000500000000000000000082cc7a2aea210228fe01e9e6023e13"
         "08b51d07e12208070c022bfe01eae602000000000000000000000000000000bdc67c1e0907af"
         "204a17189119f90ad10ed20cfc1ff915cd02f706ce1df605f5ff00a75e7d5911f33101ffacbb"
         "272066f2003fb79500b807000773541bfdaafff56995195da90052ca000c7e93007e218c09f9"
         "4fffa385561ab8d6fe5a5cc10fb067003c32b01f91d6005d000000468fff4043d61c5a23ffff"
         "00000000000004a47b157bd7b519585b5007d7152e1b6f032ffde10009020e16b97611000000"
         "0000000000000000000000000000ecc7")


def test_weather_balloon() -> None:
    frame = bytes.fromhex(FRAME)
    raw = bytes(b ^ rs41.MASK[k % 64] for k, b in enumerate(frame))
    bits = np.unpackbits(np.frombuffer(raw, np.uint8), bitorder="little")
    x = gfsk_modulate(np.concatenate([[0, 1] * 160, bits, [0, 1] * 200]), RATE, 10, 2400)
    got = decoded("sonde", on_air(x, -0.5e6 + 2000, amp=0.02), 2e6, 402.5e6, freq=402e6)
    assert len(got) == 1 and got[0]["who"] == "K1930308"
    # as rs41mod of rs1729/RS gives them
    assert got[0]["facts"] == {
        "frame": 5047, "battery": "2.7 V", "position": "45.66939, 15.87963", "altitude": "28527 m",
        "climb": "6.1 m/s", "speed": "9.8 m/s", "satellites": 9}


# ---------------------------------------------------------------- lora
# symbols from lora-phy 0.3.0: spreading, bandwidth, code, packet, symbols
LORA = [
    (7, 125000, 1, "40f17dbe4900020001954378762b11ff0d",
     [85, 49, 1, 13, 109, 29, 89, 73, 27, 67, 34, 89, 30, 12, 13, 40, 77, 79, 2, 13, 33, 73,
      30, 65, 102, 89, 3, 64, 17, 50, 114, 76, 98, 83, 42, 85, 22, 17, 86, 86, 86, 86, 1, 86,
      86, 86, 86, 1, 86, 86, 86, 86, 1, 86, 86, 86, 86, 1]),
    (9, 125000, 3, "68656c6c6f2066726f6d206861636b72662d776562",
     [297, 77, 453, 61, 297, 461, 145, 57, 334, 449, 25, 151, 406, 315, 10, 496, 181, 364,
      413, 339, 450, 242, 175, 316, 247, 76, 48, 225, 51, 251, 208, 65, 404, 186, 97, 25, 387,
      212, 385, 469, 222, 56, 22, 342, 342, 342, 342, 342, 342, 342]),
    (11, 250000, 1, "ffffffff78563412efbeadde63080000000102030405060708090a0b0c0d0e0f10111213",
     [989, 2033, 2017, 1, 1733, 1665, 461, 325, 1159, 1348, 354, 101, 907, 1039, 493, 1791,
      1715, 613, 21, 42, 1965, 167, 580, 955, 371, 1749, 50, 328, 128, 64, 416, 1293, 738,
      131, 541, 1993, 919, 1395, 1408, 1350, 1703, 1874, 770, 1366, 1366, 1366, 1366, 1, 1366,
      1366, 1366, 1366, 1, 1366, 1366, 1366, 1366, 1, 1366, 1366, 1366, 1366, 1]),
    (12, 125000, 4, "736c6f77",
     [2077, 1537, 4061, 3873, 1097, 3501, 4085, 3169, 2741, 1433, 3373, 2721, 3409, 3413,
      2349, 1897])]


def chirps(sf: int, width: float, symbols: list[int], sync: int) -> np.ndarray:
    """Two samples to a chip."""
    n = 1 << sf
    t = np.arange(2 * n) / 2

    def up(s: int) -> np.ndarray:
        f = (t + s) % n
        return np.exp(1j * np.pi * np.cumsum(2 * f - n) / n / 2)
    down = np.conj(up(0))
    parts = [up(0)] * 8 + [up(8 * (sync >> 4)), up(8 * (sync & 15)), down, down, down[:n // 2]]
    return np.concatenate([np.zeros(n + 7), *parts, *map(up, symbols), np.zeros(4 * n)])


@pytest.mark.parametrize("sf,width,code,packet,symbols", LORA)
@pytest.mark.parametrize("offset", [0, 9000, -17000])
def test_lora(sf: int, width: float, code: int, packet: str, symbols: list[int],
              offset: float) -> None:
    sync = 0x2B if sf == 11 else 0x34
    x = np.repeat(chirps(sf, width, symbols, sync), round(4e6 / (2 * width)))
    got = decoded("lora", in_span(x, 1e6 + offset, 4e6, 0.05), 4e6, 905e6, freq=906e6, width=width)
    assert [p["raw"] for p in got] == [packet]
    assert got[0]["facts"]["spreading"] == f"SF{sf}" and got[0]["facts"]["code"] == f"4/{4 + code}"
    assert got[0]["freq"] == pytest.approx(906e6 + offset, abs=400)
    if sf == 11:
        assert got[0]["type"] == "Meshtastic" and got[0]["who"] == "!12345678"
        assert got[0]["facts"]["to"] == "everyone" and got[0]["facts"]["encrypted"] == "20 bytes"
    if sf == 7:                             # the example in every LoRaWAN tutorial
        assert got[0]["type"] == "data up" and got[0]["who"] == "49BE7DF1"
        assert got[0]["facts"]["counter"] == 2 and got[0]["facts"]["port"] == 1


def test_lora_whitening_is_the_one_everybody_uses() -> None:
    assert lora.WHITE[:16].hex() == "fffefcf8f0e1c2850b172f5ebc78f1e3"       # gr-lora_sdr


# ---------------------------------------------------------------- zigbee
# IEEE 802.15.4-2006, table 24
CHIPS = """11011001110000110101001000101110 11101101100111000011010100100010
00101110110110011100001101010010 00100010111011011001110000110101
01010010001011101101100111000011 00110101001000101110110110011100
11000011010100100010111011011001 10011100001101010010001011101101
10001100100101100000011101111011 10111000110010010110000001110111
01111011100011001001011000000111 01110111101110001100100101100000
00000111011110111000110010010110 01100000011101111011100011001001
10010110000001110111101110001100 11001001011000000111011110111000""".split()


# control, addresses -> to, from, network. The table for frames of 2015 is 7-2 of 802.15.4-2015
@pytest.mark.parametrize("control, rest, facts", [
    (0xA841, "07 3412 0100 0200", ("0001", "0002", "1234")),            # both short, one network
    (0xEC01, "07 3412 0807060504030201 1817161514131211",
     ("0102030405060708", "1112131415161718", "1234")),                 # both long
    (0xEC41, "07 0807060504030201 1817161514131211",
     ("0102030405060708", "1112131415161718", None)),
    (0x2901, "3412 0100", ("0001", "", "1234")),                        # without a number
    (0xA001, "07 3412 0200", (None, "0002", "1234"))])
def test_the_addresses_of_newer_zigbee_frames(control: int, rest: str,
                                              facts: tuple[str | None, str, str | None]) -> None:
    _, who, got = zigbee.read(control.to_bytes(2, "little") + bytes.fromhex(rest) + b"abc")
    assert (got.get("to"), who, got.get("network")) == facts
    assert got["bytes"] == 3 and ("number" in got) == (control != 0x2901)


def test_altitude_and_humidity_as_they_are_sent() -> None:
    # S] is 4610, and 1.002 to that power 10004.5: the example of the APRS specification
    kind, facts = aprs.read("APRS", b"=/5L!!<*e7OS]S")
    assert (kind, facts["altitude"]) == ("position", "10005 ft")
    facts = aprs.read("APRS", b"@092345z4903.50N/07201.75W_220/004g005t077h00b09900")[1]
    assert facts["humidity"] == "100 %"
    assert "position" not in aprs.read("APRS", b"=~~~~~~~~~~~~~~~")[1]


@pytest.mark.parametrize("rate", [4e6, 8e6])
def test_zigbee(rate: float) -> None:
    frames = [bytes.fromhex("030801ffffffff07"),
              bytes.fromhex("418805341200000112") + b"hello", bytes.fromhex("020005")]
    k, parts = round(rate / 2e6), [np.zeros(3000)]
    pulse = np.sin(np.pi * np.arange(2 * k) / (2 * k))
    for f in frames:
        mirror = bytes(int(f"{b:08b}"[::-1], 2) for b in f)
        crc = int(f"{binascii.crc_hqx(mirror, 0):016b}"[::-1], 2).to_bytes(2, "little")
        sent = bytes(4) + b"\xa7" + bytes([len(f) + 2]) + f + crc
        chips = "".join(CHIPS[b & 15] + CHIPS[b >> 4] for b in sent)
        x = np.zeros((len(chips) + 1) * k, complex)
        for i, c in enumerate(chips):       # even chips on I, odd ones on Q
            x[i * k:(i + 2) * k] += (1 if c == "1" else -1) * pulse * (1j if i & 1 else 1)
        parts += [x, np.zeros(4000)]
    iq = in_span(np.concatenate(parts), 40e3, rate, 0.05)
    got = decoded("zigbee", iq, rate, 2425e6)
    assert [p["type"] for p in got] == ["command", "data", "acknowledgement"]
    assert got[1]["who"] == "1201" and got[1]["facts"]["network"] == "1234"
    assert got[0]["facts"]["to"] == "everyone" and got[0]["facts"]["channel"] == 15


# ---------------------------------------------------------------- rds
def groups(pi: int, name: str, text: str) -> list[int]:
    offsets = (0x0FC, 0x198, 0x168, 0x1B4)
    out = []

    def group(b: int, c: int, d: int) -> None:
        for word, offset in zip((pi, b, c, d), offsets, strict=True):
            block = word << 10 | (rds._check(word) ^ offset)
            out.extend(block >> (25 - i) & 1 for i in range(26))
    text = (text + "\r").ljust(64)
    for i in range(16):
        a, b, c, d = map(ord, text[4 * i:4 * i + 4])
        group(2 << 12 | 10 << 5 | i, a << 8 | b, c << 8 | d)
        group(10 << 5 | i % 4, 0, ord(name[2 * (i % 4)]) << 8 | ord(name[2 * (i % 4) + 1]))
    return out


def test_station_name_and_text() -> None:
    bits = groups(0x13BE, "Q94     ", "Now playing something") * 2
    level, line = 0, []
    for b in bits:                          # sent as changes, each half up and half down
        level ^= b
        line.append(level)
    rate = 250_000
    t = np.arange(int(len(line) / 1187.5 * rate)) / rate
    at = t * 1187.5 * (1 + 20e-6)
    half = np.where(at % 1 < 0.5, 1, -1) * (2 * np.array([*line, 0])[at.astype(int)] - 1)
    mpx = 0.05 * half * np.cos(2 * np.pi * 57_000 * t + 0.7) + 0.4 * np.sin(2 * np.pi * 900 * t)
    r = rds.Rds()
    rng = np.random.default_rng(1)
    for part in np.array_split(mpx + 0.02 * rng.standard_normal(len(mpx)), 30):
        r.feed(part)
    assert r.facts["name"] == "Q94" and r.facts["text"] == "Now playing something"
    assert (r.facts["callsign"], r.facts["type"]) == ("KBKW", "10")
    assert rds.callsign(0x6FD0) == "WKHK" and rds.callsign(0x1000) == "KAAA"


# ---------------------------------------------------------------- through the bridge
def test_decoders_say_what_they_need() -> None:
    for name, rate, center in (("ais", 2.1e6, 162e6), ("ais", 2e6, 160e6), ("zigbee", 2e6, 2425e6),
                               ("zigbee", 8e6, 2400e6), ("lora", 8e6, 868e6), ("same", 2e6, 98e6)):
        with pytest.raises(BridgeError):
            DECODERS[name](rate, center, WANT)


def test_noise_says_nothing() -> None:
    rng = np.random.default_rng(8)
    x = 0.1 * (rng.standard_normal(60 * BLOCK) + 1j * rng.standard_normal(60 * BLOCK))
    for name, center in (("ais", 162.4e6), ("aprs", 144.8e6), ("acars", 132e6), ("same", 163e6),
                         ("sonde", 403.5e6), ("lora", 907.5e6), ("zigbee", 2425e6)):
        assert decoded(name, x.astype(np.complex64), 4e6, center) == [], name


def test_a_recording_of_ships_through_the_bridge(client: Client, tmp_path: Any) -> None:
    parts = [np.zeros(3000)]
    for h in SHIPS:
        parts += [gfsk_modulate(hdlc(bytes.fromhex(h)), RATE, 5, 2400, bt=0.4), np.zeros(2000)]
    path = tmp_path / "rec" / "ships.iq"
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(encode_iq(on_air(np.concatenate(parts), -425e3, amp=0.3)))
    write_sigmf_meta(str(path), 162.4e6, 2e6)
    client.result("session.start", {"mode": "iq", "file": "ships.iq"})
    assert client.error("monitor.start", {"decode": "lora", "width": 1e5})["code"] == "bad_request"
    assert client.error("monitor.start", {"decode": "lora", "sf": 5})["code"] == "bad_request"
    client.result("monitor.start", {"decode": "ais"})
    got: list[Any] = []
    while len(got) < 5:
        d = client.wait_event(lambda e: e["event"] == "packets")["data"]
        got += d["packets"]
    assert d["decode"] == "ais" and "HARBOR STAR" in {p["name"] for p in got}
