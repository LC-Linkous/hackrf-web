"""Wi-Fi beacons, pagers, key fobs and satellite pictures.

The decoders were tried on real recordings (docs/DESIGN.md says which). Those have
licences of their own, so what is here is made by small transmitters that follow the
standards, and checked against numbers the standards print.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import base64
import zlib
from typing import Any

import numpy as np
import pytest
from conftest import Client
from sdr_dsp import fm_modulate
from sdr_dsp.core import conv_encode
from test_decode_more import RATE, decoded, in_span, on_air

from hackrf_web.decode.fobs import FobDecoder
from hackrf_web.decode import DECODERS, lrpt, pager, viterbi, wifi
from hackrf_web.params import BridgeError
from hackrf_web.pipeline import BLOCK


# ---------------------------------------------------------------- Wi-Fi
def beacon(name: bytes) -> bytes:
    head = bytes.fromhex("80000000ffffffffffff020000112233020000112233") + b"\x10\x00"
    body = bytes(8) + (100).to_bytes(2, "little") + b"\x11\x04"
    parts = [(0, name), (1, b"\x82\x84\x8b\x96"), (3, b"\x06"), (7, b"US \x01\x0b\x14"),
             (48, bytes.fromhex("0100000fac040100000fac040200000fac02000fac080000")),
             (45, bytes(26))]
    frame = head + body + b"".join(bytes([n, len(x)]) + x for n, x in parts)
    return frame + zlib.crc32(frame).to_bytes(4, "little")


def bits_of(data: bytes) -> np.ndarray:
    return np.unpackbits(np.frombuffer(data, np.uint8), bitorder="little")


def dsss(frame: bytes, quick: bool = False) -> np.ndarray:
    """802.11-2020, clause 15: scrambled, differential, each symbol 11 chips long."""
    head = np.r_[bits_of(bytes([20 if quick else 10, 4])),
                 bits_of((len(frame) * 8 // (2 if quick else 1)).to_bytes(2, "little"))]
    crc = 0xFFFF
    for b in head:
        crc = (crc << 1 ^ (0x1021 if (crc >> 15 ^ int(b)) & 1 else 0)) & 0xFFFF
    check = [int(c) for c in f"{crc ^ 0xFFFF:016b}"]
    data = np.r_[np.ones(128, np.uint8), bits_of((0xF3A0).to_bytes(2, "little")), head, check,
                 bits_of(frame)]
    state, out = 0b1101100, []
    for b in data:
        s = int(b) ^ (state >> 3 & 1) ^ (state >> 6 & 1)
        state = (state << 1 | s) & 127
        out.append(s)
    slow, fast = np.array(out[:192]), np.array(out[192:])
    turns = np.r_[slow * 2, [{(0, 0): 0, (0, 1): 1, (1, 1): 2, (1, 0): 3}[a, b] for a, b in
                             fast.reshape(-1, 2).tolist()] if quick else fast * 2]
    symbols = np.exp(0.5j * np.pi * np.cumsum(turns))
    chips = np.array([1, -1, 1, 1, -1, 1, 1, 1, -1, -1, -1])
    return (symbols[:, None] * chips[(np.arange(20) * 11 + 5) // 20]).reshape(-1)


def ofdm(frame: bytes) -> np.ndarray:
    """802.11-2020, clause 17, at 6 Mbit/s."""
    used = np.r_[-26:0, 1:27]
    pilots = np.isin(used, (-21, -7, 7, 21))
    noise = wifi._scrambler(127, 127)

    def symbol(bits: np.ndarray, number: int, cyclic: int = 16) -> np.ndarray:
        x = np.zeros(64, complex)
        line = np.zeros(52)
        spread = np.zeros(48)
        for k in range(48):
            spread[3 * (k % 16) + k // 16] = bits[k] * 2.0 - 1
        line[~pilots] = spread
        line[pilots] = np.array([1, 1, 1, -1]) * (1 - 2.0 * noise[number % 127])
        x[used] = line
        t = np.fft.ifft(x)
        return np.r_[t[-cyclic:], t]

    def coded(bits: np.ndarray) -> np.ndarray:
        return conv_encode(bits, (0o133, 0o171), 7, terminate=False)
    short = np.zeros(64, complex)
    short[[-24, -16, -4, 12, 16, 20, 24]] = 1 + 1j
    short[[-20, -12, -8, 4, 8]] = -1 - 1j
    s = np.fft.ifft(short * np.sqrt(13 / 6))
    long = np.zeros(64, complex)
    long[used] = wifi._LONG
    t = np.fft.ifft(long)
    head = np.r_[1, 1, 0, 1, 0, bits_of(len(frame).to_bytes(2, "little"))[:12]]
    signal = np.r_[head, head.sum() % 2, np.zeros(6, int)]
    count = -(-(22 + 8 * len(frame)) // 24)
    data = np.zeros(count * 24, np.uint8)
    data[16:16 + 8 * len(frame)] = bits_of(frame)
    data ^= np.resize(wifi._scrambler(0b1011101, 127), len(data))
    data[16 + 8 * len(frame):][:6] = 0
    body = coded(data).reshape(count, 48)
    return np.concatenate([np.resize(s, 160), t[-32:], t, t, symbol(coded(signal), 0),
                           *(symbol(b, i + 1) for i, b in enumerate(body))]) * 6


@pytest.mark.parametrize("kind", ["1", "2", "6"])
@pytest.mark.parametrize("wait", [30_000, 64_000])      # inside a block, and across two
def test_wifi_beacons(kind: str, wait: int) -> None:
    frame = beacon(b"Library of the Moon")
    x = ofdm(frame) if kind == "6" else dsss(frame, kind == "2")
    iq = in_span(np.r_[np.zeros(wait), x], 23e3, 20e6, amp=0.2, noise=0.02)
    got = decoded("wifi", iq, 20e6, 2437e6)
    assert [(p["who"], p["name"], p["type"]) for p in got] == [
        ("02:00:00:11:22:33", "Library of the Moon", "beacon")]
    assert got[0]["facts"] == {"channel": 6, "country": "US", "security": "WPA2/WPA3",
                               "kind": "Wi-Fi 4", "every": "102 ms"}
    assert bytes.fromhex(got[0]["raw"]) == frame[:-4]
    assert got[0]["at"] == pytest.approx(wait / 20e6, abs=2e-5)


def test_wifi_tells_nothing_but_good_beacons() -> None:
    hidden = beacon(b"")
    told = wifi.read_beacon(hidden[:-4])
    assert told is not None and told[1] == "" and told[2]["name"] == "hidden"
    probe = b"\x40" + hidden[1:-4]                  # a phone asking for its networks
    for frame in (probe + zlib.crc32(probe).to_bytes(4, "little"), hidden[:-1] + b"\0"):
        iq = in_span(np.r_[np.zeros(9000), ofdm(frame), np.zeros(9000), dsss(frame)], 0, 20e6, 0.2)
        assert decoded("wifi", iq, 20e6, 2437e6) == []
    with pytest.raises(BridgeError, match="20 MHz"):
        DECODERS["wifi"](8e6, 2437e6, {"freq": None})
    with pytest.raises(BridgeError, match="middle"):
        DECODERS["wifi"](20e6, 2437e6, {"freq": 2442e6})


def test_the_wifi_scrambler_is_the_one_in_the_standard() -> None:
    assert "".join(map(str, wifi._scrambler(127, 32))) == "00001110111100101100100100000010"


def test_error_correction_agrees_with_the_library() -> None:
    rng = np.random.default_rng(1)
    for n in (24, 200, 5000):
        bits = rng.integers(0, 2, n).astype(np.uint8)
        soft = conv_encode(bits, (0o171, 0o133), 7, terminate=False) * 2.0 - 1
        soft += 0.4 * rng.standard_normal(len(soft))
        got = viterbi.decode(soft, from_zero=True)
        assert np.array_equal(got[:n - 8], bits[:n - 8])


# ---------------------------------------------------------------- pagers
def word(data: int) -> int:
    """21 bits, the 10 that check them, and parity."""
    x = data << 11
    x |= pager._rest(x) << 1
    return x | x.bit_count() & 1


def pocsag(address: int, function: int, text: str, speed: int, numbers: bool = False
           ) -> np.ndarray:
    bits = "".join(f"{'0123456789*U -)('.index(c):04b}"[::-1] if numbers else
                   f"{ord(c):07b}"[::-1] for c in text)
    bits += "0011" * (-len(bits) % 20 // 4) if numbers else "0" * (-len(bits) % 20)  # spaces
    words = [pager.IDLE] * (2 * (address & 7)) + [word((address >> 3) << 2 | function)]
    words += [word(1 << 20 | int(bits[i:i + 20], 2)) for i in range(0, len(bits), 20)]
    words += [pager.IDLE] * (16 - len(words) % 16)
    line = "10" * 300 + "".join(f"{pager.SYNC:032b}" + "".join(
        f"{w:032b}" for w in words[i:i + 16]) for i in range(0, len(words), 16))
    # the lower frequency is a 1
    levels = 4.5 * (1 - 2.0 * np.array([int(b) for b in line]))
    return levels[(np.arange(int(len(line) * RATE / speed)) * speed / RATE).astype(int)]


def flex(pages: list[tuple[int, str]], mode: int, cycle: int = 3, frame: int = 77) -> np.ndarray:
    """One frame. The same pages in every phase, with the addresses counted on."""
    baud, levels = pager.MODES[mode]
    phases = []
    for phase in range(baud // 1600 * levels // 2):
        words = [0] * 88
        vectors = 1 + len(pages)
        at = 1 + 2 * len(pages)
        for i, (who, text) in enumerate(pages):
            text = "\3" + text                          # the first letter's place is taken
            text += "\3" * (-len(text) % 3)
            body = [sum(ord(c) << 7 * k for k, c in enumerate(text[j:j + 3]))
                    for j in range(0, len(text), 3)]
            words[1 + i] = who + phase + 0x8000
            words[vectors + i] = 5 << 4 | at << 7 | (len(body) + 1) << 14
            words[at:at + len(body) + 1] = [3 << 11, *body]
            at += len(body) + 1
        words[0] = vectors << 10
        phases.append(np.array([[int(b) for b in f"{word(int(f'{w:021b}'[::-1], 2)):032b}"]
                                for w in words]).reshape(11, 8, 32).transpose(0, 2, 1).ravel())
    if levels == 4:
        # +3 +1 -1 -3 for 10 11 01 00
        lines = [(2.0 * a - 1) * (3 - 2 * b) / 3 for a, b in zip(phases[::2], phases[1::2],
                                                                 strict=True)]
    else:
        lines = [2.0 * p - 1 for p in phases]
    data = np.stack(lines, axis=1).ravel()
    info = cycle << 4 | frame << 8
    info |= 15 - (sum(info >> k & 15 for k in range(4, 21, 4)) & 15)
    sync = f"{mode:016b}{pager.MARK:032b}{mode ^ 0xFFFF:016b}"
    head = "10" * 200 + sync + "10" * 8
    slow = np.r_[[1 - 2.0 * int(b) for b in head],
                 [2.0 * int(b) - 1 for b in f"{word(int(f'{info:021b}'[::-1], 2)):032b}"]]
    fast = np.r_[np.tile([1.0, -1.0], baud // 80), data]
    return 4.8 * np.r_[np.repeat(slow, 30), np.repeat(fast, RATE // baud)]


def fm(audio: np.ndarray) -> np.ndarray:
    quiet = np.zeros(2000)
    return fm_modulate(np.r_[quiet, audio, quiet] * 1e3, RATE, 1.0)


def paged(audio: np.ndarray, **want: Any) -> list[dict[str, Any]]:
    return decoded("pager", on_air(fm(audio), 300e3 + 800, noise=0.02), 2e6, 930e6,
                   freq=930.3e6, **want)


def test_the_code_words_of_the_standard_are_right() -> None:
    for w in (pager.SYNC, pager.IDLE):
        assert pager.fix(w) == (w, 0) and word(w >> 11) == w
        assert pager.fix(w ^ 1 << 9 ^ 1 << 30) == (w, 2)


@pytest.mark.parametrize("speed", [512, 1200, 2400])
def test_pocsag(speed: int) -> None:
    got = paged(pocsag(1234567, 3, "The kettle is on", speed), text=True)
    assert [(p["who"], p["type"], p["facts"]) for p in got] == [
        ("1234567", "text", {"system": f"POCSAG {speed}", "function": 3,
                             "says": "The kettle is on"})]
    got = paged(-pocsag(2000, 0, "555-0123", speed, numbers=True), text=True)     # upside down
    assert [(p["who"], p["type"], p["facts"]["says"]) for p in got] == [
        ("2000", "numbers", "555-0123")]


@pytest.mark.parametrize("mode", list(pager.MODES))
def test_flex(mode: int) -> None:
    baud, levels = pager.MODES[mode]
    got = paged(flex([(1000, "Table four is ready"), (5000, "Yes")], mode), text=True)
    many = baud // 1600 * levels // 2
    assert sorted((int(p["who"]), p["facts"]["says"]) for p in got) == sorted(
        [(1000 + i, "Table four is ready") for i in range(many)]
        + [(5000 + i, "Yes") for i in range(many)])
    assert {p["facts"]["system"] for p in got} == {f"FLEX {1600 * many}"}
    assert {p["facts"]["frame"] for p in got} == {"3.77"}


def test_a_lost_part_of_a_page_shows() -> None:
    said = "Bring the blue folder to room twelve please, and the red one to room nine as well"
    audio = pocsag(1234567, 3, said, 1200)
    bit = RATE / 1200
    begin = 600 + 32 * 24                           # bits, to a word in the middle
    for k in (3, 4, 9, 15, 22):
        audio[int((begin + k) * bit):int((begin + k + 1) * bit)] *= -1
    page, = paged(audio, text=True)
    assert "?" in page["facts"]["says"] and "damaged" in page["facts"]
    assert page["facts"]["says"].startswith("Bring") and page["facts"]["says"].endswith("well")


def test_two_messages_to_one_pager_in_a_frame() -> None:
    got = paged(flex([(1000, "First"), (1000, "Second")], 0x870C), text=True)
    assert [p["facts"]["says"] for p in got] == ["First", "Second"]


def test_a_group_has_an_address_of_one_word() -> None:
    who = pager.GROUPS[3]
    got = paged(flex([(who, "To all of you"), (1000, "Yes")], 0x870C), text=True)
    assert [(p["who"], p["facts"]["says"]) for p in got] == [
        (str(who), "To all of you"), ("1000", "Yes")]
    assert got[0]["facts"]["to"] == "several pagers"


def test_what_a_page_says_is_only_told_on_request() -> None:
    for audio in (pocsag(99, 3, "Private matter", 1200), flex([(77, "Private matter")], 0x870C)):
        got = paged(audio)
        assert len(got) == 1 and got[0]["facts"]["length"] == 14
        assert "Private" not in str(got) and got[0]["raw"] == ""


# ---------------------------------------------------------------- key fobs and sensors
def keyed(pulses: list[tuple[float, float]]) -> np.ndarray:
    """(on, off) in microseconds, as a carrier at 250,000 samples a second."""
    return np.concatenate([np.r_[np.ones(round(a / 4)), np.zeros(round(b / 4))] for a, b in pulses])


def pressed(pulses: list[tuple[float, float]], **want: Any) -> list[dict[str, Any]]:
    x = np.repeat(np.r_[np.zeros(9000), keyed(pulses), np.zeros(6000)], 8)
    return decoded("fobs", in_span(x, 210e3, 2e6, 0.2), 2e6, 433.7e6, freq=433.92e6, **want)


def test_a_fixed_code() -> None:
    code = f"{0xA5C31:020b}{0b0100:04b}"
    row = [(1050, 350) if b == "1" else (350, 1050) for b in code] + [(350, 31 * 350)]
    got = pressed(row * 5)
    assert [(p["type"], p["who"], p["facts"]) for p in got] == [("fixed code", "A5C31",
                                                                 {"button": 4})]
    assert got[0]["raw"] == "a5c314"
    assert pressed(row) == []                       # once is not enough: no checksum


def test_noise_that_runs_into_a_signal_does_not_hide_it() -> None:
    sent = f"{0x5EED:032b}" + f"{0x1234567:028b}"[::-1] + "010000"
    row = ([(400, 400)] * 11 + [(400, 4000)]
           + [(400, 800) if b == "1" else (800, 400) for b in sent[:-1]] + [(800, 15600)])
    rng = np.random.default_rng(3)
    crackle = keyed([(float(a), float(b)) for a, b in rng.uniform(60, 180, (900, 2))]) * 0.05
    x = np.r_[np.full(30000, 0.001), crackle, keyed(row * 3) * 0.6, crackle, np.zeros(9000)]
    fob = FobDecoder(2e6, 433.92e6, {"freq": None})
    got = [p for i in range(0, len(x), 8192) for p in fob.feed(x[i:i + 8192].astype(np.complex64))]
    assert [p["who"] for p in got] == ["1234567"]
    assert abs(got[0]["level"] - 20 * np.log10(0.6)) < 1


def test_of_a_rolling_code_the_rolling_part_is_left_out() -> None:
    secret, serial = 0xDEADBEEF, 0x1234567
    sent = f"{secret:032b}"[::-1] + f"{serial:028b}"[::-1] + "0100" + "0" + "0"    # S0
    row = ([(400, 400)] * 11 + [(400, 4000)]
           + [(400, 800) if b == "1" else (800, 400) for b in sent[:-1]] + [(800, 15600)])
    got = pressed(row * 3)
    assert [(p["type"], p["who"], p["facts"]) for p in got] == [
        ("rolling code", f"{serial:07X}", {"button": 1, "battery": "ok"})]
    assert got[0]["raw"] == "" and "beef" not in str(got).lower()


def test_sensors() -> None:
    acurite = [0xC0 | 0x12, 0x34, 0x44, 0x80 | 0x33 if 0x33.bit_count() & 1 else 0x33, 0, 0]
    heat = round((21.5 + 100) * 10)
    acurite[4:6] = [heat >> 7, heat & 127]
    acurite[4:6] = [b | 0x80 if b.bit_count() & 1 else b for b in acurite[4:6]]
    acurite.append(sum(acurite) & 255)
    row = [(600, 600)] * 4 + [(400, 220) if b == "1" else (220, 400)
                              for b in "".join(f"{v:08b}" for v in acurite)]
    got = pressed(row * 3)
    assert [(p["who"], p["facts"]) for p in got] == [("Acurite 4660", {
        "channel": "A", "temperature": "21.5 °C", "humidity": "51 %", "battery": "ok"})]
    bits = f"{181:08b}1001{-35 & 0xFFF:012b}1111{71:08b}"
    row = [(500, 2000 if b == "1" else 1000) for b in bits] + [(500, 4000)]
    got = pressed(row * 6)
    assert [(p["who"], p["facts"]) for p in got] == [("Nexus 181", {
        "channel": 2, "temperature": "-3.5 °C", "humidity": "71 %", "battery": "ok"})]


def test_two_senders_at_a_time_and_lengths_that_mean_nothing() -> None:
    rng = np.random.default_rng(3)
    assert pressed([(float(a), float(b)) for a, b in rng.uniform(100, 3000, (300, 2))]) == []
    rows = []
    for who in (10, 20):
        bits = f"1001{who:08b}1000{200:012b}{55:08b}"
        rows += ([(500, 4000 if b == "1" else 2000) for b in bits] + [(500, 9000)]) * 4
    assert sorted(p["who"] for p in pressed(rows)) == ["Prologue 10", "Prologue 20"]


# ---------------------------------------------------------------- satellite pictures
def protected(data: bytes) -> np.ndarray:
    """892 bytes with the four Reed-Solomon codes of CCSDS 131.0, conventional basis."""
    poly = [1]
    for root in lrpt._ROOTS:                        # highest power first
        times = [int(lrpt._times(c, int(lrpt._POW[root]))) for c in poly]
        poly = [a ^ b for a, b in zip([*poly, 0], [0, *times], strict=True)]
    out = np.zeros((255, 4), np.uint8)
    for lane, part in enumerate(np.frombuffer(data, np.uint8).reshape(223, 4).T):
        rest = [*part.tolist(), *[0] * 32]
        for i in range(223):
            for j, c in enumerate(poly[1:], 1):
                rest[i + j] ^= int(lrpt._times(c, rest[i]))
        out[:, lane] = [*part, *rest[223:]]
    return out.reshape(-1)


def flat_blocks(levels: list[int]) -> bytes:
    """14 blocks of one shade each: only the first number of each differs from zero."""
    sizes = {v: k for k, v in lrpt._STEP.items()}
    bits, last = "", 0
    for level in levels:
        step, last = level - last, level
        size = abs(step).bit_length()
        value = step if step > 0 else step + (1 << size) - 1
        bits += sizes[size] + (f"{value:0{size}b}" if size else "") + "1010"
    bits += "1" * (-len(bits) % 8)
    return int(bits, 2).to_bytes(len(bits) // 8, "big")


def satellite(strips: int) -> tuple[list[np.ndarray], np.ndarray]:
    """Frames with one channel, and the shades of its blocks."""
    rng = np.random.default_rng(9)
    shades = rng.integers(-50, 50, (strips, 196))
    stream, number = b"", 0
    starts = []
    for strip, row in enumerate(shades):
        for part in range(14):
            body = (bytes(2) + (43_200_000 + 1231 * strip).to_bytes(4, "big") + bytes(2)
                    + bytes([part * 14, 0, 0, 0xFF, 0xF0, 50])
                    + flat_blocks(row[part * 14:part * 14 + 14].tolist()))
            starts.append(len(stream))
            stream += ((0x0840).to_bytes(2, "big") + (0xC000 | number).to_bytes(2, "big")
                       + (len(body) - 1).to_bytes(2, "big") + body)
            number += 1
    stream += bytes(-len(stream) % 882)
    frames = []
    for i in range(0, len(stream), 882):
        first = next((s - i for s in starts if i <= s < i + 882), 0x7FF)
        head = b"\x40\x05" + (i // 882).to_bytes(3, "big") + bytes(3) + first.to_bytes(2, "big")
        frames.append(protected(head + stream[i:i + 882]))
    return frames, shades


def offset_qpsk(frames: list[np.ndarray], plain: bool = False) -> np.ndarray:
    """At 250,000 samples a second, 2 kHz off, with the noise of a weak pass."""
    sync = np.frombuffer(bytes.fromhex("1acffc1d"), np.uint8)
    bits = np.unpackbits(np.concatenate([np.r_[sync, f ^ lrpt._NOISE] for f in frames]))
    bits = np.r_[np.random.default_rng(2).integers(0, 2, 9000).astype(np.uint8), bits,
                 bits[:9000]]
    if not plain:
        bits = np.bitwise_xor.accumulate(bits)
    pairs = conv_encode(bits, (0o171, 0o133), 7, terminate=False).reshape(-1, 2) * 2.0 - 1
    fine = np.zeros((len(pairs) * 8 + 8, 2))        # 8 places in a symbol, made smooth
    fine[4:-4:8, 0] = pairs[:, 0]
    fine[(4 if plain else 8)::8, 1][:len(pairs)] = -pairs[:, 1]
    t = np.arange(-40, 41) / 8 + 1e-6
    shape = (np.sin(np.pi * t * 0.4) + 2.4 * t * np.cos(np.pi * t * 1.6)) / (
        np.pi * t * (1 - (2.4 * t) ** 2))
    x = np.convolve(fine[:, 0], shape, "same") + 1j * np.convolve(fine[:, 1], shape, "same")
    at = np.arange(int(len(x) / 576e3 * 250e3)) * 576 / 250
    y = np.interp(at, np.arange(len(x)), x.real) + 1j * np.interp(at, np.arange(len(x)), x.imag)
    rng = np.random.default_rng(6)
    y = y / np.sqrt(np.mean(np.abs(y) ** 2)) + 0.7 * (
        rng.standard_normal(len(y)) + 1j * rng.standard_normal(len(y)))
    turned: np.ndarray = 0.1 * y * np.exp(2j * np.pi * 2000 / 250e3 * np.arange(len(y)))
    return turned.astype(np.complex64)


@pytest.mark.parametrize("plain", [False, True])
def test_a_satellite_picture(plain: bool) -> None:
    frames, shades = satellite(6)
    d = lrpt.LrptDecoder(2e6, 137.5e6, {"freq": 137.9e6})
    x = offset_qpsk(frames, plain)
    got = [p for i in range(0, len(x), 25_000) for p in d.feed(x[i:i + 25_000])]
    assert len(got) >= 4 and d.bad == 0
    assert got[0]["name"] == "channel 1" and got[0]["facts"]["taken"] == "12:00:00"
    for p in got:
        row = round((p["picture"]["time"] - 43_200_000) / 1231)
        pixels = np.frombuffer(base64.b64decode(p["picture"]["pixels"]), np.uint8).reshape(8, -1)
        assert pixels.shape == (8, p["picture"]["width"]) == (8, 1568)
        # a shade counts 16 (the table's first number) eighths
        assert np.array_equal(pixels, np.repeat(np.tile(128 + 2 * shades[row], (8, 1)), 8, axis=1))


def test_reed_solomon_repairs_16_bytes_and_no_more() -> None:
    rng = np.random.default_rng(5)
    good = protected(rng.integers(0, 256, 892).astype(np.uint8).tobytes()).reshape(255, 4)[:, 0]
    for many in (0, 1, 16):
        word_ = good.copy()
        word_[rng.permutation(255)[:many]] ^= rng.integers(1, 256, many).astype(np.uint8)
        assert lrpt.repair(word_) == many and np.array_equal(word_, good)
    word_ = good.copy()
    word_[rng.permutation(255)[:40]] ^= 0x55
    assert lrpt.repair(word_) is None


def test_no_noise_can_break_the_readers() -> None:
    rng = np.random.default_rng(8)
    for name, rate, freq in (("pager", 2e6, 930e6), ("fobs", 2e6, 434e6), ("meteor", 2e6, 137.9e6),
                             ("wifi", 20e6, 2412e6)):
        n = 40 * BLOCK
        x = 0.1 * (rng.standard_normal(n) + 1j * rng.standard_normal(n)) * np.repeat(
            rng.integers(0, 2, n // 4096), 4096)
        assert decoded(name, x.astype(np.complex64), rate, freq) == [], name
    for _ in range(300):
        junk = rng.integers(0, 256, int(rng.integers(36, 200))).astype(np.uint8).tobytes()
        wifi.read_beacon(b"\x80" + junk)
        lrpt.unpack(junk, int(rng.integers(0, 120)))
        lrpt.Packets()(b"\x40\x05" + junk + bytes(892 - len(junk)))


def test_monitor_takes_text_only_as_a_switch(client: Client) -> None:
    client.result("session.start", {"mode": "iq", "center": 930e6, "sample_rate": 2e6})
    want = {"decode": "pager", "freq": 930.3e6}
    assert client.result("monitor.start", want)["text"] is False
    assert client.result("monitor.start", want | {"text": True})["text"] is True
    assert client.error("monitor.start", want | {"text": "yes"})["code"] == "bad_request"
