"""Nothing gets stuck: damaged files, full disks, stops, and work that nobody waits for."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import os
import shutil
import struct
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import Client, RunningBridge, until
from hackrfpy.sigmf import write_sigmf_meta
from test_quality import RATE, SETTINGS, WANT, bursts, triggered

from hackrf_web import importer, labels, prepare, trigger
from hackrf_web.params import BridgeError
from hackrf_web.pipeline import BLOCK
from hackrf_web.prepare import Plan, Prepared
from hackrf_web.recorder import Recorder
from hackrf_web.replay import find, recordings
from hackrf_web.sentlog import SentLog

IQ = {"mode": "iq", "center": 98e6, "sample_rate": 2e6}
RUN = {"kind": "record", "iq": {**IQ, "lna": 16, "vga": 20}, "seconds": 0.2, "count": 1}


def recording(folder: Path, name: str = "good.iq", seconds: float = 1.0) -> Path:
    path = folder / name
    np.full(int(2 * 2e6 * seconds), 20, np.int8).tofile(path)
    write_sigmf_meta(str(path), 100e6, 2e6)
    return path


def damage(path: Path, change: str) -> None:
    side = path.with_suffix(".sigmf-meta")
    text = side.read_text()
    meta = json.loads(text)
    if change == "deep":
        side.write_text("[" * 100_000)
    elif change == "infinite":
        side.write_text(text.replace('"core:sample_rate": 2000000.0', '"core:sample_rate": 1e999'))
    elif change == "nothing":
        side.write_text("")
    elif change == "list":
        side.write_text("[]")
    elif change == "nan":
        meta["global"]["hackrf-web:details"] = {"experiment": {"name": "x", "gain": float("nan")}}
        meta["annotations"] = [{"core:sample_start": float("inf"), "core:label": "a"},
                               {"core:sample_start": 5, "core:freq_lower_edge": float("nan"),
                                "core:freq_upper_edge": 1.0, "core:label": "b"},
                               {"core:sample_start": 5, "core:label": "c"}]
        side.write_text(json.dumps(meta))


# ---------------------------------------------------------------- damaged files
@pytest.mark.parametrize("change", ["deep", "infinite", "nothing", "list"])
def test_one_damaged_recording_does_not_hide_the_others(tmp_path: Path, change: str) -> None:
    recording(tmp_path)
    damage(recording(tmp_path, "bad.iq"), change)
    got = {r["name"]: r for r in recordings(str(tmp_path))}
    assert set(got) == {"good.iq", "bad.iq"}
    assert got["bad.iq"]["problem"] and "problem" not in got["good.iq"]
    assert find(str(tmp_path), "good.iq")[1]["sample_rate"] == 2e6
    with pytest.raises(ValueError, match="bad.iq"):
        find(str(tmp_path), "bad.iq")
    for name in ("../good.iq", "none.iq", None, 5, "good.sigmf-meta"):
        with pytest.raises(ValueError, match="no recording"):
            find(str(tmp_path), name)


def test_numbers_that_are_none_still_get_an_answer(bridge: RunningBridge) -> None:
    damage(recording(bridge.record_dir), "nan")
    c = bridge.connect()
    assert len(c.result("record.list")["recordings"]) == 1
    assert [a["label"] for a in c.result("record.labels", {"name": "good.iq"})["labels"]] == ["c"]
    assert c.error("record.details", {"name": "good.iq"})["code"] == "internal"


def test_a_label_and_a_new_sidecar_at_the_same_time(tmp_path: Path) -> None:
    rec = Recorder(str(tmp_path), SETTINGS, 10)
    rec.write_codes(np.zeros(2 * BLOCK, np.int8), time.time())
    rec.close()

    def again() -> None:
        for _ in range(30):
            rec.write_sidecar(session_overruns=1)
    other = threading.Thread(target=again)
    other.start()
    for i in range(30):
        labels.add(rec.path, i, 1, f"n{i}")
    other.join()
    assert [a["core:label"] for a in labels.raw(rec.path)] == [f"n{i}" for i in range(30)]
    assert rec.read_sidecar()["global"]["core:dataset"] == os.path.basename(rec.path)
    assert not list(tmp_path.glob("*.new"))


def test_a_sidecar_that_is_being_read_is_tried_again(tmp_path: Path,
                                                     monkeypatch: pytest.MonkeyPatch) -> None:
    path, real, tries = str(recording(tmp_path)), os.replace, [0]

    def windows(a: Any, b: Any) -> None:
        tries[0] += 1
        if tries[0] < fails:
            raise PermissionError("in use")
        real(a, b)
    monkeypatch.setattr(labels.os, "replace", windows)
    fails = 3
    labels.add(path, 0, 10, "a")
    fails = 99
    with pytest.raises(PermissionError):
        labels.add(path, 0, 10, "b")
    assert [a["core:label"] for a in labels.raw(path)] == ["a"]
    assert not list(tmp_path.glob("*.new"))


def test_the_transmit_log_takes_any_name(tmp_path: Path) -> None:
    log = SentLog(str(tmp_path))
    s = {"freq": 1e8, "signal": {"kind": "tone", "text": "\ud800"}, "txvga": 0, "amp": False,
         "sample_rate": 2e6, "amplitude": 1, "ppm": 0}
    log.add(0, 1, s, {"experiment": {"name": "\ud800x"}}, "done")
    assert "\\ud800x" in Path(log.path).read_text("utf-8")


# ---------------------------------------------------------------- the trigger
def test_a_long_signal_does_not_make_it_slow(tmp_path: Path) -> None:
    rate = 20e6
    want = trigger.wanted({**WANT, "max_seconds": 600, "after": 0.1}, rate, 100e6)
    rec = type("Rec", (), {"samples": 1, "full": False, "write_codes": lambda *_: None})()
    it = trigger.Trigger(rate, 100e6, want, begin=lambda: rec, end=lambda *_: None, fail=print)
    it._worker.stop()
    spent = []
    for k in range(20_000):                         # a minute of it
        it._held.append((k, b"", 0.0))
        it._loud.append((k, k * BLOCK, (k + 1) * BLOCK))
        it._looked = k
        begin = time.perf_counter()
        it._decide()
        spent.append(time.perf_counter() - begin)
    assert len(it._loud) < 500
    assert np.median(spent[-1000:]) < 1e-4          # it was 0.8 ms, a quarter of a block's time


def test_a_full_disk_leaves_whole_files(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    real, wrote = Recorder.write_codes, [0]

    def full(self: Recorder, *a: Any, **k: Any) -> None:
        wrote[0] += 1
        if wrote[0] > 5:
            raise OSError("no space left")
        real(self, *a, **k)
    monkeypatch.setattr(Recorder, "write_codes", full)
    closed: list[tuple[Recorder, int, int]] = []
    it = trigger.Trigger(RATE, 100e6, trigger.wanted(WANT, RATE, 100e6),
                         begin=lambda: Recorder(str(tmp_path), SETTINGS, 5),
                         end=lambda r, a, b: (r.close(), closed.append((r, a, b)))[1], fail=print)
    with pytest.raises(OSError):
        for i, b in enumerate(bursts(3, (1, 3, 300e3)).reshape(-1, BLOCK)):
            it.push(b)
            while it._looked < i:
                time.sleep(0.0005)
    with pytest.raises(OSError):
        it.finish()
    (rec, _, _), = closed
    assert rec._fh.closed and os.path.getsize(rec.path) == 2 * rec.samples > 0


def test_a_label_that_fails_does_not_end_it(bridge: RunningBridge,
                                            monkeypatch: pytest.MonkeyPatch) -> None:
    def no(*_: Any) -> None:
        raise OSError("in use")
    monkeypatch.setattr(labels, "add", no)
    c = bridge.connect()
    c.result("session.start", {**IQ, "center": 434.3e6})
    c.result("trigger.start", {"freq": 433.92e6, "width": 100e3, "before": 0.1, "after": 0.1,
                               "count": 2, "max_seconds": 0.3, "above": 10})
    e = c.wait_event(lambda m: m["event"] == "trigger" and not m["data"]["on"], 30)
    assert e["data"]["recorded"] == 2


def test_the_same_result_as_before_with_two_signals(tmp_path: Path) -> None:
    it, files = triggered(tmp_path, bursts(4, (1.2, 1.3, 300e3), (1.45, 1.6, 300e3),
                                           (2.6, 2.7, 300e3)))
    assert len(files) == 2                          # the first two are nearer than `after`
    assert (files[0][2] - files[0][1]) / RATE == pytest.approx(0.4, abs=0.01)


def test_it_gives_up_after_the_time_that_was_asked_for(tmp_path: Path,
                                                      monkeypatch: pytest.MonkeyPatch) -> None:
    now = [100.0]
    monkeypatch.setattr(trigger.time, "monotonic", lambda: now[0])
    it = trigger.Trigger(RATE, 100e6, trigger.wanted({**WANT, "within": 60}, RATE, 100e6),
                         begin=lambda: None, end=lambda *_: None, fail=print)   # type: ignore
    block = np.zeros(BLOCK, np.complex64)
    now[0] += 59
    it.push(block)
    assert not it.over
    now[0] += 2
    it.push(block)
    assert "time is over" in it.over
    it.finish()


def test_what_does_not_end_becomes_the_new_quiet(tmp_path: Path) -> None:
    x = bursts(7, (1, 7, 300e3)) + bursts(7, (5.5, 5.8, 301e3)) * 8      # stronger for a moment
    it, files = triggered(tmp_path, x.astype(np.complex64), max_seconds=0.5, after=0.1)
    assert len(files) == 2
    assert files[0][0].samples / RATE == 0.5
    assert files[1][0].samples / RATE < 0.6


# ---------------------------------------------------------------- stops
def test_stopping_a_transmission_leaves_a_run_that_waits(make_bridge: Any) -> None:
    c = make_bridge(allow_tx=True).connect()
    c.result("run.start", {**RUN, "wait": 3600})
    assert c.result("tx.stop") == {"state": "idle"}
    assert c.result("run.status")["on"]
    c.result("run.stop")
    assert not c.result("run.status")["on"]


def test_a_stalled_board_is_let_go_when_the_last_page_leaves(
        make_bridge: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HACKRF_WEB_STUB_STALL_AFTER", "0.5")
    b = make_bridge(grace=0.1)
    c = b.connect()
    c.result("session.start", IQ)
    time.sleep(1)                                   # by now nothing comes any more
    c.ws.close()
    until("the board is free again", lambda: b.bridge.sm.state == "idle", 12)


def test_long_work_does_not_hold_up_a_stop(client: Client, monkeypatch: pytest.MonkeyPatch,
                                           bridge: RunningBridge) -> None:
    gate = threading.Event()
    monkeypatch.setattr(bridge.bridge.sm, "recording_overview", lambda *_: gate.wait(20) and b"")
    client.result("session.start", IQ)
    client.result("record.start", {"max_seconds": 5})
    for k in range(20):
        client.ws.send(json.dumps({"id": 1000 + k, "method": "record.overview", "params": {}}))
    begin = time.monotonic()
    client.result("bridge.ping")
    client.result("record.stop")
    assert time.monotonic() - begin < 3
    gate.set()


# ---------------------------------------------------------------- what nobody waits for
def test_a_newer_one_ends_the_older(make_bridge: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(prepare, "PIECE", 1000)
    real, begun = Prepared._go_on, threading.Event()

    def slowly(self: Prepared) -> None:
        begun.set()
        time.sleep(0.005)
        real(self)
    monkeypatch.setattr(Prepared, "_go_on", slowly)
    b = make_bridge(allow_tx=True)
    c = b.connect()
    c.ws.send(json.dumps({"id": 900, "method": "tx.prepare", "params": {
        "signal": {"kind": "noise", "width": 1e5}}}))
    assert begun.wait(5)
    begin = time.monotonic()
    monkeypatch.setattr(prepare, "PIECE", 4_000_000)
    c.result("tx.prepare", {"signal": {"kind": "two_tone"}})
    assert time.monotonic() - begin < 5
    until("the old file is gone", lambda: len(os.listdir(b.bridge.sm._shelf.folder)) == 1)


def test_the_bridge_ends_while_something_is_prepared(tmp_path: Path) -> None:
    ends = [False]
    recording(tmp_path, seconds=2)
    for what in ({"file": "good.iq"}, {"signal": {"kind": "two_tone"}},
                 {"file": "good.iq", "channel": {"offset": 0, "width": 1e4}}):
        folder = tmp_path / "out"
        folder.mkdir()
        count = [0]

        def given_up() -> bool:
            count[0] += 1
            return count[0] > 1
        with pytest.raises(BridgeError, match="not needed"):
            Prepared(str(folder), str(tmp_path), what, 30, given_up)
        assert not os.listdir(folder)
        ends[0] = True
        with pytest.raises(BridgeError, match="not needed"):
            Plan(str(folder), str(tmp_path), {"items": [{"prepare": what, "seconds": 1}]}, 30,
                 lambda: ends[0])
        shutil.rmtree(folder)


def test_limits_that_change_in_between_count(make_bridge: Any) -> None:
    b = make_bridge(allow_tx=True)
    c, sm = b.connect(), b.bridge.sm
    made = c.result("tx.prepare", {"signal": {"kind": "two_tone"}})
    real = sm._launch

    def late(*a: Any, **k: Any) -> Any:             # another page is faster by a moment
        sm.limits.set({"ranges": [[1e9, 2e9]], "max_txvga": 0, "amp": False, "max_seconds": 1})
        return real(*a, **k)
    sm._launch = late
    for method, p in (("tx.send", {"id": made["id"]}), ("tx.tone", {})):
        e = c.error(method, {"freq": 433.92e6, "duration": 1, "confirm": True, **p})
        assert (e["code"], "changed" in e["message"] or "outside" in e["message"]) in (
            ("busy", True), ("not_allowed", True)), e
    assert sm.sent.status()["sent"] == []


# ---------------------------------------------------------------- bringing in
def test_a_low_rate_is_brought_in_piece_by_piece(tmp_path: Path,
                                                 monkeypatch: pytest.MonkeyPatch) -> None:
    n = 40_000
    x = 0.5 * np.exp(2j * np.pi * 0.05 * np.arange(n))
    np.stack([x.real, x.imag], 1).astype(np.float32).tofile(tmp_path / "slow.cf32")
    most, real = [0], importer.StreamingResampler.__call__

    def seen(self: Any, x: np.ndarray) -> Any:
        y = real(self, x)
        most[0] = max(most[0], len(np.asarray(y)))
        return y
    monkeypatch.setattr(importer.StreamingResampler, "__call__", seen)
    name = importer.bring_in(str(tmp_path), {"name": "slow.cf32", "center": 1e8,
                                             "sample_rate": 8000})
    assert most[0] <= 2 * importer.PIECE
    assert os.path.getsize(tmp_path / name) == pytest.approx(2 * n * 250, rel=0.01)


def test_a_wav_with_an_impossible_rate_is_refused(tmp_path: Path) -> None:
    head = struct.pack("<4sI8sIHHIIHH4sI", b"RIFF", 400_036, b"WAVEfmt ", 16, 1, 2, 40_000_000, 0,
                       4, 16, b"data", 400_000)
    (tmp_path / "fast.wav").write_bytes(head + bytes(range(1, 251)) * 1600)
    with pytest.raises(BridgeError, match="sample_rate"):
        importer.bring_in(str(tmp_path), {"name": "fast.wav", "center": 1e8})
