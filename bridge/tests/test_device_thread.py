"""Only the device thread touches the board, whatever order the page asks in."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import random
import threading
import time
from typing import Any

import pytest
from hackrf_web.device import Board

from conftest import Client

IQ = {"mode": "iq", "center": 98.1e6, "sample_rate": 8e6}
SWEEP = {"mode": "sweep", "f_min": 88e6, "f_max": 108e6}
TONE = {"freq": 433.92e6, "confirm": True, "duration": 5}


class Watched:
    """A Board that notes which thread each of its methods is called from."""

    def __init__(self, dev: Board) -> None:
        self._dev, self.calls = dev, set[tuple[str, str]]()

    def __getattr__(self, name: str) -> Any:
        self.calls.add((name, threading.current_thread().name))
        return getattr(self._dev, name)


def test_board_is_used_from_one_thread(make_bridge: Any, stub_tools: str) -> None:
    dev = Watched(Board(tools_dir=stub_tools))
    c = make_bridge(dev=dev, allow_tx=True).connect()
    for m in ("device.preflight", "device.detect", "device.info"):
        c.result(m)
    for p in (IQ, SWEEP):
        c.result("session.start", p)
        c.spectrum_frames(1)
        if p is IQ:
            c.result("record.start", {"max_seconds": 1})
        c.result("session.stop")
    c.result("tx.tone", TONE)
    c.result("tx.stop")
    c.result("session.start", IQ)
    c.result("session.kill")
    used = {name for name, _ in dev.calls}
    assert {"preflight", "open_receiver", "sweep_passes", "transmit_cw", "set_mode"} <= used
    # estimate_capture is arithmetic and a free-space check
    assert {n for n, t in dev.calls if t != "device"} == {"estimate_capture"}


def test_preflight_during_a_session_never_reaches_the_board(make_bridge: Any,
                                                            stub_tools: str) -> None:
    dev = Watched(Board(tools_dir=stub_tools))
    c = make_bridge(dev=dev).connect()
    c.result("session.start", IQ)
    assert c.error("device.preflight")["code"] == "busy"
    c.result("session.stop")
    assert "preflight" not in {n for n, _ in dev.calls}


def test_failed_start_leaves_it_usable(client: Client) -> None:
    bad = [{**IQ, "fft_size": 1000}, {**IQ, "avg": 99}, {**IQ, "center": 99e9},
           {**IQ, "lna": "loud"}, {**SWEEP, "f_max": 1e6}, {"mode": "nope"}]
    for p in bad:
        assert client.error("session.start", p)["code"] == "bad_request", p
        assert client.result("session.status")["state"] == "idle"
    client.result("session.start", IQ)
    client.result("session.stop")


@pytest.mark.parametrize("params", [IQ, SWEEP], ids=["iq", "sweep"])
def test_stopped_while_opening(client: Client, params: dict[str, Any]) -> None:
    for delay in (0, 0.02, 0.1, 0.2, 0.3):
        client.ws.send(json.dumps({"id": 900, "method": "session.start", "params": params}))
        time.sleep(delay)
        client.ws.send(json.dumps({"id": 901, "method": "session.kill"}))
        got: dict[int, Any] = {}
        while len(got) < 2:
            msg = client._pump(10)
            if isinstance(msg, dict) and msg.get("id") in (900, 901):
                got[msg["id"]] = msg
        assert got[900].get("error", {"code": "busy"})["code"] == "busy", got
        client.result("session.stop")           # in case the kill came in first
        assert client.result("session.status")["state"] == "idle"
        assert client.result("session.status")["last_error"] is None


@pytest.mark.parametrize("params", [IQ, SWEEP], ids=["iq", "sweep"])
def test_no_board(make_bridge: Any, params: dict[str, Any],
                  monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HACKRF_WEB_STUB_UNPLUG_AFTER", "0")
    c = make_bridge().connect()
    e = c.error("session.start", params)
    assert "NO_DEVICE" in e["message"] and e["code"] == "device_missing"
    assert c.result("session.status")["state"] == "idle"


def test_stalled_stream_can_be_stopped(client: Client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HACKRF_WEB_STUB_STALL_AFTER", "0.5")
    for method, limit in (("session.stop", 5.0), ("session.kill", 2.0)):
        client.result("session.start", IQ)
        time.sleep(1.0)
        t0 = time.monotonic()
        client.result(method)
        assert time.monotonic() - t0 < limit
        assert client.result("session.status")["last_error"] is None


def test_random_clicking(make_bridge: Any) -> None:
    c = make_bridge(allow_tx=True).connect()
    rng, pending = random.Random(4), set[int]()
    menu = [("session.start", IQ), ("session.start", SWEEP), ("tx.tone", TONE),
            ("session.stop", {}), ("session.stop", {}), ("session.kill", {}), ("tx.stop", {}),
            ("record.start", {"max_seconds": 1}), ("record.stop", {}), ("device.detect", {}),
            ("iq.snapshot", {"count": 1000}), ("session.status", {})]
    codes = set()
    for i in range(1000, 1120):
        method, params = rng.choice(menu)
        c.ws.send(json.dumps({"id": i, "method": method, "params": params}))
        pending.add(i)
        time.sleep(rng.choice([0, 0, 0.05, 0.3]))
    end = time.monotonic() + 30
    while pending and time.monotonic() < end:
        msg = c._pump(10)
        if isinstance(msg, dict) and msg.get("id") in pending:
            pending.discard(msg["id"])
            code = msg.get("error", {}).get("code")
            codes.add(code)
            assert code in (None, "busy"), msg
    assert not pending
    assert codes == {None, "busy"}
    c.result("session.stop")
    assert [e for e in c.events if e["event"] == "device"] == []
    c.result("session.start", IQ)
    c.spectrum_frames(1)
    c.result("session.stop")


def test_stalled_sweep_can_be_stopped(client: Client, monkeypatch: pytest.MonkeyPatch,
                                      stub_tools: str) -> None:
    # Also the guard for Board._run, which leans on a private part of hackrfpy.
    monkeypatch.setenv("HACKRF_WEB_STUB_STALL_AFTER", "0.5")
    for method, limit in (("session.stop", 5.0), ("session.kill", 2.0)):
        client.result("session.start", SWEEP)
        time.sleep(1.0)
        t0 = time.monotonic()
        client.result(method)
        assert time.monotonic() - t0 < limit
        s = client.result("session.status")
        assert s["state"] == "idle" and s["last_error"] is None
