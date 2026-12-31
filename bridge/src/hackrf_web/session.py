"""Sessions: one at a time, every change of state through idle (PROTOCOL.md).

States: idle | sweep | iq | tx. A session is a Job on the device thread, from
opening the child process until that has exited. The methods here are called
from other threads.

Starting and stopping happen in two steps. The call itself admits the job, or
marks it to stop, at once: the server makes these calls in the order they
arrive, so a stop can never overtake the start before it. What it returns is a
function that waits for the outcome, to be run where waiting does no harm.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
import threading
import time
from collections import deque
from concurrent.futures import TimeoutError as FutureTimeout
from contextlib import nullcontext
from typing import Any, Callable

import numpy as np
from hackrfpy import constants as C
from hackrfpy import encode_iq
from sdr_dsp.core import power_dbfs
from sdr_dsp.stream import Pipeline

from . import details as about
from . import labels, packetlog, trigger
from .decode import DECODERS
from .device import Board, DeviceThread, Job
from .frames import clean, pack_frame, spectrum_frame
from .gain import BUSY_TRIES, find_gain, is_busy, patiently
from .importer import bring_in, candidates
from .listen import Listener, wanted
from .measure import ChannelMeter, Meter, OffsetMeter
from .monitor import Monitor
from .overview import overview, packed
from .params import BridgeError, choice, integer, number, switch
from .peak import PeakTap
from .pipeline import (
    OVERLAPS,
    WINDOWS,
    DcRemoval,
    HackRFSource,
    HealthTap,
    SpectrumTap,
    build,
    noise_width,
)
from .prepare import LAUNCH, Plan, Prepared, Shelf
from .recorder import Recorder
from .replay import find, playing, recordings, where
from .runs import Run
from .sentlog import SentLog
from .stubtools import make_tools_dir
from .txlimits import Guard, Limits
from .zoom import Zoom, Zooms
from .zoom import wanted as closer

START_TIMEOUT = 30.0        # seconds for a child to launch and deliver its first data
GAIN_TIMEOUT = 120.0        # the same when it has to find the gain first
TX_SETTLE = 0.3             # a tone's child must last this long before we say it worked
FREQ = (1e6, 6e9)           # Hz, what the HackRF One covers


Body = Callable[[Any, Job, dict[str, Any]], None]       # one kind of session, on the device thread
Wait = Callable[[], dict[str, Any]]                     # waits for the outcome of a start or stop


class SessionManager:
    def __init__(self, dev: Any, *, emit: Callable[[str, Any], None],
                 send_spectrum: Callable[[bytes], None],
                 send_to: Callable[[object, bytes], None] = lambda owner, data: None,
                 allow_tx: bool, tx_max_seconds: float = 30.0, limits: Guard | None = None,
                 record_dir: str, fps: float = 12.0, tx_unlock: bool = False,
                 replay: dict[str, Any] | None = None) -> None:
        # emit and send_spectrum are called from the device thread, send_to from the
        # listening thread: it reaches only the page that listens
        self.device = DeviceThread(dev)
        self.emit, self.send_spectrum, self.send_to = emit, send_spectrum, send_to
        # allow_tx: every page may transmit from the start. tx_unlock: a page may
        # switch it on for itself. Either way it is per page, and ends with it.
        self.allow_tx, self.tx_unlock = allow_tx, allow_tx or tx_unlock
        self.limits = limits or Guard(Limits(max_seconds=tx_max_seconds))
        self._shelf, self.sent = Shelf(), SentLog(record_dir)
        self._tx_pages: set[object] = set()
        self._asked: dict[tuple[object, str], object] = {}      # the newest call of each page
        self.closing = False
        self.record_dir, self.fps, self.replay = record_dir, fps, replay
        self.state = "idle"
        self.mode: str | None = None
        self.settings: dict[str, Any] = {}
        self.since = 0.0
        self.seq = 0
        self.dropped = 0
        self._last_err: str | None = None
        self._sent: deque[float] = deque(maxlen=200)
        self._job: Job | None = None
        self._admit_lock = threading.Lock()
        self._player: Board | None = None           # plays recordings; has no board
        self._playing = False                       # this session is one of them
        self._pipeline: Pipeline | None = None
        self._health: HealthTap | None = None
        self._dc = DcRemoval()
        self._latest: np.ndarray | None = None
        self._rec: Recorder | None = None
        self._trigger: trigger.Trigger | None = None
        self._trigger_over = ""
        self._triggered: list[Recorder] = []        # opened since the last block
        self._last_rec: Recorder | None = None      # finished, and there to be downloaded
        self._rec_lock = threading.Lock()
        self._recordable = False
        self._meter: Meter | None = None            # measures a signal
        self.run: Run | None = None                 # the last one, maybe still going on
        self._listener: Listener | None = None
        self._listening = False
        self._listen_owner: object = None
        self._heard_in: dict[str, Any] = {}         # the session the sound is from
        self._listen_lock = threading.Lock()
        self._zooms = Zooms()
        self._monitor: Monitor | None = None
        self._monitored: dict[str, tuple[packetlog.Seen, packetlog.PacketLog | None]] = {}
        self._rec_told = 0.0

    # ---------------------------------------------------------------- state
    def select(self, serial: str | None) -> dict[str, Any]:
        """Use the board with this serial number from now on; None lets the tools choose."""
        def pick(dev: Any) -> dict[str, Any]:
            if self.replay:
                raise BridgeError("unsupported", "not possible while replaying a recording")
            known = [b.get("serial") for b in dev.detect().get("boards", [])]
            if serial is not None and serial not in known:
                raise BridgeError("device_missing", f"no board with serial number {serial}")
            dev.serial = serial
            return {"serial": serial}
        d: dict[str, Any] = self.ask("device.select", pick)
        self.emit("board", d)
        self._log(f"using board {serial}" if serial else "using whichever board is found first")
        return d

    def status(self) -> dict[str, Any]:
        now = time.time()
        return {"state": self.state, "mode": self.mode, "settings": self.settings,
                "seq": self.seq, "fps": sum(now - t < 2.0 for t in list(self._sent)) / 2.0,
                "dropped": self.dropped, "since": self.since,
                "recording": self.record_status(), "audio": self.audio_status(),
                "monitor": self.monitor_status(), "run": self.run_status(),
                "health": clean(self.health()),
                "last_error": self._last_err}

    def health(self) -> dict[str, Any] | None:
        """The latest sdr_dsp capture_health result, or None if there is none yet."""
        return self._health.last if self._health is not None else None

    def describe(self) -> str:
        """The running pipeline as text; empty when there is none."""
        return self._pipeline.describe() if self._pipeline is not None else ""

    def _set_state(self, state: str, reason: str | None = None) -> None:
        self.state = state
        d: dict[str, Any] = {"state": state, "mode": self.mode, "settings": self.settings}
        if reason:
            d["reason"] = reason
        self.emit("session", d)

    def _log(self, text: str, level: str = "info") -> None:
        self.emit("log", {"level": level, "text": text})

    # ---------------------------------------------------------------- jobs
    def ask(self, what: str, fn: Callable[[Any], Any]) -> Any:
        """Run fn(dev) on the device thread. Refused while a session is running."""
        with self._admit_lock:                      # so no session gets in between
            self._require_idle(what)
            answer = self.device.submit(fn)
        try:
            return answer.result()
        except BridgeError:
            raise
        except Exception as e:
            raise BridgeError(_code_for(e), str(e)) from e

    @property
    def last_error(self) -> str | None:
        return self._last_err

    def _require_idle(self, what: str, owner: object = None) -> None:
        run = self.run
        if run is not None and run.on:
            if owner is not run:
                raise BridgeError("busy", f"{what}: a run is going on; stop it first (run.stop)")
            if run.cancel.is_set():
                raise BridgeError("busy", "the run was stopped")
        if self._job is not None:
            raise BridgeError("busy", f"{what} needs an idle session (state is "
                                      f"{self._job.mode}); stop it first")

    def _launch(self, what: str, mode: str, body: Body, p: dict[str, Any],
                owner: object, timeout: float = START_TIMEOUT) -> Wait:
        with self._admit_lock:
            self._require_idle(what, owner)
            job = self._job = Job(mode, owner)
            self.device.submit(lambda dev: self._run(dev, job, body, p))

        def wait() -> dict[str, Any]:
            try:
                settings = job.started.result(timeout)
            except FutureTimeout:
                job.finish(0.0)
                raise BridgeError("device_unresponsive",
                                  f"{what}: no data within {timeout:.0f} s") from None
            except BridgeError:
                raise
            except Exception as e:                  # hackrfpy's typed errors
                raise BridgeError(_code_for(e), str(e)) from e
            return {"state": mode, "mode": mode, "settings": settings}
        return wait

    def _run(self, dev: Any, job: Job, body: Body, p: dict[str, Any]) -> None:
        """Device thread: one session from start to finish."""
        self._last_err = None
        reason = "stopped"
        try:
            body(dev, job, p)
        except Exception as e:
            if not job.started.done():
                # stopped while opening: that broke off the first read, so the
                # error says nothing about the board
                stopped = BridgeError("busy",
                                      f"the {job.mode} session was stopped as it was starting")
                job.started.set_exception(stopped if job.stop.is_set() else e)
            elif not job.stop.is_set():             # after a stop, any ending is fine
                self._last_err = reason = f"{type(e).__name__}: {e}"
                lost = "unresponsive" if "ended" in str(e) else "lost"
                self.emit("device", {"status": lost, "stderr": str(e)})
                self._log(self._last_err, "error")
        finally:
            try:
                self._end_recording()               # nobody can start listening after this
                self._end_listening()
                self.monitor_stop()
                self._zooms.clear()
                if p.get("antenna_power") is True:
                    self._power_off(dev)
            finally:
                self._pipeline = self._health = self._latest = None
                self._job = None
                if self.state != "idle":
                    self._set_state("idle", reason=reason)
                job.done.set()

    def _power_off(self, dev: Any) -> None:
        """Device thread, after a session that powered the antenna port.

        The board switches the power off when the tool closes it. A tool that was
        killed never did; opening and closing the board once more makes up for it.
        """
        child = getattr(dev, "child", None)
        if child is None or child.returncode in (0, None):
            return
        try:
            dev.info()
        except Exception as e:
            self._log(f"antenna power may still be on: unplug the board to be sure ({e})", "error")

    def _began(self, job: Job, settings: dict[str, Any]) -> None:
        self.seq = self.dropped = 0
        self._sent.clear()
        self.mode, self.settings, self.since = job.mode, settings, time.time()
        self._set_state(job.mode)

    def stop(self) -> Wait:
        return self._end(2.0)

    def kill(self) -> Wait:
        """Like stop(), but without waiting for the child to finish what it is doing."""
        return self._end(0.0)

    def stop_quickly(self) -> Wait:
        """For shutting down: a moment to end cleanly, then force."""
        return self._end(0.5)

    def tx_stop(self) -> Wait:
        job = self._job
        if job is None or job.mode != "tx":         # a run that waits is none of its business
            return lambda: {"state": "idle" if job is None else job.mode}
        return self._end(2.0, run_too=False)

    def _end(self, patience: float, run_too: bool = True) -> Wait:
        run = self.run if run_too else None
        if run is not None:
            run.cancel.set()
        with self._admit_lock:                      # what a run was about to start has started
            job = self._job
        if job is not None:
            job.stop.set()

        def wait() -> dict[str, Any]:
            if job is not None and not job.finish(patience):
                raise BridgeError("device_unresponsive",
                                  f"the {job.mode} process did not stop; unplug the board")
            if run is not None:
                run.done.wait(5)
            return {"state": "idle"}
        return wait

    def joined(self, owner: object) -> None:
        if self.allow_tx:
            self._tx_pages.add(owner)

    def left(self, owner: object) -> None:
        """A page has gone. A tone it started must not go on without it."""
        self._tx_off(owner, "the page that started it has closed")
        for key in [k for k in self._asked if k[0] is owner]:
            del self._asked[key]
        self._shelf.forget(owner)
        self._zooms.drop(owner)
        if owner is self._listen_owner:
            self._end_listening()

    def tx_enable(self, on: bool, owner: object) -> dict[str, Any]:
        """Let one page transmit, or stop letting it. Acts at once, like a stop."""
        if on and not self.tx_unlock:
            raise BridgeError("not_allowed", "this bridge does not let pages enable transmit "
                                             "(--no-tx, or macOS)")
        if on:
            self._tx_pages.add(owner)
        else:
            self._tx_off(owner, "transmit was switched off")
        self._log(f"transmit {'enabled' if on else 'locked'} by a page",
                  "warn" if on else "info")
        return {"enabled": on}

    def _tx_off(self, owner: object, why: str) -> None:
        self._tx_pages.discard(owner)
        job = self._job
        if job is not None and job.mode == "tx" and job.owner is owner and not job.stop.is_set():
            self._let_go(job)
            self._log(f"transmission stopped: {why}", "warn")

    @staticmethod
    def _let_go(job: Job) -> None:
        """Nobody waits for this stop. Force it all the same if the board doesn't answer."""
        job.stop.set()
        threading.Thread(target=job.finish, args=(2.0,), name="let go", daemon=True).start()

    def unattended(self) -> bool:
        """Every page has gone. Stop, but let a recording reach its time limit.

        True once there is nothing left to stop.
        """
        if self.run is not None and self.run.on:    # it was meant to go on by itself
            return False
        job = self._job
        if job is not None and not job.stop.is_set() and self._rec is None and (
                self._trigger is None):
            self._let_go(job)
        return job is None or job.stop.is_set()

    def start(self, p: dict[str, Any], owner: object = None) -> Wait:
        mode = p.get("mode")
        if mode == "sweep" and self.replay:
            raise BridgeError("unsupported", "a recording has one centre frequency: use IQ mode")
        if mode == "sweep":
            return self._launch("session.start", mode, self._sweep, p, owner)
        if mode == "iq":
            return self._launch("session.start", mode, self._iq, p, owner,
                                GAIN_TIMEOUT if switch(p, "auto_gain") else START_TIMEOUT)
        raise BridgeError("bad_request", "mode must be 'sweep' or 'iq'")

    # ---------------------------------------------------------------- runs
    def run_start(self, p: dict[str, Any]) -> dict[str, Any]:
        """Recordings on a schedule, or one setting in steps (runs.py)."""
        if self.replay:
            raise BridgeError("unsupported", "a run needs a board")
        run = Run(self, p)
        with self._admit_lock:
            self._require_idle("run.start")
            self.run = run
        run.start()
        self._log(f"run: {run.count} {'recordings' if run.kind == 'record' else 'steps'}")
        return run.status()

    def run_stop(self) -> Wait:
        if self.run is None or not self.run.on:
            return self.run_status
        wait = self._end(2.0)

        def stopped() -> dict[str, Any]:
            wait()
            return self.run_status()
        return stopped

    def run_status(self) -> dict[str, Any]:
        return self.run.status() if self.run is not None else {"on": False}

    # what a run needs from here
    def end_session(self) -> None:
        self._end(2.0, run_too=False)()

    def run_over(self, run: Run) -> None:
        self.emit("run", run.status())
        self._log(f"run {run.ended if run.ended in ('done', 'stopped') else 'failed: ' + run.ended}"
                  f": {len(run.rows)} of {run.count}",
                  "info" if run.ended in ("done", "stopped") else "error")

    def room_for(self, rate: float, seconds: float) -> None:
        try:
            self.device.estimate(rate, seconds, self.record_dir)
        except Exception as e:
            raise BridgeError("environment", str(e)) from e

    def finished(self, path: str) -> dict[str, Any]:
        """The recording at `path`, as soon as its file is closed."""
        end = time.monotonic() + 10
        while (rec := self._last_rec) is None or rec.path != path:
            if time.monotonic() > end:
                raise BridgeError("environment", "the recording's file could not be closed")
            time.sleep(0.01)
        return rec.status(False)

    def measured(self, meter: ChannelMeter) -> dict[str, Any]:
        self._measure(meter)
        return meter.result()

    # ---------------------------------------------------------------- sweep
    def _sweep(self, dev: Any, job: Job, p: dict[str, Any]) -> None:
        f_min, f_max = number(p, "f_min", *FREQ, 88e6), number(p, "f_max", *FREQ, 108e6)
        if not f_min < f_max:
            raise BridgeError("bad_request", "f_min must be below f_max")
        bin_width = None if p.get("bin_width") is None else number(p, "bin_width", 2445, 5e6)
        f_min, f_max = f_min // 1e6 * 1e6, -(-f_max // 1e6) * 1e6   # whole MHz, outward
        ppm = _ppm(p)
        clock = 1 + ppm / 1e6       # the tool takes whole MHz only, so the names are corrected
        power = switch(p, "antenna_power")
        passes = dev.sweep_passes(f_min, f_max, bin_width=bin_width, bias_tee=power, **_gains(p))
        job.force = dev.end_child
        used: dict[str, Any] = dict(dev.last_params or {})   # after hackrfpy's checks and snapping
        settings: dict[str, Any] = {
            "mode": "sweep", "unit": "dB(hackrf_sweep)", "level_unit": "dBFS",
            "f_min": f_min, "f_max": f_max,
            "bin_width": used.get("bin_width"), "lna": used.get("lna"),
            "vga": used.get("vga"), "amp": bool(used.get("amp")), "ppm": ppm,
            "antenna_power": bool(used.get("bias_tee"))}
        try:
            # The first pass proves the board is there.
            fr = next(passes, None)
            if fr is None:
                raise RuntimeError("the sweep ended before any data")
            self._began(job, settings)
            job.started.set_result(settings)
            self._log(f"sweeping {f_min / 1e6:.0f}:{f_max / 1e6:.0f} MHz, lna {settings['lna']} "
                      f"vga {settings['vga']} amp {int(settings['amp'])}")
            due, seq, top = 0.0, 0, f_max
            while fr is not None:
                if job.stop.is_set():
                    return
                now, seq = time.time(), seq + 1
                # hackrf_sweep rounds the end up to a whole step, so the full
                # width is the widest pass seen. Skip a pass that is short or
                # has a hole in it, but count it.
                top = max(top, fr["stop"])
                whole = fr["contiguous"] and fr["start"] == f_min and fr["stop"] == top
                if now < due or not whole:
                    self.dropped += 1
                else:
                    due = now + 1.0 / self.fps
                    self._send(fr["level"], seq, start=fr["start"] * clock, stop=fr["stop"] * clock,
                               bin_width=fr["bin_width"])
                fr = next(passes, None)
        finally:
            passes.close()
        raise RuntimeError("sweep ended (child exited)")

    # ---------------------------------------------------------------- iq
    def _iq(self, dev: Any, job: Job, p: dict[str, Any]) -> None:
        center = number(p, "center", *FREQ, 98.1e6)
        rate = number(p, "sample_rate", 2e6, 20e6, 8e6)
        replay, scene = self.replay, nullcontext()
        if p.get("file") is not None:
            replay, scene, dev = self._recording(p)
        self._playing = replay is not None
        if replay:                                  # it is what it is, whatever was asked for
            center, rate = replay["center"], replay["sample_rate"]
        nfft, avg = integer(p, "fft_size", 256, 8192, 2048), integer(p, "avg", 1, 16, 4)
        if nfft & (nfft - 1):
            raise BridgeError("bad_request", f"fft_size must be a power of two, got {nfft}")
        window = choice(p, "window", WINDOWS, "hann")
        width = choice(p, "baseband_bw", C.BASEBAND_FILTER_BW_HZ, None)
        overlap = choice(p, "overlap", tuple(OVERLAPS), 0)
        detector = choice(p, "detector", ("average", "peak"), "average")
        ppm = 0.0 if replay else _ppm(p)            # a recording's frequency is right already
        power = switch(p, "antenna_power") and not replay
        dc, gains, found = switch(p, "dc"), _gains(p), None
        if switch(p, "auto_gain"):
            if replay:
                raise BridgeError("unsupported", "a recording's gain can't be changed")
            self._log("looking for a good gain")
            found = find_gain(dev, job, center, rate, gains["amp"],
                              lambda d: self.emit("gain", d), ppm=ppm, bias_tee=power)
            if found["status"] != "nothing":        # else keep what the person had
                gains.update(lna=found["lna"], vga=found["vga"])
            self._log(f"gain search: {found['status']}, lna {gains['lna']} vga {gains['vga']}, "
                      f"{found['tries']} tries")
        with scene:
            rx, source, blocks, first = patiently(
                job, lambda: self._open_receiver(dev, job, center, rate, {
                    **gains, "baseband_bw": width, "ppm": ppm, "bias_tee": power}))
        recorded: list[Recorder] = []
        peak: PeakTap | None = None
        try:
            used: dict[str, Any] = dict(dev.last_params or {})
            source.sample_rate = rate = float(used.get("sample_rate", rate))
            source.center_freq = center = float(used.get("freq", center))
            settings: dict[str, Any] = {
                "mode": "iq", "unit": "dBFS", "level_unit": "dBFS", "center": center,
                "sample_rate": rate, "lna": used.get("lna"), "vga": used.get("vga"),
                "amp": bool(used.get("amp")), "baseband_bw": used.get("baseband_bw"),
                "antenna_power": bool(used.get("bias_tee")),
                "filter": width,                        # what was asked for; None: to fit the rate
                "fft_size": nfft, "avg": avg,
                "overlap": overlap, "detector": detector,
                "window": window, "rbw": noise_width(window) * rate / nfft, "ppm": ppm,
                "auto_gain": found, "replay": replay}
            if replay:                              # the gains it was made with aren't known here
                settings.update(lna=None, vga=None, amp=None)
            self._dc.on = dc

            def show(level: np.ndarray, share: float | None = None) -> None:
                self.dropped = spectrum.skipped if peak is None else peak.worker.lost
                # start and stop are the outer edges of the first and last bins. An
                # FFT's bins are centred on multiples of the bin width, so the
                # edges sit half a bin below that.
                bw = rate / nfft
                self._send(level, self.seq + 1, start=center - rate / 2 - bw / 2,
                           stop=center + rate / 2 - bw / 2, bin_width=bw,
                           rbw=settings["rbw"], tuned_offset=0, dc_removed=self._dc.on,
                           **({} if share is None else {"share": round(share, 3)}))

            def record(block: np.ndarray) -> None:
                self._record(block, recorded)

            def latest(block: np.ndarray) -> None:
                self._latest = block

            spectrum = SpectrumTap(nfft, avg, self.fps, rate, show, window, overlap)
            if detector == "peak":
                peak = PeakTap(nfft, self.fps, rate, window, overlap, show, lambda e: self._log(
                    f"the spectrum stopped: {type(e).__name__}: {e}", "error"))
            self._health = HealthTap(rate, lambda h: self.emit("health", clean(h)))
            self._pipeline = build(source, record=record, latest=latest, listen=self._listen,
                                   health=self._health, dc=self._dc, spectrum=peak or spectrum)
            self._latest = first
            self._recordable = True                 # before anyone can hear that we began
            self._began(job, settings)
            job.started.set_result(settings)
            self._log(f"playing {replay['name']}" if replay else
                      f"receiving {center / 1e6:g} MHz at {rate / 1e6:g} Msps, "
                      f"lna {settings['lna']} vga {settings['vga']} amp {int(gains['amp'])}")
            if rate > 10e6 and not replay:
                self._log("above 10 Msps many computers lose samples; a recording's sidecar "
                          "says how often, once the session ends", "warn")
            self._pipeline.process_block(first)
            while not job.stop.is_set():
                block = next(blocks, None)
                if block is None:
                    raise RuntimeError("receive stream ended (child exited)")
                self._pipeline.process_block(block)
        finally:
            if peak is not None:
                peak.stop()
            rx.close()                              # at once: a gap here counts as an overrun
            self._end_recording()
            self._report_overruns(rx.transfer_stats, recorded)

    def _recording(self, p: dict[str, Any]) -> tuple[dict[str, Any], Any, Board]:
        """Device thread: what it takes to play one from the recordings folder."""
        if not isinstance(p["file"], str):
            raise BridgeError("bad_request", "file must be the name of a recording")
        try:
            path, about = find(self.record_dir, p["file"])
        except (OSError, ValueError) as e:
            raise BridgeError("bad_request", str(e)) from e
        start = number(p, "from", 0, 1e6, 0) % about["seconds"]
        if self._player is None:
            self._player = Board(tools_dir=make_tools_dir())
        about = {k: about[k] for k in ("name", "center", "sample_rate", "seconds")}
        return ({**about, "from": round(start, 3)},
                playing(path, int(start * about["sample_rate"])), self._player)

    def recordings(self) -> dict[str, Any]:
        try:
            return {"folder": os.path.abspath(self.record_dir),
                    "recordings": recordings(self.record_dir),
                    "others": candidates(self.record_dir)}
        except OSError as e:
            raise BridgeError("environment", f"can't read the recordings folder: {e}") from e

    def recording_overview(self, name: Any, start: float, seconds: float, rows: int, bins: int
                           ) -> bytes:
        try:
            path, a = find(self.record_dir, name)
            level, covers, every = overview(path, a["sample_rate"], start, seconds, rows, bins)
        except ValueError as e:
            raise BridgeError("bad_request", str(e)) from e
        except OSError as e:
            raise BridgeError("environment", f"can't read the recording: {e}") from e
        return pack_frame({"kind": "file", "offset": 0, "bytes": level.size, "name": a["name"],
                           "rows": len(level), "bins": bins,
                           "from": start, "seconds": covers, "every": every,
                           "center": a["center"], "sample_rate": a["sample_rate"]}, packed(level))

    def recording_labels(self, name: Any, p: dict[str, Any] | None = None) -> dict[str, Any]:
        """The labels of one; first add or take away what p says."""
        try:
            path, a = find(self.record_dir, name)
            for rec in (self._rec, *([] if self._trigger is None else [self._trigger.writing])):
                if rec is not None and os.path.basename(rec.path) == name:
                    raise BridgeError("busy", "it is still being recorded")
            if p is not None:
                labels.change(path, a, p)
            return {"labels": labels.of(path, a["sample_rate"], os.path.getsize(path) // 2)}
        except ValueError as e:
            raise BridgeError("bad_request", str(e)) from e
        except OSError as e:
            raise BridgeError("environment", f"can't change its sidecar: {e}") from e

    def recording_import(self, p: dict[str, Any]) -> dict[str, Any]:
        try:
            return {"name": bring_in(self.record_dir, p, lambda: self.closing)}
        except OSError as e:
            raise BridgeError("environment", f"can't bring it in: {e}") from e

    def logs(self) -> dict[str, Any]:
        """What the monitor wrote. The one it is writing now has `writing`."""
        mon = self._monitor
        now = os.path.basename(mon.log.path) if mon is not None and mon.log is not None else ""
        try:
            found = packetlog.logs(self.record_dir)
        except OSError as e:
            raise BridgeError("environment", f"can't read the recordings folder: {e}") from e
        return {"folder": os.path.abspath(self.record_dir),
                "logs": [{**a, "writing": a["name"] == now} for a in found]}

    def log_read(self, name: str, offset: int, length: int) -> bytes:
        try:
            data = packetlog.read(self.record_dir, name, offset, length)
        except ValueError as e:
            raise BridgeError("bad_request", str(e)) from e
        except OSError as e:
            raise BridgeError("environment", f"can't read the log: {e}") from e
        return pack_frame({"kind": "file", "offset": offset, "bytes": len(data)}, data)

    @staticmethod
    def _open_receiver(dev: Any, job: Job, center: float, rate: float,
                       gains: dict[str, Any]) -> tuple[Any, HackRFSource, Any, np.ndarray]:
        """Open the stream and read its first block, which proves the board is there."""
        rx = dev.open_receiver(center, rate, buffer_stats=True, **gains)
        job.force = rx.stop
        try:
            source = HackRFSource(rx, rate, center)
            blocks = source.blocks()
            first = next(blocks, None)
            if first is None:
                raise RuntimeError("receive stream ended before any data")
        except BaseException:
            rx.close()
            raise
        return rx, source, blocks, first

    def _report_overruns(self, stats: dict[str, Any] | None, recorded: list[Recorder]) -> None:
        # The board only reports these when the stream ends, so they are for
        # the whole session, not for one recording in it. None means unknown.
        lost = stats.get("overruns") if stats else None
        if lost is None:
            return
        # One can be nothing worse than the moment between the last read and the
        # close, when nothing reads the pipe.
        if lost > 1:
            self._log(f"the board overran {lost} times this session: some samples were lost. "
                      "Try a lower sample rate.", "warn")
        for rec in recorded:
            rec.write_sidecar(session_overruns=lost)

    def set_dc(self, on: bool) -> dict[str, Any]:
        """Turn DC removal on or off without restarting. Recordings stay raw."""
        self._require_iq("iq.dc")
        self._dc.on = bool(on)
        return {"dc_removed": self._dc.on}

    def _require_iq(self, what: str) -> None:
        if self.state != "iq":
            raise BridgeError("busy", f"{what} needs a running IQ session")

    def snapshot(self, count: int) -> bytes:
        self._require_iq("iq.snapshot")
        iq = self._latest
        if iq is None:
            raise BridgeError("busy", "the IQ session just ended")
        iq = iq[-min(max(count, 256), 65536):]
        return pack_frame({"kind": "iq", "seq": self.seq, "t": time.time(),
                           "center": self.settings["center"],
                           "sample_rate": self.settings["sample_rate"], "count": len(iq),
                           "mean_dbfs": clean(power_dbfs(iq)), "tuned_offset": 0,
                           "settings": self.settings}, encode_iq(iq))

    def _send(self, level: np.ndarray, seq: int, **header: Any) -> None:
        now = time.time()
        self.seq = seq
        self._sent.append(now)
        self.send_spectrum(spectrum_frame(level, settings=self.settings, seq=seq, t=now,
                                        dropped=self.dropped, **header))

    # ---------------------------------------------------------------- recording
    def record_start(self, max_seconds: float, details: dict[str, Any] | None = None,
                     tag: str = "") -> dict[str, Any]:
        self._require_iq("record.start")
        if self._playing:
            raise BridgeError("unsupported", "this is a recording already")
        # arithmetic and a free-space check only: no board involved
        try:
            est = self.device.estimate(self.settings["sample_rate"], max_seconds, self.record_dir)
        except Exception as e:
            raise BridgeError("environment", str(e)) from e
        with self._rec_lock:
            # The session closes this under the same lock, so a recording can
            # never slip past its end and into the next one.
            if not self._recordable:
                raise BridgeError("busy", "the IQ session just ended")
            if self._rec is not None or self._trigger is not None:
                raise BridgeError("busy", "already recording" if self._rec is not None else
                                  "it is waiting for a signal to record; stop that first")
            try:
                self._rec = rec = Recorder(
                    self.record_dir, self.settings, max_seconds,
                    about.for_sigmf(self._completed(details)), tag)
            except OSError as e:
                raise BridgeError("environment", f"can't write there: {e}") from e
            self._rec_told = time.monotonic()
        self.emit("record", rec.status(True))
        self._log(f"recording to {rec.path} (at most {max_seconds:.0f} s, "
                  f"~{est['total_bytes'] / 1e6:.0f} MB)")
        return rec.status(True)

    # ---------------------------------------------------------------- only while something is sent
    def trigger_start(self, p: dict[str, Any], details: dict[str, Any] | None = None
                      ) -> dict[str, Any]:
        self._require_iq("trigger.start")
        if self._playing:
            raise BridgeError("unsupported", "this is a recording already")
        rate, center = self.settings["sample_rate"], self.settings["center"]
        want = trigger.wanted(p, rate, center)

        def begin() -> Recorder:
            self.room_for(rate, want["max_seconds"])
            rec = Recorder(self.record_dir, self.settings, want["max_seconds"],
                           about.for_sigmf(self._completed(details)), "-trigger")
            self._triggered.append(rec)
            return rec

        def end(rec: Recorder, start: int, stop: int) -> None:
            rec.close()
            half = want["width"] / 2
            try:
                labels.add(rec.path, start, stop - start, "signal", "found by the level trigger",
                           want["freq"] - half, want["freq"] + half)
            except (OSError, ValueError) as e:      # the recording is worth more than its label
                self._log(f"{rec.path} has no label: {e}", "warn")
            self._log(f"recorded {rec.samples / rate:.1f} s of a signal → {rec.path}")

        def failed(e: Exception) -> None:
            self._log(f"the trigger stopped: {type(e).__name__}: {e}", "error")
            self._trigger_over = "it failed"
        with self._rec_lock:
            if not self._recordable:
                raise BridgeError("busy", "the IQ session just ended")
            if self._rec is not None or self._trigger is not None:
                raise BridgeError("busy", "already recording")
            self._trigger_over = ""
            self._trigger = it = trigger.Trigger(rate, center, want, begin=begin, end=end,
                                                 fail=failed)
        self._log(f"waiting for a signal at {want['freq'] / 1e6:g} MHz, "
                  f"{want['above']:g} dB above the noise")
        self.emit("trigger", it.status())
        return it.status()

    def trigger_status(self) -> dict[str, Any]:
        it = self._trigger
        return {"on": False} if it is None else it.status()

    def trigger_stop(self, why: str = "stopped") -> dict[str, Any]:
        with self._rec_lock:                        # _feed holds it while a block is worked on
            it, self._trigger = self._trigger, None
            if it is None:
                return {"on": False}
            try:
                it.finish()
            except (OSError, ValueError, BridgeError) as e:
                self._log(f"the last recording may not be complete: {e}", "error")
        d = {"on": False, "recorded": it.recorded, "why": why}
        self.emit("trigger", d)
        self._log(f"the trigger ended ({why}): {it.recorded} recorded")
        return d

    def _feed(self, block: np.ndarray, recorded: list[Recorder]) -> None:
        """Device thread: a block for the trigger."""
        why = ""
        with self._rec_lock:
            it = self._trigger
            if it is None:
                return
            before = (it.recorded, it.status()["recording"])
            try:
                it.push(block)
            except (OSError, ValueError, BridgeError) as e:     # a full disk: not the view
                self._log(f"the trigger stopped: {e}", "error")
                why = "it failed"
            why = why or self._trigger_over or it.over
            recorded += self._triggered
            self._triggered.clear()
        now = time.monotonic()
        if why:
            self.trigger_stop(why)
        elif now - self._rec_told >= 1.0 or before != (it.recorded, it.status()["recording"]):
            self._rec_told = now
            self.emit("trigger", it.status())

    def _record(self, block: np.ndarray, recorded: list[Recorder]) -> None:
        self._feed(block, recorded)
        rec = self._rec
        if rec is None:
            return
        if rec not in recorded:
            recorded.append(rec)
        try:
            rec.write(block)
        except OSError as e:                        # disk full: lose the recording, not the view
            self.record_stop()
            self._log(f"recording stopped: {e}", "error")
            return
        if rec.full:
            self.record_stop()
        elif time.monotonic() - self._rec_told >= 1.0:
            self._rec_told = time.monotonic()
            self.emit("record", rec.status(True))

    def _end_recording(self) -> None:
        with self._rec_lock, self._listen_lock:
            self._recordable = False
        self.record_stop()
        self.trigger_stop("the session ended")

    def record_stop(self) -> dict[str, Any]:
        with self._rec_lock:
            rec, self._rec = self._rec, None
        if rec is None:
            return {"active": False}
        try:
            rec.close()
        except OSError as e:
            self._log(f"closing {rec.path}: {e}", "error")
        self._last_rec = rec
        d = rec.status(False)
        self.emit("record", d)
        self._log(f"recorded {d['bytes'] / 1e6:.1f} MB ({d['seconds']:.1f} s) → {rec.path}")
        return d

    def _completed(self, details: dict[str, Any] | None) -> dict[str, Any] | None:
        return None if details is None else about.complete(details, self.settings, self.health())

    def recording_details(self, name: str) -> dict[str, Any]:
        """What one of recordings() was made with, as far as its sidecar says."""
        try:
            path = where(self.record_dir, name)
        except ValueError as e:
            raise BridgeError("bad_request", str(e)) from e
        try:
            return about.of_recording(path)
        except (OSError, ValueError, AttributeError, RecursionError) as e:
            raise BridgeError("environment", f"can't read its sidecar: {e}") from e

    # ---------------------------------------------------------------- the clock
    def offset(self, freq: float, kind: str) -> dict[str, Any]:
        """How far from `freq` a signal is that should be there. Nothing is changed."""
        self._require_iq("iq.offset")
        if self.run is not None and self.run.on:
            raise BridgeError("busy", "iq.offset: a run is going on")
        meter = OffsetMeter(self.settings["sample_rate"], self.settings["center"], freq, kind)
        ppm = self.settings["ppm"]
        self._measure(meter)
        found = meter.result()
        return {**found, "freq": freq, "ppm": round(ppm + found["ppm"], 2)}

    def _measure(self, meter: Meter) -> None:
        self._meter = meter
        try:
            while not meter.ready.wait(0.2):
                if self.state != "iq" or self._meter is not meter:
                    raise BridgeError("busy", self._last_err or "the measurement was cut short")
        finally:
            if self._meter is meter:
                self._meter = None

    def _last_recording(self) -> Recorder:
        if self._last_rec is None:
            raise BridgeError("bad_request", "there is no finished recording yet")
        return self._last_rec

    def record_meta(self) -> dict[str, Any]:
        """The last finished recording: its name, size and SigMF sidecar."""
        rec = self._last_recording()
        try:
            return {"name": os.path.splitext(os.path.basename(rec.path))[0], "path": rec.path,
                    "bytes": os.path.getsize(rec.path), "meta": rec.read_sidecar()}
        except (OSError, ValueError) as e:
            raise BridgeError("environment", f"can't read the recording: {e}") from e

    def record_read(self, offset: int, length: int) -> bytes:
        """Part of the last finished recording, as a frame. Never any other file."""
        rec = self._last_recording()
        try:
            with open(rec.path, "rb") as fh:
                fh.seek(offset)
                data = fh.read(length)
        except OSError as e:
            raise BridgeError("environment", f"can't read the recording: {e}") from e
        return pack_frame({"kind": "file", "offset": offset, "bytes": len(data)}, data)

    def record_status(self) -> dict[str, Any]:
        rec = self._rec
        return rec.status(True) if rec is not None else {"active": False}

    # ---------------------------------------------------------------- listening
    def audio_start(self, p: dict[str, Any], owner: object = None) -> dict[str, Any]:
        """Listen to a channel, or change to another one. Nothing restarts."""
        self._require_iq("audio.start")
        rate, center = self.settings["sample_rate"], self.settings["center"]
        want = wanted(p, rate, center)
        with self._listen_lock:
            if not self._recordable:                # true exactly while samples are coming in
                raise BridgeError("busy", "the IQ session just ended")
            if self._listening and self._listener is not None:
                if owner is not self._listen_owner:
                    raise BridgeError("busy", "another page is listening")
                self._listener.tune(want)
            else:
                self._listener = Listener(rate, center, want, fail=self._listening_failed,
                                          moved=self._scan_moved,
                                          send=lambda data: self.send_to(owner, data))
                self._listen_owner, self._listening = owner, True
                self._heard_in = self.settings
        if getattr(owner, "gone", False):           # the page closed while this was waiting
            self.left(owner)
        d = self.audio_status()
        self.emit("audio", d)
        return d

    def audio_status(self) -> dict[str, Any]:
        lis = self._listener
        return lis.status() if self._listening and lis is not None else {"on": False}

    def audio_next(self) -> dict[str, Any]:
        lis = self._listener
        if not self._listening or lis is None or not lis.skip():
            raise BridgeError("bad_request", "no scan is running")
        return self._scan_moved()

    def _scan_moved(self) -> dict[str, Any]:
        d = self.audio_status()
        self.emit("audio", d)
        return d

    def audio_stop(self) -> dict[str, Any]:
        self._end_listening()
        return {"on": False}

    def audio_save(self, seconds: float,
                   details: dict[str, Any] | None = None) -> dict[str, Any]:
        """Also after listening has stopped, until it starts again."""
        lis = self._listener
        if lis is None:
            raise BridgeError("bad_request", "nothing has been heard yet")
        try:
            d = lis.save(self.record_dir, seconds)
            if details is not None:
                about.into_wav(d["path"], about.complete(
                    details, {**self._heard_in, "audio": lis.want}, self.health()))
                d["bytes"] = os.path.getsize(d["path"])
        except OSError as e:
            raise BridgeError("environment", f"can't write there: {e}") from e
        self._log(f"saved {d['seconds']:g} s of sound → {d['path']}")
        return d

    def _listen(self, block: np.ndarray) -> None:
        meter = self._meter
        if meter is not None:
            meter(block)
        lis = self._listener
        if self._listening and lis is not None:
            lis.worker.push(block)
        mon = self._monitor
        if mon is not None:
            mon.worker.push(block)
        self._zooms.push(block)

    def _end_listening(self) -> None:
        with self._listen_lock:
            was, self._listening, self._listen_owner = self._listening, False, None
            if was and self._listener is not None:
                self._listener.worker.stop()
        if was:
            self.emit("audio", {"on": False})

    def _listening_failed(self, e: Exception) -> None:
        if self._listener is None or not self._listener.worker.here:
            return                                  # it was replaced meanwhile
        self._log(f"listening stopped: {type(e).__name__}: {e}", "error")
        self._end_listening()

    # ---------------------------------------------------------------- one channel from close by
    def zoom_start(self, p: dict[str, Any], owner: object = None) -> dict[str, Any]:
        """Frames of one channel for this page. Again: another one."""
        self._require_iq("zoom.start")
        rate, center = self.settings["sample_rate"], self.settings["center"]
        want = closer(p, rate, center)
        with self._listen_lock:
            if not self._recordable:
                raise BridgeError("busy", "the IQ session just ended")

            def failed(e: Exception) -> None:
                self._log(f"the channel view stopped: {type(e).__name__}: {e}", "error")
            self._zooms.put(owner, Zoom(rate, center, want, fail=failed,
                                        send=lambda data: self.send_to(owner, data)))
        if getattr(owner, "gone", False):
            self._zooms.drop(owner)
        return {"on": True, **want}

    def zoom_stop(self, owner: object = None) -> dict[str, Any]:
        self._zooms.drop(owner)
        return {"on": False}

    # ---------------------------------------------------------------- monitor
    def monitor_start(self, p: dict[str, Any]) -> dict[str, Any]:
        """List every burst in the span. Again: with other settings."""
        self._require_iq("monitor.start")
        decode = p.get("decode", "bursts")
        if decode != "bursts" and decode not in DECODERS:
            raise BridgeError("bad_request", f"decode must be 'bursts' or one of {list(DECODERS)}")
        want = {"decode": decode, "above": number(p, "above", 6, 60, 12),
                "gap_ms": number(p, "gap_ms", 0.5, 500, 5),
                "freq": None if p.get("freq") is None else number(p, "freq", *FREQ),
                "width": number(p, "width", 125e3, 500e3, 250e3), "sf": integer(p, "sf", 0, 12, 0),
                "text": switch(p, "text"), "log": switch(p, "log"), "resume": switch(p, "resume"),
                "spreadsheet_safe": switch(p, "spreadsheet_safe", True),
                "f_min": None if p.get("f_min") is None else number(p, "f_min", *FREQ),
                "f_max": None if p.get("f_max") is None else number(p, "f_max", *FREQ)}
        if (want["f_min"] or 0) >= (want["f_max"] or 1e12):
            raise BridgeError("bad_request", "f_min must be below f_max")
        if want["width"] not in (125e3, 250e3, 500e3) or 0 < want["sf"] < 7:
            raise BridgeError("bad_request", "LoRa: width is 125, 250 or 500 kHz, sf is 7 to 12 "
                                             "or 0 for any")
        details = about.given(p)
        with self._listen_lock:
            if not self._recordable:
                raise BridgeError("busy", "the IQ session just ended")
            center, half = self.settings["center"], self.settings["sample_rate"] / 2
            if (want["f_min"] or 0) > center + half or (want["f_max"] or 1e12) < center - half:
                raise BridgeError("bad_request", "nothing between f_min and f_max is in the span")
            new = Monitor(self.settings["sample_rate"], center, want, folder=self.record_dir,
                          tell=lambda kind, d: self.emit(kind, clean(d)),
                          fail=self._monitor_failed,
                          before=self._monitored.get(decode) if want["resume"] else None,
                          details=self._completed(details))
            self._monitored[decode] = new.kept
            if self._monitor is not None:
                self._monitor.stop()
            self._monitor = new
        d = self.monitor_status()
        self.emit("monitor", d)
        return d

    def monitor_status(self) -> dict[str, Any]:
        mon = self._monitor
        if mon is None:
            return {"on": False}
        return {"on": True, **mon.want, "log": mon.log.status() if mon.log is not None else None}

    def monitor_stop(self) -> dict[str, Any]:
        with self._listen_lock:
            was, self._monitor = self._monitor, None
            if was is not None:
                was.stop()
        if was is not None:
            self.emit("monitor", {"on": False})
        return {"on": False}

    def _monitor_failed(self, e: Exception) -> None:
        if self._monitor is None or not self._monitor.worker.here:
            return                                  # it was replaced meanwhile
        self._log(f"monitoring stopped: {type(e).__name__}: {e}", "error")
        self.monitor_stop()

    # ---------------------------------------------------------------- transmit
    def tx_tone(self, p: dict[str, Any], owner: object = None) -> Wait:
        """A steady carrier, which hackrf_transfer makes itself."""
        self._may_transmit(p, "tx.tone", owner)
        # Everything is checked here, before a job exists. The frequency and
        # duration have no defaults: transmitting is never a guess.
        rate = number(p, "sample_rate", 2e6, 20e6, 2e6)
        amplitude = integer(p, "amplitude", 0, 127, 64)
        was = self.limits.version
        want = {**self._on_air(p, 0, 0), "duration": number(p, "duration", 0.1,
                                                            self.limits.max_seconds)}
        self.limits.check(want["freq"], want["freq"], want["txvga"], want["amp"], want["duration"])

        def start(dev: Any) -> Any:
            return dev.transmit_cw(want["freq"], rate, amplitude=amplitude, txvga=want["txvga"],
                                   amp=want["amp"], ppm=want["ppm"])

        def send(dev: Any, job: Job, p: dict[str, Any]) -> None:
            self._still_allowed(was)
            self._send_it(dev, job, p)
        return self._launch("tx.tone", "tx", send, {
            **want, "start": start, "amplitude": amplitude, "made": {"kind": "tone"}}, owner)

    def newest(self, owner: object, what: str) -> Callable[[], bool]:
        """Called in the order the calls came in. Says later whether that one is not wanted
        any more: the page has asked for another one, or is gone, or the bridge ends."""
        mine = self._asked[owner, what] = object()
        return lambda: self.closing or self._asked.get((owner, what)) is not mine

    def tx_prepare(self, p: dict[str, Any], owner: object = None,
                   given_up: Callable[[], bool] = lambda: False) -> dict[str, Any]:
        """Make the file that tx.send sends, and show what is in it. Nothing is sent."""
        if not self.tx_unlock:
            raise BridgeError("not_allowed", "this bridge can't transmit (--no-tx, or macOS)")
        return self._keep(owner, Prepared(self._shelf.folder, self.record_dir, p,
                                          self.limits.max_seconds, given_up))

    def tx_sequence(self, p: dict[str, Any], owner: object = None,
                    given_up: Callable[[], bool] = lambda: False) -> dict[str, Any]:
        """The same for several signals that follow each other. Nothing is sent."""
        if not self.tx_unlock:
            raise BridgeError("not_allowed", "this bridge can't transmit (--no-tx, or macOS)")
        return self._keep(owner, Plan(self._shelf.folder, self.record_dir, p,
                                      self.limits.max_seconds, given_up))

    def _keep(self, owner: object, made: Prepared | Plan) -> dict[str, Any]:
        if getattr(owner, "gone", False):
            made.drop()
        else:
            self._shelf.put(owner, made)
        return made.about()

    def tx_identify(self, p: dict[str, Any], owner: object = None) -> dict[str, Any]:
        """What is recognised in what was prepared. For the person who decides, not for a rule."""
        it = self._shelf.get(owner, p.get("id"))
        if isinstance(it, Plan):
            raise BridgeError("bad_request", "only one signal at a time can be looked through")
        return it.identify()

    def tx_send(self, p: dict[str, Any], owner: object = None) -> Wait:
        """Send what tx.prepare made for this page."""
        self._may_transmit(p, "tx.send", owner)
        it, was = self._shelf.get(owner, p.get("id")), self.limits.version
        body, ready = ((self._send_all, self._planned(it, p)) if isinstance(it, Plan) else
                       (self._send_it, self._ready(it, p)))

        def send(dev: Any, job: Job, p: dict[str, Any]) -> None:
            try:
                self._still_allowed(was)
                body(dev, job, p)
            finally:
                it.release()
        it.hold()                                   # another prepare must not take the file away
        try:
            return self._launch("tx.send", "tx", send, ready, owner)
        except BaseException:
            it.release()
            raise

    def _planned(self, plan: Plan, p: dict[str, Any]) -> dict[str, Any]:
        """Every signal of it has passed the limits before the first one goes out."""
        if plan.seconds > self.limits.max_seconds:
            raise BridgeError("not_allowed", f"together that is {plan.seconds:.0f} s on air, above "
                              f"the limit of {self.limits.max_seconds:g} s")
        parts = []
        for i, (it, item) in enumerate(zip(plan.of, plan.items, strict=True)):
            try:
                parts.append(self._ready(it, {
                    "freq": item.get("freq"), "txvga": item.get("txvga"),
                    "amp": item.get("amp", False), "duration": item.get("seconds"),
                    **{k: p[k] for k in ("ppm", "details") if k in p}}))
            except BridgeError as e:
                raise BridgeError(e.code, f"signal {i + 1}: {e.message}", e.detail) from e
        return {"parts": parts, "times": plan.times, "gap": plan.gap}

    def _ready(self, it: Prepared, p: dict[str, Any]) -> dict[str, Any]:
        """What _send_it needs. Raises if it must not be sent like this."""
        want = self._on_air(p, it.lo, it.hi)
        reach = want["freq"] + it.lo, want["freq"] + it.hi
        faint = want["freq"] + it.faint[0], want["freq"] + it.faint[1]
        if it.once:
            self.limits.check(*reach, want["txvga"], want["amp"], it.seconds, faint)
            want["duration"] = it.seconds + LAUNCH      # what follows is silence
        else:
            want["duration"] = number(p, "duration", 0.1, self.limits.max_seconds)
            self.limits.check(*reach, want["txvga"], want["amp"], want["duration"], faint)

        def start(dev: Any) -> Any:
            # repeat, also for once: only then is there a handle that can stop it at once
            return dev.transmit(want["freq"], it.rate, it.path, txvga=want["txvga"],
                                amp=want["amp"], ppm=want["ppm"], repeat=True)
        return {**want, "start": start, "amplitude": it.made.get("amplitude"),
                "made": {**it.made, "once": it.once, "pause": it.pause}}

    def _still_allowed(self, was: int) -> None:
        """From here on set_limits() has to wait. Before, it could come in between."""
        if self.limits.version != was:
            raise BridgeError("busy", "the limits have just been changed: try again")

    def _may_transmit(self, p: dict[str, Any], what: str, owner: object) -> None:
        if owner not in self._tx_pages:
            raise BridgeError("not_allowed", "transmit is locked: enable it first (tx.enable)")
        if p.get("confirm") is not True:
            raise BridgeError("not_allowed", f"{what} needs confirm: true")

    def _on_air(self, p: dict[str, Any], lo: float, hi: float) -> dict[str, Any]:
        freq = number(p, "freq", *FREQ)
        if freq + lo < FREQ[0] or freq + hi > FREQ[1]:
            raise BridgeError("bad_request", "part of it would be outside 1 MHz to 6 GHz")
        return {"freq": freq, "txvga": integer(p, "txvga", 0, C.TXVGA_GAIN[1], 0),
                "amp": switch(p, "amp"), "ppm": _ppm(p), "details": about.given(p)}

    def set_limits(self, p: dict[str, Any]) -> dict[str, Any]:
        """What pages may send from now on. bridge/.env goes further than any of them."""
        with self._admit_lock:
            job = self._job
            if job is not None and job.mode == "tx":
                raise BridgeError("busy", "not while transmitting")
            d = self.limits.set(p)
        self.emit("tx_limits", d)
        self._log("transmit limits changed by a page", "warn")
        return d

    def _send_all(self, dev: Any, job: Job, p: dict[str, Any]) -> None:
        many = len(p["parts"]) * p["times"]
        for i in range(many):
            if i and job.stop.wait(p["gap"]):
                return
            self._send_it(dev, job, {**p["parts"][i % len(p["parts"])], "place": [i + 1, many]})
            if job.stop.is_set():
                return

    def _send_it(self, dev: Any, job: Job, p: dict[str, Any]) -> None:
        dev.set_mode("tx")
        try:
            for last in [False] * (BUSY_TRIES - 1) + [True]:
                if job.stop.is_set():
                    raise BridgeError("busy", "stopped before it began")
                p["announced"] = False
                error = self._transmit(dev, job, p)
                if error is None:
                    return
                if last or p["announced"] or not is_busy(error):
                    raise RuntimeError(error)
                job.stop.wait(0.25)
        finally:
            dev.set_mode("rx")

    def _transmit(self, dev: Any, job: Job, p: dict[str, Any]) -> str | None:
        """One attempt, start to finish. None if it ended as it should, else the reason."""
        # No duration here on purpose: with one, hackrfpy blocks until it is over
        # and returns nothing that could stop it.
        handle = p["start"](dev)
        launched, wall = time.monotonic(), time.time()
        end = launched + p["duration"]
        job.force = handle.stop
        s: dict[str, Any] = {}
        died = False
        try:
            used: dict[str, Any] = dict(dev.last_params or {})
            s = {"mode": "tx", "freq": round(float(used.get("freq", 0))),
                 "ppm": p["ppm"], "sample_rate": used.get("sample_rate"),
                 "txvga": used.get("txvga"), "amplitude": p["amplitude"],
                 "amp": bool(used.get("amp")), "duration": round(p["duration"], 3),
                 "signal": p["made"], **({"place": p["place"]} if "place" in p else {})}
            # Say "on air" from the moment it could be. The reply waits a little
            # longer, for a child that is going to fail to have failed.
            self._began(job, s)
            told = 0.0
            while (left := end - time.monotonic()) > 0 and handle.is_alive():
                now = time.monotonic()
                if now - told >= 1.0:
                    told = now
                    self.emit("tx", {"on": True, "freq": s["freq"], "seconds_left": round(left, 1),
                                     **({"place": s["place"]} if "place" in s else {})})
                if now - launched >= TX_SETTLE and not p["announced"]:
                    self._announce_tone(job, s, p)
                if job.stop.wait(min(0.05, left)):
                    break
            died = not handle.is_alive() and not job.stop.is_set()
        finally:
            _, err, rc = handle.stop()
            self.emit("tx", {"on": False})
            if s and (p["announced"] or not died):
                self._note_sent(wall, time.monotonic() - launched, s, p["details"], "failed" if died
                                else "stopped" if job.stop.is_set() else "done")
        if died:
            return (err.decode(errors="replace").strip()
                    or f"hackrf_transfer ended early (code {rc})")
        if not p["announced"]:                      # over before the settling time
            if job.stop.is_set():
                raise RuntimeError("stopped")       # _run says so in the reply
            self._announce_tone(job, s, p)
        return None

    def _announce_tone(self, job: Job, s: dict[str, Any], p: dict[str, Any]) -> None:
        p["announced"] = True
        if not job.started.done():                  # it is, from the second of a sequence on
            job.started.set_result(s)
        self._log(f"TRANSMITTING {s['signal']['kind']} at {s['freq'] / 1e6:.4f} MHz, "
                  f"txvga {s['txvga']} amplitude {s['amplitude']} amp {int(s['amp'])}, "
                  f"at most {s['duration']:g} s", "warn")

    def _note_sent(self, t: float, seconds: float, s: dict[str, Any],
                   details: dict[str, Any] | None, ended: str) -> None:
        try:
            self.sent.add(t, seconds, s, details, ended)
        except (OSError, ValueError) as e:
            self._log(f"the transmit log can't be written: {e}", "error")
        self.emit("tx_log", self.sent.status())


def _gains(p: dict[str, Any]) -> dict[str, Any]:
    return {"lna": integer(p, "lna", C.LNA_GAIN[0], C.LNA_GAIN[1], C.RECOMMENDED_LNA),
            "vga": integer(p, "vga", C.VGA_GAIN[0], C.VGA_GAIN[1], C.RECOMMENDED_VGA),
            "amp": switch(p, "amp")}


def _ppm(p: dict[str, Any]) -> float:
    """How many millionths the board's clock is too fast."""
    return number(p, "ppm", -100, 100, 0)


def _code_for(e: Exception) -> str:
    n, s = type(e).__name__, str(e).lower()
    if "busy" in s:
        return "device_busy"
    if "no hackrf" in s or ("not found" in s and "board" in s):
        return "device_missing"
    return {"HackRFValueError": "bad_request", "ValueError": "bad_request",
            "TypeError": "bad_request", "HackRFModeError": "not_allowed",
            "HackRFEnvironmentError": "environment",
            "HackRFDeviceError": "device_missing"}.get(n, "internal")
