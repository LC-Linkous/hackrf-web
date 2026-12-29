"""Listening to one channel of the running IQ stream, live, and saving it as WAV.

It works on a thread of its own (worker.py). Filters and demodulators are
sdr_dsp's; this file puts them in order.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable

import numpy as np
from sdr_dsp.core import am_demod, design_iir, design_lowpass, power_dbfs
from sdr_dsp.sinks import write_wav
from sdr_dsp.stream import (
    StreamingDeemphasis,
    StreamingFIR,
    StreamingFMDemod,
    StreamingIIR,
    StreamingMixer,
    StreamingResampler,
)

from .channel import Step, down, narrow_down, oscillator
from .decode.rds import Rds
from .files import create
from .frames import clean, pack_frame
from .params import BridgeError, number, switch
from .pipeline import BLOCK
from .scan import MAX_CHANNELS, ChannelScan
from .stereo import Difference
from .worker import BlockWorker

AUDIO_RATE = 48_000
CHANNEL_RATE = 250_000          # one broadcast FM station fits
VOICE_RATE = 50_000
CHUNK = CHANNEL_RATE // 10      # samples per piece of sound: 0.1 s
KEEP, MOST_KEPT = 60, 1800      # seconds that audio.save can reach back: usually, and at most
LOOK_EVERY = 0.1                # seconds, while scanning
HANG = 5                        # pieces the squelch stays open after the signal has gone
SQUELCH_HYSTERESIS = 3.0        # dB
# Hz, the whole channel. A sideband lies to one side of its frequency, so this is both
WIDTH = {"wfm": 200e3, "nfm": 15e3, "am": 10e3, "usb": 6e3, "lsb": 6e3}
SIDE = {"usb": 1, "lsb": -1}
VOICE = (200.0, 2900.0)         # Hz of a sideband that are kept
QUIETEST = 10 ** (-75 / 20)     # a sideband is made louder until this is full


class Kept:
    """The newest seconds of sound. It takes its memory once and never grows."""

    def __init__(self, seconds: float, channels: int = 1) -> None:
        size = round(seconds * AUDIO_RATE)
        self._ring = np.zeros(size if channels == 1 else (size, channels), "<i2")
        self._at = self._have = 0

    def add(self, pcm: np.ndarray) -> None:
        size = len(self._ring)
        pcm = pcm[-size:]
        first = min(len(pcm), size - self._at)
        self._ring[self._at:self._at + first] = pcm[:first]
        self._ring[:len(pcm) - first] = pcm[first:]
        self._at = (self._at + len(pcm)) % size
        self._have = min(size, self._have + len(pcm))

    def last(self, seconds: float) -> np.ndarray:
        """A copy, oldest first."""
        n = min(self._have, round(seconds * AUDIO_RATE))
        start = self._at - n
        if start >= 0:
            return self._ring[start:self._at].copy()
        return np.concatenate([self._ring[start:], self._ring[:self._at]])


class Receiver:
    """Blocks of the whole span in, pieces of sound out."""

    def __init__(self, rate: float, offset: float, mode: str, deemphasis_us: float,
                 stereo: bool = False) -> None:
        self.mode = mode
        self.stereo = Difference(CHANNEL_RATE) if stereo and mode == "wfm" else None
        self.oscillator = oscillator(rate, offset)
        # Two stages: the first can be short, because only what would land on the
        # channel has to go. It sees every sample, so this is what the speed hangs on.
        self.tune = narrow_down(rate, round(rate / CHANNEL_RATE), 110e3)
        self.sound: list[Step]
        self.narrow: list[Step] = []
        self.rds = Rds(CHANNEL_RATE) if mode == "wfm" else None
        if mode == "wfm":
            def finish() -> list[Step]:
                return [StreamingDeemphasis(CHANNEL_RATE, deemphasis_us),
                        # Straight to 48 kHz takes four times as long as by way of 50
                        *down(CHANNEL_RATE, CHANNEL_RATE // VOICE_RATE, 15.5e3, 34.5e3),
                        StreamingResampler(AUDIO_RATE, VOICE_RATE),
                        StreamingFIR(design_lowpass(AUDIO_RATE, 15.5e3, num_taps=101))]
            self.sound, self.side = [StreamingFMDemod(CHANNEL_RATE, 75e3), *finish()], finish()
            return
        if mode in SIDE:
            # Its middle to 0 Hz, a filter as wide as the voice, and back. The oscillator
            # above is up to 150 Hz off, which only a sideband would show.
            step = rate / BLOCK
            middle = SIDE[mode] * sum(VOICE) / 2
            fine = offset - round(offset / step) * step
            taps = design_lowpass(VOICE_RATE, (VOICE[1] - VOICE[0]) / 2, num_taps=551)
            self.narrow = [*down(CHANNEL_RATE, CHANNEL_RATE // VOICE_RATE, 3.5e3, 10e3),
                           StreamingMixer(VOICE_RATE, -(fine + middle)), StreamingFIR(taps)]
            self.sound = [StreamingMixer(VOICE_RATE, middle), np.real,
                          StreamingResampler(AUDIO_RATE, VOICE_RATE)]
            return
        half = WIDTH[mode] / 2
        self.narrow = down(CHANNEL_RATE, CHANNEL_RATE // VOICE_RATE, half, half + 5e3)
        demod: list[Step] = ([StreamingFMDemod(VOICE_RATE, 5e3)] if mode == "nfm" else
                             [lambda x: am_demod(x, dc_block=False),
                              StreamingIIR(design_iir(VOICE_RATE, 100.0, order=2,
                                                      btype="highpass"))])
        self.sound = [*demod, StreamingFIR(design_lowpass(VOICE_RATE, 4e3, num_taps=101)),
                      StreamingResampler(AUDIO_RATE, VOICE_RATE)]

    def channel(self, block: np.ndarray) -> np.ndarray:
        x = block * self.oscillator
        for step in self.tune:
            x = step(x)
        return x

    def audio(self, channel: np.ndarray) -> tuple[np.ndarray, float]:
        """The sound, around -1 to 1, and the channel's power in dBFS. Stereo has two columns."""
        x = channel
        for step in self.narrow:
            x = step(x)
        level = power_dbfs(x)
        for i, step in enumerate(self.sound):
            x = step(x)
            if i == 0 and self.rds is not None:     # straight from the demodulator
                self.rds.feed(x)
                if self.stereo is not None:
                    x, side = self.stereo(x)
        if self.stereo is not None:
            for step in self.side:
                side = step(side)
            x = np.stack([x + side, x - side], axis=1)
        return x, level


class Listener:
    def __init__(self, rate: float, center: float, want: dict[str, Any], *,
                 send: Callable[[bytes], None], fail: Callable[[Exception], None],
                 moved: Callable[[], Any] = lambda: None) -> None:
        self.rate, self.center = rate, center
        self.send, self.moved = send, moved         # moved: the scan stopped or went on
        self.worker = BlockWorker("listen", rate, self._block, fail)
        self._lock = threading.Lock()               # want, the receiver and what was heard
        self._heard = self._keeper(want)
        self._gain, self._carrier, self._hang = 0.0, 0.0, 0
        self._scan: ChannelScan | None = None
        self._looked = 0
        self._next = 0                              # the block that should come now
        self._gap = 0.0                             # seconds that were lost before it
        self._seq = 0
        self.want: dict[str, Any] = {}
        self.tune(want)
        self.worker.start()

    @property
    def lost(self) -> int:
        return self.worker.lost

    def tune(self, want: dict[str, Any]) -> None:
        """Another channel, kind, squelch or scan. A new channel forgets what was heard."""
        plan = want.get("scan")
        scan = None
        if plan is not None:
            scan = ChannelScan(self.rate, self.center, plan, WIDTH[want["mode"]], want["squelch"])
        same = scan is None and all(want[k] == self.want.get(k)
                                    for k in ("freq", "mode", "deemphasis_us", "stereo"))
        receiver = None if same or scan is not None else self._receiver_for(want, want["freq"])
        with self._lock:
            resized = want["keep"] != self.want.get("keep")
            self.want, self._scan = want, scan
            if not same:
                self._use(receiver)
                self._heard = self._keeper(want)
            elif resized:                           # or shorter: go on with what is there
                heard, self._heard = self._heard, self._keeper(want)
                self._heard.add(heard.last(want["keep"]))

    def skip(self) -> bool:
        """Go on with the scan. False if there is none."""
        with self._lock:
            if self._scan is None:
                return False
            self._scan.skip()
            self._use(None)
            self.want = {**self.want, "freq": None}
            return True

    def status(self) -> dict[str, Any]:
        with self._lock:
            d = {"on": True, **self.want}
            if self._scan is not None:
                plan = {k: v for k, v in self._scan.plan.items() if k != "freqs"}
                d["scan"] = {**plan, "channels": len(self._scan.freqs),
                             "passes": self._scan.passes}
            return d

    def _receiver_for(self, want: dict[str, Any], freq: float) -> Receiver:
        return Receiver(self.rate, freq - self.center, want["mode"], want["deemphasis_us"],
                        want["stereo"])

    @staticmethod
    def _keeper(want: dict[str, Any]) -> Kept:
        return Kept(want["keep"], 2 if want["stereo"] else 1)

    def _use(self, receiver: Receiver | None) -> None:
        self._receiver = receiver                   # None while a scan is between channels
        self._channel: list[np.ndarray] = []
        self._have = 0
        self._carrier = self._gain = self._gap = 0.0

    def _block(self, number: int, block: np.ndarray) -> None:
        moved, frame = False, None
        with self._lock:
            self._gap += (number - self._next) * BLOCK / self.rate
            self._next = number + 1
            if self._scan is not None and (number - self._looked) * BLOCK >= LOOK_EVERY * self.rate:
                self._looked = number
                moved = self._scan.look(block, number * BLOCK / self.rate)
                if moved:
                    freq = self._scan.freq
                    self._use(None if freq is None else self._receiver_for(self.want, freq))
                    self.want = {**self.want, "freq": freq}
            if self._receiver is not None:
                part = self._receiver.channel(block)
                self._channel.append(part)
                self._have += len(part)
                if self._have >= CHUNK:
                    channel = np.concatenate(self._channel)
                    self._channel, self._have = [], 0
                    self._seq += 1
                    frame = self._piece(self._receiver, channel, self._seq)
        if moved:
            self.moved()
        if frame is not None and not self.worker.ended.is_set():
            self.send(frame)

    def _piece(self, receiver: Receiver, channel: np.ndarray, seq: int) -> bytes | None:
        sound, level = receiver.audio(channel)
        if not len(sound):
            return None
        if self.want["mode"] == "am":               # how loud AM is depends on its carrier
            carrier = 10 ** (level / 20) + 1e-9
            sound = sound / np.linspace(self._carrier or carrier, carrier, len(sound))
            self._carrier = carrier
        if self.want["mode"] in SIDE:               # a sideband has no carrier to go by
            loud = max(float(np.abs(sound).max()), 0.85 * self._carrier, QUIETEST)
            sound = 0.8 * sound / np.interp(np.arange(len(sound)), [0, 240],
                                            [self._carrier or loud, loud])
            self._carrier = loud
        # While scanning, the scan decides what is worth hearing.
        limit = self.want["squelch"] if self._scan is None else None
        if limit is None or level >= limit - (SQUELCH_HYSTERESIS if self._hang else 0):
            self._hang = HANG
        else:
            self._hang = max(0, self._hang - 1)
        gain = 1.0 if limit is None or self._hang else 0.0
        ramp = np.linspace(self._gain, gain, len(sound))                # no click at the edges
        sound = sound * (ramp if sound.ndim == 1 else ramp[:, None])
        self._gain = gain
        # Half of full scale for full deviation: stations go over it, and it must not clip.
        pcm = np.clip(np.rint(sound * 16384), -32768, 32767).astype("<i2")
        if self._gap:                               # silence, or the rest would play too fast
            pcm = np.concatenate([np.zeros((round(self._gap * AUDIO_RATE), *pcm.shape[1:]), "<i2"),
                                  pcm])
            self._gap = 0.0
        self._heard.add(pcm)
        return pack_frame({"kind": "audio", "seq": seq, "t": time.time(),
                           "sample_rate": AUDIO_RATE, "count": len(pcm),
                           "freq": self.want["freq"], "mode": self.want["mode"],
                           "channels": pcm.shape[1] if pcm.ndim == 2 else 1,
                           "stereo": receiver.stereo is not None and receiver.stereo.blend > 0.3,
                           "level": clean(level), "open": bool(gain), "lost": self.lost,
                           "station": receiver.rds.facts if receiver.rds is not None else {}},
                          pcm.tobytes())

    def save(self, folder: str, seconds: float) -> dict[str, Any]:
        """The last seconds that were heard, as a WAV file."""
        with self._lock:
            sound, want = self._heard.last(seconds), dict(self.want)
        if not len(sound):
            raise BridgeError("bad_request", "nothing has been heard yet")
        name = "scan" if want.get("scan") else f"{want['freq'] / 1e6:g}MHz"
        stem = os.path.join(folder, f"{time.strftime('hackrf-%Y-%m-%d-%H-%M-%S')}"
                                    f"-{name}-{want['mode']}")
        with create(stem, ".wav") as f:
            path: str = f.name
        write_wav(path, sound / 32768, AUDIO_RATE)
        return {"path": path, "seconds": round(len(sound) / AUDIO_RATE, 1),
                "bytes": os.path.getsize(path)}


def wanted(p: dict[str, Any], rate: float, center: float) -> dict[str, Any]:
    """Check what audio.start or audio.scan asks for against the stream that is running."""
    mode = p.get("mode", "wfm")
    if mode not in WIDTH:
        raise BridgeError("bad_request", f"mode must be one of {', '.join(WIDTH)}")
    if mode in SIDE and ("freqs" in p or "f_min" in p):
        raise BridgeError("bad_request", "a scan can't tune in a single sideband")
    squelch = None if p.get("squelch") is None else number(p, "squelch", -140, 0)
    deemphasis = number(p, "deemphasis_us", 1, 1000, 75)
    if rate % CHANNEL_RATE:
        raise BridgeError("unsupported", "listening needs a sample rate that is a multiple of "
                                         f"250 kHz, not {rate / 1e6:g} Msps")
    edge = (rate - WIDTH[mode]) / 2

    def inside(name: str, given: dict[str, Any] = p) -> float:
        freq = number(given, name, 1e6, 6e9)
        if abs(freq - center) > edge:
            raise BridgeError("bad_request", f"{freq / 1e6:g} MHz is outside what is being "
                              f"received: {(center - edge) / 1e6:g} to "
                              f"{(center + edge) / 1e6:g} MHz")
        return freq

    want: dict[str, Any] = {"freq": None, "mode": mode, "squelch": squelch,
                            "deemphasis_us": deemphasis, "scan": None,
                            "stereo": switch(p, "stereo") and mode == "wfm",
                            "keep": number(p, "keep", 1, MOST_KEPT, KEEP)}
    if "freqs" in p:
        many = p["freqs"]
        if not isinstance(many, list) or not 0 < len(many) <= MAX_CHANNELS:
            raise BridgeError("bad_request", f"freqs must be a list of 1 to {MAX_CHANNELS} "
                                             "frequencies")
        freqs = [inside("freqs", {"freqs": f}) for f in many]
        return {**want, "scan": {"f_min": min(freqs), "f_max": max(freqs), "step": None,
                                 "stay": number(p, "stay", 0, 3600, 5), "freqs": freqs}}
    if "f_min" not in p:
        return {**want, "freq": inside("freq")}
    plan = {"f_min": inside("f_min"), "f_max": inside("f_max"),
            "step": number(p, "step", 1e3, 10e6), "stay": number(p, "stay", 0, 3600, 5)}
    if plan["f_min"] > plan["f_max"]:
        raise BridgeError("bad_request", "f_min must not be above f_max")
    if (plan["f_max"] - plan["f_min"]) / plan["step"] >= MAX_CHANNELS:
        raise BridgeError("bad_request", f"that is more than {MAX_CHANNELS} channels")
    return {**want, "scan": plan}
