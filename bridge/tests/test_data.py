"""What the page and the files get, end to end, against data we know in advance.

The board is replaced by one that hands out numbered samples or chosen sweep
passes, so a lost, repeated, mirrored or shifted value can't hide.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from hackrfpy import read_sigmf_meta

from hackrf_web.device import Board

from conftest import Client, Frame, RunningBridge

IQ = {"mode": "iq", "center": 100e6, "sample_rate": 8e6}
SWEEP = {"mode": "sweep", "f_min": 88e6, "f_max": 108e6, "bin_width": 100e3}


def numbered(start: int, n: int) -> np.ndarray:
    k = np.arange(start, start + n)
    return ((k % 251 - 125) + 1j * (k // 251 % 251 - 125)).astype(np.complex64) / 128


class Numbered:
    """A receiver whose sample n can be told apart from every other nearby."""

    def __init__(self, overruns: int = 0) -> None:
        self.n, self.open, self.overruns = 0, True, overruns
        self.transfer_stats: dict[str, Any] | None = None

    def read(self, count: int) -> np.ndarray:
        time.sleep(0.004)
        self.n += count
        return numbered(self.n - count, count) if self.open else np.empty(0, np.complex64)

    def stop(self) -> None:
        self.open = False

    def close(self) -> None:
        self.open, self.transfer_stats = False, {"overruns": self.overruns}


def with_receiver(make_bridge: Any, stub_tools: str, rx: Any) -> Client:
    dev = Board(tools_dir=stub_tools)
    dev.open_receiver = lambda *a, **k: rx          # type: ignore[method-assign]
    c: Client = make_bridge(dev=dev).connect()
    return c


def freqs(f: Frame) -> np.ndarray:
    """Bin centres, worked out the way PROTOCOL.md says and the page does it."""
    h = f.header
    return h["start"] + (np.arange(h["points"]) + 0.5) * (h["stop"] - h["start"]) / h["points"]


def level_at(f: Frame, hz: float, width: float = 100e3) -> float:
    return float(np.frombuffer(f.payload, np.float32)[np.abs(freqs(f) - hz) < width].max())


# ---------------------------------------------------------------- frequencies and levels

@pytest.mark.parametrize("rate,nfft", [(8e6, 2048), (20e6, 256), (2e6, 8192)])
def test_tone_is_shown_at_its_own_frequency(make_bridge: Any, stub_tools: str,
                                            rate: float, nfft: int) -> None:
    # Regression: IQ frequencies read half a bin high.
    offset = 37 * rate / nfft

    class Tone(Numbered):
        def read(self, count: int) -> np.ndarray:
            time.sleep(0.004)
            t = (self.n + np.arange(count)) / rate
            self.n += count
            return (0.5 * np.exp(2j * np.pi * offset * t)).astype(np.complex64)

    c = with_receiver(make_bridge, stub_tools, Tone())
    c.result("session.start", {**IQ, "sample_rate": rate, "fft_size": nfft})
    f = c.spectrum_frames(2)[-1]
    level = np.frombuffer(f.payload, np.float32)
    assert freqs(f)[level.argmax()] == pytest.approx(100e6 + offset, abs=1)
    assert level.max() == pytest.approx(-6.02, abs=0.05)
    assert f.header["bin_width"] == pytest.approx(rate / nfft)
    c.result("session.stop")


def test_stations_are_on_the_right_side(client: Client) -> None:
    client.result("session.start", IQ)
    f = client.spectrum_frames(3)[-1]
    assert level_at(f, 98.1e6) > level_at(f, 101.9e6) + 20        # a mirror would swap these
    client.result("session.stop")


def test_sweep_levels_are_passed_through(client: Client) -> None:
    client.result("session.start", SWEEP)
    f = client.spectrum_frames(2)[-1]
    assert level_at(f, 98.1e6) == pytest.approx(-22, abs=1.5)
    assert level_at(f, 103.7e6) == pytest.approx(-30, abs=1.5)
    client.result("session.stop")


def test_incomplete_passes_are_not_shown(make_bridge: Any, stub_tools: str) -> None:
    def fake(start: float, stop: float, whole: bool = True) -> dict[str, Any]:
        n = int((stop - start) / 1e6)
        return {"start": start, "stop": stop, "bin_width": 1e6, "points": n,
                "level": np.zeros(n, np.float32), "contiguous": whole}
    good, bad = fake(88e6, 108e6), [fake(88e6, 103e6), fake(93e6, 108e6), fake(88e6, 108e6, False)]

    def passes(*_: Any, **__: Any) -> Any:
        while True:
            for p in (good, *bad):
                time.sleep(0.03)
                yield p
    dev = Board(tools_dir=stub_tools)
    dev.sweep_passes = passes                       # type: ignore[method-assign]
    c = make_bridge(dev=dev, fps=1000).connect()
    c.result("session.start", {**SWEEP, "f_max": 104e6})
    frames = c.spectrum_frames(6)
    assert {(f.header["start"], f.header["stop"]) for f in frames} == {(88e6, 108e6)}
    assert frames[-1].header["dropped"] >= 15
    c.result("session.stop")


def test_dc_removal_can_be_asked_for_at_the_start(client: Client) -> None:
    client.result("session.start", {**IQ, "dc": True})
    f = client.spectrum_frames(3)[-1]
    assert f.header["dc_removed"] is True
    assert level_at(f, 100e6, 5e3) < float(np.median(np.frombuffer(f.payload, np.float32))) + 15
    client.result("session.stop")


# ---------------------------------------------------------------- samples

def test_recording_has_every_sample_once_and_in_order(make_bridge: Any, stub_tools: str) -> None:
    c = with_receiver(make_bridge, stub_tools, Numbered())
    c.result("session.start", IQ)
    path = c.result("record.start", {"max_seconds": 0.25})["path"]
    c.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])
    c.result("session.stop")
    got = np.fromfile(path, np.int8).reshape(-1, 2).astype(int)
    assert len(got) == 2_000_000
    n = (got[:, 0] + 125) + 251 * (got[:, 1] + 125)
    assert (np.diff(n) % (251 * 251) == 1).all()


def test_snapshot_is_the_newest_samples_i_then_q(make_bridge: Any, stub_tools: str) -> None:
    c = with_receiver(make_bridge, stub_tools, Numbered())
    c.result("session.start", IQ)
    c.frames.clear()
    c.result("iq.snapshot", {"count": 3000})
    f = next(f for f in c.frames if f.header["kind"] == "iq")
    got = np.frombuffer(f.payload, np.int8).reshape(-1, 2).astype(int)
    n = (got[:, 0] + 125) + 251 * (got[:, 1] + 125)
    assert len(n) == 3000 and (np.diff(n) % (251 * 251) == 1).all()
    c.result("session.stop")


@pytest.mark.parametrize("count,warns", [(1, False), (2, True)])
def test_one_overrun_is_not_called_lost_samples(make_bridge: Any, stub_tools: str,
                                                count: int, warns: bool) -> None:
    # Seen on a real board: closing the stream can itself count as one.
    c = with_receiver(make_bridge, stub_tools, Numbered(overruns=count))
    c.result("session.start", IQ)
    path = c.result("record.start", {"max_seconds": 0.1})["path"]
    c.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])
    c.result("session.stop")
    c.result("bridge.ping")
    said = any("samples were lost" in e["data"].get("text", "") for e in c.events)
    assert said is warns
    assert read_sigmf_meta(path)["global"]["hackrf-web:session_overruns"] == count


# ---------------------------------------------------------------- recordings

def test_recording_reports_progress_every_second(client: Client) -> None:
    client.result("session.start", IQ)
    client.result("record.start", {"max_seconds": 3})
    client.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])
    seen = [e["data"]["seconds"] for e in client.events if e["event"] == "record"]
    assert len(seen) >= 2 and seen == sorted(seen) and max(seen) > 1.5
    client.result("session.stop")


def test_sidecar_is_there_from_the_start(client: Client) -> None:
    # Killing the bridge used to leave a file nobody could interpret.
    client.result("session.start", IQ)
    path = client.result("record.start", {"max_seconds": 5})["path"]
    client.spectrum_frames(3)
    meta = read_sigmf_meta(path)
    assert meta["global"]["core:sample_rate"] == 8e6
    assert meta["captures"][0]["core:frequency"] == 100e6
    client.result("session.stop")


def test_recording_cannot_follow_into_the_next_session(bridge: RunningBridge) -> None:
    c, sm = bridge.connect(), bridge.bridge.sm
    for i in range(6):
        c.result("session.start", {**IQ, "center": 100e6 + i * 1e6})
        c.ws.send(json.dumps({"id": 1, "method": "session.stop"}))
        c.ws.send(json.dumps({"id": 2, "method": "record.start", "params": {"max_seconds": 5}}))
        got = 0
        while got < 2:
            msg = c._pump(10)
            got += isinstance(msg, dict) and msg.get("id") in (1, 2)
        assert sm._rec is None and c.result("record.status") == {"active": False}
    # The moment in which the session ends but still says that it runs, held still:
    c.result("session.start", IQ)
    sm._recordable = False
    assert c.error("record.start", {"max_seconds": 5})["code"] == "busy"
    assert sm._rec is None


def test_short_write_leaves_whole_samples(tmp_path: Path) -> None:
    from hackrf_web.recorder import Recorder
    rec = Recorder(str(tmp_path), {"center": 1e8, "sample_rate": 2e6, "lna": 0, "vga": 0,
                                   "amp": False}, 1)
    rec.write(numbered(0, 1000))
    rec._fh.write(b"\x01" * 7)
    rec.close()
    assert Path(rec.path).stat().st_size == 2 * rec.samples == 2000


# ---------------------------------------------------------------- downloading a recording

def test_download_is_the_file(client: Client) -> None:
    assert client.error("record.meta")["code"] == "bad_request"
    assert client.error("record.read", {"offset": 0, "length": 10})["code"] == "bad_request"
    client.result("session.start", IQ)
    path = Path(client.result("record.start", {"max_seconds": 0.4})["path"])
    client.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])
    info = client.result("record.meta")
    assert (info["name"], info["bytes"]) == (path.stem, 6_400_000)
    assert info["meta"] == json.loads(path.with_suffix(".sigmf-meta").read_text())
    client.frames.clear()
    got = b""
    while len(got) < info["bytes"]:             # while the session goes on, as on the page
        client.result("record.read", {"offset": len(got), "length": 4 * 1024 * 1024})
        f = next(f for f in reversed(client.frames) if f.header["kind"] == "file")
        assert f.header["offset"] == len(got) and f.header["bytes"] == len(f.payload)
        got += f.payload
    assert got == path.read_bytes()
    client.result("session.stop")


@pytest.mark.parametrize("params", [{"offset": -1, "length": 1}, {"offset": 0, "length": 0},
                                    {"offset": 0, "length": 4 * 1024 * 1024 + 1}, {"offset": 0}])
def test_odd_reads_are_refused(client: Client, params: dict[str, Any]) -> None:
    assert client.error("record.read", params)["code"] == "bad_request"


def test_deleted_recording_is_explained(client: Client) -> None:
    client.result("session.start", IQ)
    path = Path(client.result("record.start", {"max_seconds": 0.1})["path"])
    client.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])
    client.result("session.stop")
    path.unlink()
    assert client.error("record.meta")["code"] == "environment"
    assert client.error("record.read", {"offset": 0, "length": 1})["code"] == "environment"
