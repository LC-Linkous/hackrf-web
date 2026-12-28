"""Listening to one channel of the running IQ stream, live, and saving it as WAV.

It has a thread of its own. The device thread only hands it blocks: when this
computer is too slow, sound is lost, never samples of a recording. Filters and
demodulators are sdr_dsp's; this file puts them in order.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
import queue
import threading
import time
from collections import deque
from typing import Any, Callable

import numpy as np
from sdr_dsp.core import am_demod, design_iir, design_lowpass, frequency_shift, power_dbfs
from sdr_dsp.sinks import write_wav
from sdr_dsp.stream import (
    StreamingDecimator,
    StreamingDeemphasis,
    StreamingFIR,
    StreamingFMDemod,
    StreamingIIR,
    StreamingResampler,
)

from .frames import clean, pack_frame
from .params import BridgeError, number
from .pipeline import BLOCK

AUDIO_RATE = 48_000
CHANNEL_RATE = 250_000          # one broadcast FM station fits
VOICE_RATE = 50_000
CHUNK = CHANNEL_RATE // 10      # samples per piece of sound: 0.1 s
KEEP_SECONDS = 300              # what audio.save can reach back to
QUEUE_SECONDS = 0.5
HANG = 5                        # pieces the squelch stays open after the signal has gone
SQUELCH_HYSTERESIS = 3.0        # dB
WIDTH = {"wfm": 200e3, "nfm": 15e3, "am": 10e3}         # Hz, the whole channel

Step = Callable[[np.ndarray], np.ndarray]


def _down(rate: float, factor: int, passband: float, stop: float) -> list[Step]:
    """Lowpass and keep every factor-th sample. The taps follow from passband to stop."""
    taps = int(np.ceil(3.3 * rate / (stop - passband))) | 1         # a Hamming window's rule
    return [StreamingFIR(design_lowpass(rate, (passband + stop) / 2, num_taps=taps)),
            StreamingDecimator(factor)]


class Receiver:
    """Blocks of the whole span in, pieces of sound out."""

    def __init__(self, rate: float, offset: float, mode: str, deemphasis_us: float) -> None:
        self.mode = mode
        # An offset that fits a whole number of times into a block makes the
        # oscillator the same for each block, so it is computed only once. That
        # moves the channel by at most 150 Hz.
        step = rate / BLOCK
        self.oscillator = frequency_shift(np.ones(BLOCK), rate, -round(offset / step) * step)
        # Two stages: the first can be short, because only what would land on the
        # channel has to go. It sees every sample, so this is what the speed hangs on.
        total = round(rate / CHANNEL_RATE)
        first = max(k for k in range(1, max(1, total // 8) + 1) if total % k == 0)
        self.tune: list[Step] = []
        for factor in (first, total // first):
            if factor > 1:
                self.tune += _down(rate, factor, 110e3, rate / factor - 110e3)
                rate /= factor
        self.sound: list[Step]
        self.narrow: list[Step] = []
        if mode == "wfm":
            self.sound = [StreamingFMDemod(CHANNEL_RATE, 75e3),
                          StreamingDeemphasis(CHANNEL_RATE, deemphasis_us),
                          StreamingResampler(AUDIO_RATE, CHANNEL_RATE),
                          StreamingFIR(design_lowpass(AUDIO_RATE, 15.5e3, num_taps=101))]
            return
        half = WIDTH[mode] / 2
        self.narrow = _down(CHANNEL_RATE, CHANNEL_RATE // VOICE_RATE, half, half + 5e3)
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
        """The sound, around -1 to 1, and the channel's power in dBFS."""
        x = channel
        for step in self.narrow:
            x = step(x)
        level = power_dbfs(x)
        for step in self.sound:
            x = step(x)
        return x, level


class Listener:
    def __init__(self, rate: float, center: float, want: dict[str, Any], *,
                 send: Callable[[bytes], None], fail: Callable[[Exception], None]) -> None:
        self.rate, self.center = rate, center
        self.send, self.fail = send, fail
        self.lost = 0                               # blocks this computer was too slow for
        self._blocks: queue.Queue[np.ndarray | None] = queue.Queue(
            max(2, int(QUEUE_SECONDS * rate / BLOCK)))
        self._lock = threading.Lock()               # want, the receiver and what was heard
        self._heard: deque[np.ndarray] = deque()
        self._heard_samples = 0
        self._gain, self._carrier, self._hang = 0.0, 0.0, 0
        self.want: dict[str, Any] = {}
        self.tune(want)
        self._ended = threading.Event()
        threading.Thread(target=self._work, name="listen", daemon=True).start()

    def tune(self, want: dict[str, Any]) -> None:
        """Another channel, kind or squelch. A new channel forgets what was heard before."""
        same = {**want, "squelch": None} == {**self.want, "squelch": None}
        if not same:
            receiver = Receiver(self.rate, want["freq"] - self.center, want["mode"],
                                want["deemphasis_us"])
        with self._lock:
            self.want = want
            if not same:
                self._receiver = receiver
                self._channel: list[np.ndarray] = []
                self._have = 0
                self._carrier = self._gain = 0.0
                self._heard.clear()
                self._heard_samples = 0

    def push(self, block: np.ndarray) -> None:
        """Device thread. Never waits."""
        if len(block) != BLOCK or self._ended.is_set():
            return
        try:
            self._blocks.put_nowait(block)
        except queue.Full:
            self.lost += 1

    def stop(self) -> None:
        self._ended.set()
        try:
            self._blocks.put_nowait(None)           # wake it, if it is waiting
        except queue.Full:
            pass

    def _work(self) -> None:
        seq = 0
        try:
            while not self._ended.is_set():
                block = self._blocks.get()
                if block is None:
                    return
                with self._lock:
                    part = self._receiver.channel(block)
                    self._channel.append(part)
                    self._have += len(part)
                    if self._have < CHUNK:
                        continue
                    channel = np.concatenate(self._channel)
                    self._channel, self._have = [], 0
                    seq += 1
                    frame = self._piece(channel, seq)
                if frame is not None and not self._ended.is_set():
                    self.send(frame)
        except Exception as e:
            self._ended.set()
            self.fail(e)

    def _piece(self, channel: np.ndarray, seq: int) -> bytes | None:
        sound, level = self._receiver.audio(channel)
        if not len(sound):
            return None
        if self.want["mode"] == "am":               # how loud AM is depends on its carrier
            carrier = 10 ** (level / 20) + 1e-9
            sound = sound / np.linspace(self._carrier or carrier, carrier, len(sound))
            self._carrier = carrier
        limit = self.want["squelch"]
        if limit is None or level >= limit - (SQUELCH_HYSTERESIS if self._hang else 0):
            self._hang = HANG
        else:
            self._hang = max(0, self._hang - 1)
        gain = 1.0 if limit is None or self._hang else 0.0
        sound = sound * np.linspace(self._gain, gain, len(sound))       # no click at the edges
        self._gain = gain
        # Half of full scale for full deviation: stations go over it, and it must not clip.
        pcm = np.clip(np.rint(sound * 16384), -32768, 32767).astype("<i2")
        self._heard.append(pcm)
        self._heard_samples += len(pcm)
        while self._heard_samples > KEEP_SECONDS * AUDIO_RATE:
            self._heard_samples -= len(self._heard.popleft())
        return pack_frame({"kind": "audio", "seq": seq, "t": time.time(),
                           "sample_rate": AUDIO_RATE, "count": len(pcm),
                           "freq": self.want["freq"], "mode": self.want["mode"],
                           "level": clean(level), "open": bool(gain), "lost": self.lost},
                          pcm.tobytes())

    def save(self, folder: str, seconds: float) -> dict[str, Any]:
        """The last seconds that were heard, as a WAV file."""
        with self._lock:
            heard, want = list(self._heard), dict(self.want)
        if not heard:
            raise BridgeError("bad_request", "nothing has been heard yet")
        sound = np.concatenate(heard)[-int(seconds * AUDIO_RATE):]
        os.makedirs(folder, exist_ok=True)
        stem = os.path.join(folder, f"{time.strftime('hackrf-%Y-%m-%d-%H-%M-%S')}"
                                    f"-{want['freq'] / 1e6:g}MHz-{want['mode']}")
        n = 1
        while True:                                 # never overwrite one
            path = stem + (f"-{n}" if n > 1 else "") + ".wav"
            try:
                open(path, "xb").close()
                break
            except FileExistsError:
                n += 1
        write_wav(path, sound / 32768, AUDIO_RATE)
        return {"path": path, "seconds": round(len(sound) / AUDIO_RATE, 1),
                "bytes": os.path.getsize(path)}


def wanted(p: dict[str, Any], rate: float, center: float) -> dict[str, Any]:
    """Check what audio.start asks for against the stream that is running."""
    mode = p.get("mode", "wfm")
    if mode not in WIDTH:
        raise BridgeError("bad_request", "mode must be 'wfm', 'nfm' or 'am'")
    freq = number(p, "freq", 1e6, 6e9)
    squelch = None if p.get("squelch") is None else number(p, "squelch", -140, 0)
    deemphasis = number(p, "deemphasis_us", 1, 1000, 75)
    if rate % CHANNEL_RATE:
        raise BridgeError("unsupported", "listening needs a sample rate that is a multiple of "
                                         f"250 kHz, not {rate / 1e6:g} Msps")
    edge = (rate - WIDTH[mode]) / 2
    if abs(freq - center) > edge:
        raise BridgeError("bad_request", f"{freq / 1e6:g} MHz is outside what is being received: "
                          f"{(center - edge) / 1e6:g} to {(center + edge) / 1e6:g} MHz")
    return {"freq": freq, "mode": mode, "squelch": squelch, "deemphasis_us": deemphasis}
