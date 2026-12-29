"""The IQ pipeline and recorder: the numbers are sdr_dsp's, the bytes are the board's."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from hackrfpy import HackRF, encode_iq, read_sigmf_meta
from sdr_dsp.core import HEALTH_VERDICTS, psd
from sdr_dsp.sources import FileSource

from hackrf_web.peak import PeakTap
from hackrf_web.pipeline import BLOCK, HEALTH_SAMPLES, HealthTap, SpectrumTap, spectrum
from hackrf_web.recorder import Recorder

from conftest import Client, RunningBridge

IQ = {"mode": "iq", "center": 98.1e6, "sample_rate": 8e6, "fft_size": 2048, "avg": 4}
SETTINGS = {"center": 98.1e6, "sample_rate": 2e6, "lna": 32, "vga": 28, "amp": False}


def noise(n: int, level: float = 0.1, seed: int = 0) -> np.ndarray:
    r = np.random.default_rng(seed)
    return (level * (r.standard_normal(n) + 1j * r.standard_normal(n))).astype(np.complex64)


# ---------------------------------------------------------------- spectrum

@pytest.mark.parametrize("nfft,avg", [(256, 1), (2048, 4), (8192, 16)])
@pytest.mark.parametrize("block", [1000, 65536])
def test_spectrum_is_exactly_psd(nfft: int, avg: int, block: int) -> None:
    iq, need, got = noise(3 * 131072), nfft * avg, []
    tap = SpectrumTap(nfft, avg, 1e9, 8e6, got.append)
    for i in range(0, len(iq), block):
        tap(iq[i:i + block])
        if got:
            break
    want = psd(iq[:need], sample_rate=8e6, nfft=nfft, scaling="dbfs")[1]
    assert np.array_equal(got[0], want)


def test_full_scale_tone_reads_zero_dbfs() -> None:
    got: list[np.ndarray] = []
    tone = np.exp(2j * np.pi * 0.125 * np.arange(8192)).astype(np.complex64)
    SpectrumTap(2048, 4, 10, 8e6, got.append)(tone)
    assert got[0].max() == pytest.approx(0.0, abs=0.01)
    assert int(got[0].argmax()) == 1024 + 256                # +fs/8, low to high


def test_spectrum_keeps_to_the_frame_rate(monkeypatch: pytest.MonkeyPatch) -> None:
    clock = [100.0]
    monkeypatch.setattr("hackrf_web.pipeline.time.monotonic", lambda: clock[0])
    got: list[np.ndarray] = []
    tap, block = SpectrumTap(2048, 4, 12, 2e6, got.append), noise(65536)
    for _ in range(305):                                     # 10 s at 2 Msps
        tap(block)
        clock[0] += 65536 / 2e6
    assert 118 <= len(got) <= 122
    assert tap.skipped + len(got) == 305


@pytest.mark.parametrize("overlap,count", [(50, 7), (75, 13)])
def test_overlap_is_every_window_on_a_finer_grid(overlap: int, count: int) -> None:
    iq, step = noise(4 * 1024), 1024 - 1024 * overlap // 100
    each = [psd(iq[a:a + 1024], 8e6, nfft=1024, scaling="dbfs")[1]
            for a in range(0, 3 * 1024 + 1, step)]
    assert len(each) == count
    got = spectrum(iq, 8e6, 1024, "hann", overlap, highest=True)
    assert np.allclose(got, np.max(each, axis=0))
    # and with it less noise in the average of the same samples
    plain = spectrum(noise(65536), 8e6, 1024, "hann")
    assert np.std(spectrum(noise(65536), 8e6, 1024, "hann", overlap)) < 0.85 * np.std(plain)


def peaks(iq: np.ndarray, overlap: int, nfft: int = 1024) -> tuple[np.ndarray, float]:
    got: list[tuple[np.ndarray, float]] = []
    tap = PeakTap(nfft, 1e-9, 8e6, "hann", overlap, lambda a, s: got.append((a, s)), print)
    tap._due = time.monotonic() + 1e9
    for block in iq.reshape(-1, BLOCK):
        tap._block(tap._next, block)
    tap.stop()
    assert tap._held is not None
    return tap._held, tap._used / tap._next


@pytest.mark.parametrize("overlap", [0, 50, 75])
def test_peak_sees_a_burst_wherever_it_is(overlap: int) -> None:
    worst = 0.0
    for at in (3 * BLOCK + 100, 2 * BLOCK - 300, 2 * BLOCK - 512, BLOCK - 900, 5 * BLOCK - 1):
        iq = noise(6 * BLOCK, 0.001)
        n = np.arange(600)                                  # 75 us, also across two blocks
        iq[at:at + 600] += 0.1 * np.exp(2j * np.pi * 0.25 * n).astype(np.complex64)
        level, share = peaks(iq, overlap)
        assert share == 1 and abs(int(level.argmax()) - 768) <= 2
        worst = min(worst, float(level.max()))
        usual: list[np.ndarray] = []
        SpectrumTap(1024, 4, 1e-9, 8e6, usual.append)(iq)
        assert usual[0][768] < -50                          # which has looked at the start only
    # -20 dBFS for a tone that lasts, a little less for this one. Without overlap it can
    # fall between two windows
    assert worst > {0: -38, 50: -26.5, 75: -24.5}[overlap]


def test_peak_over_the_wire(client: Client) -> None:
    s = client.result("session.start", {**IQ, "sample_rate": 2e6, "detector": "peak",
                                        "overlap": 50})["settings"]
    assert s["detector"] == "peak" and s["overlap"] == 50
    h = client.spectrum_frames(6)[-1].header
    assert h["share"] > 0.9 and h["points"] == 2048
    client.result("session.stop")
    assert client.error("session.start", {**IQ, "overlap": 30})["code"] == "bad_request"
    assert client.error("session.start", {**IQ, "detector": "max"})["code"] == "bad_request"


def test_spectrum_frame_over_the_wire(client: Client) -> None:
    client.result("session.start", IQ)
    f = client.spectrum_frames(2)[-1]
    h = f.header
    assert h["unit"] == h["level_unit"] == "dBFS"
    assert h["rbw"] == pytest.approx(1.5 * 8e6 / 2048)
    assert h["tuned_offset"] == 0 and h["dc_removed"] is False
    client.result("session.stop")
    client.result("session.start", {"mode": "sweep", "f_min": 88e6, "f_max": 108e6})
    h = client.spectrum_frames(1)[0].header
    assert h["unit"] == "dB(hackrf_sweep)" and h["level_unit"] == "dBFS"
    client.result("session.stop")


def test_dc_removal_switches_live_and_leaves_recordings_raw(bridge: RunningBridge) -> None:
    c, sm = bridge.connect(), bridge.bridge.sm
    c.result("session.start", {**IQ, "center": 100e6})

    def centre() -> float:
        f = c.spectrum_frames(3)[-1]
        db = np.frombuffer(f.payload, dtype=np.float32)
        return float(db[1023:1026].max() - np.median(db))

    assert centre() > 20
    sm.set_dc(True)
    assert centre() < 15
    path = c.result("record.start", {"max_seconds": 0.2})["path"]
    c.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])
    c.result("session.stop")
    assert FileSource(path).iq.real.mean() == pytest.approx(0.02, abs=0.004)


# ---------------------------------------------------------------- health

@pytest.mark.parametrize("level,verdict", [(0.1, "ok"), (0.001, "under_driven"),
                                           (0.8, "clipping")])
def test_health_verdicts(level: float, verdict: str) -> None:
    tap = HealthTap(8e6)
    x = noise(HEALTH_SAMPLES, level)
    x = (np.clip(np.rint(x.view(np.float32) * 128), -128, 127) / 128).view(np.complex64)
    for i in range(0, len(x), 65536):
        assert tap.last is None                              # not enough samples yet
        tap(x[i:i + 65536])
    assert tap.last is not None and tap.last["verdict"] == verdict


def test_health_is_in_the_status(client: Client) -> None:
    assert client.result("session.status")["health"] is None
    client.result("session.start", IQ)
    client.spectrum_frames(4)
    h = client.result("session.status")["health"]
    assert h["arriving"] is None or 0 < h["arriving"] <= 1
    assert h["verdict"] == "ok" and h["verdict"] in HEALTH_VERDICTS
    client.result("session.stop")
    assert client.result("session.status")["health"] is None


# ---------------------------------------------------------------- recorder

def test_recording_is_byte_exact(tmp_path: Path, stub_tools: str) -> None:
    rec = Recorder(str(tmp_path), SETTINGS, 1.0)
    want = bytearray()
    with HackRF(tools_dir=stub_tools).open_receiver(98.1e6, 2e6) as rx:
        while not rec.full:
            block = rx.read(65536)
            want += encode_iq(block)
            rec.write(block)
    rec.close()
    data = Path(rec.path).read_bytes()
    assert len(data) == 4_000_000 and data == bytes(want[:4_000_000])
    src = FileSource(rec.path)                               # sdr_dsp reads it back
    assert (src.sample_rate, src.center_freq, src.n_samples) == (2e6, 98.1e6, 2_000_000)
    assert encode_iq(src.iq) == data


def test_sidecar_has_the_start_time_and_overruns(client: Client) -> None:
    client.result("session.start", IQ)
    client.spectrum_frames(1)
    t0 = datetime.now(timezone.utc)
    path = client.result("record.start", {"max_seconds": 1.0})["path"]
    client.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])
    meta = read_sigmf_meta(path)
    stamp = datetime.fromisoformat(meta["captures"][0]["core:datetime"])
    assert abs((stamp - t0).total_seconds()) < 0.5           # its start, not its end
    client.result("session.stop")
    after = read_sigmf_meta(path)
    assert after["global"]["hackrf-web:session_overruns"] == 0
    assert after["captures"] == meta["captures"]


def test_recordings_never_overwrite_each_other(tmp_path: Path) -> None:
    recs = [Recorder(str(tmp_path), SETTINGS, 1) for _ in range(3)]
    assert len({r.path for r in recs}) == 3
    for r in recs:
        r.close()
        r.write(noise(100))                                  # late block: ignored
        assert Path(r.path).stat().st_size == 0


def test_full_disk_ends_the_recording_not_the_session(
        bridge: RunningBridge, monkeypatch: pytest.MonkeyPatch) -> None:
    def full(*_: Any) -> None:
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(Recorder, "write", full)
    c = bridge.connect()
    c.result("session.start", IQ)
    c.result("record.start", {"max_seconds": 5})
    c.wait_event(lambda e: e["event"] == "log" and "No space left" in e["data"]["text"])
    assert c.result("record.status") == {"active": False}
    c.spectrum_frames(3)
    assert c.result("session.status")["state"] == "iq"
    c.result("session.stop")


def test_describe_lists_the_stages(bridge: RunningBridge) -> None:
    c, sm = bridge.connect(), bridge.bridge.sm
    assert sm.describe() == ""
    c.result("session.start", IQ)
    text = sm.describe()
    assert "98.1 MHz, 8 Msps" in text
    assert text.index("record") < text.index("dc removal") < text.index("spectrum")
    c.result("session.stop")
    assert json.dumps(c.result("session.status"))


@pytest.mark.parametrize("nfft", [256, 8192])
def test_keeps_up_at_full_rate(client: Client, nfft: int) -> None:
    rate = 8e6 if os.environ.get("CI") else 20e6             # shared runners are slow
    client.result("session.start", {**IQ, "sample_rate": rate, "fft_size": nfft, "avg": 16})
    client.result("record.start", {"max_seconds": 2})
    time.sleep(3)
    path = client.wait_event(lambda e: e["event"] == "record"
                             and not e["data"]["active"])["data"]["path"]
    client.result("session.stop")
    assert read_sigmf_meta(path)["global"]["hackrf-web:session_overruns"] == 0
