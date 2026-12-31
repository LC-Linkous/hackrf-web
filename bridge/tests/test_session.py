"""The bridge end to end over the WebSocket: what the old tests/smoke.py
printed, now asserted. Everything here runs the real hackrfpy; only the
hackrf-tools binaries underneath it are stubs."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from typing import Any

import numpy as np
import pytest
from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect

import hackrf_web

from conftest import TOKEN, Client, RunningBridge

SWEEP = {"mode": "sweep", "f_min": 88e6, "f_max": 108e6, "bin_width": 100e3}
IQ = {"mode": "iq", "center": 98.1e6, "sample_rate": 8e6, "fft_size": 2048, "avg": 2}


# ---------------------------------------------------------------- connection

def test_hello_reports_versions(bridge: RunningBridge) -> None:
    with connect(bridge.url) as ws:
        hello = json.loads(ws.recv(timeout=5))
        session = json.loads(ws.recv(timeout=5))
    assert hello["event"] == "hello"
    d = hello["data"]
    assert d["version"] == hackrf_web.__version__
    assert d["version"].startswith(d["page_version_expected"] + ".")
    assert d["protocol"] == hackrf_web.PROTOCOL_VERSION
    assert d["fake"] is True and d["source"] == "stub" and d["allow_tx"] is False
    assert session == {"event": "session",
                       "data": {"state": "idle", "mode": None, "settings": {}}}


def test_version_comes_from_package_metadata() -> None:
    # Not the "0.0.0+unknown" fallback: the bridge is installed (uv sync).
    assert re.fullmatch(r"\d+\.\d+\.\d+(\.dev\d+)?", hackrf_web.__version__)


def test_bad_token_is_refused(bridge: RunningBridge) -> None:
    with pytest.raises(InvalidStatus) as ei:
        connect(bridge.url.replace(TOKEN, "wrong"), open_timeout=5)
    assert ei.value.response.status_code == 401


def test_healthz(bridge: RunningBridge) -> None:
    with urllib.request.urlopen(f"http://127.0.0.1:{bridge.bridge.port}/healthz",
                                timeout=5) as r:
        body = json.loads(r.read())
    # Any website may be able to read this, so not whether transmit is on.
    assert body == {"tool": "hackrf-web", "version": hackrf_web.__version__,
                    "protocol": hackrf_web.PROTOCOL_VERSION}


def test_unknown_method_is_bad_request(client: Client) -> None:
    assert client.error("no.such.method")["code"] == "bad_request"


def test_ping(client: Client) -> None:
    assert abs(client.result("bridge.ping")["t"] - time.time()) < 5


# ---------------------------------------------------------------- device

def test_preflight_on_simulated_device(client: Client, bridge: RunningBridge) -> None:
    r = client.result("device.preflight")
    assert r["problems"] == []
    board = r["boards"][0]                # the names the page reads
    assert board["serial"].endswith("deadbeef")
    assert board["name"].startswith("HackRF One") and board["firmware"].startswith("2024")
    assert r["bridge"]["version"] == hackrf_web.__version__
    assert r["bridge"]["protocol"] == hackrf_web.PROTOCOL_VERSION
    assert r["bridge"]["record_dir"] == str(bridge.record_dir.resolve())


def test_device_calls_need_idle(client: Client) -> None:
    client.result("session.start", SWEEP)
    for m in ("device.preflight", "device.detect", "device.info"):
        assert client.error(m)["code"] == "busy", m
    client.result("session.stop")


# ---------------------------------------------------------------- sweep

def test_sweep_session(client: Client) -> None:
    r = client.result("session.start", SWEEP)
    assert r["settings"]["f_min"] == 88e6 and r["settings"]["f_max"] == 108e6
    client.wait_event(lambda e: e["event"] == "session" and e["data"]["state"] == "sweep")

    frames = client.spectrum_frames(5)
    seqs = [f.header["seq"] for f in frames]
    assert seqs == sorted(seqs) and len(set(seqs)) == 5
    for f in frames:
        h = f.header
        assert h["mode"] == "sweep"
        assert (h["start"], h["stop"]) == (88e6, 108e6)
        assert len(f.payload) == 4 * h["points"]
        level = np.frombuffer(f.payload, dtype=np.float32)
        assert np.isfinite(level).all()

    client.result("session.stop")
    assert client.result("session.status")["state"] == "idle"


def test_second_start_while_running_is_busy(client: Client) -> None:
    client.result("session.start", SWEEP)
    assert client.error("session.start", IQ)["code"] == "busy"
    client.result("session.stop")


# ---------------------------------------------------------------- iq

def test_iq_session(client: Client) -> None:
    r = client.result("session.start", IQ)
    assert r["settings"]["sample_rate"] == 8e6
    frames = client.spectrum_frames(5)
    for f in frames:
        h = f.header
        assert h["mode"] == "iq"
        assert h["points"] == 2048
        assert h["bin_width"] == pytest.approx(8e6 / 2048)
        bw = 8e6 / 2048                           # edges, half a bin below the centres
        assert h["start"] == pytest.approx(98.1e6 - 4e6 - bw / 2)
        assert h["stop"] == pytest.approx(98.1e6 + 4e6 - bw / 2)
        level = np.frombuffer(f.payload, dtype=np.float32)
        assert level.size == 2048 and np.isfinite(level).all()
        assert level.max() <= 0.5                 # dBFS: nothing above full scale
    client.result("session.stop")


def test_iq_snapshot(client: Client) -> None:
    client.result("session.start", IQ)
    client.spectrum_frames(1)
    client.frames.clear()
    assert client.result("iq.snapshot", {"count": 4096}) == {"binary": True}
    snaps = [f for f in client.frames if f.header.get("kind") == "iq"]
    assert len(snaps) == 1
    assert snaps[0].header["count"] == 4096
    assert len(snaps[0].payload) == 2 * 4096              # interleaved int8
    client.result("session.stop")


def test_snapshot_needs_iq_session(client: Client) -> None:
    assert client.error("iq.snapshot", {"count": 4096})["code"] == "busy"


# ---------------------------------------------------------------- record

def test_record_respects_cap_and_writes_sidecar(client: Client) -> None:
    client.result("session.start", IQ)
    r = client.result("record.start", {"max_seconds": 1.0})
    path = r["path"]
    assert path.endswith(".iq")
    # the cap stops it, not us
    ev = client.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"],
                           timeout=10)
    assert ev["data"]["path"] == path
    assert client.result("record.status") == {"active": False}
    size = os.path.getsize(path)
    assert size > 0 and size % 2 == 0 and size == ev["data"]["bytes"]
    meta_path = path[:-3] + ".sigmf-meta"
    with open(meta_path) as fh:
        meta = json.load(fh)
    assert meta["global"]["core:datatype"] == "ci8"
    assert meta["global"]["core:sample_rate"] == 8e6
    assert size == 2 * 8_000_000                         # exactly the second asked for
    client.result("session.stop")


def test_record_needs_a_time_cap(client: Client) -> None:
    client.result("session.start", IQ)
    assert client.error("record.start", {})["code"] == "bad_request"
    client.result("session.stop")


def test_stop_while_recording_closes_the_file(client: Client) -> None:
    client.result("session.start", IQ)
    path = client.result("record.start", {"max_seconds": 30})["path"]
    time.sleep(0.3)
    client.result("session.stop")
    assert client.result("record.status") == {"active": False}
    assert os.path.getsize(path) > 0


# ---------------------------------------------------------------- tx gates

def test_tx_refused_without_allow_tx(client: Client) -> None:
    e = client.error("tx.tone", {"freq": 433.92e6, "duration": 1, "confirm": True})
    assert e["code"] == "not_allowed"


@pytest.mark.parametrize("params", [
    {"freq": 433.92e6, "duration": 1},                       # no confirm
    {"freq": 433.92e6, "duration": 1, "confirm": "true"},    # truthy is not True
])
def test_tx_needs_confirm_true(make_bridge: Any, params: dict[str, Any]) -> None:
    c = make_bridge(allow_tx=True).connect()
    assert c.error("tx.tone", params)["code"] == "not_allowed"


def test_tx_needs_duration(make_bridge: Any) -> None:
    c = make_bridge(allow_tx=True).connect()
    e = c.error("tx.tone", {"freq": 433.92e6, "confirm": True})
    assert e["code"] in ("bad_request", "not_allowed")


# ---------------------------------------------------------------- failures

@pytest.mark.parametrize("params", [IQ, SWEEP], ids=["iq", "sweep"])
def test_unplugged_board_reaches_the_page(make_bridge: Any, params: dict[str, Any],
                                          monkeypatch: pytest.MonkeyPatch) -> None:
    # Regression: the worker's error callback once raised NameError on the
    # loop thread, so the page never heard about it.
    monkeypatch.setenv("HACKRF_WEB_STUB_UNPLUG_AFTER", "0.5")
    c = make_bridge().connect()
    c.result("session.start", params)
    ev = c.wait_event(lambda e: e["event"] == "device")
    assert "LIBUSB_ERROR_NO_DEVICE" in ev["data"]["stderr"]
    c.wait_event(lambda e: e["event"] == "session" and e["data"]["state"] == "idle")
    assert "LIBUSB_ERROR_NO_DEVICE" in c.result("session.status")["last_error"]
    monkeypatch.delenv("HACKRF_WEB_STUB_UNPLUG_AFTER")
    c.result("session.start", params)               # plugged back in
    c.spectrum_frames(1)
    c.result("session.stop")


def test_normal_stop_is_not_a_lost_device(client: Client) -> None:
    for i in range(6):
        client.result("session.start", IQ if i % 2 else SWEEP)
        client.spectrum_frames(1)
        client.result("session.stop")
        assert client.result("session.status")["last_error"] is None
    assert [e for e in client.events if e["event"] == "device"] == []


def test_stop_ends_the_child(bridge: RunningBridge) -> None:
    c, ended = bridge.connect(), []
    real = bridge.bridge.dev._stream_once

    def spy(*a: Any, **k: Any) -> Any:
        try:
            yield from real(*a, **k)
        finally:                                    # runs after the child is reaped
            ended.append(True)

    bridge.bridge.dev._stream_once = spy
    for method in ("session.stop", "session.kill"):
        ended.clear()
        c.result("session.start", IQ)
        c.spectrum_frames(1)
        assert ended == []
        c.result(method)
        assert ended == [True], method


def test_two_quick_starts_open_one_session(client: Client) -> None:
    for i in (901, 902):
        client.ws.send(json.dumps({"id": i, "method": "session.start", "params": IQ}))
    replies: dict[int, Any] = {}
    while len(replies) < 2:
        msg = client._pump(10)
        if isinstance(msg, dict) and msg.get("id") in (901, 902):
            replies[msg["id"]] = msg
    errors = [r["error"]["code"] for r in replies.values() if "error" in r]
    assert errors == ["busy"]
    client.result("session.stop")


# ---------------------------------------------------------------- transmit

TONE = {"freq": 433.92e6, "confirm": True}


def tone_handle(b: RunningBridge) -> Any:
    return b.bridge.sm._job.force.__self__              # hackrfpy's process handle


def test_tone_is_on_air_and_can_be_stopped(make_bridge: Any) -> None:
    # Regression: transmit_cw(duration=...) blocks until the tone ends, so the
    # bridge said "idle" while transmitting and tx.stop had nothing to stop.
    c = make_bridge(allow_tx=True).connect()
    t0 = time.monotonic()
    assert c.result("tx.tone", {**TONE, "duration": 20})["state"] == "tx"
    assert time.monotonic() - t0 < 5
    assert c.result("session.status")["state"] == "tx"
    assert c.error("session.start", IQ)["code"] == "busy"
    c.wait_event(lambda e: e["event"] == "tx" and e["data"]["on"])
    c.result("tx.stop")
    assert time.monotonic() - t0 < 10
    assert c.result("session.status")["state"] == "idle"
    c.result("session.start", IQ)                   # back in receive mode
    c.spectrum_frames(1)
    c.result("session.stop")


def test_tone_ends_at_its_time_limit(make_bridge: Any) -> None:
    b = make_bridge(allow_tx=True)
    c = b.connect()
    c.result("tx.tone", {**TONE, "duration": 1})
    handle = tone_handle(b)
    assert handle.is_alive()
    c.wait_event(lambda e: e["event"] == "tx" and not e["data"]["on"], timeout=8)
    assert not handle.is_alive()
    c.wait_event(lambda e: e["event"] == "session" and e["data"]["state"] == "idle")


def test_time_limit_holds_when_the_event_loop_is_stuck(make_bridge: Any) -> None:
    b = make_bridge(allow_tx=True)
    b.connect().result("tx.tone", {**TONE, "duration": 1})
    handle = tone_handle(b)
    b.bridge.loop.call_soon_threadsafe(time.sleep, 4)
    time.sleep(2.5)
    assert not handle.is_alive()


def test_shutdown_ends_a_tone(make_bridge: Any) -> None:
    b = make_bridge(allow_tx=True)
    b.connect().result("tx.tone", {**TONE, "duration": 20})
    handle = tone_handle(b)
    b.bridge.shutdown()
    assert not handle.is_alive()


def test_failed_transmit_is_reported(make_bridge: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HACKRF_WEB_STUB_UNPLUG_AFTER", "1.5")
    c = make_bridge(allow_tx=True).connect()
    c.result("tx.tone", {**TONE, "duration": 20})
    ev = c.wait_event(lambda e: e["event"] == "device")
    assert "LIBUSB_ERROR_NO_DEVICE" in ev["data"]["stderr"]
    c.wait_event(lambda e: e["event"] == "session" and e["data"]["state"] == "idle")


# ---------------------------------------------------------------- page

def test_checkout_serves_its_own_page(bridge: RunningBridge) -> None:
    # `uv run hackrf-web --local-page` from a checkout serves web/ directly.
    with urllib.request.urlopen(f"http://127.0.0.1:{bridge.bridge.port}/", timeout=5) as r:
        assert r.status == 200
        assert b"hackrf-web" in r.read()
    with pytest.raises(urllib.error.HTTPError) as ei:
        urllib.request.urlopen(f"http://127.0.0.1:{bridge.bridge.port}/../README.md",
                               timeout=5)
    assert ei.value.code == 404
    ei.value.close()
