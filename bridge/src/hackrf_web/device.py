"""The board, and the one thread that touches it.

hackrfpy says a HackRF object is not safe to share between threads, so it is
only ever used from the "device" thread here. Short questions (preflight,
detect) and whole sessions both run there, one after another.

The exception is ending a child process that has stopped responding, which has
to come from outside: Job.force does that.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import queue
import signal
import subprocess
import threading
from concurrent.futures import Future
from typing import Any, Callable

from hackrfpy import HackRF


class Board(HackRF):
    """A HackRF that remembers the streaming child it started last.

    A receiver has a stop() that any thread may call; a sweep has nothing like
    it. hackrfpy does hand over each stream's process as it starts, inside
    _run, so keep hold of it. _run is not public API: test_device_thread.py
    checks this against the installed hackrfpy, and pyproject.toml pins it.
    """

    child: subprocess.Popen[Any] | None = None

    def _run(self, *args: Any, **kwargs: Any) -> Any:
        then = kwargs.get("on_start")

        def on_start(proc: subprocess.Popen[Any]) -> None:
            self.child = proc
            if then is not None:
                then(proc)

        kwargs["on_start"] = on_start
        return super()._run(*args, **kwargs)

    def end_child(self) -> None:
        """Interrupt the streaming child, then terminate it, then kill it. Any thread."""
        proc = self.child
        if proc is None or proc.poll() is not None:
            return
        # the first exists on Windows only
        interrupt = getattr(signal, "CTRL_BREAK_EVENT", signal.SIGINT)
        steps: tuple[Callable[[], None], ...] = (
            lambda: proc.send_signal(interrupt), proc.terminate, proc.kill)
        for step in steps:
            try:
                step()
                proc.wait(1.0)
                return
            except (OSError, subprocess.TimeoutExpired):
                continue


class DeviceThread:
    def __init__(self, dev: Any) -> None:
        self._dev = dev
        self._jobs: queue.SimpleQueue[tuple[Future[Any], Callable[[Any], Any]]] = (
            queue.SimpleQueue())
        threading.Thread(target=self._work, name="device", daemon=True).start()

    def submit(self, fn: Callable[[Any], Any]) -> Future[Any]:
        """Run fn(dev) on the device thread, after whatever is already there."""
        fut: Future[Any] = Future()
        self._jobs.put((fut, fn))
        return fut

    def estimate(self, sample_rate: float, seconds: float, folder: str) -> dict[str, Any]:
        """Size of a recording; raises if it won't fit. Arithmetic, so any thread may ask."""
        est: dict[str, Any] = self._dev.estimate_capture(sample_rate, duration=seconds,
                                                         path=folder)
        return est

    def _work(self) -> None:
        while True:
            fut, fn = self._jobs.get()
            try:
                fut.set_result(fn(self._dev))
            except BaseException as e:      # the caller gets it; the thread lives on
                fut.set_exception(e)


class Job:
    """A sweep, an IQ stream or a tone, from admission until its child is gone."""

    def __init__(self, mode: str, owner: object = None) -> None:
        self.mode = mode
        self.owner = owner                          # the page that asked for it
        self.stop = threading.Event()               # asked to end
        self.started: Future[dict[str, Any]] = Future()     # settings in use, or the error
        self.done = threading.Event()
        self.force: Callable[[], Any] | None = None

    def finish(self, patience: float) -> bool:
        """Wait for it to stop; force it after `patience` seconds. True once it is over."""
        self.stop.set()
        if self.done.wait(patience):
            return True
        if self.force is not None:
            self.force()
        return self.done.wait(6.0)
