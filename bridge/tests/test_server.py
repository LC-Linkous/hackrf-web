"""Who may connect, what a page may send, and pages that misbehave or vanish."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import asyncio
import http.client
import json
import socket
import sys
import time
from pathlib import Path
from typing import Any

import pytest
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect

from hackrf_web import cli, server
from hackrf_web.frames import clean

from conftest import Client, RunningBridge

IQ = {"mode": "iq", "center": 98.1e6, "sample_rate": 8e6}


def get(b: RunningBridge, path: str, **headers: str) -> tuple[int, Any, bytes]:
    c = http.client.HTTPConnection("127.0.0.1", b.bridge.port, timeout=5)
    c.request("GET", path, headers={k.replace("_", "-"): v for k, v in headers.items()})
    r = c.getresponse()
    body = r.read()
    c.close()
    return r.status, r.headers, body


# ---------------------------------------------------------------- who may connect

def test_only_this_computer_can_connect(bridge: RunningBridge) -> None:
    port = bridge.bridge.port
    with socket.socket() as s:          # the port is free on every other address
        s.bind(("127.0.0.2" if sys.platform.startswith("linux") else "127.0.0.1", 0))
    addrs = {i[4][0] for i in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)}
    for addr in [a for a in addrs if not a.startswith("127.")] + (
            ["127.0.0.2"] if sys.platform.startswith("linux") else []):
        with pytest.raises(OSError):
            socket.create_connection((addr, port), timeout=1)


@pytest.mark.parametrize("origin,ok", [
    ("https://lc-linkous.github.io", False), ("http://127.0.0.1:8765", True),
    ("http://localhost:8000", True), ("https://my.example", True),
    ("https://evil.example", False), ("https://lc-linkous.github.io.evil.example", False),
    ("http://127.0.0.1.evil.example", False), ("null", False)])
def test_only_known_pages_may_use_it(make_bridge: Any, origin: str, ok: bool) -> None:
    b = make_bridge(allow_origins=("https://my.example/",))
    if ok:
        with connect(b.url, origin=origin, open_timeout=5) as ws:   # type: ignore[arg-type]
            assert json.loads(ws.recv(timeout=5))["event"] == "hello"
    else:
        with pytest.raises(InvalidStatus) as ei:
            connect(b.url, origin=origin, open_timeout=5)           # type: ignore[arg-type]
        assert ei.value.response.status_code == 403
    allowed = get(b, "/healthz", Origin=origin)[1].get("Access-Control-Allow-Origin")
    assert allowed == (origin if ok else None)


def test_foreign_host_name_is_refused(bridge: RunningBridge) -> None:
    assert get(bridge, "/", Host="evil.example")[0] == 403
    assert get(bridge, "/", Host=f"evil.example:{bridge.bridge.port}")[0] == 403
    assert get(bridge, "/", Host=f"localhost:{bridge.bridge.port}")[0] == 200


def test_page_files_and_nothing_else(bridge: RunningBridge, monkeypatch: pytest.MonkeyPatch,
                                     tmp_path: Path) -> None:
    status, head, _ = get(bridge, "/js/main.js")
    assert status == 200 and head["Content-Type"].startswith("text/javascript")
    web, beside = tmp_path / "web", tmp_path / "web-old"
    for d in (web, beside):
        d.mkdir()
        (d / "a.txt").write_text(d.name)
    (web / "index.html").write_text("page")
    monkeypatch.setattr(server, "WEB_DIR", str(web))
    assert get(bridge, "/a.txt")[2] == b"web"
    for path in ("/../web-old/a.txt", "/%2e%2e/web-old/a.txt", "/..%2fweb-old/a.txt",
                 "//etc/passwd", "/%00", "/js"):
        assert get(bridge, path)[0] == 404, path


# ---------------------------------------------------------------- messages

@pytest.mark.parametrize("raw", ["not json", "[1, 2]", "5", "null", '"x"', "[" * 60000,
                                 '{"id": 7}', '{"id": 7, "method": 3}',
                                 '{"id": 7, "method": "bridge.ping", "params": [1]}'])
def test_bad_messages_get_an_answer(client: Client, raw: str) -> None:
    client.ws.send(raw)
    msg = client._pump(5)
    assert isinstance(msg, dict) and msg["error"]["code"] == "bad_request"
    assert msg["id"] == (7 if '"id": 7' in raw else None)
    client.result("bridge.ping")


def test_oversized_message_closes_the_connection(client: Client) -> None:
    client.ws.send(json.dumps({"id": 1, "method": "x" * 70_000}))
    with pytest.raises(ConnectionClosed):
        while True:
            client._pump(5)


def test_flood_is_limited_but_stop_still_works(client: Client) -> None:
    client.result("session.start", IQ)
    for i in range(1000, 1400):
        client.ws.send(json.dumps({"id": i, "method": "session.status"}))
    client.result("session.stop")
    assert client.result("session.status")["state"] == "idle"


def test_replies_are_always_valid_json() -> None:
    assert clean({"a": float("inf"), "b": [float("nan"), 1.5], "c": "x", "d": True}) == {
        "a": None, "b": [None, 1.5], "c": "x", "d": True}


# ---------------------------------------------------------------- pages that freeze or leave

def test_frozen_page_is_dropped_not_fed(make_bridge: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    # Regression: every frame was queued for a page that had stopped reading,
    # and memory grew without limit.
    monkeypatch.setattr(server, "SEND_TIMEOUT", 1.5)
    b = make_bridge()
    good = b.connect()
    raw = socket.create_connection(("127.0.0.1", b.bridge.port))
    raw.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    raw.sendall((f"GET {b.url.split(str(b.bridge.port))[1]} HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                 "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"
                 "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n").encode())
    good.result("session.start", {"mode": "sweep", "f_min": 1e6, "f_max": 6e9, "bin_width": 20000})
    most, end = 0, time.monotonic() + 40
    while len(b.bridge.clients) != 1:
        assert time.monotonic() < end, "the frozen page is still connected"
        most = max([most, *(len(c._queue) for c in list(b.bridge.clients))])
        good.spectrum_frames(1)
    assert most < 50
    good.result("session.stop")
    raw.close()


@pytest.mark.parametrize("params", [IQ, {"mode": "sweep"}], ids=["iq", "sweep"])
def test_session_ends_soon_after_the_last_page(make_bridge: Any, params: dict[str, Any]) -> None:
    b = make_bridge(grace=0.5)
    a, c = b.connect(), b.connect()
    a.result("session.start", params)
    a.ws.close()
    time.sleep(1.0)
    assert c.result("session.status")["state"] == params["mode"]    # a page is still there
    c.ws.close()
    time.sleep(1.5)
    assert b.connect().result("session.status")["state"] == "idle"


def test_reloading_the_page_keeps_the_session(make_bridge: Any) -> None:
    b = make_bridge(grace=1.0)
    c = b.connect()
    c.result("session.start", IQ)
    c.ws.close()
    time.sleep(0.4)
    c = b.connect()
    time.sleep(1.2)
    assert c.result("session.status")["state"] == "iq"
    c.result("session.stop")


def test_recording_outlives_the_page_up_to_its_limit(make_bridge: Any) -> None:
    b = make_bridge(grace=0.3)
    c = b.connect()
    c.result("session.start", IQ)
    path = c.result("record.start", {"max_seconds": 2})["path"]
    c.ws.close()
    time.sleep(4)
    assert Path(path).stat().st_size == 2 * 2 * 8_000_000
    assert b.connect().result("session.status")["state"] == "idle"


# ---------------------------------------------------------------- command line

def test_transmit_is_off_unless_asked_for(tmp_path: Path) -> None:
    base = ["--fake", "--record-dir", str(tmp_path)]
    b = cli.build_bridge(cli.parse_args(base))
    assert b.allow_tx is False and b.tx_unlock is True
    b = cli.build_bridge(cli.parse_args([*base, "--no-tx"]))
    assert b.allow_tx is False and b.tx_unlock is False
    b = cli.build_bridge(cli.parse_args([*base, "--allow-tx", "--tx-max-seconds", "4"]))
    assert b.allow_tx is True and b.limits.max_seconds == 4 and b.host == "127.0.0.1"


def test_fake_uses_the_stand_in_tools(tmp_path: Path) -> None:
    dev = cli.build_device(cli.parse_args(["--fake"]))
    assert dev.detect()["boards"][0]["serial"].endswith("deadbeef")
    dev = cli.build_device(cli.parse_args(["--tools-dir", str(tmp_path)]))
    assert dev.tools_dir == str(tmp_path)


def test_no_transmit_on_macos(monkeypatch: pytest.MonkeyPatch,
                              capsys: pytest.CaptureFixture[str]) -> None:
    monkeypatch.setattr(sys, "platform", "darwin")
    with pytest.raises(SystemExit):
        cli.parse_args(["--allow-tx"])
    assert "macOS" in capsys.readouterr().err
    assert cli.parse_args(["--allow-tx", "--fake"]).allow_tx
    assert cli.parse_args([]).tx_unlock is False        # nor from the page
    assert cli.parse_args(["--fake"]).tx_unlock is True


@pytest.mark.parametrize("args", [["--tx-max-seconds", "0"], ["--tx-max-seconds", "601"],
                                  ["--fps", "0"], ["--fake", "--tools-dir", "x"],
                                  ["--allow-tx", "--no-tx"]])
def test_bad_options_are_refused(args: list[str]) -> None:
    with pytest.raises(SystemExit):
        cli.parse_args(args)


def test_port_in_use_is_explained_and_opens_nothing(
        bridge: RunningBridge, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # The browser must not be sent to whatever has the port, with our token.
    opened: list[str] = []
    monkeypatch.setattr(cli.webbrowser, "open", opened.append)
    monkeypatch.setattr(cli.signal, "signal", lambda *_: None)
    with pytest.raises(SystemExit) as ei:
        cli.main(["--fake", "--port", str(bridge.bridge.port), "--record-dir", str(tmp_path)])
    assert "--port" in str(ei.value) and opened == []


def test_only_the_newest_spectrum_waits_for_a_slow_page() -> None:
    async def go() -> list[Any]:
        sent: list[Any] = []

        class Slow:
            async def send(self, data: Any) -> None:
                sent.append(data)

        c = server.Client(Slow())
        for i in range(500):
            c.send(b"%d" % i, spectrum=True)
            if i in (0, 250):
                c.send(f"event {i}")                # these are never skipped
        writer = asyncio.create_task(c.write())
        await asyncio.sleep(0.05)
        c.send(b"next", spectrum=True)
        await asyncio.sleep(0.05)
        writer.cancel()
        return sent
    assert asyncio.run(go()) == [b"499", "event 0", "event 250", b"next"]
