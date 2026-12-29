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

from hackrf_web.listen import AUDIO_RATE, BLOCK, Kept, Listener, Receiver
from hackrf_web.replay import about_recording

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
                 "scan": None, "keep": 60}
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
    want = {"freq": 98.1e6, "mode": "wfm", "squelch": None, "deemphasis_us": 75, "keep": 60}
    lis = Listener(2e6, 98.5e6, want, send=lambda d: None, fail=lambda e: None)
    t0 = time.monotonic()
    for _ in range(40):
        lis.worker.push(np.zeros(BLOCK, np.complex64))
    assert time.monotonic() - t0 < 0.2 and lis.lost >= 20
    lis.worker.stop()


def test_what_was_lost_is_silence_so_that_the_rest_keeps_its_speed(tmp_path: Path) -> None:
    want = {"freq": 98.1e6, "mode": "wfm", "squelch": None, "deemphasis_us": 75, "keep": 60}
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
