"""Signal health, auto gain, choosing a board, the DC switch and --replay."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import Client
from hackrfpy import encode_iq
from hackrfpy.sigmf import write_sigmf_meta

from hackrf_web import cli
from hackrf_web.replay import about_recording
from hackrf_web.stubtools.common import SERIAL

IQ = {"mode": "iq", "center": 98.1e6, "sample_rate": 2e6}


def tools(folder: str) -> list[list[str]]:
    return [json.loads(x) for x in Path(folder, "argv.log").read_text().splitlines()]


# ---------------------------------------------------------------- health
def test_health_event_says_what_is_wrong(client: Client) -> None:
    client.result("session.start", {**IQ, "lna": 40, "vga": 62})
    assert client.wait_event(lambda e: e["event"] == "health")["data"]["verdict"] == "clipping"
    client.result("session.stop")
    client.events.clear()
    client.result("session.start", {**IQ, "lna": 0, "vga": 0})
    d = client.wait_event(lambda e: e["event"] == "health")["data"]
    # so little that the DC offset is most of what is left, as on a real board
    assert d["verdict"] in ("under_driven", "stuck_dc") and d["adc_counts"] < 20 and d["reasons"]


def test_snapshot_brings_its_mean_power(client: Client) -> None:
    client.result("session.start", IQ)
    client.result("iq.snapshot", {"count": 4096})
    f = next(f for f in client.frames if f.header["kind"] == "iq")
    x = np.frombuffer(f.payload, np.int8).astype(float) / 128
    assert f.header["mean_dbfs"] == pytest.approx(10 * np.log10(2 * np.mean(x ** 2)), abs=0.05)


# ---------------------------------------------------------------- dc
def test_dc_switch_acts_without_a_restart(client: Client) -> None:
    client.result("session.start", {**IQ, "center": 100e6})

    def spike() -> float:
        f = client.spectrum_frames(5)[-1]
        level = np.frombuffer(f.payload, np.float32)
        return float(level[len(level) // 2] - np.median(level))
    before = spike()
    assert client.result("iq.dc", {"on": True}) == {"dc_removed": True}
    assert before > 20 > spike() + 5
    assert client.frames[-1].header["dc_removed"] is True
    for bad in ({}, {"on": "true"}, {"on": 1}):
        assert client.error("iq.dc", bad)["code"] == "bad_request"
    client.result("session.stop")
    assert client.error("iq.dc", {"on": False})["code"] == "busy"


# ---------------------------------------------------------------- auto gain
def test_auto_gain_finds_a_level_that_health_agrees_with(client: Client, stub_tools: str,
                                                         monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HACKRF_WEB_STUB_RELEASE", "0.3")    # with a board that lets go slowly
    s = client.result("session.start", {**IQ, "lna": 0, "vga": 0, "auto_gain": True},
                      timeout=90)["settings"]
    found = s["auto_gain"]
    assert found["status"] == "ok" and 45 <= found["counts"] <= 110 and found["signal_db"] > 20
    assert (s["lna"], s["vga"]) == (found["lna"], found["vga"])
    assert client.wait_event(lambda e: e["event"] == "health")["data"]["verdict"] == "ok"
    tries = [e["data"]["try"] for e in client.events if e["event"] == "gain"]
    assert tries == list(range(1, found["tries"] + 1))
    # the amplifier is a person's decision: never switched on by the search
    seen = [a for a in tools(stub_tools) if a[0] == "hackrf_transfer" and "-r" in a]
    assert len(seen) > found["tries"]
    assert not any("-a" in a and a[a.index("-a") + 1] == "1" for a in seen)


def test_auto_gain_on_an_empty_band_keeps_what_was_asked(client: Client) -> None:
    s = client.result("session.start", {**IQ, "center": 3.3e9, "lna": 16, "vga": 20,
                                        "auto_gain": True}, timeout=90)["settings"]
    assert s["auto_gain"]["status"] == "nothing" and (s["lna"], s["vga"]) == (16, 20)


def test_stop_breaks_off_the_gain_search(client: Client) -> None:
    client.ws.send(json.dumps({"id": "g", "method": "session.start",
                               "params": {**IQ, "auto_gain": True}}))
    client.wait_event(lambda e: e["event"] == "gain" and e["data"]["try"] == 2)
    client.ws.send(json.dumps({"id": "s", "method": "session.stop"}))
    replies = {}
    while len(replies) < 2:
        m = client._pump(5)
        if isinstance(m, dict) and "id" in m:
            replies[m["id"]] = m
    assert replies["g"]["error"]["code"] == "busy" and "result" in replies["s"]
    assert client.result("session.status")["state"] == "idle"
    client.result("session.start", IQ)


# ---------------------------------------------------------------- several boards
def test_choosing_a_board(client: Client, stub_tools: str,
                          monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HACKRF_WEB_STUB_BOARDS", "2")
    boards = [b["serial"] for b in client.result("device.preflight")["boards"]]
    assert len(set(boards)) == 2 and boards[0] == SERIAL
    assert client.result("device.select", {"serial": boards[1]}) == {"serial": boards[1]}
    assert client.wait_event(lambda e: e["event"] == "board")["data"]["serial"] == boards[1]
    assert client.result("device.preflight")["bridge"]["selected"] == boards[1]
    client.result("session.start", IQ)
    last = tools(stub_tools)[-1]
    assert last[last.index("-d") + 1] == boards[1]
    assert client.error("device.select", {"serial": None})["code"] == "busy"
    client.result("session.stop")
    client.result("device.select", {"serial": None})
    client.result("session.start", IQ)
    assert "-d" not in tools(stub_tools)[-1]


def test_unknown_board_is_refused(client: Client) -> None:
    assert client.error("device.select", {"serial": "123"})["code"] == "device_missing"
    for bad in ({}, {"serial": ""}, {"serial": 5}):
        assert client.error("device.select", bad)["code"] == "bad_request"


# ---------------------------------------------------------------- replay
@pytest.fixture
def recording(tmp_path: Path) -> str:
    """0.2 s at 2 Msps around 100 MHz, with a tone at +250 kHz."""
    t = np.arange(400_000) / 2e6
    noise = np.random.default_rng(1).normal(0, 0.01, (2, len(t)))
    path = tmp_path / "tone.iq"
    path.write_bytes(encode_iq(0.5 * np.exp(2j * np.pi * 250e3 * t) + noise[0] + 1j * noise[1]))
    write_sigmf_meta(str(path), 100e6, 2e6)
    return str(path)


@pytest.fixture
def replaying(make_bridge: Any, recording: str, monkeypatch: pytest.MonkeyPatch) -> Client:
    monkeypatch.setenv("HACKRF_WEB_STUB_REPLAY", recording)
    c: Client = make_bridge(replay=about_recording(recording), tx_unlock=True).connect()
    return c


def test_replay_plays_the_recording_over_and_over(replaying: Client) -> None:
    c = replaying
    assert c.hello["source"] == "replay" and c.hello["replay"]["name"] == "tone.iq"
    s = c.result("session.start", {**IQ, "center": 5e9, "sample_rate": 20e6,
                                   "ppm": 50})["settings"]      # it is corrected already
    assert (s["center"], s["sample_rate"], s["lna"], s["ppm"]) == (100e6, 2e6, None, 0)
    f = c.spectrum_frames(12)[-1]                       # well past the end of 0.2 s
    level = np.frombuffer(f.payload, np.float32)
    at = f.header["start"] + (int(level.argmax()) + 0.5) * f.header["bin_width"]
    assert at == pytest.approx(100.25e6, abs=f.header["bin_width"])
    assert level.max() == pytest.approx(-6, abs=1.6)    # half of full scale


def test_replay_refuses_what_a_recording_cannot_do(replaying: Client) -> None:
    c = replaying
    assert set(c.hello["features"]) == {"iq", "dc", "health", "audio", "scan", "monitor",
                                         "play", "ble", "adsb", "ais", "acars", "aprs", "same",
                                         "sonde", "lora", "zigbee", "wifi", "pager",
                                         "fobs", "meteor", "scan_list", "resume",
                                         "overview", "import", "constellation", "adjacent",
                                         "labels",
                                         "details", "ppm", "filter", "window", "peak", "stereo",
                                         "sideband", "zoom"}
    assert c.error("session.start", {"mode": "sweep"})["code"] == "unsupported"
    assert c.error("session.start", {**IQ, "auto_gain": True})["code"] == "unsupported"
    assert c.error("device.select", {"serial": None})["code"] == "unsupported"
    assert c.error("tx.enable", {"enabled": True})["code"] == "not_allowed"
    c.result("session.start", IQ)
    assert c.error("record.start", {"max_seconds": 1})["code"] == "unsupported"


def test_replay_wants_a_recording_it_can_play(recording: str, tmp_path: Path) -> None:
    with pytest.raises(SystemExit, match="can't replay"):
        cli.build_bridge(cli.parse_args(["--replay", str(tmp_path / "none.iq")]))
    Path(recording).write_bytes(b"\0" * 1000)
    with pytest.raises(ValueError, match="shorter"):
        about_recording(recording)
    write_sigmf_meta(recording, 100e6, 1e6, extra={})
    with pytest.raises(ValueError, match="sample rate"):
        about_recording(recording)


def test_replay_never_transmits(recording: str) -> None:
    with pytest.raises(SystemExit):
        cli.parse_args(["--replay", recording, "--allow-tx"])
    assert not cli.parse_args(["--replay", recording]).tx_unlock
