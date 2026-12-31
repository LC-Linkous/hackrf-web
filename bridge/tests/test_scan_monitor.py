"""Scanning channels, and the list of bursts."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import csv
import json
import re
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import Client
from sdr_dsp.core import design_lowpass
from sdr_dsp.stream import StreamingDecimator, StreamingFIR

from hackrf_web.channel import Thin
from hackrf_web.decode import DECODERS
from hackrf_web.monitor import BurstFinder, Monitor
from hackrf_web.packetlog import PacketLog, Seen
from hackrf_web.pipeline import BLOCK
from hackrf_web.scan import ChannelScan
from hackrf_web.worker import BlockWorker

SPAN = {"mode": "iq", "center": 100.6e6, "sample_rate": 8e6}
FM = {"f_min": 97.1e6, "f_max": 104.1e6, "step": 0.2e6, "stay": 0.4}


def noise(n: int, rms: float, seed: int = 0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return (rms * (rng.standard_normal(n) + 1j * rng.standard_normal(n)) / 2 ** 0.5).astype(
        np.complex64)


# ---------------------------------------------------------------- scanning
def stops(c: Client, n: int) -> list[float]:
    """The next n frequencies it stops on."""
    out: list[float] = []
    while len(out) < n:
        d = c.wait_event(lambda e: e["event"] == "audio")["data"]
        if d["freq"] is not None and (not out or out[-1] != d["freq"]):
            out.append(d["freq"])
    return out


def test_scan_visits_every_station_in_turn(client: Client) -> None:
    client.result("session.start", SPAN)
    d = client.result("audio.scan", FM)
    assert d["scan"]["f_min"] == FM["f_min"]
    # the three stations of the simulated board, none beside them, and round again
    assert stops(client, 4) == pytest.approx([98.1e6, 101.3e6, 103.7e6, 98.1e6])
    d = client.result("session.status")["audio"]
    assert d["scan"]["passes"] >= 1
    client.result("audio.start", {"freq": 101.3e6})             # stay here
    assert client.result("session.status")["audio"]["scan"] is None


def test_next_leaves_a_station(client: Client) -> None:
    client.result("session.start", SPAN)
    assert client.error("audio.next")["code"] == "bad_request"
    client.result("audio.scan", {**FM, "stay": 0})              # until it is quiet: never
    assert stops(client, 1) == [98.1e6]
    time.sleep(1)
    assert client.result("session.status")["audio"]["freq"] == 98.1e6
    client.result("audio.next")
    assert stops(client, 1) == pytest.approx([101.3e6])


def test_scan_settings_are_checked(client: Client) -> None:
    client.result("session.start", SPAN)
    for bad in ({"f_min": 90e6}, {"f_max": 110e6}, {"f_max": 97e6}, {"step": 0}, {"step": 1e3},
                {"stay": -1}):
        assert client.error("audio.scan", {**FM, **bad})["code"] == "bad_request"
    assert client.error("audio.scan", {"f_max": 100e6, "step": 1e5})["code"] == "bad_request"


def test_scan_goes_through_a_list(client: Client) -> None:
    client.result("session.start", SPAN)
    mhz = [98.1e6, 99.3e6, 101.3e6, 103.7e6]        # nothing is sent on the second
    d = client.result("audio.scan", {"freqs": mhz[::-1], "stay": 0.4})
    assert d["scan"] == {"f_min": 98.1e6, "f_max": 103.7e6, "step": None, "stay": 0.4,
                         "channels": 4, "passes": 0}
    assert stops(client, 4) == [98.1e6, 101.3e6, 103.7e6, 98.1e6]
    client.result("audio.scan", {"freqs": [101.3e6, 103.7e6], "stay": 0.4})      # without one
    assert set(stops(client, 5)[1:]) == {101.3e6, 103.7e6}
    for bad in ([], "x", [98.1e6, "y"], [98.1e6, 400e6], [98.1e6] * 4001, None):
        assert client.error("audio.scan", {"freqs": bad})["code"] == "bad_request"
    assert client.result("audio.start", {"freq": 98.1e6, "freqs": [1]})["scan"] is None


def test_neighbours_in_a_list_are_those_that_overlap() -> None:
    plan = {"f_min": 150e6, "f_max": 150.6e6, "step": None, "stay": 0,
            "freqs": [150.6e6, 150e6, 150.01e6]}
    scan = ChannelScan(2e6, 150.3e6, plan, 15e3, None)
    t = np.arange(BLOCK) / 2e6
    iq = noise(BLOCK, 0.001) + sum(
        a * np.exp(2j * np.pi * f * t) for a, f in ((0.1, -0.3e6), (0.09, -0.29e6), (0.05, 0.3e6)))
    assert scan.look(iq.astype(np.complex64), 0.0) and scan.freq == 150e6
    scan.skip()
    assert scan.look(iq.astype(np.complex64), 0.1) and scan.freq == 150.6e6


def test_scan_follows_a_conversation() -> None:
    plan = {"f_min": 150e6, "f_max": 151e6, "step": 12.5e3, "stay": 0}
    scan = ChannelScan(2e6, 150.5e6, plan, 15e3, None)
    t = np.arange(BLOCK) / 2e6
    voice = (0.02 * np.exp(2j * np.pi * -0.2e6 * t)).astype(np.complex64)
    at = []
    for k in range(100):                                        # ten looks a second
        on = 20 <= k < 40 or 50 <= k < 60                       # a pause of 1 s
        scan.look(noise(BLOCK, 0.005, k) + on * voice, k / 10)
        at.append(scan.freq)
    assert at[:20] == [None] * 20
    assert at[20:79] == [150.3e6] * 59                          # through the pause, and 2 s on
    assert at[80:] == [None] * 20


# ---------------------------------------------------------------- monitor
def find(iq: np.ndarray, rate: float, above: float = 12, gap: float = 0.005) -> list[Any]:
    f = BurstFinder(rate, 915e6, above, gap)
    out = []
    for k, b in enumerate(iq[:len(iq) // BLOCK * BLOCK].reshape(-1, BLOCK)):
        out += f.block(k, b)
    return out


def test_bursts_are_measured_right() -> None:
    rate = 8e6
    iq = noise(60 * BLOCK, 0.01)
    t = np.arange(len(iq)) / rate
    def add(start: float, length: float, offset: float, amp: float) -> None:
        on = (t >= start) & (t < start + length)
        iq[on] += (amp * np.exp(2j * np.pi * offset * t[on])).astype(np.complex64)
    add(0.100, 0.020, 1.0e6, 0.1)
    add(0.110, 0.003, -2.0e6, 0.05)         # at the same time, somewhere else
    add(0.200, 0.004, 0.5e6, 0.1)
    add(0.207, 0.004, 0.5e6, 0.1)           # 3 ms later: the same transmission
    add(0.300, 0.004, 0.5e6, 0.1)
    got = sorted(find(iq, rate), key=lambda b: b["at"])
    assert [round(b["at"], 3) for b in got] == [0.1, 0.11, 0.2, 0.3]
    assert [b["seconds"] for b in got] == pytest.approx([0.020, 0.003, 0.011, 0.004], abs=6e-4)
    assert [b["freq"] for b in got] == pytest.approx([916e6, 913e6, 915.5e6, 915.5e6], abs=3e3)
    assert got[0]["level"] == pytest.approx(-20, abs=0.5)
    assert all(b["width"] < 60e3 and not b["steady"] for b in got)


@pytest.mark.parametrize("rate", [2e6, 20e6])
def test_noise_makes_no_bursts(rate: float) -> None:
    assert find(noise(200 * BLOCK, 0.01), rate) == []


def test_a_steady_signal_is_told_once() -> None:
    iq = noise(80 * BLOCK, 0.01)                                # 2.6 s at 2 Msps
    iq += (0.1 * np.exp(2j * np.pi * 3e5 * np.arange(len(iq)) / 2e6)).astype(np.complex64)
    got = find(iq, 2e6)
    assert len(got) == 1 and got[0]["steady"]


def test_monitor_lists_the_simulated_packets(client: Client) -> None:
    assert client.error("monitor.start")["code"] == "busy"
    client.result("session.start", {**SPAN, "center": 914e6})
    assert client.error("monitor.start", {"above": 1})["code"] == "bad_request"
    t0 = time.time()
    assert client.result("monitor.start") == {
        "on": True, "decode": "bursts", "above": 12, "gap_ms": 5, "freq": None,
        "width": 250e3, "sf": 0, "text": False, "log": None, "resume": False, "f_min": None,
        "f_max": None, "spreadsheet_safe": True}
    got: list[Any] = []
    while len(got) < 30:
        d = client.wait_event(lambda e: e["event"] == "bursts")["data"]
        got += d["bursts"]
    assert d["lost"] == 0 and d["total"] >= 30
    long = [b for b in got if b["seconds"] > 0.004]
    short = [b for b in got if b["seconds"] < 0.003]
    assert len(long) + len(short) == len(got) and abs(len(long) - len(short)) <= 2
    assert all(abs(b["freq"] - 915.2e6) < 20e3 and 50e3 < b["width"] < 200e3 for b in got)
    assert all(b["steady"] is False for b in got)
    assert all(t0 - 1 < b["t"] < time.time() + 1 for b in got)
    client.result("audio.start", {"freq": 913e6, "mode": "nfm"})        # both at once
    assert client.result("session.status")["monitor"]["on"]
    client.result("session.stop")
    client.wait_event(lambda e: e["event"] == "monitor" and not e["data"]["on"])


def test_monitor_keeps_to_its_range(client: Client) -> None:
    client.result("session.start", {**SPAN, "center": 914e6})
    for bad in ({"f_min": 915e6, "f_max": 914e6}, {"f_min": 930e6}, {"f_max": 900e6},
                {"f_min": "x"}):
        assert client.error("monitor.start", bad)["code"] == "bad_request"
    assert client.result("monitor.start", {"f_min": 912e6, "f_max": 916e6})["f_max"] == 916e6
    f = BurstFinder(8e6, 915e6, 12, 0.005, f_min=916e6)
    iq = noise(20 * BLOCK, 0.01)
    t = np.arange(BLOCK)
    for offset in (2e6, -2e6):
        iq[3 * BLOCK:4 * BLOCK] += (0.1 * np.exp(2j * np.pi * offset * t / 8e6)).astype(
            np.complex64)
    got = [b for k, x in enumerate(iq.reshape(-1, BLOCK)) for b in f.block(k, x)]
    assert [round(b["freq"] / 1e6) for b in got] == [917]


def test_a_full_band_is_found_the_same_way_as_bursts() -> None:
    # stations that are on all the time, one that begins, one that ends, and short bursts
    rng, rate, blocks = np.random.default_rng(4), 8e6, 160
    t = np.arange(blocks * BLOCK) / rate
    iq = noise(len(t), 0.002)
    for f in (-3e6, -2e6, 0.5e6, 2.2e6):
        wobble = np.cumsum(np.repeat(rng.standard_normal(len(t) // 64), 64)) / rate * 3e4
        iq += (0.05 * np.exp(2j * np.pi * (f * t + wobble))).astype(np.complex64)
    iq[: 70 * BLOCK + 1000] += (0.05 * np.exp(2j * np.pi * 3e6 * t[: 70 * BLOCK + 1000]))
    burst = slice(40 * BLOCK + 9000, 40 * BLOCK + 9000 + int(0.004 * rate))
    iq[burst] += (0.05 * np.exp(-2j * np.pi * 1e6 * t[burst])).astype(np.complex64)
    f = BurstFinder(rate, 100e6, 12, 0.005)
    got = [b for k, x in enumerate(iq.reshape(-1, BLOCK)) for b in f.block(k, x)
           if b["level"] > -40]                     # the rest is noise
    steady = sorted(round(b["freq"] / 1e6, 1) for b in got if b["steady"])
    assert steady == [97, 98, 100.5, 102.2]
    ended = [b for b in got if not b["steady"] and b["seconds"] > 0.1]
    assert [round(b["freq"] / 1e6, 1) for b in ended] == [103]
    assert ended[0]["seconds"] == pytest.approx((70 * BLOCK + 1000) / rate, abs=0.001)
    short = [b for b in got if b["seconds"] < 0.1]
    assert [round(b["freq"] / 1e6, 1) for b in short] == [99]
    assert short[0]["seconds"] == pytest.approx(0.004, abs=0.0006)
    assert all(-27 < b["level"] < -25 for b in got)


def test_times_go_on_when_blocks_are_lost(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    class Counts:                                   # a decoder that only counts its samples
        bad, given = 0, 0

        def __init__(self, *_: Any) -> None:
            pass

        def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
            self.given += 1
            return [{"at": (self.given - 1) * BLOCK / 8e6, **found(), "raw": f"{number:04x}"}]

    monkeypatch.setitem(DECODERS, "ble", Counts)    # type: ignore[arg-type]
    told: list[dict[str, Any]] = []
    want = {"decode": "ble", "log": False}
    mon = Monitor(8e6, 1e8, want, folder=str(tmp_path), tell=lambda k, d: told.append(d),
                  fail=lambda e: None, clock=lambda: 1000.0)
    for number in (0, 1, 5, 6, 9):
        mon._block(number, np.zeros(1))
    assert [round((p["t"] - 1000) * 8e6 / BLOCK) for p in mon._waiting] == [0, 1, 5, 6, 9]
    mon.stop()


@pytest.mark.parametrize("name", ["=1+1", "'=1+1", "-5", "'-x", "+49", "@a", "a\rb",
                                  'say "hi",\r\n', "'quoted'", " x ", "\0\x07", "\u00e4\U0001f600"])
def test_a_name_goes_into_the_log_as_it_was_received(tmp_path: Path, name: str) -> None:
    log = PacketLog(str(tmp_path), "ble")
    log.write([{"t": 0.0, "seen": 1, "type": "x", "who": name, "name": name, "info": name,
                "freq": 1.0, "level": 0.0, "raw": "", "facts": {"name": name}}])
    log.close()
    with open(log.path, newline="", encoding="utf-8") as f:
        row = list(csv.DictReader(f))[0]
    for k in ("from", "name", "says"):
        got = row[k]
        assert not got.startswith(("=", "+", "-", "@"))
        assert (got[1:] if re.match(r"'+[=+\-@]", got) else got) == name
    assert json.loads(row["facts"])["name"] == name
    assert "as_received" not in row


def test_the_page_chooses_what_the_log_is_for(client: Client) -> None:
    client.result("session.start", {**SPAN, "center": 2403e6})
    for want, columns in (({}, 10), ({"spreadsheet_safe": True}, 10),
                          ({"spreadsheet_safe": False}, 11)):
        d = client.result("monitor.start", {"decode": "ble", "log": True, **want})
        assert d["spreadsheet_safe"] == (columns == 10)
        path = client.wait_event(lambda e: e["event"] == "packets" and e["data"]["log"]["packets"]
                                 )["data"]["log"]["path"]
        client.result("monitor.stop")
        with open(path, newline="", encoding="utf-8") as f:
            assert {len(r) for r in csv.reader(f)} == {columns}
    assert client.error("monitor.start", {"spreadsheet_safe": "no"})["code"] == "bad_request"


@pytest.mark.parametrize("name", ["=1+1", "'=1+1", "-5", "@a", 'say "hi",\r\n', "plain"])
def test_a_log_for_scripts_adds_nothing(tmp_path: Path, name: str) -> None:
    p = {"t": 0.0, "seen": 1, "type": "x", "who": name, "name": name, "info": name,
         "freq": 1.0, "level": 0.0, "raw": "", "facts": {}}
    log = PacketLog(str(tmp_path), "ble", safe=False)
    log.write([p])
    log.close()
    with open(log.path, newline="", encoding="utf-8") as f:
        row = list(csv.DictReader(f))[0]
    assert (row["from"], row["name"], row["says"], row["as_received"]) == (name, name, name, "yes")
    # Rows of the two kinds never get into one file, also when taking turns
    same, other = (PacketLog(str(tmp_path), "ble", log, safe=s) for s in (False, True))
    for x in (same, other):
        x.write([p])
        x.close()
    assert same.path == log.path != other.path
    for path in (log.path, other.path):
        with open(path, newline="", encoding="utf-8") as f:
            assert len({len(r) for r in csv.reader(f)}) == 1


def test_a_packet_that_breaks_the_reader_costs_only_itself(
        monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    class Trips:
        bad = 0

        def __init__(self, *_: Any) -> None:
            self.n = 0

        def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
            if number in (2, 5):
                raise IndexError("malformed")
            self.n += 1
            return [{"at": (self.n - 1) * BLOCK / 8e6, "who": "", "type": "", "name": "",
                     "facts": {}, "info": "", "freq": 0, "level": 0, "raw": ""}]

    monkeypatch.setitem(DECODERS, "ble", Trips)     # type: ignore[arg-type]
    mon = Monitor(8e6, 1e8, {"decode": "ble", "log": False}, folder=str(tmp_path),
                  tell=lambda k, d: None, fail=lambda e: None, clock=lambda: 1000.0)
    for number in range(8):
        mon._block(number, np.zeros(1))
    assert [round((p["t"] - 1000) * 8e6 / BLOCK) for p in mon._waiting] == [0, 1, 3, 4, 6, 7]
    assert mon._bad == 2
    monkeypatch.setattr(Trips, "block", lambda *_: [][1])
    with pytest.raises(IndexError):                 # but one that never works ends it
        for number in range(8, 20):
            mon._block(number, np.zeros(1))
    mon.stop()


def test_a_worker_that_ends_keeps_nothing() -> None:
    gate = threading.Event()
    w = BlockWorker("x", 8e6, lambda n, b: gate.wait(5) and None, lambda e: None)
    w.start()
    for _ in range(80):
        w.push(np.zeros(BLOCK, np.complex64))
    assert w.lost and w._blocks.qsize() > 50
    w.stop()
    gate.set()
    w.join(2)
    assert w._blocks.empty()


def test_the_log_has_every_burst(client: Client) -> None:
    client.result("session.start", {**SPAN, "center": 914e6})
    path = client.result("monitor.start", {"log": True})["log"]["path"]
    while client.wait_event(lambda e: e["event"] == "bursts")["data"]["total"] < 20:
        pass
    client.result("monitor.stop")
    with open(path, encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    assert len(rows) >= 20 and 910e6 < float(rows[0]["freq_hz"]) < 918e6
    assert client.result("monitor.start")["log"] is None


def found(**more: Any) -> dict[str, Any]:
    return {"t": 1.5, "type": "x", "who": "AA", "name": "", "info": "i", "freq": 1e8,
            "level": -40.0, "raw": "01", "seen": 1, "facts": {"channel": 6, "says": "a, \"b\""},
            **more}


def test_repeats_are_counted() -> None:
    seen = Seen("ble")
    assert [seen(found()), seen(found()), seen(found(raw="02")), seen(found(who="BB")),
            seen(found())] == [1, 2, 1, 1, 3]
    seen = Seen("wifi")                             # the time is in the bytes: go by the words
    assert [seen(found(raw="01")), seen(found(raw="02")), seen(found(info="j"))] == [1, 2, 1]


def test_the_log_is_made_late_never_overwritten_and_safe_to_open(tmp_path: Path) -> None:
    folder = tmp_path / "new"
    a, b = PacketLog(str(folder), "ble"), PacketLog(str(folder), "ble")
    a.write([])
    assert not folder.exists()
    a.write([found(name='=HYPERLINK("http://x")', info='says "a, b"\nand more')])
    b.write([found()])
    a.close()
    a.write([found()])                              # too late: no new file for it
    b.close()
    assert a.path != b.path and len(list(folder.iterdir())) == 2 and a.count == 1
    with open(a.path, encoding="utf-8", newline="") as f:
        row = list(csv.DictReader(f))[0]
    assert row["time_utc"] == "1970-01-01T00:00:01.500+00:00"
    assert row["name"].startswith("'=") and row["says"] == 'says "a, b"\nand more'
    assert json.loads(row["facts"]) == {"channel": 6, "says": 'a, "b"'}


def test_logs_can_be_listed_and_read_and_nothing_else(client: Client) -> None:
    client.result("session.start", {**SPAN, "center": 914e6})
    path = Path(client.result("monitor.start", {"log": True})["log"]["path"])
    while client.wait_event(lambda e: e["event"] == "bursts")["data"]["total"] < 5:
        pass
    (now,) = client.result("log.list")["logs"]
    assert (now["name"], now["decode"], now["writing"]) == (path.name, "bursts", True)
    client.result("monitor.stop")
    client.result("session.stop")
    (path.parent / "monitor-secret.csv").write_text("no")
    (path.parent / "other.txt").write_text("no")
    found = client.result("log.list")
    assert [a["name"] for a in found["logs"]] == [path.name] and not found["logs"][0]["writing"]
    client.frames.clear()
    client.result("log.read", {"name": path.name, "offset": 5, "length": 9})
    f = client.frames[-1]
    assert (f.header["kind"], f.header["offset"]) == ("file", 5)
    assert bytes(f.payload) == path.read_bytes()[5:14]
    for name in ("other.txt", "monitor-secret.csv", "../" + path.name, str(path), path.name + "\n",
                 "monitor-ble-2026-01-01-00-00-00.csv", None):
        e = client.error("log.read", {"name": name, "offset": 0, "length": 9})
        assert e["code"] == "bad_request", name


def test_a_log_goes_on_where_the_last_one_ended(client: Client, tmp_path: Path) -> None:
    a = PacketLog(str(tmp_path), "ble")
    a.write([found()])
    a.close()
    b = PacketLog(str(tmp_path), "ble", a)
    b.write([found(), found()])
    b.close()
    assert b.path == a.path and b.count == 3
    assert len(Path(a.path).read_text().splitlines()) == 4          # with one line of names
    quiet = PacketLog(str(tmp_path), "ble", b)      # a turn in which nothing came
    quiet.close()
    later = PacketLog(str(tmp_path), "ble", quiet)
    later.write([found()])
    later.close()
    assert later.path == a.path and later.count == 4
    Path(a.path).unlink()
    c = PacketLog(str(tmp_path), "ble", b)
    c.write([found()])
    c.close()
    assert len(Path(c.path).read_text().splitlines()) == 2
    # over the bridge: taking turns makes one file for each kind, and goes on counting
    client.result("session.start", {**SPAN, "center": 2403e6})
    paths: set[str] = set()
    seen: dict[str, int] = {}                       # by sender: each has a count of its own
    for _ in range(2):
        for decode in ("ble", "bursts"):
            log = {"decode": decode, "log": True, "resume": True}
            client.result("monitor.start", log)
            kind = "packets" if decode == "ble" else "bursts"
            d = client.wait_event(lambda e, k=kind: e["event"] == k)["data"]
            paths.add(d["log"]["path"])
            if decode == "ble":
                for p in d["packets"]:
                    assert p["seen"] > seen.get(p["who"], 0)
                    seen[p["who"]] = p["seen"]
    assert len(paths) == 2
    client.result("monitor.start", {"decode": "ble", "log": True})
    d = client.wait_event(lambda e: e["event"] == "packets")["data"]
    assert d["log"]["path"] not in paths and min(p["seen"] for p in d["packets"]) == 1


def test_a_log_that_cannot_be_written_says_so(tmp_path: Path) -> None:
    (tmp_path / "file").write_text("in the way")
    log = PacketLog(str(tmp_path / "file" / "sub"), "ble")
    log.write([found()])
    assert log.status()["problem"] and log.count == 0


# ---------------------------------------------------------------- cutting out a channel
@pytest.mark.parametrize(("factor", "count"), [(3, 41), (10, 37), (9, 101)])
@pytest.mark.parametrize("real", [False, True])
def test_thin_is_the_librarys_filter_and_decimator(factor: int, count: int, real: bool) -> None:
    rng = np.random.default_rng(1)
    x = noise(20_011, 1.0)
    x = x.real.copy() if real else x
    taps = design_lowpass(1.0, 0.1, num_taps=count)
    thin, fir, every = Thin(taps, factor), StreamingFIR(taps), StreamingDecimator(factor)
    parts = np.split(x, np.sort(rng.integers(0, len(x), 9)))    # blocks of any length
    got = np.concatenate([thin(p) for p in parts])
    want = np.concatenate([every(fir(p)) for p in parts])
    assert len(got) == len(want) and np.allclose(got, want, atol=1e-5)
