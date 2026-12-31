"""WebSocket + tiny HTTP server on 127.0.0.1. One SessionManager, many pages.

The HTTP side serves the page (GET /) and /healthz, and answers the preflight
an https page may need to reach loopback. Everything else is the JSON
call/reply/event protocol in PROTOCOL.md.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import threading
import time
from collections import deque
from concurrent.futures import Executor, ThreadPoolExecutor
from http import HTTPStatus
from typing import Any, Callable
from urllib.parse import parse_qs, unquote, urlsplit

from websockets.asyncio.server import serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Response

from . import PROTOCOL_VERSION, __version__, details
from .decode import DECODERS
from .listen import KEEP, MOST_KEPT
from .measure import KINDS
from .params import BridgeError, choice, integer, number, switch
from .session import SessionManager
from .txlimits import Guard, Limits

LOOPBACK = ("127.0.0.1", "localhost", "[::1]")
MAX_MESSAGE = 64 * 1024         # bytes a page may send in one message
MAX_CALLS = 32                  # calls one page may have waiting; stops are never refused
STOPS = ("session.stop", "session.kill", "tx.stop", "run.stop", "record.stop", "trigger.stop",
         "audio.stop", "monitor.stop", "zoom.stop")
LONG = ("tx.prepare", "tx.sequence", "tx.identify", "record.import", "record.overview")
MAX_READ = 4 * 1024 * 1024      # bytes of a recording in one frame
MAX_QUEUE = 2000                # replies and events one page may leave unread
SEND_TIMEOUT = 10.0             # seconds a page may take no data at all before we hang up
# Not mimetypes: on Windows that reads the registry, where .js can be anything.
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".json": "application/json",
         ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
         ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8"}


def _find_web_dir() -> str:
    """The page this bridge serves at GET / (the default).

    In a checkout that is the repo's own web/: the page you are editing is the
    page you get. A built wheel has a copy in hackrf_web/web/, put there by
    tools-sync-page.py.
    """
    here = os.path.dirname(os.path.abspath(__file__))
    checkout = os.path.normpath(os.path.join(here, "..", "..", "..", "web"))
    if os.path.isfile(os.path.join(checkout, "index.html")):
        return checkout
    return os.path.join(here, "web")


WEB_DIR = _find_web_dir()


class Client:
    """One connected page, and what is waiting to be sent to it.

    A page that stops reading must not fill up our memory. Only the newest
    spectrum waits; and a page that takes nothing for a while is dropped.
    """

    def __init__(self, ws: Any) -> None:
        self.ws = ws
        self.calls = 0
        self.gone = False
        self._queue: deque[list[Any]] = deque()     # [data, is it a spectrum]
        self._spectrum: list[Any] | None = None     # the one waiting, if any
        self._wake = asyncio.Event()

    def send(self, data: Any, spectrum: bool = False) -> None:
        if spectrum and self._spectrum is not None:
            self._spectrum[0] = data                # newer one, same place in the queue
            return
        item = [data, spectrum]
        if spectrum:
            self._spectrum = item
        self._queue.append(item)
        if len(self._queue) > MAX_QUEUE:
            self.drop()
        self._wake.set()

    def drop(self) -> None:
        self._queue.clear()
        self._spectrum = None
        self.ws.transport.abort()

    async def write(self) -> None:
        try:
            while True:
                await self._wake.wait()
                self._wake.clear()
                while self._queue:
                    item = self._queue.popleft()
                    if item is self._spectrum:
                        self._spectrum = None
                    await asyncio.wait_for(self.ws.send(item[0]), SEND_TIMEOUT)
        except (TimeoutError, asyncio.TimeoutError):
            self.drop()
        except ConnectionClosed:
            pass


def _dumps(x: Any) -> str:
    return json.dumps(x, allow_nan=False, default=str)


class Bridge:
    def __init__(self, dev: Any, *, host: str = "127.0.0.1", port: int = 8765,
                 token: str | None = None, allow_tx: bool = False, tx_max_seconds: float = 30.0,
                 record_dir: str = ".", fake: bool = False, fps: float = 12.0,
                 limits: Guard | None = None,
                 tx_unlock: bool = False, replay: dict[str, Any] | None = None,
                 allow_origins: tuple[str, ...] = (), grace: float = 10.0,
                 on_ready: Callable[[], None] | None = None) -> None:
        self.dev, self.host, self.port = dev, host, port
        self.token = token or secrets.token_urlsafe(18)
        self.replay = replay                # about the recording that stands in for the board
        self.allow_tx = allow_tx and not replay
        self.limits = limits or Guard(Limits(max_seconds=tx_max_seconds))
        self.tx_unlock = (allow_tx or tx_unlock) and not replay
        self.record_dir, self.fake, self.fps = record_dir, fake, fps
        self.allow_origins = tuple(o.rstrip("/") for o in allow_origins)
        self.grace = grace                  # seconds a session may go on with no page open
        self.on_ready = on_ready
        self.clients: set[Client] = set()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.sm: SessionManager | None = None
        # Set once the socket is bound. With port=0 the OS picks the port and
        # self.port is updated to it, so tests can run bridges in parallel.
        self.ready = threading.Event()
        self._closing: asyncio.Event | None = None
        self._tasks: set[asyncio.Task[Any]] = set()
        self._unattended: asyncio.Task[None] | None = None
        # Stops get threads of their own, so that nothing else can hold them up.
        self._stoppers = ThreadPoolExecutor(4, thread_name_prefix="stop")
        # So does what can take long: a few of those must not keep the short calls waiting.
        self._long = ThreadPoolExecutor(3, thread_name_prefix="long")

    # ---------------------------------------------------------------- fan-out
    def emit(self, event: str, data: Any) -> None:
        self._broadcast(_dumps({"event": event, "data": data}))

    def send_spectrum(self, data: bytes) -> None:
        self._broadcast(data, spectrum=True)

    def send_to(self, owner: object, data: bytes) -> None:
        def go() -> None:
            if isinstance(owner, Client) and owner in self.clients:
                owner.send(data)
        self._on_loop(go)

    def _broadcast(self, data: Any, spectrum: bool = False) -> None:
        def go() -> None:
            for c in list(self.clients):
                c.send(data, spectrum)
        self._on_loop(go)

    def _on_loop(self, fn: Callable[[], None]) -> None:
        if self.loop is not None:
            try:
                self.loop.call_soon_threadsafe(fn)
            except RuntimeError:
                pass                        # shutting down: the loop is gone, nobody is listening

    # ---------------------------------------------------------------- http
    def _origin_ok(self, origin: str | None) -> bool:
        """A page from this computer, one named at the start, or no browser at all."""
        if origin is None or origin in self.allow_origins:
            return True
        u = urlsplit(origin)
        return u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost", "::1")

    def process_request(self, connection: Any, request: Any) -> Response | None:
        h = request.headers
        # A Host that isn't loopback means a website's own name was pointed at us.
        host = h.get("Host", "")
        if re.sub(r":\d+$", "", host) not in LOOPBACK:
            return Response(403, "Forbidden", Headers(), b"unexpected Host\n")
        origin = h.get("Origin")
        path = urlsplit(request.path).path
        if h.get("Upgrade", "").lower() == "websocket":
            if not self._origin_ok(origin):
                return Response(403, "Forbidden", Headers(),
                                b"this page may not use the bridge (see --allow-origin)\n")
            token = parse_qs(urlsplit(request.path).query).get("token", [""])[0]
            if not secrets.compare_digest(token.encode(), self.token.encode()):
                return Response(401, "Unauthorized", Headers(), b"bad token\n")
            return None
        head = Headers([("X-Content-Type-Options", "nosniff"), ("Vary", "Origin")])
        if origin is not None and self._origin_ok(origin):
            for k, v in (("Access-Control-Allow-Origin", origin),
                         ("Access-Control-Allow-Private-Network", "true"),
                         ("Access-Control-Allow-Methods", "GET, OPTIONS")):
                head[k] = v
        if getattr(request, "method", "GET") == "OPTIONS":
            return Response(HTTPStatus.NO_CONTENT.value, "No Content", head, b"")
        if path == "/healthz":
            head["Content-Type"] = "application/json"
            return Response(200, "OK", head, _dumps(
                {"tool": "hackrf-web", "version": __version__,
                 "protocol": PROTOCOL_VERSION}).encode())
        full = self._page_file(path)
        if full is None:
            if not os.path.isdir(WEB_DIR):
                missing = "This bridge has no copy of the page; name one with --page\n"
                return Response(404, "Not Found", head, missing.encode())
            return Response(404, "Not Found", head, b"not found\n")
        with open(full, "rb") as fh:
            body = fh.read()
        head["Content-Type"] = TYPES.get(os.path.splitext(full)[1], "application/octet-stream")
        head["Cache-Control"] = "no-cache"
        return Response(200, "OK", head, body)

    def _page_file(self, path: str) -> str | None:
        """The file under WEB_DIR that path names, or None. Links can't lead out of it."""
        root = os.path.realpath(WEB_DIR)
        try:
            full = os.path.realpath(os.path.join(root, unquote(path).lstrip("/\\") or "index.html"))
            inside = os.path.commonpath([root, full]) == root
        except ValueError:                  # another drive, or a NUL
            return None
        return full if inside and os.path.isfile(full) else None

    # ---------------------------------------------------------------- ws
    def _about(self) -> dict[str, Any]:
        return {"version": __version__, "protocol": PROTOCOL_VERSION, "allow_tx": self.allow_tx,
                "tx_unlock": self.tx_unlock, "fake": self.fake,
                "source": "replay" if self.replay else "stub" if self.fake else "hackrf",
                "replay": self.replay, "features": self.features()}

    def features(self) -> list[str]:
        """What this bridge can do, so that the page needn't offer the rest."""
        have = ["iq", "dc", "health", "audio", "scan", "scan_list", "monitor", "resume", "play",
                "details", "ppm", "filter", "window", "peak",
                "stereo", "sideband", "zoom", "overview", "import",
                "constellation", "adjacent", "labels",
                *DECODERS]
        if not self.replay:
            have += ["sweep", "record", "trigger", "auto_gain", "select", "runs", "antenna_power"]
        if self.tx_unlock:
            have += ["tx", "tx_send", "tx_identify", "tx_sequence", "tx_sound", "tx_impair"]
        return have

    async def handler(self, ws: Any) -> None:
        assert self.sm is not None
        c = Client(ws)
        c.send(_dumps({"event": "hello", "data": {
            **self._about(), "tx_max_seconds": self.limits.max_seconds,
            "page_version_expected": ".".join(__version__.split(".")[:2])}}))
        c.send(_dumps({"event": "session", "data": {
            "state": self.sm.state, "mode": self.sm.mode, "settings": self.sm.settings}}))
        self.clients.add(c)
        self.sm.joined(c)
        if self._unattended is not None:
            self._unattended.cancel()
        writer = asyncio.create_task(c.write())
        try:
            async for raw in ws:
                self._receive(c, raw)
        except ConnectionClosed:
            pass
        finally:
            writer.cancel()
            self.clients.discard(c)
            c.gone = True
            self.sm.left(c)
            if not self.clients:
                self._unattended = asyncio.create_task(self._nobody_there())

    async def _nobody_there(self) -> None:
        assert self.sm is not None
        await asyncio.sleep(self.grace)
        while not self.sm.unattended():
            await asyncio.sleep(0.5)

    def _receive(self, c: Client, raw: Any) -> None:
        """One message. Runs in arrival order, so starts and stops keep theirs."""
        mid = None
        try:
            try:
                msg = json.loads(raw)
            except (ValueError, RecursionError):
                raise BridgeError("bad_request", "not JSON") from None
            if not isinstance(msg, dict):
                raise BridgeError("bad_request", "a message must be an object")
            mid, method, params = msg.get("id"), msg.get("method"), msg.get("params")
            params = {} if params is None else params
            if not isinstance(params, dict) or not isinstance(method, str):
                raise BridgeError("bad_request", "method must be text and params an object")
            stopping = method in STOPS or (
                method == "tx.enable" and params.get("enabled") is False)
            if c.calls >= MAX_CALLS and not stopping:
                raise BridgeError("busy", "too many calls waiting for a reply")
            work = self._begin(c, method, params)
        except Exception as e:
            self._reply(c, mid, error=e)
            return
        c.calls += 1
        task = asyncio.create_task(self._finish(
            c, mid, work, self._stoppers if stopping else self._long if method in LONG else None))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _finish(self, c: Client, mid: Any, work: Callable[[], Any],
                      executor: Executor | None) -> None:
        try:
            result = await asyncio.get_running_loop().run_in_executor(executor, work)
        except Exception as e:
            self._reply(c, mid, error=e)
        else:
            if isinstance(result, bytes):
                c.send(result)
                result = {"binary": True}
            self._reply(c, mid, result=result)
        finally:
            c.calls -= 1

    def _reply(self, c: Client, mid: Any, result: Any = None,
               error: Exception | None = None) -> None:
        body: dict[str, Any] = {"id": mid}
        if error is None:
            body["result"] = result
        elif isinstance(error, BridgeError):
            body["error"] = {"code": error.code, "message": error.message, "detail": error.detail}
        else:
            body["error"] = {"code": "internal", "message": f"{type(error).__name__}: {error}"}
        try:
            text = _dumps(body)
        except (ValueError, RecursionError) as e:   # NaN in somebody's sidecar: still an answer
            text = _dumps({"id": mid, "error": {"code": "internal", "message":
                                                f"the answer can't be sent as JSON: {e}"}})
        c.send(text)

    def _begin(self, c: Client, method: str, p: dict[str, Any]) -> Callable[[], Any]:
        """Act on a call as far as must be done in order; return the part that may wait."""
        sm = self.sm
        assert sm is not None
        if method == "session.start":
            return sm.start(p, c)
        if method == "run.start":
            begun = sm.run_start(p)
            return lambda: begun
        if method == "run.stop":
            return sm.run_stop()
        if method == "run.status":
            return sm.run_status
        if method == "tx.tone":
            return sm.tx_tone(p, c)
        if method == "tx.send":
            return sm.tx_send(p, c)
        if method == "tx.prepare":
            unwanted = sm.newest(c, method)
            return lambda: sm.tx_prepare(p, c, unwanted)
        if method == "tx.sequence":
            unwanted = sm.newest(c, method)
            return lambda: sm.tx_sequence(p, c, unwanted)
        if method == "tx.identify":
            return lambda: sm.tx_identify(p, c)
        if method == "tx.limits":
            return (lambda: sm.set_limits(p)) if p else sm.limits.as_dict
        if method == "tx.log":
            return sm.sent.status
        if method == "tx.enable":
            if "enabled" not in p:
                raise BridgeError("bad_request", "enabled is required")
            done = sm.tx_enable(switch(p, "enabled"), c)
            return lambda: done
        if method == "session.stop":
            return sm.stop()
        if method == "session.kill":
            return sm.kill()
        if method == "tx.stop":
            return sm.tx_stop()
        if method == "device.preflight":
            return self._preflight
        if method == "device.select":
            serial = p.get("serial")
            if "serial" not in p or not (serial is None or isinstance(serial, str) and serial):
                raise BridgeError("bad_request", "serial must be a board's serial number, or null")
            return lambda: sm.select(serial)
        if method == "device.detect":
            return lambda: sm.ask(method, lambda dev: dev.detect())
        if method == "device.info":
            return lambda: {"text": sm.ask(method, lambda dev: dev.info(True))}
        if method == "session.status":
            return sm.status
        if method == "iq.dc":
            if "on" not in p:
                raise BridgeError("bad_request", "on is required")
            on = switch(p, "on")
            return lambda: sm.set_dc(on)
        if method == "iq.offset":
            freq, kind = number(p, "freq", 1e6, 6e9), choice(p, "kind", KINDS, "fm")
            return lambda: sm.offset(freq, kind)
        if method == "iq.snapshot":
            count = integer(p, "count", 256, 65536, 16384)
            return lambda: sm.snapshot(count)
        if method == "audio.start":
            return lambda: sm.audio_start(
                {k: v for k, v in p.items() if k not in ("f_min", "freqs")}, c)
        if method == "audio.scan":
            if "f_min" not in p and "freqs" not in p:
                raise BridgeError("bad_request", "f_min or freqs is required")
            return lambda: sm.audio_start(p, c)
        if method == "zoom.start":
            return lambda: sm.zoom_start(p, c)
        if method == "zoom.stop":
            return lambda: sm.zoom_stop(c)
        if method == "audio.next":
            return sm.audio_next
        if method == "monitor.start":
            return lambda: sm.monitor_start(p)
        if method == "monitor.stop":
            return sm.monitor_stop
        if method == "audio.stop":
            return sm.audio_stop
        if method == "audio.save":
            last = number(p, "seconds", 1, MOST_KEPT, KEEP)
            made = details.given(p)
            return lambda: sm.audio_save(last, made)
        if method == "record.start":
            if sm.run is not None and sm.run.on:
                raise BridgeError("busy", "record.start: a run is going on")
            seconds = number(p, "max_seconds", 0.01, 3600)
            made = details.given(p)
            return lambda: sm.record_start(seconds, made)
        if method == "record.stop":
            return sm.record_stop
        if method == "record.meta":
            return sm.record_meta
        if method == "record.list":
            return sm.recordings
        if method == "record.details":
            which = p.get("name")
            if not isinstance(which, str):
                raise BridgeError("bad_request", "name must be one of record.list")
            return lambda: {"details": sm.recording_details(which)}
        if method == "record.labels":
            return lambda: sm.recording_labels(p.get("name"))
        if method == "record.label":
            return lambda: sm.recording_labels(p.get("name"), p)
        if method == "trigger.start":
            if sm.run is not None and sm.run.on:
                raise BridgeError("busy", "trigger.start: a run is going on")
            its = details.given(p)
            return lambda: sm.trigger_start(p, its)
        if method == "trigger.stop":
            return sm.trigger_stop
        if method == "trigger.status":
            return sm.trigger_status
        if method == "record.import":
            return lambda: sm.recording_import(p)
        if method == "record.overview":
            begin, long = number(p, "from", 0, 1e6, 0), number(p, "seconds", 0.01, 1e6, 1e6)
            rows, bins = integer(p, "rows", 1, 600, 300), choice(p, "bins", (128, 256, 512), 256)
            return lambda: sm.recording_overview(p.get("name"), begin, long, rows, bins)
        if method == "record.read":
            offset, length = integer(p, "offset", 0, 2 ** 53), integer(p, "length", 1, MAX_READ)
            return lambda: sm.record_read(offset, length)
        if method == "log.list":
            return sm.logs
        if method == "log.read":
            name = p.get("name")
            if not isinstance(name, str):
                raise BridgeError("bad_request", "name must be one of log.list")
            start, most = integer(p, "offset", 0, 2 ** 53), integer(p, "length", 1, MAX_READ)
            return lambda: sm.log_read(name, start, most)
        if method == "record.status":
            return sm.record_status
        if method == "bridge.describe":
            return lambda: {"text": sm.describe()}
        if method == "bridge.ping":
            return lambda: {"t": time.time()}
        raise BridgeError("bad_request", f"unknown method {method!r}")

    def _preflight(self) -> dict[str, Any]:
        assert self.sm is not None
        rep, serial = self.sm.ask("device.preflight",
                                  lambda dev: (dev.preflight(self.record_dir), dev.serial))
        for b in rep["boards"]:             # the names detect() and the page use
            name = b.get("board_id_number") or "HackRF"         # "2 (HackRF One)"
            b.setdefault("name", re.sub(r"^\d+ \((.*)\)$", r"\1", name))
            b.setdefault("serial", b.get("serial_number"))
            b.setdefault("firmware", b.get("firmware_version"))
        rep["bridge"] = {**self._about(), "record_dir": os.path.abspath(self.record_dir),
                         "selected": serial}
        report: dict[str, Any] = rep
        return report

    # ---------------------------------------------------------------- run
    async def run(self) -> None:
        self.loop = asyncio.get_running_loop()
        self._closing = asyncio.Event()
        self.sm = SessionManager(self.dev, emit=self.emit, send_spectrum=self.send_spectrum,
                                 send_to=self.send_to, allow_tx=self.allow_tx,
                                 limits=self.limits,
                                 record_dir=self.record_dir, fps=self.fps,
                                 tx_unlock=self.tx_unlock, replay=self.replay)
        async with serve(self.handler, self.host, self.port, process_request=self.process_request,
                         max_size=MAX_MESSAGE, close_timeout=1,
                         compression=None) as server:       # noise doesn't get smaller
            self.port = server.sockets[0].getsockname()[1]
            self.ready.set()
            if self.on_ready is not None:
                self.on_ready()
            try:
                await self._closing.wait()
            finally:
                # The radio first. Closing the pages can take a while, and
                # Ctrl-C arrives here as a cancellation.
                await self.loop.run_in_executor(self._stoppers, self._stop_session)

    def _stop_session(self) -> None:
        if self.sm is not None:
            self.sm.closing = True                  # what takes long gives up
            wait = self.sm.stop_quickly()
            try:
                wait()
            except BridgeError:
                pass

    def close(self) -> None:
        """Ask run() to end. Safe from any thread and from a signal handler."""
        if self._closing is not None:
            self._on_loop(self._closing.set)

    def shutdown(self) -> None:
        """Stop any session now, then ask run() to end. Safe from any thread."""
        self._stop_session()
        self.close()

    def page_url(self, base: str | None) -> str:
        frag = f"#bridge={self.host}:{self.port}&token={self.token}"
        if base and not base.endswith((".html", "/")):
            base += "/"
        return (base if base else f"http://{self.host}:{self.port}/") + frag
