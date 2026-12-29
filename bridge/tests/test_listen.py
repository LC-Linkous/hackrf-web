"""Listening to one channel, and saving it as WAV."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
import subprocess
import sys
import time
import wave
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import Client, Frame, RunningBridge
from hackrfpy import encode_iq
from hackrfpy.sigmf import write_sigmf_meta
from sdr_dsp.core import design_lowpass, fm_stereo_decode

from hackrf_web.listen import AUDIO_RATE, BLOCK, Kept, Listener, Receiver
from hackrf_web.replay import about_recording
from hackrf_web.stereo import Difference

IQ = {"mode": "iq", "center": 98.5e6, "sample_rate": 2e6}
FM = {"freq": 98.1e6}


def sound(c: Client, pieces: int, timeout: float = 15) -> tuple[np.ndarray, list[Frame]]:
    c.frames.clear()
    end = time.monotonic() + timeout
    while sum(f.header["kind"] == "audio" for f in c.frames) < pieces:
        assert time.monotonic() < end, "no sound"
        c._pump(5)
    got = [f for f in c.frames if f.header["kind"] == "audio"]
    return np.concatenate([np.frombuffer(f.payload, "<i2") for f in got]) / 32768, got


def tones(x: np.ndarray, *freqs: float) -> list[float]:
    """Amplitude at each frequency."""
    t = np.arange(len(x)) / AUDIO_RATE
    w = np.hanning(len(x))
    return [float(2 * abs(np.sum(x * w * np.exp(-2j * np.pi * f * t))) / w.sum()) for f in freqs]


# ---------------------------------------------------------------- the sound itself
def fm(rate: float, offset: float, dev: float, tone: float, seconds: float = 1.0) -> np.ndarray:
    t = np.arange(int(rate * seconds) // BLOCK * BLOCK) / rate
    phase = 2 * np.pi * offset * t + dev / tone * np.sin(2 * np.pi * tone * t)
    return (0.3 * np.exp(1j * phase)).astype(np.complex64)


def listen(r: Receiver, iq: np.ndarray) -> tuple[np.ndarray, float]:
    ch = np.concatenate([r.channel(b) for b in iq.reshape(-1, BLOCK)])
    x, level = r.audio(ch)
    return x[4800:], level


@pytest.mark.parametrize("rate", [2e6, 4e6, 8e6, 10e6, 12.5e6, 16e6, 20e6])
def test_fm_at_every_sample_rate(rate: float) -> None:
    offset, neighbour = 0.31 * rate, 0.31 * rate - 400e3
    iq = fm(rate, offset, 60e3, 1000) + 3 * fm(rate, neighbour, 60e3, 3000)   # 10 dB stronger
    x, level = listen(Receiver(rate, offset, "wfm", 75), iq)
    wanted, other = tones(x, 1000, 3000)
    assert wanted == pytest.approx(0.8 / np.hypot(1, 1000 / 2122), rel=0.03)    # and de-emphasis
    assert other < wanted / 100
    assert level == pytest.approx(20 * np.log10(0.3), abs=0.3)


def test_narrow_fm_and_am() -> None:
    x, _ = listen(Receiver(8e6, 1e6, "nfm", 75),
                  fm(8e6, 1e6, 3e3, 1000) + fm(8e6, 1.025e6, 3e3, 1700))        # the next channel
    a, b = tones(x, 1000, 1700)
    assert a == pytest.approx(0.6, rel=0.05) and b < a / 30
    t = np.arange(122 * BLOCK) / 8e6
    am = (0.01 * (1 + 0.5 * np.sin(2 * np.pi * 1000 * t)) * np.exp(2j * np.pi * 1e6 * t))
    x, level = listen(Receiver(8e6, 1e6, "am", 75), am.astype(np.complex64))
    assert tones(x, 1000)[0] / 10 ** (level / 20) == pytest.approx(0.47, abs=0.03)


def test_blocks_leave_no_seams() -> None:
    iq = fm(8e6, 1e6, 60e3, 1000)
    r = Receiver(8e6, 1e6, "wfm", 75)
    ch = np.concatenate([r.channel(b) for b in iq.reshape(-1, BLOCK)])
    x = np.concatenate([r.audio(c)[0] for c in np.array_split(ch, 9)])[4800:]
    t = np.arange(len(x)) / AUDIO_RATE
    basis = np.stack([np.sin(2 * np.pi * 1000 * t), np.cos(2 * np.pi * 1000 * t), np.ones_like(t)])
    left = x - np.linalg.lstsq(basis.T, x, rcond=None)[0] @ basis
    assert np.abs(left).max() < 0.01                # a click would stand out of a pure tone


# ---------------------------------------------------------------- through the bridge
def test_listening_and_changing_the_channel(client: Client) -> None:
    client.result("session.start", IQ)
    d = client.result("audio.start", FM)
    assert d == {"on": True, "freq": 98.1e6, "mode": "wfm", "squelch": None, "deemphasis_us": 75,
                 "scan": None, "stereo": False, "keep": 60}
    x, got = sound(client, 12)
    a, b, no = tones(x[9600:], 1000, 3300, 2000)    # what the simulated station plays
    assert a > 0.05 and b > 0.02 and no < a / 30
    h = got[-1].header
    assert (h["sample_rate"], h["freq"], h["open"], h["lost"]) == (AUDIO_RATE, 98.1e6, True, 0)
    client.result("audio.start", {"freq": 98.9e6, "mode": "nfm", "squelch": -50})
    sound(client, 3)
    x, got = sound(client, 10)                      # an empty channel: the squelch closes
    assert not got[-1].header["open"] and not np.any(x[-4800:])
    assert client.result("session.status")["audio"]["freq"] == 98.9e6
    client.result("audio.stop")
    client.spectrum_frames(5)
    assert client.frames[-1].header["kind"] == "spectrum"


def test_what_cannot_be_listened_to(client: Client) -> None:
    assert client.error("audio.start", FM)["code"] == "busy"
    client.result("session.start", IQ)
    for bad in ({}, {"freq": 105e6}, {"freq": 99.45e6}, {**FM, "mode": "ssb"},
                {**FM, "squelch": "x"}, {**FM, "squelch": 5}):
        assert client.error("audio.start", bad)["code"] == "bad_request"
    assert client.error("audio.save")["code"] == "bad_request"
    client.result("session.stop")
    client.result("session.start", {**IQ, "sample_rate": 2.1e6})
    assert client.error("audio.start", FM)["code"] == "unsupported"


def test_sound_belongs_to_one_page_and_ends_with_it(make_bridge: Any) -> None:
    b = make_bridge()
    one, two = b.connect(), b.connect()
    one.result("session.start", IQ)
    one.result("audio.start", FM)
    sound(one, 2)
    assert two.wait_event(lambda e: e["event"] == "audio")["data"]["on"]
    assert two.error("audio.start", FM)["code"] == "busy"
    two.spectrum_frames(5)
    assert not any(f.header["kind"] == "audio" for f in two.frames)
    one.ws.close()
    two.wait_event(lambda e: e["event"] == "audio" and not e["data"]["on"])
    two.result("audio.start", FM)
    sound(two, 2)
    two.result("session.stop")
    two.wait_event(lambda e: e["event"] == "audio" and not e["data"]["on"])


def test_wav_has_what_was_heard(client: Client) -> None:
    client.result("session.start", IQ)
    client.result("audio.start", FM)
    x, _ = sound(client, 15)
    client.result("session.stop")
    d = client.result("audio.save", {"seconds": 1})     # still there after the end
    assert d["path"].endswith("98.1MHz-wfm.wav") and d["seconds"] == 1
    again = client.result("audio.save", {"seconds": 1})
    assert again["path"] != d["path"]
    with wave.open(d["path"]) as w:
        assert (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (AUDIO_RATE, 1, 2)
        y = np.frombuffer(w.readframes(w.getnframes()), "<i2") / 32768
    assert len(y) == AUDIO_RATE and 0.8 < np.abs(y).max() <= 1
    a, no = tones(y, 1000, 2000)
    assert a > 0.1 and no < a / 30


def test_only_the_newest_sound_is_kept() -> None:
    kept, all_of_it = Kept(2), np.arange(300_000).astype("<i2")
    for part in np.array_split(all_of_it[:250_000], 37):
        kept.add(part)
    for seconds in (0.5, 2, 60):
        want = all_of_it[:250_000][-min(96_000, round(seconds * AUDIO_RATE)):]
        assert np.array_equal(kept.last(seconds), want)
    kept.add(all_of_it)                             # more than fits at once
    assert np.array_equal(kept.last(2), all_of_it[-96_000:])


def test_how_much_is_kept_can_change_while_it_plays(client: Client) -> None:
    client.result("session.start", IQ)
    assert client.result("audio.start", FM)["keep"] == 60
    sound(client, 15)
    assert client.result("audio.start", {**FM, "keep": 300})["keep"] == 300
    assert client.result("audio.save")["seconds"] >= 1.4      # nothing was forgotten
    client.result("audio.start", {**FM, "keep": 1})
    assert client.result("audio.save", {"seconds": 30})["seconds"] == 1
    assert client.error("audio.start", {**FM, "keep": 1801})["code"] == "bad_request"


def test_slow_computer_loses_sound_not_samples(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(Receiver, "channel", lambda self, b: (time.sleep(0.5), b[:100])[1])
    want = {"freq": 98.1e6, "mode": "wfm", "squelch": None, "deemphasis_us": 75, "keep": 60,
            "stereo": False}
    lis = Listener(2e6, 98.5e6, want, send=lambda d: None, fail=lambda e: None)
    t0 = time.monotonic()
    for _ in range(40):
        lis.worker.push(np.zeros(BLOCK, np.complex64))
    assert time.monotonic() - t0 < 0.2 and lis.lost >= 20
    lis.worker.stop()


def test_what_was_lost_is_silence_so_that_the_rest_keeps_its_speed(tmp_path: Path) -> None:
    want = {"freq": 98.1e6, "mode": "wfm", "squelch": None, "deemphasis_us": 75, "keep": 60,
            "stereo": False}
    lis = Listener(2e6, 98.5e6, want, send=lambda d: None, fail=lambda e: None)
    x = np.exp(2j * np.pi * -0.4e6 * np.arange(BLOCK) / 2e6).astype(np.complex64)
    for number in range(100):
        if number % 3 != 1:                         # every third never got here
            lis._block(number, x)
    assert lis.save(str(tmp_path), 60)["seconds"] == pytest.approx(100 * BLOCK / 2e6, abs=0.25)
    lis.worker.stop()


def test_numpy_does_not_start_a_thread_for_every_core() -> None:
    code = "import os, hackrf_web.cli; print(os.environ['OPENBLAS_NUM_THREADS'])"
    for given, used in ((None, "1"), ("3", "3")):       # unless somebody wants that
        env = {k: v for k, v in os.environ.items() if k != "OPENBLAS_NUM_THREADS"}
        out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True,
                             env=env | ({"OPENBLAS_NUM_THREADS": given} if given else {}))
        assert out.stdout.strip() == used, out.stderr


def test_a_page_that_left_before_its_sound_began_does_not_keep_it(bridge: RunningBridge) -> None:
    c = bridge.connect()
    c.result("session.start", IQ)

    class Page:
        gone = True

    assert bridge.bridge.sm.audio_start({**FM}, Page()) == {"on": False}
    assert c.result("audio.start", FM)["on"]


def test_recording_is_untouched_by_listening(client: Client) -> None:
    client.result("session.start", IQ)
    client.result("record.start", {"max_seconds": 1})
    client.result("audio.start", FM)
    d = client.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])["data"]
    assert d["seconds"] == 1 and Path(d["path"]).stat().st_size == 4_000_000


def test_a_replayed_station_can_be_heard(make_bridge: Any, tmp_path: Path,
                                         monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "station.iq"
    path.write_bytes(encode_iq(fm(2e6, 0.5e6, 60e3, 1000)))
    write_sigmf_meta(str(path), 100e6, 2e6)
    monkeypatch.setenv("HACKRF_WEB_STUB_REPLAY", str(path))
    c: Client = make_bridge(replay=about_recording(str(path))).connect()
    c.result("session.start", {"mode": "iq"})
    c.result("audio.start", {"freq": 100.5e6})
    sound(c, 2)
    x, _ = sound(c, 4)
    assert tones(x, 1000)[0] > 0.2


# ---------------------------------------------------------------- stereo
def composite(left: np.ndarray, right: np.ndarray, pilot: float = 0.09,
              off: float = 0.0) -> np.ndarray:
    """What a station sends, 250,000 samples a second."""
    w = 2 * np.pi * (19e3 + off) * np.arange(len(left)) / 250e3 + 0.7
    return np.asarray(0.45 * (left + right) + 0.45 * (left - right) * np.sin(2 * w)
                      + pilot * np.sin(w))


def tone(f: float, seconds: float = 2.0, rate: float = 250e3) -> np.ndarray:
    return np.asarray(np.sin(2 * np.pi * f * np.arange(round(seconds * rate)) / rate))


def apart(x: np.ndarray, parts: int = 23) -> tuple[np.ndarray, np.ndarray, Difference]:
    d = Difference()
    both, side = map(np.concatenate, zip(*[d(p) for p in np.array_split(x, parts)], strict=True))
    return both + side, both - side, d


@pytest.mark.parametrize("off", [0.0, 1.5])
def test_left_and_right_are_kept_apart(off: float) -> None:
    left, right, _ = apart(composite(0.5 * tone(1000), 0.3 * tone(3300), off=off))
    w = np.hanning(125000)
    at = {(n, f): abs(np.sum(x[-125000:] * w * np.exp(
        -2j * np.pi * f * np.arange(125000) / 250e3))) * 2 / w.sum()
          for n, x in (("l", left), ("r", right)) for f in (1000, 3300)}
    assert at["l", 1000] == pytest.approx(0.45, rel=0.01)
    assert at["r", 3300] == pytest.approx(0.27, rel=0.01)
    assert at["l", 3300] < 0.003 and at["r", 1000] < 0.005


def test_it_is_what_the_library_makes_of_a_whole_recording() -> None:
    rng = np.random.default_rng(2)
    x = composite(0.4 * tone(700) + 0.02 * rng.normal(size=500000), 0.5 * tone(5000))
    left, right, d = apart(x)
    want, late = fm_stereo_decode(x, 250e3), d._delay
    taps = design_lowpass(250e3, 15e3, num_taps=313)
    for got, lib in zip((left, right), want, strict=True):
        a = np.convolve(got, taps, "same")[200000 + late:400000 + late]
        assert np.abs(a - 2 * lib[200000:400000]).max() < 0.02


def test_stereo_only_with_a_clean_pilot() -> None:
    rng, x = np.random.default_rng(3), composite(tone(1000), tone(1000))
    assert apart(x)[2].blend == 1
    assert apart(composite(tone(1000), tone(1000), pilot=0))[2].blend == 0
    assert apart(rng.normal(0, 0.3, len(x)))[2].blend == 0          # an empty channel
    assert apart(x + rng.normal(0, 0.5, len(x)))[2].blend < 0.3     # a weak station


def test_stereo_through_the_bridge(client: Client) -> None:
    client.result("session.start", IQ)
    assert client.result("audio.start", {**FM, "stereo": True})["stereo"]
    x, got = sound(client, 15)
    h = got[-1].header
    assert h["channels"] == 2 and h["stereo"] and 2 * h["count"] * 2 == len(got[-1].payload)
    left, right = x[0::2][9600:], x[1::2][9600:]
    a, b = tones(left, 1000, 3300)
    assert a > 0.1 and b < a / 20
    a, b = tones(right, 1000, 3300)
    assert b > 0.02 and a < b / 5
    path = client.result("audio.save", {"seconds": 1})["path"]
    with wave.open(path) as w:
        assert w.getnchannels() == 2 and w.getnframes() == 48000
    d = client.result("audio.start", {"freq": 98.9e6, "mode": "nfm", "stereo": True})
    assert not d["stereo"]                                          # there is none
    assert sound(client, 2)[1][-1].header["channels"] == 1


# ---------------------------------------------------------------- single sideband
@pytest.mark.parametrize("mode", ["usb", "lsb"])
@pytest.mark.parametrize("rate", [2e6, 8e6, 20e6])
def test_single_sideband_is_on_pitch(mode: str, rate: float) -> None:
    side, offset = 1 if mode == "usb" else -1, 0.13 * rate + 77     # not on any grid
    t = np.arange(int(rate) // BLOCK * BLOCK) / rate
    iq = 0.01 * np.exp(2j * np.pi * (offset + side * 1000) * t)
    iq += 0.05 * np.exp(2j * np.pi * (offset - side * 1700) * t)    # the other sideband
    iq += 0.05 * np.exp(2j * np.pi * (offset + side * 4500) * t)    # the next one
    x, level = listen(Receiver(rate, offset, mode, 75), iq.astype(np.complex64))
    x = x[:len(x) // 4800 * 4800]
    good, a, b = tones(x, 1000, 1700, 4500)
    assert good == pytest.approx(0.01, rel=0.03) and a < good / 300 and b < good / 300
    assert abs(level + 40) < 0.5
    freq = np.fft.rfftfreq(len(x), 1 / 48000)[np.abs(np.fft.rfft(x * np.hanning(len(x)))).argmax()]
    assert abs(freq - 1000) < 2


@pytest.mark.parametrize("mode,freq", [("usb", 14.2e6), ("lsb", 7.15e6)])
def test_single_sideband_through_the_bridge(client: Client, mode: str, freq: float) -> None:
    client.result("session.start", {**IQ, "center": freq - 0.3e6})
    client.result("audio.start", {"freq": freq, "mode": mode})
    x, _ = sound(client, 12)
    a, b, no = tones(x[14400:], 700, 1900, 1300)
    assert a > 0.1 and b == pytest.approx(a / 2, rel=0.1) and no < a / 20       # and loud enough
    assert np.abs(x).max() < 0.99
    assert client.error("audio.scan", {"mode": mode, "f_min": freq, "f_max": freq + 1e4,
                                       "step": 1e3})["code"] == "bad_request"
