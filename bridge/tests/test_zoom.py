"""One channel from close by: its spectrum, the clock of its bits, and the eye diagram."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import time
from typing import Any

import numpy as np
import pytest
from conftest import Client, Frame, RunningBridge
from sdr_dsp.core import resample_poly

from hackrf_web.pipeline import BLOCK
from hackrf_web.signals import make
from hackrf_web.zoom import Zoom, eye_of

IQ = {"mode": "iq", "center": 915.5e6, "sample_rate": 2e6}
PACKETS = {"freq": 915.2e6, "width": 100e3}


def noise(n: int, power: float, seed: int = 0) -> np.ndarray:
    r = np.random.default_rng(seed)
    return np.asarray((r.normal(size=n) + 1j * r.normal(size=n)) * (power / 2) ** 0.5)


def channel(modulation: str, symbol_rate: float, snr: float, **more: Any
            ) -> tuple[np.ndarray, float, float]:
    """0.3 s of a signal at four samples a symbol or more, with noise."""
    x, rate, made = make({"kind": "digital", "modulation": modulation,
                          "symbol_rate": symbol_rate, **more})
    down = max(k for k in range(1, int(rate / (8 * symbol_rate)) + 1) if rate % k == 0)
    x = np.tile(x, int(0.35 * rate / len(x)) + 1)[:round(0.3 * rate)]
    x = resample_poly(x / np.sqrt(np.mean(np.abs(x) ** 2)), 1, down)
    y = (x + noise(len(x), 10 ** (-snr / 10))).astype(np.complex64)
    return y, rate / down, float(made["symbol_rate"])


def opening(eye: dict[str, Any], at: float = 0.5) -> float:
    """How far nearly all lines keep from the middle at one moment of the symbols, 0 to 1."""
    wave = eye["wave"]
    place = (np.arange(len(wave)) / eye["per_symbol"] + eye["first"]) % 1
    here = wave[np.abs((place - at + 0.5) % 1 - 0.5) < 0.05]
    low, high = np.percentile(wave, [5, 95])
    return float(np.percentile(np.abs(here - (high + low) / 2), 8) / (high - low) * 2)


@pytest.mark.parametrize("snr", [40, 15])
@pytest.mark.parametrize("kind,modulation,symbol_rate,more", [
    ("fm", "gfsk", 10e3, {"deviation": 5e3}), ("fm", "fsk", 4800, {"deviation": 5e3}),
    ("fm", "msk", 20e3, {}), ("am", "ook", 3e3, {}), ("fm", "gfsk", 125e3, {"deviation": 40e3})])
def test_the_clock_is_found_and_the_eye_is_open(kind: str, modulation: str, symbol_rate: float,
                                                snr: float, more: dict[str, Any]) -> None:
    x, rate, truth = channel(modulation, symbol_rate, snr, **more)
    eye = eye_of(x, rate, kind, None)
    assert eye is not None and eye["found"]
    assert eye["symbol_rate"] == pytest.approx(truth, rel=1e-4)
    assert eye["symbols"] == 200 and eye["count"] == len(eye["wave"])
    assert opening(eye) > 0.65 and opening(eye, 0.0) < 0.1          # open in the middle only
    told = eye_of(x, rate, kind, truth)                             # the person said it
    assert told is not None and not told["found"] and opening(told) > 0.65


def test_noise_has_no_clock() -> None:
    found = sum(eye_of(noise(14400, 1, seed).astype(np.complex64), 48e3, kind, None) is not None
                for seed in range(60) for kind in ("fm", "am"))
    assert found <= 1


def frames(want: dict[str, Any], x: np.ndarray, rate: float) -> list[Frame]:
    import json
    import struct
    got: list[Frame] = []

    def send(data: bytes) -> None:
        (n,) = struct.unpack("<I", data[:4])
        got.append(Frame(json.loads(data[4:4 + n]), data[4 + n:]))
    z = Zoom(rate, 100e6, {
        "kind": "fm", "symbol_rate": None, "spacing": None, "modulation": "qpsk",
        "rolloff": 0.35, **want}, send=send, fail=print)
    for i, b in enumerate(x[:len(x) // BLOCK * BLOCK].reshape(-1, BLOCK)):
        z._block(i, b)
    z.stop()
    return got


@pytest.mark.parametrize("rate", [2e6, 8e6, 12.5e6, 20e6])
@pytest.mark.parametrize("width", [2e3, 25e3, 200e3])
def test_its_spectrum_is_in_the_right_place(rate: float, width: float) -> None:
    freq = 100e6 + 0.21 * rate + 130
    t = np.arange(int(0.7 * rate)) / rate
    x = 0.1 * np.exp(2j * np.pi * (freq + 0.2 * width - 100e6) * t).astype(np.complex64)
    f = frames({"freq": freq, "width": width}, x, rate)[-1]
    h, level = f.header, np.frombuffer(f.payload, "<f4", f.header["points"])
    assert width * 0.98 <= h["stop"] - h["start"] <= width * 1.02 and h["points"] > 200
    at = h["start"] + (level.argmax() + 0.5) * (h["stop"] - h["start"]) / h["points"]
    assert abs(at - freq - 0.2 * width) <= (h["stop"] - h["start"]) / h["points"]
    assert level.max() == pytest.approx(-20, abs=1.5) and np.median(level) < -80


def test_through_the_bridge(client: Client) -> None:
    assert client.error("zoom.start", PACKETS)["code"] == "busy"
    client.result("session.start", IQ)
    for bad in ({}, {"freq": 917e6}, {**PACKETS, "width": 1.5e6}, {**PACKETS, "width": 10},
                {**PACKETS, "kind": "pm"}, {**PACKETS, "symbol_rate": 2e5}):
        assert client.error("zoom.start", bad)["code"] == "bad_request"
    assert client.result("zoom.start", PACKETS) == {
        "on": True, "freq": 915.2e6, "width": 100e3, "kind": "fm", "symbol_rate": None,
        "spacing": None, "modulation": "qpsk", "rolloff": 0.35}
    end, eye = time.monotonic() + 15, None
    while eye is None:
        assert time.monotonic() < end
        client.frames.clear()
        client._pump(5)
        for f in client.frames:
            if f.header["kind"] == "zoom":
                eye = f.header["eye"]
                n = f.header["points"] + (eye["count"] if eye else 0)
                assert len(f.payload) == 4 * n
    assert eye["symbol_rate"] == pytest.approx(20e3, rel=2e-3)      # what the packets have
    client.result("zoom.stop")
    client.spectrum_frames(8)
    assert not [f for f in client.frames[-5:] if f.header["kind"] == "zoom"]


def test_each_page_has_its_own_and_it_ends_with_the_session(bridge: RunningBridge) -> None:
    one, two = bridge.connect(), bridge.connect()
    one.result("session.start", IQ)
    one.result("zoom.start", PACKETS)
    two.result("zoom.start", {"freq": 915.9e6, "width": 50e3, "kind": "am"})
    for c, freq in ((one, 915.2e6), (two, 915.9e6)):
        end = time.monotonic() + 10
        while not (z := [f for f in c.frames if f.header["kind"] == "zoom"]):
            assert time.monotonic() < end
            c._pump(5)
        assert {f.header["freq"] for f in z} == {freq}
    zooms = bridge.bridge.sm._zooms                             # type: ignore[union-attr]
    two.ws.close()
    time.sleep(0.5)
    assert len(zooms._all) == 1
    one.result("session.stop")
    assert not zooms._all
