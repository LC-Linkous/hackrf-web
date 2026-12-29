"""Repeatable work: what a file was made with, and the board's clock."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import wave
from pathlib import Path
from typing import Any

import pytest
from conftest import Client, RunningBridge
from hackrfpy.sigmf import read_sigmf_meta
from test_listen import sound

IQ = {"mode": "iq", "center": 98.5e6, "sample_rate": 8e6}
MADE = {"format": "hackrf-web-details", "experiment": {"name": "Attic", "notes": "20 dB pad"},
        "setup": {"fields": {"center": "98.5"}}}


def test_a_recording_says_how_it_was_made(bridge: RunningBridge) -> None:
    client = bridge.connect()
    client.result("session.start", {**IQ, "lna": 24, "window": "blackman"})
    client.wait_event(lambda e: e["event"] == "health", timeout=15)
    client.result("record.start", {"max_seconds": 0.2, "details": MADE})
    client.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])
    client.result("session.stop")
    rec = client.result("record.list")["recordings"][0]
    assert (rec["details"], rec["title"]) == (True, "Attic")
    got = client.result("record.details", {"name": rec["name"]})["details"]
    assert got["experiment"] == MADE["experiment"] and got["setup"] == MADE["setup"]
    used = got["used"]
    assert used["session"]["lna"] == 24 and used["session"]["window"] == "blackman"
    assert used["signal"]["adc_counts"] > 0 and used["versions"]["hackrfpy"]
    meta = read_sigmf_meta(str(bridge.record_dir / rec["name"]))["global"]
    assert meta["core:description"] == "Attic. 20 dB pad"
    assert "hackrf-web" in [e["name"] for e in meta["core:extensions"]]
    assert "hackrf-web:session_overruns" in meta        # written later, and nothing was lost
    assert client.error("record.details", {"name": "../x.iq"})["code"] == "bad_request"


def test_sound_and_logs_say_it_too(bridge: RunningBridge) -> None:
    client = bridge.connect()
    client.result("session.start", {**IQ, "center": 98.1e6})
    client.result("audio.start", {"freq": 98.1e6})
    sound(client, 3)
    d = client.result("audio.save", {"details": MADE})
    raw = Path(d["path"]).read_bytes()
    assert len(raw) == d["bytes"] == int.from_bytes(raw[4:8], "little") + 8
    with wave.open(d["path"]) as w:                     # still a WAV file, and as long as before
        assert abs(w.getnframes() / w.getframerate() - d["seconds"]) < 0.06
    said = json.loads(raw[raw.index(b"ICMT") + 8:].rstrip(b"\0"))
    assert said["used"]["session"]["audio"]["freq"] == 98.1e6
    client.result("monitor.start", {"above": 8, "log": True, "details": MADE})
    client.wait_event(lambda e: e["event"] == "bursts" and e["data"]["bursts"], timeout=20)
    client.result("monitor.stop")
    (log,) = client.result("log.list")["logs"]
    beside = json.loads((bridge.record_dir / log["name"]).with_suffix(".json").read_text())
    assert beside["experiment"]["name"] == "Attic"


@pytest.mark.parametrize("bad", ["x", [1], {"x": "y" * 40000}])
def test_details_are_an_object_of_a_sane_size(client: Client, bad: Any) -> None:
    client.result("session.start", IQ)
    assert client.error("record.start", {"max_seconds": 1, "details": bad})["code"] == "bad_request"


def test_window_and_filter(client: Client) -> None:
    s = client.result("session.start", {**IQ, "window": "rect", "baseband_bw": 3.5e6})["settings"]
    assert s["baseband_bw"] == 3.5e6 and s["rbw"] == 8e6 / 2048
    client.result("session.stop")
    s = client.result("session.start", IQ)["settings"]
    assert s["window"] == "hann" and s["rbw"] == 1.5 * 8e6 / 2048 and s["ppm"] == 0
    client.result("session.stop")
    for bad in ({"window": "kaiser"}, {"baseband_bw": 4e6}, {"ppm": 101}):
        assert client.error("session.start", {**IQ, **bad})["code"] == "bad_request", bad


def test_a_clock_that_is_off_can_be_measured_and_corrected(
        make_bridge: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HACKRF_WEB_STUB_PPM", "18")
    client = make_bridge(allow_tx=True).connect()
    client.result("session.start", IQ)
    d = client.result("iq.offset", {"freq": 98.1e6, "kind": "fm"})
    assert abs(d["offset"] + 18 * 98.1) < 40 and abs(d["ppm"] - 18) < 0.5
    assert client.error("iq.offset", {"freq": 97.1e6})["code"] == "bad_request"     # no station
    assert client.error("iq.offset", {"freq": 98.5e6})["code"] == "bad_request"     # the centre
    client.result("session.stop")
    s = client.result("session.start", {**IQ, "ppm": 18})["settings"]
    assert abs(s["center"] - 98.5e6) < 2 and s["ppm"] == 18
    d = client.result("iq.offset", {"freq": 98.1e6})
    assert abs(d["offset"]) < 40 and abs(d["ppm"] - 18) < 0.5       # the same answer again
    client.result("session.stop")
    # hackrf_sweep takes whole MHz only: there the numbers are corrected
    client.result("session.start", {"mode": "sweep", "f_min": 88e6, "f_max": 108e6, "ppm": 18})
    h = client.spectrum_frames(1)[0].header
    assert abs(h["start"] - 88e6 * (1 + 18e-6)) < 1
    client.result("session.stop")
    s = client.result("tx.tone", {"freq": 433.92e6, "duration": 1, "confirm": True,
                                  "ppm": 18})["settings"]
    assert abs(s["freq"] - 433.92e6) <= 1
