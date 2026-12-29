"""Runs: the same recording several times on a schedule, or one setting in steps.

A run is a thread that uses the session manager as a page would, and nothing else can
start a session meanwhile. It goes on without a page, so it can take all night.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import csv
import json
import os
import threading
import time
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from hackrfpy import constants as C

from . import details as about
from .files import create
from .measure import ChannelMeter, check_channel, tuned_for
from .params import BridgeError, choice, integer, number

if TYPE_CHECKING:
    from .session import SessionManager

DAY = 86400.0
MOST_STEPS = 200
FREQ = (1e6, 6e9)
# what can be stepped: where it goes, and how the CSV calls it
VARY = {"freq": "freq_hz", "lna": "lna_db", "vga": "vga_db", "sample_rate": "sample_rate_hz",
        "baseband_bw": "filter_hz"}
COLUMNS = ("level_dbfs", "noise_dbfs", "snr_db", "adc_peak", "clipped")


class Stopped(Exception):
    """Somebody ended the run."""


class Run:
    """One run. status() is the event `run`, and stays as it was when the run is over."""

    def __init__(self, sm: SessionManager, p: dict[str, Any]) -> None:
        self.sm = sm
        self.kind = choice(p, "kind", ("record", "steps"), None)
        if self.kind is None:
            raise BridgeError("bad_request", "kind must be 'record' or 'steps'")
        iq = p.get("iq")
        if not isinstance(iq, dict):
            raise BridgeError("bad_request", "iq must be what session.start takes")
        if iq.get("auto_gain") or iq.get("file") is not None:
            raise BridgeError("bad_request", "a run needs fixed gains, and a board")
        for gain in ("lna", "vga"):                 # what is wrong is said now, not after the wait
            integer(iq, gain, 0, 62)
        self.iq = {**iq, "mode": "iq"}
        self.wait = number(p, "wait", 0, DAY, 0)
        self.settle = number(p, "settle", 0, 60, 0.5)
        self.details = about.given(p)
        self.rows: list[dict[str, Any]] = []
        self.path: str | None = None
        self.phase, self.until, self.ended = "waiting", 0.0, ""
        self.began = time.time()
        self.cancel = threading.Event()
        self.done = threading.Event()
        self._body: Callable[[], None]
        self.plan: dict[str, Any]
        if self.kind == "record":
            self.seconds = number(p, "seconds", 0.01, 3600)
            self.count = integer(p, "count", 1, 1000, 5)
            self.every = number(p, "every", 0, DAY, 0)
            if 0 < self.every < self.seconds:
                raise BridgeError("bad_request", "every must be longer than seconds, or 0 for "
                                                 "one right after the other")
            self._body, self.plan = self._record, {"every": self.every}
            number(iq, "center", *FREQ)
            sm.room_for(number(iq, "sample_rate", 2e6, 20e6, 8e6), self.count * self.seconds)
        else:
            self.seconds = number(p, "seconds", 0.05, 60, 1)
            self._body, self.plan = self._steps, self._plan_steps(p)
            self.count = len(self.plan["values"])

    def _plan_steps(self, p: dict[str, Any]) -> dict[str, Any]:
        vary, values = choice(p, "vary", tuple(VARY), None), p.get("values")
        if vary is None or not isinstance(values, list) or not 1 <= len(values) <= MOST_STEPS:
            raise BridgeError("bad_request", f"vary must be one of {list(VARY)}, and values a list "
                                             f"of 1 to {MOST_STEPS} numbers")
        freq, width = number(p, "freq", *FREQ), number(p, "width", 1e3, 10e6, 200e3)
        values = [_step(vary, v) for v in values]
        for v in values:                            # now, not after half an hour
            self._tuning(vary, v, freq, width)
        return {"vary": vary, "values": values, "freq": freq, "width": width}

    def _tuning(self, vary: str, v: float, freq: float,
                width: float) -> tuple[dict[str, Any], float]:
        """What session.start gets for one step, and which channel is measured."""
        iq = dict(self.iq)
        if vary == "freq":
            freq = v
        else:
            iq[vary] = v
        rate = number(iq, "sample_rate", 2e6, 20e6, 8e6)
        iq["center"] = tuned_for(rate, freq, width)
        check_channel(rate, iq["center"], freq, width)
        return iq, freq

    # ---------------------------------------------------------------- state
    @property
    def on(self) -> bool:
        return not self.done.is_set()

    def status(self) -> dict[str, Any]:
        d = {"on": self.on, "kind": self.kind, "n": len(self.rows), "of": self.count,
             "phase": self.phase, "until": self.until, "began": self.began, "rows": list(self.rows),
             "seconds": self.seconds, "settle": self.settle, **self.plan}
        if self.path:
            d["path"] = self.path
        return d if self.on else {**d, "ended": self.ended}

    def _now(self, phase: str, seconds: float = 0) -> None:
        self.phase, self.until = phase, time.time() + seconds
        self.sm.emit("run", self.status())

    def start(self) -> None:
        threading.Thread(target=self._go, name="run", daemon=True).start()

    def _go(self) -> None:
        ended = "done"
        try:
            self._sleep("waiting", self.wait)
            self._body()
        except Stopped:
            ended = "stopped"
        except Exception as e:
            ended = "stopped" if self.cancel.is_set() else str(e) or type(e).__name__
        try:
            self.sm.end_session()
        except BridgeError as e:
            ended = ended if ended != "done" else str(e)
        finally:
            self.ended = ended
            self.done.set()
            self.sm.run_over(self)

    def _sleep(self, phase: str, seconds: float) -> None:
        if seconds > 0:
            self._now(phase, seconds)
        if self.cancel.wait(max(0.0, seconds)):
            raise Stopped

    def _alive(self) -> None:
        if self.cancel.is_set():
            raise Stopped
        if self.sm.state != "iq":
            raise BridgeError("device_missing", self.sm.last_error or "the IQ session ended")

    # ---------------------------------------------------------------- recordings
    def _record(self) -> None:
        self._now("starting")
        self.sm.start(self.iq, owner=self)()
        self._sleep("settling", self.settle)
        first = time.time()
        for n in range(self.count):
            due = first + n * self.every if self.every else time.time()
            while (left := due - time.time()) > 0:
                self._alive()
                if self.phase != "waiting":
                    self._now("waiting", left)
                self.cancel.wait(min(left, 0.2))
            self._alive()
            self._now("recording", self.seconds)
            place = {"n": n + 1, "of": self.count, "every": self.every, "seconds": self.seconds}
            began = time.time()
            rec = self.sm.record_start(
                self.seconds, None if self.details is None else {**self.details, "run": place},
                f"-run{n + 1:0{max(2, len(str(self.count)))}d}")
            while self.sm.record_status()["active"]:
                if self.cancel.wait(0.02):
                    raise Stopped
            made = self.sm.finished(rec["path"])
            health = self.sm.health() or {}
            self.rows.append({"name": os.path.basename(rec["path"]), "t": round(began, 3),
                              "late": round(max(0.0, began - due), 3), "seconds": made["seconds"],
                              "arriving": health.get("arriving")})
            self._now("recording")
            if made["seconds"] < 0.99 * self.seconds:
                self._alive()                       # if not, that says why it is short

    # ---------------------------------------------------------------- steps
    def _steps(self) -> None:
        vary, freq, width = self.plan["vary"], self.plan["freq"], self.plan["width"]
        with create(os.path.join(self.sm.record_dir, time.strftime(
                f"steps-{vary}-%Y-%m-%d-%H-%M-%S")), ".csv", "x", encoding="utf-8",
                newline="") as f:
            self.path = os.path.abspath(f.name)
            out = csv.writer(f, lineterminator="\n")
            out.writerow(["time_utc", VARY[vary], *COLUMNS])
            used: dict[str, Any] = {}
            try:
                for v in self.plan["values"]:
                    iq, at = self._tuning(vary, v, freq, width)
                    self._now("starting")
                    used = self.sm.start(iq, owner=self)()["settings"]
                    self._sleep("settling", self.settle)
                    self._alive()
                    self._now("measuring", self.seconds)
                    meter = ChannelMeter(used["sample_rate"], used["center"], at, width,
                                         self.seconds)
                    row = {"value": v, "t": round(time.time(), 3), **self.sm.measured(meter)}
                    self.rows.append(row)
                    out.writerow([time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(row["t"])), v,
                                  *("" if row[k] is None else row[k]
                                    for k in ("level", "noise", "snr", "peak", "clipped"))])
                    f.flush()
                    self._now("measuring")
                    self.sm.end_session()
            finally:
                if self.details is not None:
                    made = about.complete({**self.details, "run": {
                        "seconds": self.seconds, "settle": self.settle, **self.plan}}, used)
                    f.write(about.MARK + json.dumps(made) + "\n")


def _step(vary: str, v: Any) -> float:
    """One value of what is stepped, if the board has it."""
    p = {vary: v}
    if vary in ("lna", "vga"):
        lo, hi, by = C.LNA_GAIN if vary == "lna" else C.VGA_GAIN
        got = integer(p, vary, lo, hi)
        if got % by:
            raise BridgeError("bad_request", f"{vary} goes in steps of {by} dB, not to {got}")
        return got
    if vary == "baseband_bw":
        width = choice(p, vary, C.BASEBAND_FILTER_BW_HZ, None)
        if width is None:
            raise BridgeError("bad_request", f"{vary} must be one of "
                                             f"{list(C.BASEBAND_FILTER_BW_HZ)}")
        return float(width)
    return number(p, vary, *(FREQ if vary == "freq" else (2e6, 20e6)))
