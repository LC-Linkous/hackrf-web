"""Transmitting: what the radio is told, and every way a tone has to end.

radio_log shows the command line the stand-in hackrf_transfer was given, which
is what a real one would have acted on.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest

from conftest import TOKEN, Client, RunningBridge, until

from hackrf_web import session

IQ = {"mode": "iq", "center": 98.1e6, "sample_rate": 8e6}
TONE = {"freq": 433.92e6, "duration": 20, "confirm": True}
# The stand-in is a Python script. On a busy CI machine it can need longer to start, or to
# fail, than the 0.3 s the bridge gives the real tool before it says that a tone is on.
SETTLE = 1.5


@pytest.fixture(autouse=True)
def slow_stand_in(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session, "TX_SETTLE", SETTLE)


@pytest.fixture
def b(make_bridge: Any) -> RunningBridge:
    bridge: RunningBridge = make_bridge(allow_tx=True)
    return bridge


def on_air(b: RunningBridge) -> bool:
    job = b.bridge.sm._job
    return job is not None and job.force is not None and job.force.__self__.is_alive()


def wait_off(b: RunningBridge, seconds: float) -> None:
    end = time.monotonic() + seconds
    while on_air(b):
        assert time.monotonic() < end, "still transmitting"
        time.sleep(0.02)


def ends_and_stays_off(b: RunningBridge) -> None:
    """No tone is on, starting or waiting, and none comes up in the next half second."""
    until("the end of it", lambda: b.bridge.sm._job is None)
    again = time.monotonic() + 0.5
    while time.monotonic() < again:
        assert b.bridge.sm._job is None and b.bridge.sm.state == "idle", "it came back"
        time.sleep(0.02)


# ---------------------------------------------------------------- what is sent

def test_radio_gets_exactly_what_was_asked(b: RunningBridge, radio_log: Any) -> None:
    c = b.connect()
    r = c.result("tx.tone", {**TONE, "freq": 915.5e6, "sample_rate": 4e6, "txvga": 13,
                             "amplitude": 21, "amp": True})
    c.result("tx.stop")
    got = radio_log("hackrf_transfer")[-1]
    assert (got["-f"], got["-s"], got["-x"], got["-c"], got["-a"]) == (
        915_500_000, 4_000_000, 13, 21, 1)
    s = r["settings"]
    assert (s["freq"], s["sample_rate"], s["txvga"], s["amplitude"], s["amp"]) == (
        915.5e6, 4e6, 13, 21, True)


def test_defaults_are_the_quiet_ones(b: RunningBridge, radio_log: Any) -> None:
    c = b.connect()
    c.result("tx.tone", TONE)
    c.result("tx.stop")
    got = radio_log("hackrf_transfer")[-1]
    assert (got["-x"], got["-a"]) == (0, 0)


@pytest.mark.parametrize("change", [
    {"freq": None}, {"freq": "433920000"}, {"freq": 0}, {"freq": 7e9}, {"freq": True},
    {"duration": None}, {"duration": 0}, {"duration": -1}, {"duration": 30.1}, {"duration": "5"},
    {"txvga": 48}, {"txvga": -1}, {"txvga": 1.5}, {"amplitude": 128}, {"amplitude": -1},
    {"amp": "false"}, {"amp": 0}, {"amp": None}, {"sample_rate": 1e6}])
def test_anything_doubtful_is_refused(b: RunningBridge, radio_log: Any,
                                      change: dict[str, Any]) -> None:
    c = b.connect()
    assert c.error("tx.tone", {**TONE, **change})["code"] == "bad_request"
    assert radio_log("hackrf_transfer") == []


def test_duration_cap_is_the_one_configured(make_bridge: Any) -> None:
    c = make_bridge(allow_tx=True, tx_max_seconds=2).connect()
    assert "0.1 to 2" in c.error("tx.tone", {**TONE, "duration": 2.5})["message"]


def test_nothing_is_sent_without_allow_tx(client: Client, radio_log: Any) -> None:
    assert client.error("tx.tone", TONE)["code"] == "not_allowed"
    assert radio_log("hackrf_transfer") == []


def test_board_goes_back_to_receive_mode(b: RunningBridge) -> None:
    c = b.connect()
    c.result("tx.tone", TONE)
    assert b.bridge.dev.mode == "tx"
    c.result("tx.stop")
    assert b.bridge.dev.mode == "rx"


# ---------------------------------------------------------------- how it ends

@pytest.mark.parametrize("method", ["tx.stop", "session.stop", "session.kill"])
def test_stop_right_after_start_is_never_missed(b: RunningBridge, method: str) -> None:
    # Regression: each call ran on its own thread, so the stop could be handled
    # first. It answered "idle", and then the tone started.
    c = b.connect()
    for i in range(12):
        c.ws.send(json.dumps({"id": 1, "method": "tx.tone", "params": TONE}))
        c.ws.send(json.dumps({"id": 2, "method": method}))
        got: dict[int, Any] = {}
        while len(got) < 2:
            msg = c._pump(10)
            if isinstance(msg, dict) and msg.get("id") in (1, 2):
                got[msg["id"]] = msg
        assert got[2]["result"] == {"state": "idle"}
        assert got[1]["error"]["code"] == "busy"
        assert not on_air(b) and c.result("session.status")["state"] == "idle", i


def test_closing_the_page_ends_its_tone(b: RunningBridge) -> None:
    mine, other = b.connect(), b.connect()
    mine.result("tx.tone", TONE)
    mine.ws.close()
    wait_off(b, 1.5)
    ev = other.wait_event(lambda e: e["event"] == "log" and "closed" in e["data"]["text"])
    assert ev["data"]["level"] == "warn"


def test_another_page_closing_does_not_end_it(b: RunningBridge) -> None:
    mine, other = b.connect(), b.connect()
    mine.result("tx.tone", TONE)
    other.ws.close()
    time.sleep(0.7)
    assert on_air(b)
    mine.result("tx.stop")


def test_page_closing_while_the_tone_starts(b: RunningBridge) -> None:
    for _ in range(5):
        c = b.connect()
        c.ws.send(json.dumps({"id": 1, "method": "tx.tone", "params": TONE}))
        c.ws.close()
        until("the page being gone", lambda: not b.bridge.sm._tx_pages)
        ends_and_stays_off(b)


def test_tone_waits_out_a_busy_board(b: RunningBridge, radio_log: Any,
                                     monkeypatch: pytest.MonkeyPatch) -> None:
    # The board can stay claimed for a moment after receiving.
    monkeypatch.setenv("HACKRF_WEB_STUB_RELEASE", "0.8")
    c = b.connect()
    c.result("session.start", IQ)
    c.result("session.stop")
    c.result("tx.tone", TONE)
    assert on_air(b)
    assert len([r for r in radio_log("hackrf_transfer") if "-c" in r]) > 1
    c.result("tx.stop")
    assert [e for e in c.events if e["event"] == "device"] == []


def test_tone_that_never_starts_is_an_error(b: RunningBridge,
                                            monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HACKRF_WEB_STUB_UNPLUG_AFTER", "0")
    monkeypatch.setattr(session, "TX_SETTLE", 8.0)      # it ends sooner, as soon as it has failed
    c = b.connect()
    assert "NO_DEVICE" in c.error("tx.tone", TONE)["message"]
    assert c.result("session.status")["state"] == "idle"


def test_tone_that_ends_by_itself_is_reported(b: RunningBridge) -> None:
    c = b.connect()
    c.result("tx.tone", TONE)
    b.bridge.sm._job.force.__self__._proc.terminate()
    ev = c.wait_event(lambda e: e["event"] == "device")
    assert "ended early" in ev["data"]["stderr"]


# ---------------------------------------------------------------- the bridge going away

def run_bridge(tmp_path: Path, stub_tools: str) -> tuple[subprocess.Popen[str], int]:
    code = ("import sys; from hackrf_web import stubtools, cli, session; "
            f"session.TX_SETTLE = {SETTLE}; "
            f"stubtools.make_tools_dir = lambda: {stub_tools!r}; cli.main(sys.argv[1:])")
    p = subprocess.Popen(
        [sys.executable, "-c", code, "--fake", "--allow-tx", "--no-open", "--port", "0",
         "--token", TOKEN, "--record-dir", str(tmp_path / "rec")],
        stdout=subprocess.PIPE, text=True)
    assert p.stdout is not None
    port = int(p.stdout.readline().split("127.0.0.1:")[1].split("/")[0])
    return p, port


def alive(stub_tools: str) -> bool:
    """Whether some stand-in tool still holds the board."""
    import fcntl
    with open(Path(stub_tools, "board.lock"), "a+b") as fh:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)      # type: ignore[attr-defined,unused-ignore]
        except OSError:
            return True
    return False


@pytest.mark.skipif(os.name == "nt", reason="Windows has no signals to send here")
@pytest.mark.parametrize("sig", ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"])
def test_tone_ends_with_the_bridge(tmp_path: Path, stub_tools: str, sig: str) -> None:
    # Also with a page that has stopped answering, which used to delay it 10 s.
    from websockets.sync.client import connect
    if sig == "SIGKILL" and sys.platform == "darwin":
        pytest.skip("nothing can do this on macOS, which is why --allow-tx is refused there")
    p, port = run_bridge(tmp_path, stub_tools)
    with connect(f"ws://127.0.0.1:{port}/?token={TOKEN}") as ws:
        ws.send(json.dumps({"id": 1, "method": "tx.tone", "params": TONE}))
        while json.loads(ws.recv(timeout=10)).get("id") != 1:
            pass
        assert alive(stub_tools)
        frozen = subprocess.Popen([sys.executable, "-c", (
            "import socket,time; s=socket.create_connection(('127.0.0.1',%d)); s.sendall("
            "b'GET /?token=%s HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nUpgrade: websocket\\r\\n"
            "Connection: Upgrade\\r\\nSec-WebSocket-Version: 13\\r\\n"
            "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\\r\\n\\r\\n'); time.sleep(60)")
            % (port, TOKEN)])
        time.sleep(0.5)
        p.send_signal(getattr(signal, sig))
        end = time.monotonic() + 2.0
        while alive(stub_tools):
            assert time.monotonic() < end, f"still transmitting 2 s after {sig}"
            time.sleep(0.05)
    frozen.kill()
    frozen.wait()
    assert p.wait(10) is not None


# ---------------------------------------------------------------- the switch on the page

def test_page_can_unlock_itself_and_nobody_else(make_bridge: Any, radio_log: Any) -> None:
    b = make_bridge(tx_unlock=True)
    one, two = b.connect(), b.connect()
    assert one.hello["allow_tx"] is False and one.hello["tx_unlock"] is True
    assert one.error("tx.tone", TONE)["code"] == "not_allowed"
    assert one.result("tx.enable", {"enabled": True}) == {"enabled": True}
    assert two.error("tx.tone", TONE)["code"] == "not_allowed"
    assert one.error("tx.tone", {**TONE, "confirm": False})["code"] == "not_allowed"
    one.result("tx.tone", TONE)
    one.result("tx.stop")
    assert len(radio_log("hackrf_transfer")) == 1


def test_switching_off_ends_the_tone_and_locks(make_bridge: Any) -> None:
    b = make_bridge(tx_unlock=True)
    c = b.connect()
    c.result("tx.enable", {"enabled": True})
    c.result("tx.tone", TONE)
    assert on_air(b)
    c.result("tx.enable", {"enabled": False})
    wait_off(b, 1.5)
    c.wait_event(lambda e: e["event"] == "session" and e["data"]["state"] == "idle")
    assert c.error("tx.tone", TONE)["code"] == "not_allowed"


def test_switching_off_right_after_a_tone_is_never_missed(make_bridge: Any) -> None:
    b = make_bridge(tx_unlock=True)
    c = b.connect()
    for _ in range(5):
        c.result("tx.enable", {"enabled": True})
        c.ws.send(json.dumps({"id": "t", "method": "tx.tone", "params": TONE}))
        c.result("tx.enable", {"enabled": False})
        ends_and_stays_off(b)


def test_unlocking_ends_with_the_page(make_bridge: Any) -> None:
    b = make_bridge(tx_unlock=True)
    c = b.connect()
    c.result("tx.enable", {"enabled": True})
    c.ws.close()
    until("the page being gone", lambda: not b.bridge.sm._tx_pages)
    assert b.connect().error("tx.tone", TONE)["code"] == "not_allowed"


def test_allow_tx_can_be_switched_off_on_the_page(b: RunningBridge) -> None:
    c = b.connect()
    assert c.hello["allow_tx"] is True and c.hello["tx_unlock"] is True
    c.result("tx.enable", {"enabled": False})
    assert c.error("tx.tone", TONE)["code"] == "not_allowed"


@pytest.mark.parametrize("params", [{}, {"enabled": "true"}, {"enabled": 1}, {"enabled": None}])
def test_unlocking_is_never_a_guess(make_bridge: Any, params: dict[str, Any]) -> None:
    c = make_bridge(tx_unlock=True).connect()
    assert c.error("tx.enable", params)["code"] == "bad_request"
    assert c.error("tx.tone", TONE)["code"] == "not_allowed"


def test_no_tx_means_no(client: Client) -> None:
    assert client.hello["tx_unlock"] is False
    assert client.error("tx.enable", {"enabled": True})["code"] == "not_allowed"
    assert client.error("tx.tone", TONE)["code"] == "not_allowed"
