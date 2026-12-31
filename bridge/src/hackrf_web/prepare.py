"""What is going to be sent, as a file of its own, so that what was looked at is what goes out."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import itertools
import json
import os
import shutil
import tempfile
import threading
from collections.abc import Callable, Iterator
from typing import Any

import numpy as np

from .excerpt import Cut, faded
from .identify import identify
from .impair import Impairments
from .importer import find_other
from .params import BridgeError, integer, number, switch
from .pipeline import BLOCK
from .replay import find
from .signals import edges, look, make
from .sound import modulate

PIECE = 4_000_000               # samples at a time
TAIL = 3.0                      # seconds of silence after something that is sent once
MOST_ITEMS = 100                # in a sequence
LAUNCH = 1.5                    # seconds that starting hackrf_transfer may take
_ids = itertools.count(1)
_uses = threading.Lock()                        # who still needs which file


Pieces = Callable[[], Iterator[np.ndarray]]     # the samples from the beginning, in pieces


def _split(x: np.ndarray) -> Iterator[np.ndarray]:
    return (np.asarray(x[i:i + PIECE]) for i in range(0, len(x), PIECE))


def _codes(x: np.ndarray, scale: float) -> np.ndarray:
    pair = np.stack([x.real, x.imag], axis=1) * scale
    out: np.ndarray = np.clip(np.rint(pair), -127, 127).astype(np.int8).reshape(-1)
    return out


def _together(tops: list[dict[str, Any]], rate: float) -> dict[str, float]:
    """Where the signal is, from a look at each piece: the highest level at each frequency."""
    return edges(np.max([t["spectrum"] for t in tops], axis=0), rate)


class Prepared:
    """One file of int8 samples, and what a page is told about it.

    The samples are gone through more than once: to find their peak, and then to write them so
    that it is what was asked for. Only one channel of a recording is kept in between, because
    cutting it out takes long, and it is small.
    """

    def __init__(self, folder: str, record_dir: str, p: dict[str, Any], most: float,
                 given_up: Callable[[], bool] = lambda: False) -> None:
        self.id, self._held, self._given_up = next(_ids), 0, given_up
        self._go_on()
        self.path = os.path.join(folder, f"send-{self.id}.iq")
        self._raw = self.path + ".cf32"
        self.once, pause = switch(p, "once"), number(p, "pause", 0, 60, 0)
        self.dropped = self.whole = False           # whole: is all of the sample rate in use?
        self.center: float | None = None            # where 0 Hz of it was when it was received
        self._keep = 0.0                            # its own peak, if that is to stay
        try:
            if sum(isinstance(p.get(k), t) for k, t in (("signal", dict), ("file", str),
                                                         ("sound", str))) != 1:
                raise BridgeError("bad_request", "signal, file or sound is required")
            if isinstance(p.get("signal"), dict):
                x, self.rate, self.made = make(p["signal"])
                count = len(x)
                self._write(folder, lambda: _split(x), count, p)
            elif isinstance(p.get("sound"), str):
                path, kind = find_other(record_dir, p["sound"])
                if kind != "wav":
                    raise BridgeError("bad_request", "sound must be a WAV file")
                x, self.made = modulate(path, p, most)
                self.rate, self.made["name"] = 2e6, p["sound"]
                count = len(x)
                self._write(folder, lambda: _split(x), count, p)
            else:
                pieces, count = self._recording(record_dir, p, most)
                self._write(folder, pieces, count, p)
            self.seconds = count / self.rate
            quiet = TAIL if self.once else pause
            if quiet:
                self._room(folder, 2 * quiet * self.rate)
                with open(self.path, "ab") as f:
                    np.zeros(2 * int(quiet * self.rate), np.int8).tofile(f)
        except BaseException as e:
            self.drop()
            if isinstance(e, OSError):
                raise BridgeError("environment", f"can't prepare it: {e}") from e
            raise
        half = self.rate / 2
        # What the limits look at. Every HackRF leaks a carrier at the frequency it is tuned to,
        # so that counts, also when the signal is beside it.
        known = self._known()
        strong, faint = ((-half, half) if self.whole else (
            max(-half, min(0.0, r[0], *known)), min(half, max(0.0, r[1], *known)))
            for r in (self.look.pop("strong"), self.look.pop("faint")))
        self.lo: float = strong[0]
        self.hi: float = strong[1]
        self.faint = faint                          # the same, for the protected frequencies
        self.pause = 0.0 if self.once else pause
        self.count = count
        self._remove(self._raw)

    def _go_on(self) -> None:
        if self._given_up():
            raise BridgeError("busy", "it is not needed any more")

    def _watched(self, pieces: Pieces) -> Pieces:
        """The same, but it ends when nobody waits for it any more."""
        def watched() -> Iterator[np.ndarray]:
            for x in pieces():
                self._go_on()
                yield x
        return watched

    def _known(self) -> list[float]:
        """Where something is that was asked for, however weak or short it is there."""
        m, harm = self.made, self.made.get("impair") or {}
        half = {"chirp": m.get("width", 0) / 2, "two_tone": m.get("spacing", 0) / 2,
                "comb": m.get("spacing", 0) * (m.get("carriers", 1) - 1) / 2}.get(m["kind"], 0.0)
        at = m.get("offset", 0.0) if half else 0.0
        out = [at - half + harm.get("cfo", 0.0), at + half + harm.get("cfo", 0.0)] if half else []
        return out + ([harm["interferer_offset"]] if "interferer_offset" in harm else [])

    @staticmethod
    def _room(folder: str, need: float) -> None:
        if shutil.disk_usage(folder).free < need + 1e9:
            raise OSError("the disk is nearly full")

    def _recording(self, record_dir: str, p: dict[str, Any], most: float
                   ) -> tuple[Pieces, int]:
        try:
            path, about = find(record_dir, p["file"])
        except (OSError, ValueError) as e:
            raise BridgeError("bad_request", str(e)) from e
        rate = float(about["sample_rate"])
        start = number(p, "from", 0, 1e6, 0)
        begin = int(start * rate)
        count = min(os.path.getsize(path) // 2 - begin, int(most * rate),
                    int(number(p, "seconds", 0.01, 600, most) * rate))
        if count < 256:
            raise BridgeError("bad_request", "there is nothing of the recording left there")
        cut = Cut(p["channel"], rate) if p.get("channel") is not None else None
        self.rate, self.whole = (cut.rate if cut else rate), cut is None
        self.center = float(about["center"]) + (cut.offset - cut.to if cut else 0)
        codes = np.memmap(path, np.int8, "r", offset=2 * begin, shape=(2 * count,))
        middle = np.zeros(2)
        if switch(p, "remove_dc"):                  # or the receiver's own spike is sent, too
            sums = [codes[i:i + 2 * PIECE].reshape(-1, 2).sum(axis=0, dtype=np.int64)
                    for i in range(0, 2 * count, 2 * PIECE)]
            middle = np.sum(sums, axis=0) / count
        self.made = {"kind": "recording", "name": about["name"], "from": start,
                     "sample_rate": self.rate, "remove_dc": bool(middle.any())}
        if cut:
            self.made["channel"] = cut.made
        self._keep = 0.0 if p.get("amplitude") is not None else 1.0
        size = BLOCK if cut else PIECE

        def blocks() -> Iterator[np.ndarray]:
            for i in range(0, 2 * count, 2 * size):
                part = np.asarray(codes[i:i + 2 * size], np.float32).reshape(-1, 2) - middle
                yield (part[:, 0] + 1j * part[:, 1]).astype(np.complex64) / 128

        if cut is None:
            return blocks, count
        length = int(count * self.rate / rate)      # what the filters hold back at the end is lost

        blocks = self._watched(blocks)

        def channel() -> Iterator[np.ndarray]:
            left = length
            for x in itertools.chain(blocks(), itertools.repeat(np.zeros(BLOCK, np.complex64))):
                if len(x) < BLOCK:
                    x = np.concatenate([x, np.zeros(BLOCK - len(x), np.complex64)])
                y = cut(x)[:left]
                left -= len(y)
                yield y
                if left <= 0:
                    return
        self._room(os.path.dirname(self._raw), 8 * length)
        with open(self._raw, "wb") as raw:
            for x in channel():
                x.tofile(raw)
        return (lambda: _split(np.memmap(self._raw, np.complex64, "r", shape=(length,)))), length

    def _write(self, folder: str, pieces: Pieces, count: int, p: dict[str, Any]) -> None:
        """All the samples through what was asked for, and then as int8 to the file."""
        pieces = self._watched(pieces)
        fade = number(p, "fade", 0, 10, 0)
        if 2 * fade * self.rate > count:
            raise BridgeError("bad_request", "the fades are longer than what is sent")
        if fade:
            plain, self.made["fade"] = pieces, fade
            pieces = lambda: faded(plain(), count, int(fade * self.rate))     # noqa: E731
        harm = p.get("impair")
        if harm is not None and not isinstance(harm, dict):
            raise BridgeError("bad_request", "impair must be an object")
        amplitude = integer(p, "amplitude", 1, 127, 64)
        self._room(folder, 2 * count)
        peak = 1.0
        if harm or not self._keep:
            peak = max(float(np.abs(x).max(initial=0)) for x in pieces())
        if harm:
            pieces, peak = self._spoil(harm, pieces, count, peak or 1.0)
        scale = 128.0 if self._keep else amplitude / (peak or 1.0)
        if self._keep and peak > 1:                 # what was added must not be cut off
            scale /= peak
        self.made["amplitude"] = None if self._keep else amplitude
        with open(self.path, "wb") as f:
            for x in pieces():
                _codes(x, scale).tofile(f)
        # Of a whole recording, which reaches everywhere anyway, the beginning will do
        codes = np.memmap(self.path, np.int8, "r")
        self.look = look(codes[:2 * PIECE] if self.whole else codes, self.rate)
        del codes

    def _spoil(self, harm: dict[str, Any], pieces: Pieces, count: int, peak: float
               ) -> tuple[Pieces, float]:
        """With bad conditions added; and the peak then."""
        square = on = 0.0
        tops = []
        for x in pieces():
            level = np.abs(x)
            level = level[level > 0.05 * peak].astype(np.float64)   # silence does not count
            square, on = square + float(np.sum(level ** 2)), on + len(level)
            tops.append(look(_codes(x, 100 / peak), self.rate, loop=count <= PIECE))
        if not on:
            raise BridgeError("bad_request", "there is no signal in it to add anything to")
        top = _together(tops, self.rate)
        change = Impairments(harm, self.rate, count, top["from"], top["to"], square / on)
        self.made["impair"] = change.made

        def spoiled() -> Iterator[np.ndarray]:
            at = 0
            for x in pieces():
                yield change(x, at)
                at += len(x)
        return spoiled, max(float(np.abs(x).max()) for x in spoiled())

    def identify(self) -> dict[str, Any]:
        """What the decoders recognise in a recording. It informs, and stops nothing."""
        if self.center is None:
            raise BridgeError("bad_request", "only a recording needs looking through")
        return identify(self.path, self.count, self.rate, self.center, self.look["from"],
                        self.look["to"], lambda: self.dropped)

    def about(self) -> dict[str, Any]:
        return {"id": self.id, "sample_rate": self.rate, "seconds": round(self.seconds, 4),
                "once": self.once, "pause": self.pause, "made": self.made,
                "reach": [self.lo, self.hi], "faint": list(self.faint), **self.look,
                **({"center": self.center} if self.center is not None else {})}

    def drop(self) -> None:
        self.dropped = True
        with _uses:
            if self._held:                          # it is on air: release() does it afterwards
                return
        self._remove(self.path)
        self._remove(self._raw)

    def hold(self) -> None:
        """The file has to stay until release(), whatever is prepared meanwhile."""
        with _uses:
            self._held += 1

    def release(self) -> None:
        with _uses:
            self._held -= 1
            last = not self._held and self.dropped
        if last:
            self.drop()

    @staticmethod
    def _remove(path: str) -> None:
        try:
            os.remove(path)
        except OSError:                             # Windows, while it is still in use: the folder
            pass                                    # goes with the bridge


class Plan:
    """Several things to send, one after another. Files that are the same are made once."""

    def __init__(self, folder: str, record_dir: str, p: dict[str, Any], most: float,
                 given_up: Callable[[], bool] = lambda: False) -> None:
        items = p.get("items")
        if not isinstance(items, list) or not 1 <= len(items) <= MOST_ITEMS or not all(
                isinstance(i, dict) and isinstance(i.get("prepare"), dict) for i in items):
            raise BridgeError("bad_request", f"items must be 1 to {MOST_ITEMS} of "
                                             "{ prepare, freq, seconds, … }")
        for i, item in enumerate(items):            # before anything is made
            try:
                if not switch(item["prepare"], "once"):
                    number(item, "seconds", 0.1, most)
            except BridgeError as e:
                raise BridgeError(e.code, f"signal {i + 1}: {e.message}") from e
        self.id, self.items = next(_ids), items
        self.times = integer(p, "times", 1, 100, 1)
        self.gap = number(p, "gap", 0, 60, 0)
        made: dict[str, Prepared] = {}
        self.of: list[Prepared] = []
        try:
            for i, item in enumerate(items):
                key = json.dumps(item["prepare"], sort_keys=True, default=str)
                if key not in made:
                    try:
                        made[key] = Prepared(folder, record_dir, item["prepare"], most,
                                             given_up)
                    except BridgeError as e:
                        raise BridgeError(e.code, f"signal {i + 1}: {e.message}") from e
                self.of.append(made[key])
        except BaseException:
            for one in made.values():
                one.drop()
            raise
        # With what is sent once, the transmitter is on for longer than that lasts
        self.seconds = self.times * sum(
            it.seconds + LAUNCH if it.once else float(item["seconds"])
            for it, item in zip(self.of, items, strict=True))

    def about(self) -> dict[str, Any]:
        return {"id": self.id, "times": self.times, "gap": self.gap,
                "seconds": round(self.seconds, 3),
                "items": [{"made": it.made, "sample_rate": it.rate, "reach": [it.lo, it.hi],
                           "from": it.look["from"], "to": it.look["to"], "once": it.once,
                           "seconds": round(it.seconds, 3) if it.once else item["seconds"]}
                          for it, item in zip(self.of, self.items, strict=True)]}

    def drop(self) -> None:
        for it in self.of:
            it.drop()

    def hold(self) -> None:
        for it in self.of:
            it.hold()

    def release(self) -> None:
        for it in self.of:
            it.release()


class Shelf:
    """The newest signal and the newest sequence of each page. The folder goes with the bridge."""

    def __init__(self) -> None:
        self._folder: tempfile.TemporaryDirectory[str] | None = None
        self._of: dict[tuple[object, type], Prepared | Plan] = {}
        self._lock = threading.Lock()

    @property
    def folder(self) -> str:
        if self._folder is None:
            self._folder = tempfile.TemporaryDirectory(prefix="hackrf-web-",
                                                       ignore_cleanup_errors=True)
        return self._folder.name

    def put(self, owner: object, made: Prepared | Plan) -> None:
        key = (owner, type(made))
        with self._lock:
            old = self._of.get(key)
            if old is not None and old.id > made.id:        # that took long: a newer one is here
                made, old = old, made
            self._of[key] = made
        if old is not None:
            old.drop()

    def get(self, owner: object, id: Any) -> Prepared | Plan:
        for kind in (Prepared, Plan):
            made = self._of.get((owner, kind))
            if made is not None and id == made.id and not isinstance(id, bool):
                return made
        raise BridgeError("bad_request", "prepare it first (tx.prepare): what is sent must be "
                                         "what was looked at")

    def forget(self, owner: object) -> None:
        with self._lock:
            old = [self._of.pop((owner, kind), None) for kind in (Prepared, Plan)]
        for it in old:
            if it is not None:
                it.drop()
