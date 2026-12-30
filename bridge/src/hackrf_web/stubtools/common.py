"""What the stub tools share: the board, the signals, options and stopping."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import argparse
import atexit
import json
import math
import os
import signal
import sys
import time
from typing import IO, Any, Callable

from .orphan import follow_launcher

SERIAL = "0000000000000000f4ke0000deadbeef"

SIGNALS = [  # (centre Hz, level dBFS, kind, bandwidth Hz)
    (7.15e6, -34.0, "lsb", 3e3),         # two tones each, 700 and 1900 Hz
    (14.2e6, -34.0, "usb", 3e3),
    (98.1e6, -22.0, "wfm", 180e3),
    (103.7e6, -30.0, "wfm", 180e3),
    (101.3e6, -42.0, "wfm", 180e3),
    (433.92e6, -18.0, "ook", 20e3),
    (462.5625e6, -55.0, "nfm", 12.5e3),
    (868.3e6, -60.0, "nfm", 25e3),
    (915.2e6, -30.0, "pkt", 100e3),      # two packets every tenth of a second
    (1090e6, -25.0, "adsb", 2e6),        # three aircraft
    (2402e6, -30.0, "ble", 1e6),         # two devices, advertising
    (2.437e9, -48.0, "wide", 20e6),
]


def serials() -> list[str]:
    """One simulated board, or as many as HACKRF_WEB_STUB_BOARDS says."""
    n = int(os.environ.get("HACKRF_WEB_STUB_BOARDS", 1))
    return [SERIAL] + [f"{i:016x}f4ke0000cafe{i:04x}" for i in range(1, n)]


def keyed_on() -> bool:
    """Whether the on/off 433.92 MHz transmitter is on right now."""
    return math.sin(time.time() * 1.3) >= 0


def parser(tool: str) -> argparse.ArgumentParser:
    # Unlike the real tools, an unknown option is an error: if hackrfpy starts
    # passing something new, the tests should say so.
    ap = argparse.ArgumentParser(prog=tool, allow_abbrev=False)
    ap.add_argument("-d", dest="serial")
    return ap


_claim: IO[bytes] | None = None


def _place(name: str) -> str | None:
    folder = os.environ.get("HACKRF_WEB_STUB_DIR")
    return os.path.join(folder, name) if folder else None


def _claim_board() -> bool:
    """Only one program can have the board; the OS releases it when that one dies.

    With HACKRF_WEB_STUB_RELEASE it also stays claimed that many seconds after
    the previous program has gone, as a real one can.
    """
    global _claim
    lock, last = _place("board.lock"), _place("board.last")
    if lock is None or last is None:
        return True
    _claim = open(lock, "a+b")
    try:
        if os.name == "nt":
            import msvcrt
            _claim.seek(0)
            msvcrt.locking(_claim.fileno(), msvcrt.LK_NBLCK, 1)     # type: ignore[attr-defined,unused-ignore]
        else:
            import fcntl
            fcntl.flock(_claim, fcntl.LOCK_EX | fcntl.LOCK_NB)      # type: ignore[attr-defined,unused-ignore]
    except OSError:
        return False
    release = float(os.environ.get("HACKRF_WEB_STUB_RELEASE", 0))
    return not (release and os.path.exists(last) and time.time() - os.path.getmtime(last) < release)


def power(on: bool) -> None:
    """The antenna port's power, as a file. Like the real board's it stays on if the
    program is killed, until the next one closes the board properly."""
    place = _place("board.power")
    if place is None:
        return
    if on:
        with open(place, "w"):
            pass
    elif os.path.exists(place):
        os.remove(place)


def released() -> None:
    power(False)
    last = _place("board.last")
    if last is not None:
        with open(last, "w"):
            pass


def open_board(args: argparse.Namespace) -> None:
    follow_launcher()
    log = _place("argv.log")
    if log is not None:
        with open(log, "a") as fh:
            fh.write(json.dumps([os.path.basename(sys.argv[0]).removesuffix(".py"),
                                 *sys.argv[1:]]) + "\n")
    if not _claim_board():
        sys.stderr.write("hackrf_open() failed: Resource busy (-1000)\n")
        sys.exit(1)
    if args.serial and not any(s.endswith(args.serial) for s in serials()):
        sys.stderr.write("hackrf_open() failed: HackRF not found (-5)\n")
        sys.exit(1)
    if str(getattr(args, "p", None)) == "1":
        power(True)
        atexit.register(power, False)       # not run if it is killed


def on_interrupt(fn: Callable[[], None]) -> None:
    """Run fn and exit 0 on the interrupt hackrfpy sends, like the real tools."""
    def handler(*_: Any) -> None:
        fn()
        released()
        sys.stderr.flush()
        os._exit(0)
    for name in ("SIGINT", "SIGBREAK"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), handler)


class Unplug:
    """Fails like a pulled USB cable after HACKRF_WEB_STUB_UNPLUG_AFTER seconds,
    or goes silent without exiting after HACKRF_WEB_STUB_STALL_AFTER."""

    def __init__(self, tool: str) -> None:
        after = os.environ.get("HACKRF_WEB_STUB_UNPLUG_AFTER")
        self.tool, self.at = tool, time.monotonic() + float(after) if after else None
        stall = os.environ.get("HACKRF_WEB_STUB_STALL_AFTER")
        self.stall_at = time.monotonic() + float(stall) if stall else None

    def check(self) -> None:
        # Not ">": before Python 3.13 this clock moves in steps of 16 ms on Windows, so the
        # first look can come at the very time that was noted down.
        if self.at is not None and time.monotonic() >= self.at:
            sys.stderr.write(f"{self.tool}: LIBUSB_ERROR_NO_DEVICE (simulated)\n")
            sys.stderr.flush()
            os._exit(1)
        if self.stall_at is not None and time.monotonic() >= self.stall_at:
            end = time.monotonic() + 60
            while time.monotonic() < end:           # Windows can't interrupt one long sleep
                time.sleep(0.05)
            os._exit(1)


def write_all(fd: int, data: bytes | memoryview) -> None:
    view = memoryview(data)
    try:
        while view:
            view = view[os.write(fd, view[:262144]):]
    except OSError:                    # the reader went away
        os._exit(1)
