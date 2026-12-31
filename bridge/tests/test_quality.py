"""Constellation and error vector, the channels beside, labels, and the level trigger."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import Client, RunningBridge
from hackrfpy.sigmf import write_sigmf_meta
from test_zoom import frames, noise

from hackrf_web import labels, trigger
from hackrf_web.channel import Channel
from hackrf_web.params import BridgeError
from hackrf_web.pipeline import BLOCK
from hackrf_web.quality import MODULATIONS, adjacent, constellation, ideal
from hackrf_web.recorder import Recorder
from hackrf_web.signals import make


def received(modulation: str, snr: float | None, cfo: float = 0.0, ppm: float = 0.0,
             symbol_rate: float = 250e3, seconds: float = 0.2, wander: float = 0.0
             ) -> tuple[np.ndarray, float, float]:
    """As the close-up view gets it: another clock, another phase, noise, and cut out."""
    x, rate, made = make({"kind": "digital", "modulation": modulation, "pattern": "prbs15",
                          "symbol_rate": symbol_rate, "sample_rate": 2e6})
    n = int(seconds * rate) // BLOCK * BLOCK
    t = np.arange(n) * (1 + ppm * 1e-6) + 0.37
    i = t.astype(int)
    x = np.resize(x, i[-1] + 2)
    x = x[i] * (1 - (t - i)) + x[i + 1] * (t - i) if ppm else x[:n]
    rng = np.random.default_rng(1)
    phase = 0.7 + np.cumsum(rng.standard_normal(n)) * np.sqrt(2 * np.pi * wander / rate)
    x = x * np.exp(2j * np.pi * cfo * np.arange(n) / rate + 1j * phase)
    if snr is not None:                             # against the noise in one symbol rate
        x = x + noise(n, float(np.mean(np.abs(x) ** 2)) * rate / made["symbol_rate"]
                      / 10 ** (snr / 10))
    factor = 2
    cut = Channel(rate, 0, factor, 0.25e6, 0.45e6)
    y = np.concatenate([cut(b) for b in x.astype(np.complex64).reshape(-1, BLOCK)])
    return y[1000:], rate / factor, float(made["symbol_rate"])


@pytest.mark.parametrize("modulation", MODULATIONS)
def test_error_vector_is_what_the_noise_makes_it(modulation: str) -> None:
    x, rate, truth = received(modulation, None)
    clean = constellation(x, rate, modulation, truth, 0.35)
    assert clean is not None and clean["locked"] and clean["evm"] < 0.015
    more = 6 if modulation == "qam256" else 0       # its points are so close together
    for snr, cfo, ppm in ((30.0 + more, 12e3, 0.0), (27.0 + more, -5e3, 40.0)):
        x, rate, _ = received(modulation, snr, cfo, ppm)
        got = constellation(x, rate, modulation, None, 0.35)            # and finds the clock
        assert got is not None and got["found"]
        # 10^(-SNR/20) from the noise, and what the pulse itself has, added as powers
        want = (10 ** (-snr / 10) + clean["evm"] ** 2) ** 0.5
        assert got["evm"] == pytest.approx(want, rel=0.06)
        assert got["offset"] == pytest.approx(cfo, abs=3)
        assert got["symbol_rate"] == pytest.approx(truth * (1 + ppm * 1e-6), rel=1e-5)
        assert got["mer"] == pytest.approx(-20 * np.log10(got["evm"]), abs=0.1)
        assert got["locked"] and got["peak"] > 2 * got["evm"]
    s = got["symbols"]
    assert np.abs(s[:, None] - ideal(modulation)).min(axis=1).max() < 0.25


def test_a_wandering_phase_is_followed() -> None:
    x, rate, truth = received("qpsk", 30, 500, wander=20)
    got = constellation(x, rate, "qpsk", truth, 0.35)
    assert got is not None and got["locked"] and got["evm"] < 0.07


@pytest.mark.parametrize(("sent", "taken_for"), [
    ("qam16", "qpsk"), ("qpsk", "qam16"), ("qpsk", "bpsk"), ("qam256", "qam64"), ("qpsk", "psk8"),
    ("bpsk", "qpsk")])
def test_the_wrong_modulation_is_not_taken_for_a_good_one(sent: str, taken_for: str) -> None:
    x, rate, truth = received(sent, 35)
    got = constellation(x, rate, taken_for, truth, 0.35)
    assert got is not None and not got["locked"]


def test_noise_silence_and_too_little_have_no_constellation() -> None:
    for seed in range(5):
        n = noise(60_000, 1, seed).astype(np.complex64)
        assert constellation(n, 8e5, "qpsk", None, 0.35) is None        # no clock
        for modulation in MODULATIONS:
            got = constellation(n, 8e5, modulation, 2e5, 0.35)
            assert got is not None and not got["locked"], modulation
    assert constellation(np.zeros(60_000, np.complex64), 8e5, "qpsk", 2e5, 0.35) is None
    x, rate, truth = received("qpsk", None)
    assert constellation(x[:200], rate, "qpsk", truth, 0.35) is None
    assert constellation(x, rate, "qpsk", 0.9 * rate, 0.35) is None


def test_constellation_frames() -> None:
    x, rate, _ = make({"kind": "digital", "modulation": "psk8", "symbol_rate": 50e3,
                       "offset": 300e3})
    x = np.resize(x, int(1.5 * rate))
    f = frames({"freq": 100.3e6, "width": 100e3, "kind": "iq", "modulation": "psk8"},
               0.3 * x + noise(len(x), 1e-5).astype(np.complex64), rate)[-1]
    q = f.header["points_iq"]
    assert q["locked"] and q["used"] == q["points"] == 8 and f.header["eye"] is None
    assert abs(q["offset"]) < 2 and q["count"] > 3900
    assert q["symbol_rate"] == pytest.approx(50e3, rel=1e-4)
    s = np.frombuffer(f.payload, "<f4", offset=4 * f.header["points"])
    assert len(s) == 2 * min(1500, q["count"])


# ---------------------------------------------------------------- the channels beside it
def test_power_beside_the_channel() -> None:
    rate, n = 2e6, int(1.2 * 2e6)
    t = np.arange(n) / rate
    x = sum(a * np.exp(2j * np.pi * (250e3 + f) * t) for f, a in (
        (1e3, 0.5), (25e3, 0.005), (-26e3, 0.0158), (52e3, 0.0005)))
    f = frames({"freq": 100.25e6, "width": 16e3, "spacing": 25e3}, np.asarray(x, np.complex64),
               rate)[-1]
    b = f.header["beside"]
    assert b["main"] == pytest.approx(-6, abs=0.2) and b["spacing"] == 25e3
    assert b["beside"][1:] == [pytest.approx(-30, abs=0.3), pytest.approx(-40, abs=0.3),
                               pytest.approx(-60, abs=0.5)]
    assert b["beside"][0] < -80
    assert f.header["stop"] - f.header["start"] == pytest.approx(116e3, rel=0.03)


def test_neighbours_outside_are_not_made_up() -> None:
    at = np.arange(-50, 51) * 1e3
    d = adjacent(np.full(101, -50.0), at, 20e3, 30e3)
    assert d["beside"] == [None, 0.0, 0.0, None]


# ---------------------------------------------------------------- labels
def recording(folder: Path, seconds: float = 1.0, name: str = "a.iq") -> Path:
    np.zeros(int(4e6 * seconds), np.int8).tofile(folder / name)
    write_sigmf_meta(str(folder / name), 100e6, 2e6, extra={"core:author": "me"})
    return folder / name


ABOUT = {"sample_rate": 2e6, "center": 100e6}


def test_labels_are_sigmf_annotations(tmp_path: Path) -> None:
    path = str(recording(tmp_path))
    labels.change(path, ABOUT, {"from": 0.5, "seconds": 0.25, "label": " late ", "comment": "x"})
    labels.change(path, ABOUT, {"from": 0.1, "seconds": 9, "label": "early", "f_min": 99.9e6,
                                "f_max": 100.1e6})
    meta = json.loads((tmp_path / "a.sigmf-meta").read_text())
    assert meta["global"]["core:author"] == "me" and len(meta["captures"]) == 1
    assert meta["annotations"] == [
        {"core:sample_start": 200_000, "core:sample_count": 1_800_000, "core:label": "early",
         "core:generator": "hackrf-web", "core:freq_lower_edge": 99.9e6,
         "core:freq_upper_edge": 100.1e6},
        {"core:sample_start": 1_000_000, "core:sample_count": 500_000, "core:label": "late",
         "core:generator": "hackrf-web", "core:comment": "x"}]
    told = labels.of(path, 2e6, 2_000_000)
    assert [(a["id"], a["label"], a["from"], a["seconds"]) for a in told] == [
        (0, "early", 0.1, 0.9), (1, "late", 0.5, 0.25)]
    with pytest.raises(BridgeError):                # somebody else took one away meanwhile
        labels.change(path, ABOUT, {"remove": 0, "label": "late"})
    labels.change(path, ABOUT, {"remove": 0, "label": "early"})
    assert [a["label"] for a in labels.of(path, 2e6, 2_000_000)] == ["late"]
    assert [p.name for p in tmp_path.iterdir() if p.suffix == ".new"] == []


@pytest.mark.parametrize("bad", [
    {"from": 0}, {"from": 0, "seconds": 1, "label": " "}, {"from": 5, "seconds": 1, "label": "a"},
    {"from": 0, "seconds": 1, "label": "a" * 61}, {"from": 0, "seconds": 1, "label": 5},
    {"from": 0, "seconds": 1, "label": "a", "f_min": 100e6}, {"remove": 0, "label": "a"},
    {"from": 0, "seconds": 1, "label": "a", "f_min": 100.1e6, "f_max": 100e6},
    {"from": 0, "seconds": 1, "label": "a", "f_min": 90e6, "f_max": 100e6}])
def test_bad_labels(tmp_path: Path, bad: dict[str, Any]) -> None:
    path = str(recording(tmp_path))
    before = (tmp_path / "a.sigmf-meta").read_text()
    with pytest.raises(BridgeError):
        labels.change(path, ABOUT, bad)
    assert (tmp_path / "a.sigmf-meta").read_text() == before


def test_labels_of_others_are_read_and_kept(tmp_path: Path) -> None:
    path = recording(tmp_path)
    side = tmp_path / "a.sigmf-meta"
    meta = json.loads(side.read_text())
    odd = {"core:sample_start": 5, "x:thing": [1]}
    meta["annotations"] = [odd, "what", {"core:sample_start": "x"}]
    side.write_text(json.dumps(meta))
    assert [a["id"] for a in labels.of(str(path), 2e6, 2_000_000)] == [0]
    labels.change(str(path), ABOUT, {"from": 0.5, "seconds": 0.1, "label": "mine"})
    now = json.loads(side.read_text())["annotations"]
    assert odd in now and "what" in now and len(now) == 4


# ---------------------------------------------------------------- the trigger
RATE = 2e6
SETTINGS = {"center": 100e6, "sample_rate": RATE, "lna": 0, "vga": 0, "amp": False}
WANT = {"freq": 100.3e6, "width": 25e3, "before": 0.1, "after": 0.2, "above": 10}


def triggered(folder: Path, x: np.ndarray, slow: bool = False, **want: Any
              ) -> tuple[trigger.Trigger, list[tuple[Recorder, int, int]]]:
    files: list[tuple[Recorder, int, int]] = []

    def begin() -> Recorder:
        return Recorder(str(folder), SETTINGS, it.want["max_seconds"], tag="-trigger")

    def end(rec: Recorder, a: int, b: int) -> None:
        rec.close()
        files.append((rec, a, b))
    it = trigger.Trigger(RATE, 100e6, trigger.wanted({**WANT, **want}, RATE, 100e6), begin=begin,
                         end=end, fail=print)
    for i, b in enumerate(x.reshape(-1, BLOCK)):
        it.push(b)
        while not slow and it._looked < i:          # as fast as the board would be
            time.sleep(0.0005)
    it.finish()
    return it, files


def bursts(seconds: float, *at: tuple[float, float, float]) -> np.ndarray:
    """Noise, with a tone from .. to .. at so many Hz beside the centre."""
    n = int(seconds * RATE) // BLOCK * BLOCK
    t = np.arange(n) / RATE
    x = noise(n, 1e-4, 4)
    for a, b, f in at:
        x = x + np.where((t >= a) & (t < b), 0.05, 0) * np.exp(2j * np.pi * f * t)
    return np.asarray(x, np.complex64)


def test_only_what_is_sent_is_recorded_and_from_before_it_began(tmp_path: Path) -> None:
    x = bursts(6, (1.5, 1.8, 300e3), (3.0, 3.001, 302e3), (4, 4.5, -200e3), (5.0, 5.4, 298e3))
    it, files = triggered(tmp_path, x)
    assert len(files) == it.recorded == 3 and not it.over               # not the one beside it
    raw = np.rint(np.clip(np.stack([x.real, x.imag], 1) * 128, -128, 127))
    for (rec, a, b), begin, end in zip(files, (1.5, 3.0, 5.0), (1.8, 3.001, 5.4), strict=True):
        got = np.fromfile(rec.path, np.int8).reshape(-1, 2)
        # where in the stream is it? Its samples are the very ones that came in
        first = int(begin * RATE) - a
        near = next(k for k in range(first // BLOCK - 2, first // BLOCK + 3) if k >= 0
                    and np.abs(raw[k * BLOCK:k * BLOCK + 500] - got[:500]).max() <= 1)
        assert np.abs(raw[near * BLOCK:near * BLOCK + len(got)] - got).max() <= 1
        assert near * BLOCK / RATE <= begin - 0.1                       # from before it began
        assert (near * BLOCK + len(got)) / RATE >= min(end + 0.2, len(x) / RATE)
        assert len(got) / RATE < end - begin + 0.5
        assert (near * BLOCK + a) / RATE == pytest.approx(begin, abs=2e-3)      # the label
        assert (near * BLOCK + b) / RATE == pytest.approx(end, abs=3e-3)


def test_noise_and_what_was_there_before_do_not_trigger(tmp_path: Path) -> None:
    assert not triggered(tmp_path, bursts(8))[1]
    it, files = triggered(tmp_path, bursts(5, (0, 9, 300e3)))
    assert not files and it._ear.noise == pytest.approx(-26, abs=0.5)
    it, files = triggered(tmp_path, bursts(6, (0, 2, 300e3), (4.5, 4.8, 300e3)))
    assert len(files) == 1                          # it notices that the first one has ended


def test_its_limits(tmp_path: Path) -> None:
    x = bursts(7, (1, 4, 300e3), (5, 5.2, 300e3), (6, 6.2, 300e3))
    it, files = triggered(tmp_path, x, max_seconds=0.5)
    assert [r.samples / RATE for r, _, _ in files][0] == 0.5    # then it waits for silence
    assert len(files) == 3
    it, files = triggered(tmp_path, x, max_seconds=5, count=2)
    assert len(files) == 2 and "asked for" in it.over
    assert files[0][0].start_time is not None


def test_a_computer_that_is_too_slow_still_goes_on(tmp_path: Path) -> None:
    it, _ = triggered(tmp_path, bursts(8, (1.5, 1.8, 300e3)), slow=True)
    assert len(it._held) == 0


@pytest.mark.parametrize("rate", [2e6, 8e6, 20e6])
@pytest.mark.parametrize("width", [2e3, 200e3])
def test_it_knows_when(rate: float, width: float) -> None:
    want = trigger.wanted({**WANT, "width": width}, rate, 100e6)
    ear = trigger.Ear(rate, 100e6, want)
    n = int(1.2 * rate) // BLOCK * BLOCK
    t = np.arange(n) / rate
    x = noise(n, 1e-3).astype(np.complex64) + np.where((t > 0.9) & (t < 0.95), 0.3, 0) * np.exp(
        2j * np.pi * 300e3 * t).astype(np.complex64)
    found = [f for k, b in enumerate(x.reshape(-1, BLOCK)) if (f := ear(k, b)) is not None]
    assert found[0][0] / rate == pytest.approx(0.9, abs=2.5 * max(1e-3, 8 / width))
    assert found[-1][1] / rate == pytest.approx(0.95, abs=2.5 * max(1e-3, 8 / width))


# ---------------------------------------------------------------- through the bridge
# on and off there, for about 2.4 s each
IQ = {"mode": "iq", "center": 434.3e6, "sample_rate": 2e6}


def test_trigger_through_the_bridge(bridge: RunningBridge) -> None:
    c: Client = bridge.connect()
    p = {"freq": 433.92e6, "width": 100e3, "before": 0.1, "after": 0.1, "count": 2,
         "max_seconds": 1, "above": 10}
    assert c.error("trigger.start", p)["code"] == "busy"
    assert c.result("trigger.status") == {"on": False} == c.result("trigger.stop")
    c.result("session.start", IQ)
    for bad in ({}, {**p, "freq": 440e6}, {**p, "above": 1}, {**p, "count": 0}, {**p, "before": 9}):
        assert c.error("trigger.start", bad)["code"] == "bad_request"
    assert c.result("trigger.start", p)["on"]
    assert c.error("trigger.start", p)["code"] == "busy"
    assert c.error("record.start", {"max_seconds": 1})["code"] == "busy"
    e = c.wait_event(lambda m: m["event"] == "trigger" and not m["data"]["on"], 30)
    assert e["data"]["recorded"] == 2 and "asked for" in e["data"]["why"]
    c.result("session.stop")                        # writes the sidecars again, with the overruns
    made = c.result("record.list")["recordings"]
    assert len(made) == 2 and all("-trigger" in r["name"] and r["labels"] == 1 for r in made)
    (label,) = c.result("record.labels", {"name": made[0]["name"]})["labels"]
    assert (label["label"], label["f_min"], label["f_max"]) == ("signal", 433.87e6, 433.97e6)
    new = c.result("record.label", {"name": made[0]["name"], "from": 0, "seconds": 0.05,
                                    "label": "before it"})["labels"]
    assert [a["label"] for a in new] == ["before it", "signal"]
    assert c.error("record.label", {"name": "../x.iq", "from": 0, "seconds": 1,
                                    "label": "a"})["code"] == "bad_request"


def test_the_session_ends_and_what_was_recorded_is_kept(bridge: RunningBridge) -> None:
    c = bridge.connect()
    c.result("session.start", IQ)
    c.result("trigger.start", {"freq": 433.92e6, "width": 100e3, "after": 30, "above": 10})
    c.wait_event(lambda m: m["event"] == "trigger" and m["data"].get("recording"), 20)
    c.result("session.stop")
    (r,) = c.result("record.list")["recordings"]
    assert "problem" not in r and r["labels"] == 1
    c.result("session.start", IQ)
    assert c.result("trigger.status") == {"on": False}


@pytest.mark.parametrize("sent, looked", [
    ("qpsk", "pi4dqpsk"), ("pi4dqpsk", "qpsk"), ("bpsk", "pi4dqpsk"), ("pi4dqpsk", "bpsk"),
    ("qpsk", "qam64"), ("qpsk", "qam256")])
def test_another_modulation_does_not_pass(sent: str, looked: str) -> None:
    x, rate, symbols = received(sent, 30, cfo=300)
    for many in (400, 1000, 6000):
        q = constellation(x[:int(many * rate / symbols)], rate, looked, symbols, 0.35)
        assert q is not None and not q["locked"], (many, q["offset"], q["evm"])
        q = constellation(x[:int(many * rate / symbols)], rate, sent, symbols, 0.35)
        assert q is not None and q["locked"], (many, q["offset"], q["evm"])


@pytest.mark.parametrize("modulation", MODULATIONS)
def test_a_carrier_has_no_symbols(modulation: str) -> None:
    n = np.arange(60000)
    x = np.exp(2j * np.pi * 0.01 * n) * (1 + 0.5 * np.sin(n / 200)) + noise(len(n), 1e-5)
    q = constellation(x.astype(np.complex64), 8e5, modulation, 2e4, 0.35)
    assert q is None or not q["locked"]


def test_eight_phases_in_few_symbols_do_not_slip() -> None:
    x, rate, symbols = received("psk8", 25, cfo=2000)
    size = int(150 * rate / symbols)
    for k in range(40):
        q = constellation(x[k * size:(k + 1) * size], rate, "psk8", symbols, 0.35)
        assert q is None or not q["locked"] or abs(q["offset"] - 2000) < 1000, (k, q["offset"])


def test_channel_power_leaves_the_neighbour_out() -> None:
    from hackrf_web.quality import within
    from hackrf_web.pipeline import spectrum
    rate, k = 1e6, np.arange(200_000)
    x = 0.01 * np.exp(2j * np.pi * 1000 / rate * k) + 0.3 * np.exp(2j * np.pi * 20e3 / rate * k)
    level = spectrum(x.astype(np.complex64), rate, 1024, "hann", 50)
    at = (np.arange(1024) - 512) * rate / 1024
    assert within(level, at, 25e3) == pytest.approx(-40, abs=0.3)
    assert within(level, at, 60e3) == pytest.approx(20 * np.log10(0.3), abs=0.3)
    assert within(level, at, 25e3, 495e3) is None


@pytest.mark.parametrize("width, spacing, rate, both", [
    (12.5e3, 200e3, 8e6, True), (5e6, 5e6, 20e6, False), (200e3, 3.5e6, 20e6, True)])
def test_neighbours_near_and_far(width: float, spacing: float, rate: float, both: bool) -> None:
    n = np.arange(int(0.4 * rate) // BLOCK * BLOCK)
    x = sum(a * np.exp(2j * np.pi * (k * spacing + 100) / rate * n)
            for k, a in ((0, 0.5), (1, 0.05), (-1, 0.005)))
    f = frames({"freq": 1e8, "width": width, "spacing": spacing}, np.asarray(x, np.complex64),
               rate)
    b = f[-1].header["beside"]
    assert b["main"] == pytest.approx(-6, abs=0.3)
    assert b["beside"][1:3] == pytest.approx([-40, -20], abs=0.5)
    assert (b["beside"][0] is not None) == both
