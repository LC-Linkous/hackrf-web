"""Power on the antenna port: only when asked for, and off again whatever happens."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

import pytest
from conftest import Client, RunningBridge

IQ = {"mode": "iq", "center": 98.5e6, "sample_rate": 2e6}
SWEEP = {"mode": "sweep", "f_min": 88e6, "f_max": 108e6}
POWER = {"antenna_power": True}


class Port:
    """What the simulated board does with its antenna port."""

    def __init__(self, bridge: RunningBridge) -> None:
        self.sm: Any = bridge.bridge.sm                         # type: ignore[union-attr]
        self.folder = Path(self.sm.device._dev.tools_dir)

    @property
    def on(self) -> bool:
        return (self.folder / "board.power").exists()

    def options(self) -> list[str]:
        """The value of -p in each start of a tool so far."""
        started = [json.loads(line) for line in
                   (self.folder / "argv.log").read_text().splitlines()]
        return [a[a.index("-p") + 1] for a in started if "-p" in a]


@pytest.fixture
def port(bridge: RunningBridge) -> Port:
    return Port(bridge)


@pytest.mark.parametrize("session", [IQ, SWEEP])
def test_only_when_asked_for_and_only_while_receiving(client: Client, port: Port,
                                                      session: dict[str, Any]) -> None:
    assert client.result("session.start", session)["settings"]["antenna_power"] is False
    assert not port.on
    client.result("session.stop")
    assert client.result("session.start", {**session, **POWER})["settings"]["antenna_power"]
    assert port.on
    assert client.result("session.status")["settings"]["antenna_power"]     # for every page
    client.result("session.stop")
    assert not port.on
    client.result("session.start", session)                 # it is not remembered
    assert not port.on
    assert port.options() == ["0", "1", "0"]                # and always said, either way


@pytest.mark.parametrize("session", [IQ, SWEEP])
def test_off_again_when_the_tool_is_killed(client: Client, port: Port,
                                           session: dict[str, Any]) -> None:
    client.result("session.start", {**session, **POWER})
    port.sm.device._dev.child.kill()
    client.wait_event(lambda e: e["event"] == "session" and e["data"]["state"] == "idle")
    assert not port.on                                      # by the time that pages hear of it


def test_off_when_nobody_is_there(bridge: RunningBridge, port: Port) -> None:
    c = bridge.connect()
    c.result("session.start", {**IQ, **POWER})
    c.ws.close()
    end = time.monotonic() + 15
    while port.on:
        assert time.monotonic() < end
        time.sleep(0.1)


def test_the_gain_search_and_runs_use_it_too(client: Client, port: Port) -> None:
    client.result("session.start", {**IQ, **POWER, "auto_gain": True}, timeout=60)
    assert port.on and len(port.options()) > 2
    client.result("session.stop")
    client.result("run.start", {"kind": "steps", "iq": {**IQ, "lna": 32, "vga": 28, **POWER},
                                "vary": "vga", "values": [20, 30], "freq": 98.1e6,
                                "seconds": 0.05, "settle": 0})
    client.wait_event(lambda e: e["event"] == "run" and not e["data"]["on"], 30)
    assert set(port.options()) == {"1"} and not port.on


def test_the_gain_search_waits_for_an_amplifier_to_warm_up(
        client: Client, port: Port, monkeypatch: pytest.MonkeyPatch) -> None:
    waited, dev = [], port.sm.device._dev
    real = dev.open_receiver
    monkeypatch.setattr(dev, "open_receiver", lambda *a, **k: (
        waited.append(k.get("settle_secs")), real(*a, **k))[1])
    client.result("session.start", {**IQ, **POWER, "auto_gain": True}, timeout=60)
    assert len(waited) > 2 and all(s >= 0.3 for s in waited[:-1])       # the last is the session


def test_a_recording_says_so(client: Client) -> None:
    for power in (True, False):
        client.result("session.start", {**IQ, "antenna_power": power})
        path = client.result("record.start", {"max_seconds": 0.2})["path"]
        client.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])
        client.result("session.stop")
        meta = json.loads(Path(os.path.splitext(path)[0] + ".sigmf-meta").read_text())
        assert meta["global"].get("hackrf:bias_tee", False) is power


def test_it_must_be_a_switch(client: Client, port: Port) -> None:
    for wrong in (1, "yes", None):
        assert client.error("session.start",
                            {**IQ, "antenna_power": wrong})["code"] == "bad_request"
    assert not port.on


def test_never_while_transmitting(make_bridge: Any) -> None:
    bridge = make_bridge(allow_tx=True)
    c, port = bridge.connect(), Port(bridge)
    c.result("tx.tone", {"freq": 433.92e6, "duration": 0.5, "confirm": True, **POWER})
    c.wait_event(lambda e: e["event"] == "tx" and not e["data"]["on"])
    assert port.options() == ["0"]
