"""Recordings cut and moved, sound, packets, bad conditions, and several signals in a row."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import csv
import json
import time
import wave
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import Client, RunningBridge, until
from hackrfpy.sigmf import write_sigmf_meta
from sdr_dsp.core import am_demod, fir_apply_centered, fm_demod, resample_poly, rrc_taps
from test_decode_more import LORA

from hackrf_web import content, importer, session
from hackrf_web.decode import DECODERS
from hackrf_web.decode.rds import Rds
from hackrf_web.excerpt import Cut
from hackrf_web.impair import Impairments
from hackrf_web.overview import overview, packed
from hackrf_web.params import BridgeError
from hackrf_web.pipeline import BLOCK
from hackrf_web.prepare import LAUNCH, Prepared, Shelf
from hackrf_web.signals import MODULATIONS, look, make, qam, to_int8

RATE = 2e6


@pytest.fixture(autouse=True)
def slow_stand_in(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session, "TX_SETTLE", 1.0)


def strongest(x: np.ndarray, rate: float) -> float:
    power = np.abs(np.fft.fft(x * np.hanning(len(x))))
    return float(np.fft.fftfreq(len(x), 1 / rate)[int(np.argmax(power))])


def decoded(name: str, x: np.ndarray, rate: float, center: float, **want: Any
            ) -> list[dict[str, Any]]:
    n = -(-2 * len(x) // BLOCK) * BLOCK
    rng = np.random.default_rng(1)
    y = 0.2 * np.resize(x, n) + 0.002 * (rng.standard_normal((n, 2)) @ np.array([1, 1j]))
    d = DECODERS[name](rate, center, {"freq": None, "width": 125e3, "sf": 0, "text": False, **want})
    return [p for k, b in enumerate(y.astype(np.complex64).reshape(-1, BLOCK))
            for p in d.block(k, b)]


# ---------------------------------------------------------------- modulations
@pytest.mark.parametrize(("mod", "points"), [
    ("qpsk", 4), ("dqpsk", 4), ("pi4dqpsk", 8), ("psk8", 8), ("qam16", 16), ("qam64", 64),
    ("qam256", 256), ("oqpsk", 4)])
def test_a_matched_filter_sees_the_constellation(mod: str, points: int) -> None:
    x, rate, made = make({"kind": "digital", "modulation": mod, "symbol_rate": 100e3})
    sps = round(rate / made["symbol_rate"])
    y = np.asarray(fir_apply_centered(np.tile(x, 2), rrc_taps(sps, 12, 0.35)))
    y = y[len(x) // 2:len(x) // 2 + len(x)]
    if mod == "oqpsk":
        y = y.real[:-sps] + 1j * y.imag[sps // 2:sps // 2 - sps]
    each = MODULATIONS[mod]
    if points in (16, 64, 256) or mod == "oqpsk":
        bits = np.array([[k >> (each - 1 - b) & 1 for b in range(each)] for k in range(points)])
        ideal = qam(bits.reshape(-1), each)
        assert np.mean(np.abs(ideal) ** 2) == pytest.approx(1)
    else:
        ideal = np.exp(2j * np.pi * np.arange(points) / points)
    turns = np.exp(1j * np.pi / 4 * np.arange(2))       # some have their points on the axes
    tries = []
    for phase in range(sps):                # a receiver has to find the instant, so do that here
        s = y[phase::sps]
        s = s / np.sqrt(np.mean(np.abs(s) ** 2))
        for turn in turns:
            away = np.abs(s[:, None] * turn - ideal)
            tries.append((away.min(axis=1).max(), len(set(away.argmin(axis=1)))))
    worst, used = min(tries)
    assert worst < 0.05 and used == points


def test_neighbours_differ_in_one_bit() -> None:
    bits = np.array([[k >> (3 - b) & 1 for b in range(4)] for k in range(16)])
    at = qam(bits.reshape(-1), 4)
    step = np.abs(at[:, None] - at)
    near = step[step > 1e-9].min()
    for a, b in zip(*np.where(np.abs(step - near) < 1e-9), strict=True):
        assert np.sum(bits[a] != bits[b]) == 1


def test_levels_by_frequency_and_by_height() -> None:
    x, rate, _ = make({"kind": "digital", "modulation": "fsk4", "symbol_rate": 10e3,
                       "deviation": 6000, "pattern": "00011011"})
    f = np.angle(x[1:] * np.conj(x[:-1])) * rate / 2 / np.pi
    assert np.allclose(f[100:800:200], [2000, 6000, -2000, -6000], atol=20)
    x, _, _ = make({"kind": "digital", "modulation": "ask4", "symbol_rate": 10e3,
                    "pattern": "00011011"})
    assert np.allclose(np.abs(x[110:910:200]), [0, 1 / 3, 1, 2 / 3], atol=0.01)


def test_new_shapes() -> None:
    x, rate, made = make({"kind": "comb", "carriers": 11, "spacing": 20e3})
    level = np.abs(np.fft.fft(x)) / len(x)
    f = np.fft.fftfreq(len(x), 1 / rate)
    assert sorted(f[level > level.max() / 2]) == [20e3 * k for k in range(-5, 6)]
    assert np.sum(np.abs(np.fft.fft(make({"kind": "comb", "carriers": 4, "spacing": 20e3})[0]))
                  > len(x) / 10) == 4
    x, _, made = make({"kind": "pulse", "length": 1e-3, "period": 1e-2})
    on = np.abs(x) > 0.5
    assert np.mean(on) == pytest.approx(0.1, abs=0.002) and made["period"] == 1e-2
    x, _, made = make({"kind": "noise", "width": 400e3, "notch": 100e3})
    level = np.abs(np.fft.fft(x)) ** 2
    f = np.fft.fftfreq(len(x), 1 / RATE)
    inside = level[np.abs(f) < 40e3].mean() / level[(np.abs(f) > 80e3) & (np.abs(f) < 180e3)].mean()
    assert 10 * np.log10(inside) < -40 and made["notch"] == 100e3
    x, _, made = make({"kind": "ofdm", "carriers": 52, "width": 1e6, "modulation": "qam16"})
    assert look(to_int8(x, 127), RATE)["occupied"] == pytest.approx(1e6, rel=0.1)
    size = round(RATE / (made["width"] / 53))
    part = np.fft.fft(x[size // 4:size // 4 + size])            # one symbol, without its guard
    used = np.abs(part) > np.abs(part).max() / 10
    assert used.sum() == 52 and not used[0]
    with pytest.raises(BridgeError):
        make({"kind": "comb", "carriers": 100, "spacing": 100e3})
    with pytest.raises(BridgeError):
        make({"kind": "pulse", "length": 0.01, "period": 0.01})


# ---------------------------------------------------------------- what says something
@pytest.mark.parametrize(("sf", "width", "code", "packet", "symbols"), LORA)
def test_lora_is_what_another_encoder_makes(sf: int, width: float, code: int, packet: str,
                                            symbols: list[int]) -> None:
    data = bytes.fromhex(packet)
    mine = content.lora_symbols(data, sf, code, (1 << sf) / width > 0.016)
    whole = 8 + (2 * len(data) + 4 - (sf - 7)) // (sf - 2 * (sf == 12)) * (4 + code)
    assert mine[:whole] == symbols[:whole]                      # what comes then is filling


@pytest.mark.parametrize("sf", [7, 9, 12])
def test_packets_are_read_again(sf: int) -> None:
    x, rate, _ = make({"kind": "lora", "text": "Hi there", "sf": sf})
    got = decoded("lora", x, rate, 905e6, freq=905e6)
    facts = got[0]["facts"]
    assert facts["says"] == "Hi there" and facts["spreading"] == f"SF{sf}"


def test_beacon_and_packet_radio_are_read_again() -> None:
    x, rate, _ = make({"kind": "ble", "text": "bench"})
    got = decoded("ble", x, rate, 2402e6)
    assert got[0]["name"] == "bench" and got[0]["type"] == "ADV_NONCONN_IND"
    x, rate, _ = make({"kind": "aprs", "call": "w1aw-9", "text": "Hello"})
    got = decoded("aprs", x, rate, 144.39e6)
    assert (got[0]["who"], got[0]["facts"]) == ("W1AW-9", {"says": "Hello"})    # and no path
    for call in ("W1", "W1AW-16", "W1AW 9", "É1AW", 7):
        with pytest.raises(BridgeError):
            make({"kind": "aprs", "call": call})
    with pytest.raises(BridgeError):
        make({"kind": "lora", "text": "x" * 61})


def test_stereo_station() -> None:
    x, _, _ = make({"kind": "stereo", "left": 1000, "right": 400, "name": "LAB", "text": "Hi"})
    slow = np.asarray(resample_poly(np.tile(x, 3), 1, 8))
    mpx = np.angle(slow[1:] * np.conj(slow[:-1])) * 250e3 / 2 / np.pi / 75e3
    reader = Rds()
    for part in np.array_split(mpx, 60):
        reader.feed(part)
    assert (reader.facts["name"], reader.facts["text"]) == ("LAB", "Hi")
    n = len(mpx)
    line = np.abs(np.fft.rfft(mpx * np.hanning(n))) * 4 / n
    f = np.fft.rfftfreq(n, 1 / 250e3)
    assert line[np.abs(f - 19e3) < 5].max() == pytest.approx(0.09, abs=0.015)
    # Left and right, the way a radio takes them apart: by a carrier from the pilot
    t = np.arange(n) / 250e3
    turn = np.angle(np.sum(mpx * np.exp(-2j * np.pi * f[np.argmax(line * (np.abs(f - 19e3) < 5))]
                                        * t))) + np.pi / 2
    carrier = 2 * np.sin(2 * (2 * np.pi * f[np.argmax(line * (np.abs(f - 19e3) < 5))] * t + turn))
    for side, tone, other in ((mpx + mpx * carrier, 1000, 400), (mpx - mpx * carrier, 400, 1000)):
        s = np.abs(np.fft.rfft(side * np.hanning(n)))
        assert s[np.abs(f - tone) < 5].max() > 10 * s[np.abs(f - other) < 5].max()


# ---------------------------------------------------------------- sound
def write_wav(path: Path, x: np.ndarray, rate: int = 48_000, width: int = 2) -> None:
    raw = np.rint(x * (2 ** 31 - 1)).astype("<i4")
    b = raw.view(np.uint8).reshape(-1, 4)[:, 4 - width:].tobytes() if width > 1 else (
        np.rint(x * 127 + 128).astype(np.uint8).tobytes())
    with wave.open(str(path), "wb") as f:
        f.setnchannels(1 if x.ndim == 1 else x.shape[1])
        f.setsampwidth(width)
        f.setframerate(rate)
        f.writeframes(b)


@pytest.mark.parametrize(("mode", "width"), [("nfm", 1), ("fm", 2), ("am", 3), ("usb", 4),
                                             ("lsb", 2)])
def test_sound_comes_out_again(tmp_path: Path, mode: str, width: int) -> None:
    t = np.arange(48_000) / 48_000
    write_wav(tmp_path / "a.wav", 0.5 * np.sin(2 * np.pi * 800 * t), width=width)
    p = Prepared(str(tmp_path), str(tmp_path), {"sound": "a.wav", "mode": mode}, 30)
    codes = np.fromfile(p.path, np.int8).astype(np.float64)
    x = np.asarray(resample_poly((codes[0::2] + 1j * codes[1::2]) / 64, 1, 8))
    y = {"nfm": lambda: fm_demod(x), "fm": lambda: fm_demod(x),
         "am": lambda: am_demod(x)}.get(mode, lambda: x)()
    f = strongest(np.asarray(y)[25_000:200_000], 250e3)
    assert abs(f) == pytest.approx(800, abs=3) and (mode != "usb" or f > 0) and (
        mode != "lsb" or f < 0)
    assert p.look["occupied"] < (200e3 if mode == "fm" else 13e3)


def test_squelch_tone_and_a_part_of_it(tmp_path: Path) -> None:
    write_wav(tmp_path / "a.wav", np.zeros(96_000) + 1e-9)
    p = Prepared(str(tmp_path), str(tmp_path),
                 {"sound": "a.wav", "ctcss": 100, "from": 1, "seconds": 5}, 30)
    assert p.seconds == pytest.approx(1, abs=0.01)
    for bad in ({"mode": "am", "ctcss": 100}, {"from": 5}, {"mode": "cw"}, {"sound": "b.wav"}):
        with pytest.raises(BridgeError):
            Prepared(str(tmp_path), str(tmp_path), {"sound": "a.wav", **bad}, 30)
    (tmp_path / "a.wav").write_bytes(b"RIFFnothing")
    with pytest.raises(BridgeError):
        Prepared(str(tmp_path), str(tmp_path), {"sound": "a.wav"}, 30)


# ---------------------------------------------------------------- recordings
def recording(folder: Path, x: np.ndarray, rate: float = 8e6, center: float = 146e6,
              name: str = "a.iq") -> None:
    to_int8(x, 127).tofile(folder / name)
    write_sigmf_meta(str(folder / name), center, rate)


def three_carriers(rate: float = 8e6, seconds: float = 0.5) -> np.ndarray:
    t = np.arange(int(rate * seconds)) / rate
    return np.asarray(sum(0.3 * np.exp(2j * np.pi * f * t) for f in (-1.5e6, 1e6, 1.1e6)))


def test_one_channel_is_cut_out_and_moved(tmp_path: Path) -> None:
    recording(tmp_path, three_carriers())
    p = Prepared(str(tmp_path), str(tmp_path), {
        "file": "a.iq", "channel": {"offset": 1e6, "width": 50e3, "to": -200e3},
        "amplitude": 100, "fade": 0.02}, 30)
    codes = np.fromfile(p.path, np.int8).astype(np.float64)
    x = codes[0::2] + 1j * codes[1::2]
    assert p.rate == 2e6 and p.seconds == pytest.approx(0.5, abs=1e-3)
    level = np.abs(np.fft.fft(x * np.hanning(len(x))))
    f = np.fft.fftfreq(len(x), 1 / p.rate)
    assert f[np.argmax(level)] == pytest.approx(-200e3, abs=160)
    assert level[np.abs(f + 200e3) > 60e3].max() < level.max() / 300        # the others are gone
    assert p.look["peak"] in (99, 100)
    assert np.abs(x[:100]).max() < 2 and np.abs(x[-100:]).max() < 3         # it fades
    # Only the channel counts for the limits, with the centre in it. And 0 Hz was here:
    assert p.hi == 0 and p.lo > -260e3 and p.center == 146e6 + 1.2e6


@pytest.mark.parametrize("rate", [2e6, 2.4e6, 8e6, 10e6, 12.5e6, 20e6])
def test_every_width_can_be_cut_out(rate: float) -> None:
    # Regression: a wide channel of a fast recording asked for a filter that can't exist
    for width in (1e3, 12.5e3, 200e3, 0.3 * rate, 1.6e6, 0.88 * rate):
        for to in (0.0, 50e3):
            if width / 2 + to > 0.45 * rate:
                continue
            offset = min(0.1 * rate, rate / 2 - width / 2)
            cut = Cut({"offset": offset, "width": width, "to": to}, rate)
            n = 6 * BLOCK
            t = np.arange(n) / rate
            x = np.exp(2j * np.pi * (offset + 0.2 * width) * t)
            y = np.concatenate([cut(b) for b in x.reshape(-1, BLOCK)])
            late = y[len(y) // 2:]
            assert abs(len(y) - n * cut.rate / rate) < 1100, (width, to)
            assert np.abs(late).mean() == pytest.approx(1, abs=0.03), (width, to)
            got = strongest(late, cut.rate)
            assert got == pytest.approx(to + 0.2 * width, abs=3 * rate / BLOCK), (width, to)


@pytest.mark.parametrize("bad", [
    {"offset": 3.99e6, "width": 50e3}, {"offset": 0}, {"offset": 0, "width": 9e6},
    {"offset": 0, "width": 50e3, "to": 3.9e6}, 5])
def test_channels_that_are_not_there(bad: Any) -> None:
    with pytest.raises(BridgeError):
        Cut(bad, 8e6)


def test_untouched_recording_is_sent_as_it_is(tmp_path: Path) -> None:
    recording(tmp_path, three_carriers())
    p = Prepared(str(tmp_path), str(tmp_path), {"file": "a.iq"}, 30)
    assert Path(p.path).read_bytes() == (tmp_path / "a.iq").read_bytes()
    p.drop()
    assert sorted(f.name for f in tmp_path.iterdir()) == ["a.iq", "a.sigmf-meta"]
    for bad in ({"fade": 1}, {"impair": 3}, {"signal": {"kind": "am"}}):
        with pytest.raises(BridgeError):
            Prepared(str(tmp_path), str(tmp_path), {"file": "a.iq", **bad}, 30)
    assert sorted(f.name for f in tmp_path.iterdir()) == ["a.iq", "a.sigmf-meta"]


def test_what_is_recognised_is_only_told(tmp_path: Path) -> None:
    # It informs. Whatever it finds, the recording can still be prepared and sent.
    x, rate, _ = make({"kind": "aprs", "call": "W1AW", "text": "Hello", "offset": -200e3})
    recording(tmp_path, 0.5 * x, rate, 144.59e6)
    p = Prepared(str(tmp_path), str(tmp_path), {"file": "a.iq"}, 30)
    got = p.identify()
    assert [(f["decode"], f["who"]) for f in got["found"]] == [("aprs", "W1AW")]
    assert got["looked"] == ["aprs", "pager"] and got["seconds"] == pytest.approx(1, abs=0.1)
    moved = Prepared(str(tmp_path), str(tmp_path), {
        "file": "a.iq", "channel": {"offset": -200e3, "width": 20e3, "to": 300e3}}, 30)
    assert [f["who"] for f in moved.identify()["found"]] == ["W1AW"]    # at its own frequency
    with pytest.raises(BridgeError):
        Prepared(str(tmp_path), str(tmp_path), {"signal": {"kind": "am"}}, 30).identify()
    p.dropped = True                                    # nobody waits for the answer any more
    assert p.identify()["seconds"] == 0


def test_overview(tmp_path: Path) -> None:
    rate = 2e6
    t = np.arange(int(rate)) / rate
    recording(tmp_path, np.where(t > 0.5, 0.5, 0) * np.exp(2j * np.pi * 500e3 * t), rate)
    level, seconds, every = overview(str(tmp_path / "a.iq"), rate, 0, 1e6, 100, 256)
    assert level.shape == (100, 256) and seconds == pytest.approx(1) and not every
    assert level[75].argmax() == 128 + 64 and level[75].max() == pytest.approx(-6, abs=0.5)
    assert level[25].max() < -100
    b = packed(level)
    assert len(b) == 25_600 and b[75 * 256 + 192] == pytest.approx(243, abs=1) and b[0] < 60
    assert overview(str(tmp_path / "a.iq"), rate, 0.9999, 1, 100, 256)[0].shape == (1, 256)


# ---------------------------------------------------------------- from other programs
@pytest.mark.parametrize("name", ["r.cu8", "r.cs8", "r.cs16", "r.cfile", "r.wav"])
def test_import(tmp_path: Path, name: str) -> None:
    z = 0.5 * np.exp(2j * np.pi * 50e3 * np.arange(240_000) / 240e3)
    pair = np.stack([z.real, z.imag], axis=1)
    if name == "r.wav":
        write_wav(tmp_path / name, pair, 240_000)
    else:
        zero, full, kind = {"cu8": (127.5, 127, "u1"), "cs8": (0, 127, "i1"),
                            "cs16": (0, 32767, "<i2"), "cfile": (0, 1, "<f4")}[name[2:]]
        v = pair * full + zero
        (np.rint(v) if kind != "<f4" else v).astype(kind).tofile(tmp_path / name)
    before = (tmp_path / name).read_bytes()
    rate = {} if name == "r.wav" else {"sample_rate": 240e3}
    new = importer.bring_in(str(tmp_path), {"name": name, "center": 100e6, **rate})
    assert new == "r-imported.iq" and (tmp_path / name).read_bytes() == before
    meta = json.loads((tmp_path / "r-imported.sigmf-meta").read_text())
    assert meta["global"]["core:sample_rate"] == 2e6
    codes = np.fromfile(tmp_path / new, np.int8).astype(np.float64)
    x = codes[0::2] + 1j * codes[1::2]
    assert strongest(x, 2e6) == pytest.approx(50e3, abs=2)
    middle = np.abs(x[len(x) // 4:len(x) // 2]).mean()
    assert middle == pytest.approx(100 / 2 ** 0.5 if name == "r.cfile" else 63.5, rel=0.45)


def test_import_refuses(tmp_path: Path) -> None:
    (tmp_path / "short.cu8").write_bytes(bytes(100))
    (tmp_path / "empty.cf32").write_bytes(bytes(8_000_000))
    (tmp_path / "x.wav").write_bytes(b"RIFF\0\0\0\0WAVEfmt ")
    (tmp_path / "secret.txt").write_text("x")
    for p in ({"name": "short.cu8", "sample_rate": 2e6}, {"name": "empty.cf32", "sample_rate": 2e6},
              {"name": "x.wav"}, {"name": "secret.txt", "sample_rate": 2e6},
              {"name": "../x.wav"}, {"name": None}, {"name": "empty.cf32"},
              {"name": "empty.cf32", "sample_rate": 2e6, "format": "mp3"}):
        with pytest.raises(BridgeError):
            importer.bring_in(str(tmp_path), {"center": 100e6, **p})
    with pytest.raises(BridgeError):
        importer.bring_in(str(tmp_path), {"name": "empty.cf32", "sample_rate": 2e6})
    assert not list(tmp_path.glob("*imported*"))


# ---------------------------------------------------------------- bad conditions
def test_noise_has_the_level_that_was_asked_for() -> None:
    n = 2_000_000
    x = np.exp(2j * np.pi * 1e3 * np.arange(n) / RATE).astype(np.complex64)
    i = Impairments({"snr": 10, "cfo": 500, "interferer": -20, "interferer_offset": 50e3}, RATE, n,
                    -10e3, 10e3, 1.0)
    y = np.concatenate([i(x[a:a + 300_000], a) for a in range(0, n, 300_000)])
    t = np.arange(n) / RATE
    wanted, other = (np.mean(y * np.exp(-2j * np.pi * f * t)) for f in (1500, 50e3))
    left = y - wanted * np.exp(2j * np.pi * 1500 * t) - other * np.exp(2j * np.pi * 50e3 * t)
    assert abs(wanted) == pytest.approx(1, abs=0.02) and abs(other) == pytest.approx(0.1, abs=0.01)
    assert 10 * np.log10(np.mean(np.abs(left) ** 2)) == pytest.approx(-10, abs=0.1)
    assert look(to_int8(left / np.abs(left).max(), 100), RATE)["occupied"] < 30e3


def test_fading_keeps_the_mean_power_and_joins() -> None:
    n = 2_000_000
    i = Impairments({"fading": 5}, RATE, n, -1e3, 1e3, 1.0)
    y = i(np.ones(n, np.complex64), 0)
    level = 20 * np.log10(np.abs(y) + 1e-9)
    assert np.mean(np.abs(y) ** 2) == pytest.approx(1, abs=0.05) and level.min() < -10
    assert abs(y[-1] - y[0]) < 1e-3
    with pytest.raises(BridgeError):
        Impairments({"fading": 0.1}, RATE, 200_000, -1e3, 1e3, 1.0)


def test_impairments_keep_the_peak(tmp_path: Path) -> None:
    p = Prepared(str(tmp_path), str(tmp_path), {
        "signal": {"kind": "digital", "modulation": "qpsk"}, "amplitude": 90,
        "impair": {"snr": 0, "interferer": 6, "interferer_offset": 300e3}}, 30)
    assert 60 <= p.look["peak"] <= 90 and p.look["clipped"] == 0
    assert p.hi >= 300e3 and p.made["impair"]["snr"] == 0       # and the limits see all of it


def test_silence_is_not_wide(tmp_path: Path) -> None:
    # Regression: it is looked at in pieces, and one with nothing in it counted as full width
    p = Prepared(str(tmp_path), str(tmp_path), {
        "signal": {"kind": "morse", "text": "E E E E", "wpm": 5}}, 30)
    assert p.seconds > 4 and p.look["occupied"] < 10e3 and p.look["crest"] > 0


# ---------------------------------------------------------------- through the bridge
FM = {"signal": {"kind": "fm"}}


@pytest.fixture
def b(make_bridge: Any) -> RunningBridge:
    bridge: RunningBridge = make_bridge(allow_tx=True)
    return bridge


def test_sequence(b: RunningBridge) -> None:
    c = b.connect()
    items = [{"prepare": FM, "freq": 433.92e6 + k * 1e6, "seconds": 1.3, "txvga": k}
             for k in range(2)]
    items.append({"prepare": {"signal": {"kind": "morse", "text": "E", "wpm": 40}, "once": True},
                  "freq": 440e6, "txvga": 0})
    plan = c.result("tx.sequence", {"items": items})
    assert [i["made"]["kind"] for i in plan["items"]] == ["fm", "fm", "morse"]
    assert plan["seconds"] == pytest.approx(2.6 + plan["items"][2]["seconds"] + LAUNCH, abs=0.01)
    with pytest.raises(BridgeError, match="only one signal"):
        b.bridge.sm.tx_identify({"id": plan["id"]}, next(iter(b.bridge.clients)))
    r = c.result("tx.send", {"id": plan["id"], "confirm": True})
    assert r["settings"]["place"] == [1, 3] and r["settings"]["freq"] == 433_920_000
    until("the end", lambda: b.bridge.sm.state == "idle", 20)
    with open(b.bridge.sm.sent.path, encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    assert len(rows) == 3


def test_each_signal_of_a_sequence_goes_out_as_it_was_asked_for(
        b: RunningBridge, radio_log: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(Prepared, "_remove", staticmethod(lambda path: None))   # to look at later
    c = b.connect()
    am = {"signal": {"kind": "am"}}
    items = [{"prepare": {**FM, "amplitude": 30}, "freq": 433e6, "txvga": 3, "seconds": 0.4},
             {"prepare": {**FM, "amplitude": 90}, "freq": 434e6, "txvga": 5, "seconds": 0.6,
              "amp": True}, {"prepare": am, "freq": 435e6, "txvga": 7, "seconds": 0.4}]
    plan = c.result("tx.sequence", {"items": items, "times": 2, "gap": 0.5})
    assert plan["seconds"] == pytest.approx(2.8)
    t0 = time.monotonic()
    c.result("tx.send", {"id": plan["id"], "confirm": True, "ppm": 10})
    until("the end", lambda: b.bridge.sm.state == "idle", 30)
    assert time.monotonic() - t0 > 2.8 + 5 * 0.5                # with the pauses
    got = radio_log("hackrf_transfer")
    assert [(g["-x"], g["-a"]) for g in got] == [(3, 0), (5, 1), (7, 0)] * 2
    for g, asked in zip(got, [433e6, 434e6, 435e6] * 2, strict=True):
        assert abs(g["-f"] - asked) == pytest.approx(asked * 10e-6, abs=2)      # ppm, for each
    peaks = [int(np.abs(np.fromfile(g["-t"], np.int8).astype(int)).max()) for g in got]
    assert peaks == [30, 90, 64] * 2 and len({g["-t"] for g in got}) == 3
    log = b.bridge.sm.sent.status()["sent"]
    assert sorted(x["signal"]["kind"] for x in log) == ["am"] * 2 + ["fm"] * 4


def test_repeats_and_what_is_sent_once_count_for_the_time_limit(b: RunningBridge) -> None:
    c = b.connect()
    blip = {"signal": {"kind": "pulse"}, "once": True}
    for p in ({"items": [{"prepare": FM, "freq": 433e6, "seconds": 5}], "times": 7},
              {"items": [{"prepare": blip, "freq": 433e6}] * 5, "times": 5}):
        plan = c.result("tx.sequence", p)
        e = c.error("tx.send", {"id": plan["id"], "confirm": True})
        assert "together" in e["message"] and plan["seconds"] > 30
    assert b.bridge.sm.state == "idle"


def test_preparing_something_else_does_not_break_a_sequence(b: RunningBridge) -> None:
    # Regression: it took the files away, and the page said the board was lost
    c = b.connect()
    old = c.result("tx.prepare", FM)
    plan = c.result("tx.sequence", {"items": [
        {"prepare": FM, "freq": 433e6, "seconds": 1.2},
        {"prepare": {"signal": {"kind": "am"}}, "freq": 434e6, "seconds": 0.5}]})
    c.result("tx.send", {"id": plan["id"], "confirm": True})
    c.result("tx.prepare", {"signal": {"kind": "comb"}})
    c.result("tx.sequence", {"items": [{"prepare": FM, "freq": 433e6, "seconds": 1}]})
    until("the end", lambda: b.bridge.sm.state == "idle", 20)
    assert len(b.bridge.sm.sent.status()["sent"]) == 2 and b.bridge.sm.last_error is None
    assert c.error("tx.send", {**{"id": old["id"], "confirm": True}, "freq": 433e6, "duration": 1}
                   )["code"] == "bad_request"
    folder = Path(b.bridge.sm._shelf.folder)
    until("the files to go", lambda: len(list(folder.iterdir())) == 2, 5)


def test_a_signal_can_be_sent_after_a_sequence(b: RunningBridge) -> None:
    c = b.connect()
    one = c.result("tx.prepare", FM)
    c.result("tx.sequence", {"items": [{"prepare": FM, "freq": 433e6, "seconds": 1}]})
    c.result("tx.send", {"id": one["id"], "confirm": True, "freq": 433e6, "duration": 1})


def test_a_slow_one_does_not_replace_a_newer_one(tmp_path: Path) -> None:
    shelf, me = Shelf(), object()
    first, second = (Prepared(str(tmp_path), str(tmp_path), FM, 30) for _ in range(2))
    shelf.put(me, second)
    shelf.put(me, first)
    assert shelf.get(me, second.id) is second and first.dropped
    with pytest.raises(BridgeError):
        shelf.get(me, first.id)


def test_a_refused_sequence_leaves_nothing_behind(b: RunningBridge) -> None:
    c = b.connect()
    good = {"prepare": FM, "freq": 433e6, "seconds": 1}
    for bad in ({"prepare": FM, "freq": 433e6},
                {"prepare": {"signal": {"kind": "x"}}, "seconds": 1}):
        assert "signal 2" in c.error("tx.sequence", {"items": [good, bad]})["message"]
    assert list(Path(b.bridge.sm._shelf.folder).iterdir()) == []


def test_stop_ends_all_of_a_sequence(b: RunningBridge) -> None:
    c = b.connect()
    plan = c.result("tx.sequence", {"items": [{"prepare": FM, "freq": 433e6, "seconds": 5}] * 5})
    c.result("tx.send", {"id": plan["id"], "confirm": True})
    c.result("tx.stop", {})
    until("the end", lambda: b.bridge.sm.state == "idle", 5)
    assert len(b.bridge.sm.sent.status()["sent"]) == 1


@pytest.mark.parametrize(("change", "code"), [
    ({"freq": 1090e6}, "not_allowed"), ({"freq": 121.5e6}, "not_allowed"),
    ({"seconds": 29}, "not_allowed"), ({"freq": None}, "bad_request"),
    ({"txvga": 60}, "bad_request")])
def test_one_bad_signal_stops_all_of_it(b: RunningBridge, change: dict[str, Any], code: str
                                        ) -> None:
    c = b.connect()
    good = {"prepare": FM, "freq": 433e6, "seconds": 5}
    plan = c.result("tx.sequence", {"items": [good, {**good, **change}]})
    e = c.error("tx.send", {"id": plan["id"], "confirm": True})
    sm = b.bridge.sm
    assert e["code"] == code and sm.state == "idle" and not sm.sent.status()["sent"]


def test_sequence_needs_the_lock_and_sense(make_bridge: Any) -> None:
    b = make_bridge(tx_unlock=True)
    c = b.connect()
    plan = c.result("tx.sequence", {"items": [{"prepare": FM, "freq": 433e6, "seconds": 1}]})
    assert c.error("tx.send", {"id": plan["id"], "confirm": True})["code"] == "not_allowed"
    for bad in ({}, {"items": []}, {"items": [3]}, {"items": [{"prepare": FM}] * 101},
                {"items": [{"prepare": {"signal": {"kind": "gps"}}, "seconds": 1}]},
                {"items": [{"prepare": FM}]}):
        assert c.error("tx.sequence", bad)["code"] == "bad_request"


def test_overview_and_import_through_the_bridge(b: RunningBridge) -> None:
    folder = Path(b.bridge.sm.record_dir)
    recording(folder, three_carriers(2e6 * 4, 0.2))
    np.full(480_000, 200, np.uint8).tofile(folder / "x.cu8")
    c: Client = b.connect()
    assert [o["name"] for o in c.result("record.list")["others"]] == ["x.cu8"]
    new = c.result("record.import", {"name": "x.cu8", "center": 100e6, "sample_rate": 240e3})
    assert new["name"] in [r["name"] for r in c.result("record.list")["recordings"]]
    assert c.result("record.overview", {"name": "a.iq", "rows": 50}) == {"binary": True}
    assert c.error("record.overview", {"name": "../a.iq"})["code"] == "bad_request"
    made = c.result("tx.prepare", {"file": "a.iq"})
    assert c.result("tx.identify", {"id": made["id"]})["found"] == []


def _made(**want: Any) -> tuple[np.ndarray, float, dict[str, Any]]:
    return make(want)


@pytest.mark.parametrize("sps", [2, 4, 7, 50])
def test_fast_filters_give_what_the_library_gives(sps: int) -> None:
    from sdr_dsp.core import gfsk_modulate, pulse_shape

    from hackrf_web.signals import _gaussian, _pulsed, qam
    bits = np.random.default_rng(1).integers(0, 2, 300)
    for bt in (0.3, 0.5):
        assert np.allclose(_gaussian(bits, 2e6, sps, 5e3, bt),
                           gfsk_modulate(bits, 2e6, sps, 5e3, bt=bt), atol=1e-5)
    points = qam(bits, 4)
    assert np.allclose(_pulsed(points, sps, 0.4), pulse_shape(points, sps, beta=0.4), atol=1e-5)


def test_slow_symbols_do_not_take_long() -> None:
    begin = time.perf_counter()
    _made(kind="digital", modulation="gfsk", symbol_rate=1000)
    assert time.perf_counter() - begin < 5          # it was minutes at some rates


@pytest.mark.parametrize("notch", [100e3, 20e3])
def test_the_notch_is_deep(notch: float) -> None:
    x, rate, made = _made(kind="noise", width=1e6, notch=notch, sample_rate=2e6)
    power = np.abs(np.fft.fft(x)) ** 2
    f = np.abs(np.fft.fftfreq(len(x), 1 / rate))
    assert power[f < notch / 4].mean() < 1e-5 * power[(f > notch) & (f < 0.4e6)].mean()


@pytest.mark.parametrize("width, period", [(4e3, 1e-4), (14e3, 1e-4), (1e6, 1e-2)])
def test_a_short_chirp_has_its_width(width: float, period: float) -> None:
    x, rate, _ = _made(kind="chirp", width=width, period=period)
    f = np.angle(x[1:] * np.conj(x[:-1])) * rate / 2 / np.pi
    assert f.max() - f.min() == pytest.approx(width, rel=0.05)
    assert np.angle(x[0] * np.conj(x[-1])) * rate / 2 / np.pi == pytest.approx(0, abs=width)


def test_close_tones_stay_two() -> None:
    x, rate, made = _made(kind="two_tone", spacing=10)
    assert made["spacing"] == pytest.approx(10)
    assert np.abs(x).min() < 0.01 * np.abs(x).max()


@pytest.mark.parametrize("want", [
    {"kind": "noise", "width": 1.6e6, "offset": 0.8e6},
    {"kind": "digital", "pattern": [1, 0]},
    {"kind": "digital", "modulation": "ook", "pattern": "0"},
    {"kind": "fm", "tone": 10 ** 400}, {"kind": "morse", "text": "0" * 60, "wpm": 5},
    {"kind": "ofdm", "width": 1e4, "carriers": 256, "sample_rate": 20e6}])
def test_what_cannot_be_made_is_refused_at_once(want: dict[str, Any]) -> None:
    begin = time.perf_counter()
    with pytest.raises(BridgeError) as e:
        make(want)
    assert e.value.code == "bad_request"
    assert time.perf_counter() - begin < 1


def test_a_steep_roll_off_is_clean() -> None:
    from hackrf_web.quality import constellation
    for rolloff, most in ((0.05, 0.05), (0.1, 0.035), (0.2, 0.012), (0.35, 0.01)):
        x, rate, made = _made(kind="digital", modulation="qpsk", symbol_rate=100e3,
                              rolloff=rolloff, sample_rate=2e6)
        q = constellation(x[:400_000:4], rate / 4, "qpsk", made["symbol_rate"], rolloff)
        assert q is not None and q["locked"] and q["evm"] < most, (rolloff, q["evm"])


@pytest.mark.parametrize("speed", [10, 15, 20, 50])
def test_fading_in_a_short_loop_keeps_the_power(speed: float) -> None:
    x = np.ones(200_000, np.complex64)              # 0.1 s
    y = Impairments({"fading": speed}, RATE, len(x), -1e3, 1e3, 1.0)(x, 0)
    assert 10 * np.log10(np.mean(np.abs(y) ** 2)) == pytest.approx(0, abs=0.2)


def test_a_channel_is_moved_to_the_hertz() -> None:
    rate = 20e6
    for offset, to in ((1.234567e6, 0), (-3.3e6 + 71, 12_345)):
        n = np.arange(40 * BLOCK)
        x = np.exp(2j * np.pi * offset / rate * n).astype(np.complex64)
        cut = Cut({"offset": offset, "width": 25e3, "to": to}, rate)
        y = np.concatenate([cut(b) for b in x.reshape(-1, BLOCK)])[20_000:]
        turn = np.angle(np.mean(y[1:] * np.conj(y[:-1]))) / 2 / np.pi * cut.rate
        assert turn == pytest.approx(to, abs=1)
