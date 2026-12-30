"""Runs: recordings on a schedule, and one setting in steps."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import csv
import json
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import Client, RunningBridge

from hackrf_web import details
from hackrf_web.measure import ChannelMeter, tuned_for
from hackrf_web.params import BridgeError

IQ = {"center": 98.5e6, "sample_rate": 2e6, "lna": 32, "vga": 28, "amp": False}
STEPS = {"kind": "steps", "iq": IQ, "freq": 98.1e6, "width": 200e3, "seconds": 0.2, "settle": 0}
RECORD = {"kind": "record", "iq": IQ, "seconds": 0.2, "count": 3, "settle": 0}
NOTES = {"format": "hackrf-web-details", "version": 1, "experiment": {"name": "Attic"}}


def finish(c: Client, timeout: float = 40) -> dict[str, Any]:
    end = time.monotonic() + timeout
    while (r := c.result("run.status"))["on"]:
        assert time.monotonic() < end, r
        time.sleep(0.05)
    assert c.result("session.status")["state"] == "idle"
    done: dict[str, Any] = r
    return done


def folder(c: Client) -> Path:
    return Path(c.result("record.list")["folder"])


# ---------------------------------------------------------------- the meter
def measure(x: np.ndarray, rate: float = 2e6, offset: float = 300e3, width: float = 100e3,
            seconds: float = 0.5) -> dict[str, Any]:
    m = ChannelMeter(rate, 100e6, 100e6 + offset, width, seconds)
    for i in range(0, len(x), 65536):
        m(x[i:i + 65536])
    assert m.ready.is_set()
    return m.result()


def test_the_meter_is_right() -> None:
    n = np.arange(1_048_576)
    rng = np.random.default_rng(1)
    noise = (rng.standard_normal(len(n)) + 1j * rng.standard_normal(len(n))) * 0.01 / 2 ** 0.5
    tone = 0.1 * np.exp(2j * np.pi * 0.15 * n)                          # -20 dBFS, 300 kHz up
    d = measure(tone + noise)
    # noise of -40 dBFS in 2 MHz is -53.0 in 100 kHz
    assert abs(d["level"] + 20) < 0.1 and abs(d["noise"] + 53) < 0.3
    assert abs(d["snr"] - 33) < 0.4 and d["clipped"] == 0 and 12 <= d["peak"] <= 20
    assert measure(noise)["snr"] is None                                # nothing there
    spike = measure(tone + noise + 0.5)                                 # not the board's own
    assert abs(spike["snr"] - d["snr"]) < 0.2
    loud = measure(tone + noise + 0.4 * np.exp(-2j * np.pi * 0.2 * n))  # not another signal's
    assert abs(loud["noise"] - d["noise"]) < 0.3 and abs(loud["snr"] - d["snr"]) < 0.4
    assert measure(np.clip((tone * 20).real, -1, 1) + 0j)["clipped"] > 0.1


@pytest.mark.parametrize("rate", [2e6, 8e6, 20e6])
def test_it_tunes_beside_the_channel(rate: float) -> None:
    for freq in (1.2e6, 98.1e6, 5.99e9):
        ChannelMeter(rate, tuned_for(rate, freq, 200e3), freq, 200e3, 1)
    with pytest.raises(BridgeError, match="does not fit"):
        ChannelMeter(rate, 100e6, 100e6 + 0.4 * rate, 200e3, 1)
    with pytest.raises(BridgeError, match="at least"):
        ChannelMeter(20e6, 100e6, 103e6, 1e3, 1)


def test_a_long_measurement_takes_little_memory() -> None:
    m = ChannelMeter(2e6, 100e6, 100.3e6, 100e3, 60)
    block = np.zeros(65536, np.complex64)
    for _ in range(2000):
        m(block)
    assert m.ready.is_set() and 55 <= len(m._parts) <= 62


# ---------------------------------------------------------------- steps
def test_gain_steps(client: Client) -> None:
    began = client.result("run.start", {**STEPS, "vary": "vga", "values": [10, 20, 30],
                                        "details": NOTES})
    assert began["on"] and began["of"] == 3
    r = finish(client)
    assert r["ended"] == "done" and [x["value"] for x in r["rows"]] == [10, 20, 30]
    level = [x["level"] for x in r["rows"]]
    assert abs(level[1] - level[0] - 10) < 1 and abs(level[2] - level[1] - 10) < 1
    assert all(x["snr"] > 10 for x in r["rows"])
    lines = Path(r["path"]).read_text(encoding="utf-8").splitlines()
    rows = list(csv.DictReader(lines[:-1]))
    assert [float(x["vga_db"]) for x in rows] == [10, 20, 30]
    assert [float(x["level_dbfs"]) for x in rows] == level
    made = json.loads(lines[-1].removeprefix(details.MARK))
    assert made["experiment"]["name"] == "Attic" and made["run"]["vary"] == "vga"
    assert made["used"]["session"]["vga"] == 30


def test_frequency_steps_find_the_station(client: Client) -> None:
    client.result("run.start", {**STEPS, "vary": "freq", "values": [97.3e6, 98.1e6]})
    rows = finish(client)["rows"]
    assert rows[0]["snr"] is None or rows[0]["snr"] < 5
    assert rows[1]["snr"] > 15


def test_filter_and_rate_steps(client: Client) -> None:
    for vary, values in (("sample_rate", [2e6, 4e6]), ("baseband_bw", [1.75e6, 2.5e6])):
        client.result("run.start", {**STEPS, "vary": vary, "values": values, "seconds": 0.05})
        assert finish(client)["ended"] == "done"


# ---------------------------------------------------------------- recordings
def test_recordings_on_a_schedule(client: Client) -> None:
    client.result("run.start", {**RECORD, "every": 0.6, "details": NOTES})
    r = finish(client)
    assert r["ended"] == "done" and len(r["rows"]) == 3
    assert [x["name"].split("-")[-1] for x in r["rows"]] == ["run01.iq", "run02.iq", "run03.iq"]
    assert all(x["seconds"] == 0.2 and x["late"] < 0.3 for x in r["rows"])
    t = [x["t"] for x in r["rows"]]
    assert abs(t[2] - t[0] - 1.2) < 0.3
    listed = {x["name"]: x for x in client.result("record.list")["recordings"]}
    assert all(x["name"] in listed for x in r["rows"])
    made = client.result("record.details", {"name": r["rows"][1]["name"]})["details"]
    assert made["run"] == {"n": 2, "of": 3, "every": 0.6, "seconds": 0.2}


def test_one_right_after_the_other(client: Client) -> None:
    client.result("run.start", RECORD)
    r = finish(client)
    assert len(r["rows"]) == 3 and r["ended"] == "done"


# ---------------------------------------------------------------- stopping, and what else goes on
@pytest.mark.parametrize("how", ["run.stop", "session.stop", "session.kill"])
@pytest.mark.parametrize("when", [0.0, 0.3, 1.0])
def test_stopping_at_any_moment(client: Client, how: str, when: float) -> None:
    client.result("run.start", {**STEPS, "vary": "lna", "values": [0, 8, 16, 24, 32, 40] * 5})
    time.sleep(when)
    client.result(how)
    r = client.result("run.status")
    assert not r["on"] and r["ended"] == "stopped"
    assert client.result("session.status")["state"] == "idle"
    client.result("session.start", {"mode": "iq", **IQ})            # and the board is free
    client.result("session.stop")


def test_stopping_while_it_waits(client: Client) -> None:
    client.result("run.start", {**RECORD, "wait": 3600})
    r = client.result("run.status")
    assert r["phase"] == "waiting" and r["until"] - time.time() > 3500
    assert client.result("run.stop")["ended"] == "stopped"


def test_nothing_gets_in_between(client: Client) -> None:
    client.result("run.start", {**RECORD, "wait": 5})
    for method, p in (("session.start", {"mode": "iq"}), ("device.detect", {}),
                      ("run.start", RECORD)):
        assert client.error(method, p)["code"] == "busy"
    client.result("run.stop")


def test_a_run_that_was_stopped_starts_nothing_more(bridge: RunningBridge) -> None:
    # Between the stop and the moment in which the run notices
    c, sm = bridge.connect(), bridge.bridge.sm
    c.result("run.start", {**RECORD, "wait": 5})
    run = sm.run
    assert run is not None
    sm._require_idle("the run", run)
    run.cancel.set()
    with pytest.raises(BridgeError, match="stopped"):
        sm._require_idle("the run", run)


def test_events_tell_how_far_it_is(client: Client) -> None:
    client.result("run.start", {**STEPS, "vary": "vga", "values": [20, 30]})
    finish(client)
    told = [e["data"] for e in client.events if e["event"] == "run"]
    assert {"starting", "measuring"} <= {d["phase"] for d in told}
    assert [d["n"] for d in told] == sorted(d["n"] for d in told)
    assert told[-1]["on"] is False and told[-1]["ended"] == "done"


@pytest.mark.parametrize("p", [
    {}, {"kind": "steps"}, {**STEPS, "vary": "amp", "values": [1]},
    {**STEPS, "vary": "lna", "values": []}, {**STEPS, "vary": "lna", "values": [5]},
    {**STEPS, "vary": "lna", "values": [True]}, {**STEPS, "vary": "vga", "values": [20] * 201},
    {**STEPS, "vary": "freq", "values": [98e6, 7e9]}, {**STEPS, "vary": "baseband_bw",
                                                      "values": [3e6]},
    {**STEPS, "vary": "vga", "values": [20], "width": 1.5e6},
    {**RECORD, "every": 0.1}, {**RECORD, "count": 0}, {**RECORD, "iq": None},
    {**RECORD, "iq": {**IQ, "auto_gain": True}}, {**RECORD, "iq": {**IQ, "center": 7e9}},
])
def test_what_makes_no_sense_is_refused(client: Client, p: dict[str, Any]) -> None:
    assert client.error("run.start", p)["code"] == "bad_request"
    assert client.result("run.status") == {"on": False}


def test_an_unplugged_board_ends_it(make_bridge: Callable[..., RunningBridge],
                                    monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HACKRF_WEB_STUB_UNPLUG_AFTER", "0.8")
    c = make_bridge().connect()
    for p in ({**RECORD, "seconds": 5}, {**RECORD, "every": 30},
              {**STEPS, "vary": "vga", "values": [20, 30], "seconds": 10}):
        c.result("run.start", p)
        r = finish(c)
        assert "NO_DEVICE" in r["ended"], r


def test_it_goes_on_without_a_page(make_bridge: Callable[..., RunningBridge]) -> None:
    bridge = make_bridge(grace=0.1)
    c = bridge.connect()
    c.result("run.start", {**RECORD, "every": 0.5})
    c.ws.close()
    time.sleep(2.5)
    r = finish(bridge.connect())
    assert r["ended"] == "done" and len(r["rows"]) == 3
