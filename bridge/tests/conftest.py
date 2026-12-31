"""Shared fixtures: a real bridge in-process, and a small protocol client.

Each test gets its own bridge on an OS-chosen port, running on a background
thread with its own event loop -- the same `Bridge.run()` the CLI calls. The
client is synchronous (websockets.sync) so tests read top to bottom.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import asyncio
import itertools
import json
import struct
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest
from websockets.sync.client import ClientConnection, connect

from hackrf_web import config
from hackrf_web.device import Board
from hackrf_web.server import Bridge
from hackrf_web.stubtools import install

TOKEN = "test-token"


def until(what: str, true: Callable[[], Any], seconds: float = 10.0) -> None:
    """Wait for something, for as long as a busy computer may need."""
    end = time.monotonic() + seconds
    while not true():
        assert time.monotonic() < end, f"{what}: not within {seconds:g} s"
        time.sleep(0.02)


@dataclass
class Frame:
    header: dict[str, Any]
    payload: bytes


@dataclass
class Client:
    """Speaks PROTOCOL.md: calls with ids, and buffers events and frames."""

    ws: ClientConnection
    events: list[dict[str, Any]] = field(default_factory=list)
    frames: list[Frame] = field(default_factory=list)
    hello: dict[str, Any] = field(default_factory=dict)
    _ids: Iterator[int] = field(default_factory=lambda: itertools.count(1))

    def _pump(self, timeout: float) -> dict[str, Any] | Frame:
        raw = self.ws.recv(timeout=timeout)
        if isinstance(raw, bytes):
            (hl,) = struct.unpack("<I", raw[:4])
            fr = Frame(json.loads(raw[4:4 + hl]), raw[4 + hl:])
            self.frames.append(fr)
            return fr
        msg: dict[str, Any] = json.loads(raw)
        if "event" in msg:
            self.events.append(msg)
        return msg

    def call(self, method: str, params: dict[str, Any] | None = None,
             timeout: float = 10.0) -> dict[str, Any]:
        """Send one call, return its reply ({"result": ...} or {"error": ...})."""
        mid = next(self._ids)
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"no reply to {method} within {timeout}s")
            msg = self._pump(left)
            if isinstance(msg, dict) and msg.get("id") == mid:
                return msg

    def result(self, method: str, params: dict[str, Any] | None = None,
               timeout: float = 10.0) -> Any:
        """call() that fails the test on an error reply."""
        r = self.call(method, params, timeout)
        assert "error" not in r, f"{method} failed: {r['error']}"
        return r["result"]

    def error(self, method: str, params: dict[str, Any] | None = None,
              timeout: float = 10.0) -> dict[str, Any]:
        """call() that fails the test unless the reply is an error."""
        r = self.call(method, params, timeout)
        assert "error" in r, f"{method} unexpectedly succeeded: {r.get('result')}"
        err: dict[str, Any] = r["error"]
        return err

    def wait_event(self, pred: Callable[[dict[str, Any]], bool],
                   timeout: float = 10.0) -> dict[str, Any]:
        """Return the first buffered or incoming event matching pred."""
        for ev in self.events:
            if pred(ev):
                self.events.remove(ev)
                return ev
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError("event not seen")
            msg = self._pump(left)
            if isinstance(msg, dict) and "event" in msg and pred(msg):
                self.events.remove(msg)
                return msg

    def spectrum_frames(self, n: int, timeout: float = 15.0) -> list[Frame]:
        """Discard buffered frames, then collect n fresh spectrum frames."""
        self.frames.clear()
        deadline = time.monotonic() + timeout
        while sum(f.header.get("kind") == "spectrum" for f in self.frames) < n:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"fewer than {n} spectrum frames in {timeout}s")
            self._pump(left)
        return [f for f in self.frames if f.header.get("kind") == "spectrum"][:n]


@dataclass
class RunningBridge:
    bridge: Bridge
    record_dir: Path
    _stack: ExitStack           # owns every client connection; closed at teardown

    @property
    def url(self) -> str:
        return f"ws://127.0.0.1:{self.bridge.port}/?token={TOKEN}"

    def connect(self) -> Client:
        # A long queue: a client that is full stops reading, and then closing it takes 10 s, or
        # with websockets 14.0 never ends
        ws = self._stack.enter_context(connect(self.url, max_size=2 ** 24, max_queue=2 ** 20,
                                               open_timeout=5))
        c = Client(ws)
        # The bridge greets with hello then the current session state.
        c.hello = c.wait_event(lambda e: e["event"] == "hello")["data"]
        c.wait_event(lambda e: e["event"] == "session")
        return c


def _start(dev: Any, record_dir: Path, **kw: Any) -> tuple[Bridge, threading.Thread]:
    b = Bridge(dev, port=0, token=TOKEN, record_dir=str(record_dir), **kw)

    def run() -> None:
        asyncio.run(b.run())

    t = threading.Thread(target=run, name="bridge", daemon=True)
    t.start()
    assert b.ready.wait(10), "bridge did not bind"
    return b, t


@pytest.fixture(autouse=True)
def no_personal_settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Whoever runs the tests may have a .env of their own."""
    monkeypatch.setattr(config, "ENV_FILE", tmp_path / ".env")
    for name in config.NAMES:
        monkeypatch.delenv(config.PREFIX + name, raising=False)


@pytest.fixture
def stub_tools(tmp_path: Path) -> str:
    folder = tmp_path / "tools"
    folder.mkdir()
    return install(str(folder))


@pytest.fixture
def radio_log(stub_tools: str) -> Callable[[str], list[dict[str, Any]]]:
    """What the stand-in tools were asked to do: radio_log("hackrf_transfer")
    gives one {option: value} per run. This is what a real radio would have done."""
    def read(tool: str) -> list[dict[str, Any]]:
        path = Path(stub_tools, "argv.log")
        runs = [json.loads(x) for x in path.read_text().splitlines()] if path.exists() else []
        out = []
        for name, *argv in runs:
            if name == tool:
                opts: dict[str, Any] = {}
                for a in argv:
                    if a.startswith("-") and a != "-" and not a[1:].isdigit():
                        key = a
                        opts[key] = True
                    else:
                        opts[key] = int(a) if a.isdigit() else a
                out.append(opts)
        return out
    return read


@pytest.fixture
def make_bridge(tmp_path: Path, stub_tools: str) -> Iterator[Callable[..., RunningBridge]]:
    """Factory: make_bridge(dev=None, **Bridge kwargs). dev defaults to the
    real hackrfpy over the stub tools, which is what --fake runs."""
    started: list[tuple[Bridge, threading.Thread]] = []
    clients = ExitStack()

    def factory(dev: Any = None, **kw: Any) -> RunningBridge:
        if dev is None:
            dev = Board(tools_dir=stub_tools)
            kw.setdefault("fake", True)
        b, t = _start(dev, tmp_path / "rec", **kw)
        started.append((b, t))
        return RunningBridge(b, tmp_path / "rec", clients)

    (tmp_path / "rec").mkdir()
    with clients:
        yield factory
    for b, t in started:
        b.shutdown()
        t.join(10)
        assert not t.is_alive(), "bridge thread did not exit on shutdown"


@pytest.fixture
def bridge(make_bridge: Callable[..., RunningBridge]) -> RunningBridge:
    return make_bridge()


@pytest.fixture
def client(bridge: RunningBridge) -> Client:
    return bridge.connect()
