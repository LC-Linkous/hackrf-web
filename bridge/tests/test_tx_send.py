"""Sending signals and recordings: what is made, what goes to the radio, and what is refused."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import csv
import json
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import Client, RunningBridge, until
from hackrfpy.sigmf import write_sigmf_meta
from sdr_dsp import bit_error_rate, find_bursts, fsk_demod
from sdr_dsp.core import instantaneous_frequency, lfsr_sequence, psd

from hackrf_web import cli, config, session
from hackrf_web.params import BridgeError
from hackrf_web.signals import MODULATIONS, look, make, to_int8
from hackrf_web.txlimits import Guard, Limits, parse_ranges

FM = {"kind": "fm", "tone": 1000, "deviation": 5000}
SEND = {"freq": 433.92e6, "duration": 20, "confirm": True}


@pytest.fixture(autouse=True)
def slow_stand_in(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session, "TX_SETTLE", 1.0)      # as in test_transmit.py


@pytest.fixture
def b(make_bridge: Any) -> RunningBridge:
    bridge: RunningBridge = make_bridge(allow_tx=True)
    return bridge


# ---------------------------------------------------------------- the signals
def loop(x: np.ndarray) -> float:
    """The jump where the loop starts again, against the largest one inside."""
    return float(abs(x[0] - x[-1]) / np.abs(np.diff(x)).max())


@pytest.mark.parametrize("p", [
    {"kind": "two_tone", "spacing": 12345}, {"kind": "chirp", "width": 200e3, "period": 0.005},
    {"kind": "noise", "width": 100e3}, {"kind": "am"}, FM, {"kind": "morse", "text": "CQ 73"},
    *({"kind": "digital", "modulation": m, "symbol_rate": 50e3} for m in MODULATIONS)],
    ids=lambda p: p.get("modulation", p["kind"]))
def test_signal_is_a_loop_of_full_height(p: dict[str, Any]) -> None:
    x, rate, made = make({**p, "sample_rate": 2e6, "offset": 150e3})
    assert abs(np.abs(x).max() - 1) < 1e-6 and made["kind"] == p["kind"]
    assert loop(x) < 1.2, "it clicks each time it starts again"
    seen = look(to_int8(x, 100), rate)
    assert seen["peak"] <= 100 and not seen["clipped"]
    assert seen["from"] < 155e3 and seen["to"] > 145e3      # it was moved to where it should be


def test_width_is_what_was_asked_for() -> None:
    for p, width in (({"kind": "noise", "width": 200e3}, 200e3),
                     ({"kind": "chirp", "width": 400e3}, 400e3),
                     ({"kind": "two_tone", "spacing": 300e3}, 300e3)):
        x, rate, _ = make({**p, "sample_rate": 2e6})
        assert abs(look(to_int8(x, 127), rate)["occupied"] - width) < 0.15 * width, p
    x, rate, _ = make(FM)
    f = instantaneous_frequency(x, sample_rate=rate)
    assert abs(np.abs(f).max() - 5000) < 20


@pytest.mark.parametrize(("rate", "period"), [
    (2e6, 0.0009), (2e6, 0.001), (2e6, 0.01), (8e6, 0.00025), (20e6, 0.5)])
def test_all_of_a_sweep_is_seen(rate: float, period: float) -> None:
    # Regression: what was left over after whole FFTs, and all after 8 million samples, was not
    # looked at. The limits go by this, so a sweep could go on beyond them.
    edge = 0.1 * rate
    x, _, _ = make({"kind": "chirp", "width": 2 * edge, "period": period, "sample_rate": rate})
    seen, near = look(to_int8(x, 100), rate), 0.005 * rate
    assert abs(seen["from"] + edge) < near and abs(seen["to"] - edge) < near


def test_what_is_seen_holds_the_power() -> None:
    # Against the exact spectrum of the loop, which is one FFT of all of it
    for p in ({"kind": "two_tone", "spacing": 2e5}, {"kind": "noise", "width": 3e5}, FM,
              {"kind": "am", "tone": 5e3},
              *({"kind": "digital", "modulation": m, "symbol_rate": 1e5} for m in MODULATIONS)):
        x, rate, _ = make({**p, "offset": -0.3e6})
        codes = to_int8(x, 100)
        seen, y = look(codes, rate), codes[0::2] + 1j * codes[1::2]
        power, f = np.abs(np.fft.fft(y)) ** 2, np.fft.fftfreq(len(y), 1 / rate)
        outside = power[(f < seen["from"]) | (f > seen["to"])].sum() / power.sum()
        assert outside < 0.015, p


def test_known_bits_come_out_again() -> None:
    p = {"kind": "digital", "modulation": "gfsk", "symbol_rate": 20e3, "pattern": "prbs9"}
    x, rate, made = make(p)
    sps = round(rate / made["symbol_rate"])
    bits = (fsk_demod(x, rate)[sps // 2::sps] > 0).astype(int)
    sent = np.tile(lfsr_sequence(511, (9, 5)), 3)
    assert made["bits"] == 511
    assert bit_error_rate(sent[:900], bits[:900], max_shift=511).ber == 0
    x, _, made = make({**p, "pattern": "0xF0", "modulation": "ook"})
    sps = round(rate / made["symbol_rate"])
    assert (np.abs(x[sps // 2:8 * sps:sps]) > 0.5).tolist() == [True] * 4 + [False] * 4


@pytest.mark.parametrize("p", [
    {}, {"kind": "tone"}, {"kind": "fm", "deviation": 1e9}, {"kind": "am", "depth": 2},
    {"kind": "morse"}, {"kind": "morse", "text": "x" * 61},
    {"kind": "digital", "modulation": "lora"}, {"kind": "digital", "pattern": "0xZZ"},
    {"kind": "digital", "pattern": "10201"}, {"kind": "digital", "pattern": ""},
    {"kind": "digital", "pattern": 1011},
    {"kind": "digital", "symbol_rate": 100, "pattern": "prbs15"}, {**FM, "offset": 1e6},
    {"kind": "chirp", "period": 2, "sample_rate": 20e6}])
def test_nonsense_is_refused(p: dict[str, Any]) -> None:
    with pytest.raises(BridgeError):
        make(p)


# ---------------------------------------------------------------- sending
def test_what_was_prepared_is_what_is_sent(b: RunningBridge, radio_log: Any) -> None:
    c = b.connect()
    d = c.result("tx.prepare", {"signal": FM, "amplitude": 90})
    assert d["peak"] == 90 and len(d["spectrum"]) == 1024 and len(d["iq"]) == 4096
    assert 10e3 < d["occupied"] < 25e3 and d["made"]["deviation"] == 5000
    assert radio_log("hackrf_transfer") == []               # so far nothing went out
    r = c.result("tx.send", {**SEND, "id": d["id"], "txvga": 7})
    until("the tool saying how it was called", lambda: len(radio_log("hackrf_transfer")) == 1)
    (got,) = radio_log("hackrf_transfer")
    assert (got["-f"], got["-s"], got["-x"], got["-a"], got["-R"]) == (
        433_920_000, 2_000_000, 7, 0, True)
    sent = np.fromfile(got["-t"], np.int8)
    assert len(sent) == 2 * 200_000 and np.abs(sent).max() == 90
    assert r["settings"]["signal"]["kind"] == "fm"
    c.result("tx.stop")
    c.wait_event(lambda e: e["event"] == "tx_log")
    c.ws.close()
    until("the file going with its page", lambda: not Path(got["-t"]).exists())


def test_the_radio_gets_the_amplifier_and_the_true_frequency(b: RunningBridge,
                                                             radio_log: Any) -> None:
    c, how = b.connect(), {**SEND, "freq": 2400e6, "amp": True, "ppm": 20}
    d = c.result("tx.prepare", {"signal": FM})
    s = c.result("tx.send", {**how, "id": d["id"]})["settings"]
    c.result("tx.stop")
    c.result("tx.tone", how)
    c.result("tx.stop")
    for got in radio_log("hackrf_transfer"):
        # A crystal that is 20 ppm fast makes this 2400 MHz, at 2 Msps
        assert abs(got["-f"] * (1 + 20e-6) - 2400e6) < 2 and got["-a"] == 1
        assert abs(got["-s"] * (1 + 20e-6) - 2e6) < 2
    assert len(radio_log("hackrf_transfer")) == 2 and s["freq"] == 2400e6 and s["amp"] is True


def test_nothing_else_can_be_sent(b: RunningBridge, radio_log: Any) -> None:
    one, two = b.connect(), b.connect()
    old = one.result("tx.prepare", {"signal": FM})["id"]
    new = one.result("tx.prepare", {"signal": {**FM, "tone": 400}})["id"]
    for c, id in ((one, old), (two, new), (one, None), (one, True), (one, "x")):
        assert c.error("tx.send", {**SEND, "id": id})["code"] == "bad_request"
    assert one.error("tx.send", {**SEND, "id": new, "confirm": 1})["code"] == "not_allowed"
    one.result("tx.enable", {"enabled": False})
    assert one.error("tx.send", {**SEND, "id": new})["code"] == "not_allowed"
    assert radio_log("hackrf_transfer") == []


def test_sending_once_ends_by_itself(b: RunningBridge, radio_log: Any) -> None:
    c = b.connect()
    d = c.result("tx.prepare", {"signal": {"kind": "morse", "text": "E"}, "once": True})
    began = time.monotonic()
    c.result("tx.send", {"id": d["id"], "freq": 433.92e6, "confirm": True})
    ev = c.wait_event(lambda e: e["event"] == "tx_log")
    assert time.monotonic() - began < d["seconds"] + 4
    (it,) = ev["data"]["sent"]
    assert it["ended"] == "done" and it["signal"]["text"] == "E"
    sent = np.fromfile(radio_log("hackrf_transfer")[0]["-t"], np.int8)
    assert not sent[-2 * int(2.9 * 2e6):].any()             # silence until it is stopped


def test_a_recording(b: RunningBridge, radio_log: Any) -> None:
    rate = 2e6
    t = np.arange(int(rate)) / rate
    x = np.where((t > 0.3) & (t < 0.4), 40, 2) * np.exp(2j * np.pi * 50e3 * t) + 10 + 5j
    codes = np.empty(2 * len(x), np.int8)
    codes[0::2], codes[1::2] = np.rint(x.real), np.rint(x.imag)
    codes.tofile(b.record_dir / "burst.iq")
    write_sigmf_meta(str(b.record_dir / "burst.iq"), 433.92e6, rate)
    c = b.connect()
    d = c.result("tx.prepare", {"file": "burst.iq"})
    assert d["center"] == 433.92e6 and d["seconds"] == 1 and d["peak"] == 50
    d = c.result("tx.prepare", {"file": "burst.iq", "from": 0.25, "seconds": 0.2, "pause": 0.5,
                                "remove_dc": True, "amplitude": 100})
    c.result("tx.send", {**SEND, "id": d["id"], "freq": 915e6})
    c.result("tx.stop")
    got = radio_log("hackrf_transfer")[-1]
    sent = np.fromfile(got["-t"], np.int8)
    y = sent[0::2] + 1j * sent[1::2]
    assert got["-f"] == 915_000_000 and len(y) == 0.7 * rate and not y[int(0.2 * rate):].any()
    assert 99 <= np.abs(sent).max() <= 100
    ((start, stop),) = find_bursts(y[:int(0.2 * rate)] / 100, threshold=0.5, min_gap=1000)
    assert abs(start / rate - 0.05) < 1e-3 and abs((stop - start) / rate - 0.1) < 1e-3
    f, level = psd(y[:int(0.2 * rate)] / 128, rate, scaling="dbfs")
    assert level[np.abs(f) < 3e3].max() < level.max() - 25  # the spike in the centre is gone
    for bad in ({"file": "../x"}, {"file": "burst.iq", "from": 1}, {"file": 5}, {}):
        assert c.error("tx.prepare", bad)["code"] == "bad_request"


def test_the_log_says_what_was_sent(b: RunningBridge) -> None:
    c = b.connect()
    c.result("tx.tone", {**SEND, "txvga": 3, "details": {"experiment": {"name": "=Range"}}})
    c.result("tx.stop")
    c.wait_event(lambda e: e["event"] == "tx_log")
    c.result("tx.tone", {**SEND, "duration": 1.2})
    c.wait_event(lambda e: e["event"] == "tx_log" and len(e["data"]["sent"]) == 2)
    d = c.result("tx.log")
    assert [x["ended"] for x in d["sent"]] == ["done", "stopped"]
    with open(d["path"], newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    assert [r["ended"] for r in rows] == ["stopped", "done"]
    assert rows[0]["freq_hz"] == "433920000" and rows[0]["experiment"] == "'=Range"
    assert json.loads(rows[0]["signal_json"]) == {"kind": "tone"} and rows[1]["details_json"] == ""


# ---------------------------------------------------------------- limits
NARROW = {"ranges": [[902e6, 928e6]], "max_txvga": 20, "amp": False, "max_seconds": 5}


@pytest.mark.parametrize("change", [
    {"freq": 433.92e6}, {"txvga": 21}, {"amp": True}, {"duration": 5.5}])
def test_limits_of_the_page_hold(b: RunningBridge, radio_log: Any, change: dict[str, Any]) -> None:
    c = b.connect()
    assert c.result("tx.limits", NARROW)["ranges"] == [[902e6, 928e6]]
    d = c.result("tx.prepare", {"signal": FM})
    for method in ("tx.tone", "tx.send"):
        want = {"freq": 915e6, "duration": 2, "confirm": True, "id": d["id"], **change}
        assert c.error(method, want)["code"] in ("not_allowed", "bad_request")
    assert radio_log("hackrf_transfer") == []
    c.result("tx.send", {"freq": 915e6, "duration": 2, "confirm": True, "id": d["id"]})
    assert c.error("tx.limits", NARROW)["code"] == "busy"
    c.result("tx.stop")


def test_all_of_a_signal_has_to_fit(b: RunningBridge) -> None:
    c = b.connect()
    c.result("tx.limits", NARROW)
    d = c.result("tx.prepare", {"signal": {"kind": "noise", "width": 1e6}})
    want = {"duration": 2, "confirm": True, "id": d["id"]}
    assert "outside" in c.error("tx.send", {**want, "freq": 927.7e6})["message"]
    d = c.result("tx.prepare", {"signal": {"kind": "noise", "width": 1e6}})
    c.result("tx.send", {**want, "id": d["id"], "freq": 927e6})
    c.result("tx.stop")


def test_the_leak_in_the_centre_counts(b: RunningBridge, radio_log: Any) -> None:
    # Regression: 1611 MHz is free, but it was sent with the board tuned to 1604 MHz
    c = b.connect()
    d = c.result("tx.prepare", {"signal": {**FM, "sample_rate": 20e6, "offset": 7e6}})
    assert d["from"] > 6.9e6 and d["reach"][0] == 0 and d["reach"][1] >= d["to"]
    want = {**SEND, "id": d["id"], "freq": 1604e6}
    assert "satellite navigation" in c.error("tx.send", want)["message"]
    c.result("tx.limits", {**NARROW, "ranges": [[1615e6, 1620e6]]})
    assert c.error("tx.send", {**want, "freq": 1611e6, "duration": 2})["code"] == "not_allowed"
    assert radio_log("hackrf_transfer") == []


def test_limits_hold_for_what_is_sent_once(b: RunningBridge, radio_log: Any) -> None:
    c = b.connect()
    c.result("tx.limits", {**NARROW, "max_seconds": 1})
    d = c.result("tx.prepare", {"signal": {"kind": "morse", "text": "E"}, "once": True})
    want = {"id": d["id"], "freq": 915e6, "confirm": True}
    for change in ({"freq": 433.92e6}, {"txvga": 21}, {"amp": True}):
        assert c.error("tx.send", {**want, **change})["code"] == "not_allowed"
    d = c.result("tx.prepare", {"signal": {"kind": "morse", "text": "PARIS"}, "once": True})
    assert "longer than" in c.error("tx.send", {**want, "id": d["id"]})["message"]
    assert radio_log("hackrf_transfer") == []


def test_all_of_a_recording_counts(b: RunningBridge, radio_log: Any) -> None:
    # It may have anything in it, so the limits look at the whole sample rate
    np.zeros(2_000_000, np.int8).tofile(b.record_dir / "quiet.iq")
    write_sigmf_meta(str(b.record_dir / "quiet.iq"), 915e6, 2e6)
    c = b.connect()
    c.result("tx.limits", {**NARROW, "ranges": [[914e6, 916e6]]})
    d = c.result("tx.prepare", {"file": "quiet.iq"})
    assert d["reach"] == [-1e6, 1e6]
    want = {"id": d["id"], "duration": 1, "confirm": True}
    assert c.error("tx.send", {**want, "freq": 915.1e6})["code"] == "not_allowed"
    assert radio_log("hackrf_transfer") == []
    c.result("tx.send", {**want, "freq": 915e6})
    c.result("tx.stop")


def test_all_of_it_is_where_the_board_can_send(b: RunningBridge, radio_log: Any) -> None:
    c = b.connect()
    d = c.result("tx.prepare", {"signal": {"kind": "noise", "width": 1e6}})
    for freq in (1.2e6, 5999.8e6):
        assert "outside" in c.error("tx.send", {**SEND, "id": d["id"], "freq": freq})["message"]
    assert radio_log("hackrf_transfer") == []


# Written down once more on purpose: taking one out of txlimits.py must not go unnoticed
LIVES = [(108e6, 137e6), (156.7625e6, 156.8375e6), (161.9625e6, 162.0375e6), (242.95e6, 243.05e6),
         (328.6e6, 335.4e6), (406e6, 406.1e6), (960e6, 1240e6), (1559e6, 1610e6),
         (4200e6, 4400e6), (5000e6, 5150e6)]


@pytest.mark.parametrize(("lo", "hi"), LIVES)
def test_every_protected_band_from_all_sides(lo: float, hi: float) -> None:
    guard = Guard()

    def check(a: float, b: float, faint: tuple[float, float] | None = None) -> None:
        guard.check(a, b, 0, False, 1, faint)
    mid = (lo + hi) / 2
    for a, b in ((mid, mid), (lo + 1, lo + 1), (hi - 1, hi - 1), (lo - 5e3, lo + 1),
                 (hi - 1, hi + 5e3), (lo - 1e6, hi + 1e6)):
        with pytest.raises(BridgeError, match="nothing is sent there"):
            check(a, b)
    for a, b in ((lo - 5e3, lo - 1), (hi + 1, hi + 5e3)):
        check(a, b)
        with pytest.raises(BridgeError, match="nothing is sent there"):     # something weak of it
            check(a, b, (a - 1e4, b + 1e4))
    assert len(guard.as_dict()["protected"]) == len(LIVES)


@pytest.mark.parametrize("p", [
    {"signal": {"kind": "carrier", "sample_rate": 20e6},
     "impair": {"interferer": -23.5, "interferer_offset": 8e6}},
    {"signal": {"kind": "carrier", "sample_rate": 20e6},
     "impair": {"interferer": -60, "interferer_offset": 8e6}},
    {"signal": {"kind": "comb", "carriers": 81, "spacing": 200e3, "sample_rate": 20e6}},
    {"signal": {"kind": "chirp", "width": 16e6, "sample_rate": 20e6}}])
def test_what_is_weak_or_short_counts_too(b: RunningBridge, p: dict[str, Any], radio_log: Any
                                          ) -> None:
    # Regression: only the part with 99% of the power was looked at
    c = b.connect()
    d = c.result("tx.prepare", p)
    assert d["reach"][1] >= 8e6 and d["faint"][1] >= d["reach"][1]
    e = c.error("tx.send", {**SEND, "id": d["id"], "freq": 953e6})
    assert "aircraft" in e["message"]
    c.result("tx.limits", {**NARROW, "ranges": [[900e6, 907e6]]})
    e = c.error("tx.send", {**SEND, "id": d["id"], "freq": 903e6, "duration": 2})
    assert "outside" in e["message"] and radio_log("hackrf_transfer") == []


@pytest.mark.parametrize("freq", [121.5e6, 137e6 - 1, 156.8e6, 406.05e6, 1090e6, 1575.42e6])
def test_never_where_lives_depend_on_it(b: RunningBridge, radio_log: Any, freq: float) -> None:
    c = b.connect()
    assert "nothing is sent there" in c.error("tx.tone", {**SEND, "freq": freq})["message"]
    d = c.result("tx.prepare", {"signal": FM})
    assert c.error("tx.send", {**SEND, "id": d["id"], "freq": freq})["code"] == "not_allowed"
    assert radio_log("hackrf_transfer") == []


@pytest.mark.parametrize("bad", [
    {**NARROW, "ranges": None}, {**NARROW, "ranges": [[928e6, 902e6]]}, {**NARROW, "ranges": [1]},
    {**NARROW, "max_txvga": 48}, {**NARROW, "amp": "no"}, {"ranges": []},
    {**NARROW, "max_seconds": 0}])
def test_a_limit_is_never_a_guess(b: RunningBridge, bad: dict[str, Any]) -> None:
    c = b.connect()
    c.result("tx.limits", NARROW)
    assert c.error("tx.limits", bad)["code"] == "bad_request"
    assert c.result("tx.limits")["max_txvga"] == 20         # what was there still counts


def test_limits_are_kept_and_a_damaged_file_opens_nothing(tmp_path: Path) -> None:
    file = tmp_path / "tx-limits.json"
    Guard(file=file).set(NARROW)
    again = Guard(file=file)
    again.check(915e6, 915e6, 20, False, 5)
    with pytest.raises(BridgeError):
        again.check(433e6, 433e6, 0, False, 1)
    file.write_text("{")
    damaged = Guard(file=file)
    with pytest.raises(BridgeError, match="Set the limits again"):
        damaged.check(915e6, 915e6, 0, False, 1)
    damaged.set(NARROW)
    damaged.check(915e6, 915e6, 0, False, 1)


def test_env_goes_further_than_any_page(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(config, "ENV_FILE", tmp_path / ".env")
    (tmp_path / ".env").write_text("HACKRF_WEB_TX_RANGES=433.05-434.79, 902 - 928 MHz\n"
                                   "HACKRF_WEB_TX_MAX_GAIN=10\nHACKRF_WEB_TX_AMP=no\n")
    guard = cli.parse_args([]).limits
    guard.set({"ranges": [], "max_txvga": 47, "amp": True, "max_seconds": 600})
    guard.check(433.92e6, 433.92e6, 10, False, 30)
    for args in ((440e6, 440e6, 0, False, 1), (915e6, 915e6, 11, False, 1),
                 (915e6, 915e6, 0, True, 1), (915e6, 915e6, 0, False, 31)):
        with pytest.raises(BridgeError):
            guard.check(*args)
    for line in ("TX_RANGES=928-902", "TX_RANGES=all", "TX_MAX_GAIN=48", "TX_AMP=perhaps"):
        (tmp_path / ".env").write_text(f"HACKRF_WEB_{line}\n")
        with pytest.raises(SystemExit):
            cli.parse_args([])


def test_ranges_as_people_type_them() -> None:
    assert parse_ranges("902-928, 433.05 to 434.79,") == [(433.05e6, 434.79e6), (902e6, 928e6)]
    assert Guard(Limits(), anywhere=True).as_dict()["protected"] == []


def test_no_tx_prepares_nothing(client: Client) -> None:
    assert client.error("tx.prepare", {"signal": FM})["code"] == "not_allowed"
    assert "tx_send" not in client.hello["features"]
