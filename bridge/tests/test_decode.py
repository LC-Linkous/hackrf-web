"""BLE and ADS-B, against packets that others made, and playing recordings."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import Client
from hackrfpy import encode_iq
from hackrfpy.sigmf import write_sigmf_meta

from hackrf_web.decode.adsb import AdsbDecoder
from hackrf_web.decode.ble import BleDecoder, crc24, describe
from hackrf_web.params import BridgeError
from hackrf_web.pipeline import BLOCK
from hackrf_web.stubtools.hackrf_transfer import ADSB, BLE, packets


def on_air(kind: str, rate: float, offset: float, amp: float, blocks: int = 12) -> np.ndarray:
    """The simulated packets, repeated, off frequency, in noise."""
    n = blocks * BLOCK
    one = packets(kind, rate, int(rate / 10))
    x = np.resize(one, n) * amp * np.exp(2j * np.pi * offset * np.arange(n) / rate + 1j)
    rng = np.random.default_rng(3)
    noise = 0.01 * (rate / 8e6) ** 0.5 * (rng.standard_normal(n) + 1j * rng.standard_normal(n))
    out: np.ndarray = (x + noise).astype(np.complex64)
    return out


def decoded(d: Any, iq: np.ndarray) -> list[dict[str, Any]]:
    return [p for k, b in enumerate(iq.reshape(-1, BLOCK)) for p in d.block(k, b)]


# ---------------------------------------------------------------- ble
@pytest.mark.parametrize("rate", [4e6, 8e6, 10e6, 20e6])
def test_ble_packets_made_elsewhere(rate: float) -> None:
    d = BleDecoder(rate, 2403e6, {})
    got = decoded(d, on_air("ble", rate, -1e6 + 40e3, 0.1, int(rate / 2e5)))    # 40 kHz off
    assert len(got) >= 6 and d.bad == 0
    a, b = got[:2]
    assert a["name"] == "hackrf-web demo" and a["type"] == "ADV_NONCONN_IND"
    assert b["who"] == "C0:DE:C0:FF:EE:01" and b["facts"]["maker"] == "Ruuvi"
    # from sdr_dsp's own encoder, before it is whitened
    assert a["raw"] == ("d6be898e421a4b356c5197ea02010610096861636b72662d776562206465"
                        "6d6f087de3")
    assert (a["channel"], a["freq"]) == (37, 2402e6)
    assert b["at"] - a["at"] == pytest.approx(0.021, abs=1e-4)
    assert a["level"] == pytest.approx(-20, abs=1)


def test_ble_checksum_is_checked() -> None:
    pdu = bytes.fromhex(BLE[0])[5:]
    assert crc24(b"\x00\x00") != crc24(b"\x00\x01")
    assert len(pdu) > 10
    iq = on_air("ble", 4e6, -1e6, 0.1)
    hurt = iq.copy()
    at = int((0.008 + 200e-6) * 4e6)
    hurt[at:at + 8] = np.conj(hurt[at:at + 8]) * np.exp(-4j * np.pi * np.arange(8) / 4)  # two bits
    d = BleDecoder(4e6, 2403e6, {})
    assert len(decoded(d, hurt)) == len(decoded(BleDecoder(4e6, 2403e6, {}), iq)) - 1
    assert d.bad == 1


def test_ble_payloads() -> None:
    def adv(*parts: bytes) -> bytes:
        data = b"".join(bytes([len(p)]) + p for p in parts)
        return bytes([0x40, 6 + len(data)]) + bytes.fromhex("010203040506") + data
    beacon = bytes.fromhex("ff4c000215" + "00112233445566778899aabbccddeeff"
                           + "0001" + "0002" + "c5")
    d = describe(adv(b"\x01\x06", beacon))
    assert d["who"] == "06:05:04:03:02:01" and "major 1 minor 2" in d["info"]
    assert describe(adv(b"\x16\x0f\x18\x64"))["facts"]["service"] == "battery"
    assert describe(adv(b"\x09ESP32"))["name"] == "ESP32"
    for cut in range(2, 20):                        # nothing sent can make it fail
        describe(adv(b"\x01\x06", beacon)[:cut])


# ---------------------------------------------------------------- ads-b
@pytest.mark.parametrize("rate", [8e6, 10e6, 16e6, 20e6])
def test_adsb_textbook_messages(rate: float) -> None:
    d = AdsbDecoder(rate, 1091e6, {})
    got = decoded(d, on_air("adsb", rate, -1e6, 0.1, int(rate / 6e5)))
    assert [p["raw"] for p in got[:4]] == list(ADSB)
    assert got[0]["name"] == "KLM1023" and got[0]["who"] == "4840D6"
    assert got[1]["facts"]["altitude"] == "38000 ft"
    lat, lon = map(float, got[2]["facts"]["position"].split(", "))
    assert (lat, lon) == pytest.approx((52.2658, 3.9389), abs=1e-3)
    assert got[3]["facts"] == {"speed": "159 kt", "track": "183°", "climb": "-832 ft/min"}
    assert d.bad == 0


def test_adsb_does_not_invent_aircraft() -> None:
    rng = np.random.default_rng(5)
    x = 0.1 * (rng.standard_normal(100 * BLOCK) + 1j * rng.standard_normal(100 * BLOCK))
    assert decoded(AdsbDecoder(8e6, 1091e6, {}), x.astype(np.complex64)) == []


def test_decoders_say_what_they_need() -> None:
    for make in (lambda: BleDecoder(8e6, 2412e6, {}), lambda: AdsbDecoder(8e6, 1100e6, {}),
                 lambda: BleDecoder(2e6, 2402e6, {}), lambda: AdsbDecoder(4e6, 1090e6, {}),
                 lambda: BleDecoder(12.5e6, 2403e6, {})):
        with pytest.raises(BridgeError):
            make()


def test_decoding_through_the_bridge(client: Client) -> None:
    client.result("session.start", {"mode": "iq", "center": 2403e6, "sample_rate": 8e6})
    assert client.error("monitor.start", {"decode": "adsb"})["code"] == "bad_request"
    assert client.error("monitor.start", {"decode": "x"})["code"] == "bad_request"
    client.result("monitor.start", {"decode": "ble"})
    d = client.wait_event(lambda e: e["event"] == "packets")["data"]
    assert d["decode"] == "ble" and d["lost"] == 0
    assert {p["name"] or p["facts"].get("maker") for p in d["packets"]} == {"hackrf-web demo",
                                                                            "Ruuvi"}


# ---------------------------------------------------------------- recordings
@pytest.fixture
def folder(tmp_path: Path) -> Path:
    """Half a second of BLE, a file that can't be played, and one that is no recording."""
    rec = tmp_path / "rec"
    rec.mkdir(exist_ok=True)
    (rec / "ble.iq").write_bytes(encode_iq(on_air("ble", 4e6, -1e6, 0.3, 30)))
    write_sigmf_meta(str(rec / "ble.iq"), 2403e6, 4e6)
    (rec / "short.iq").write_bytes(b"\0" * 100)
    write_sigmf_meta(str(rec / "short.iq"), 100e6, 8e6)
    (rec / "notes.iq").write_bytes(b"hello")
    (tmp_path / "secret.iq").write_bytes(encode_iq(on_air("ble", 4e6, -1e6, 0.3)))
    write_sigmf_meta(str(tmp_path / "secret.iq"), 2403e6, 4e6)
    return rec


def test_playing_a_recording_and_decoding_it(client: Client, folder: Path,
                                             stub_tools: str) -> None:
    got = {r["name"]: r for r in client.result("record.list")["recordings"]}
    assert set(got) == {"ble.iq", "short.iq"} and "problem" in got["short.iq"]
    s = client.result("session.start", {"mode": "iq", "file": "ble.iq", "from": 0.2,
                                        "center": 100e6})["settings"]
    assert s["replay"] == {"name": "ble.iq", "center": 2403e6, "sample_rate": 4e6,
                           "seconds": 0.5, "from": 0.2}
    assert (s["center"], s["lna"]) == (2403e6, None)
    client.result("monitor.start", {"decode": "ble"})
    d = client.wait_event(lambda e: e["event"] == "packets")["data"]
    assert any(p["name"] == "hackrf-web demo" for p in d["packets"])
    assert client.error("record.start", {"max_seconds": 1})["code"] == "unsupported"
    client.result("session.stop")
    log = Path(stub_tools, "argv.log")
    before = log.read_text() if log.exists() else ""
    assert "hackrf_transfer" not in before          # the board was left alone
    # and the next one is live again
    s = client.result("session.start", {"mode": "iq", "center": 98.1e6})["settings"]
    assert s["replay"] is None and s["center"] == 98.1e6
    assert "hackrf_transfer" in log.read_text()
    client.result("record.start", {"max_seconds": 1})


def test_only_recordings_in_the_folder_can_be_played(client: Client, folder: Path) -> None:
    for name in ("../secret.iq", "secret.iq", "notes.iq", "short.iq", "", 5,
                 str(folder / "ble.iq")):
        e = client.error("session.start", {"mode": "iq", "file": name})
        assert e["code"] == "bad_request", name
    assert client.error("session.start", {"mode": "iq", "file": "ble.iq", "from": -1})[
        "code"] == "bad_request"


def test_what_was_recorded_can_be_played(client: Client) -> None:
    client.result("session.start", {"mode": "iq", "center": 98.5e6, "sample_rate": 2e6})
    client.result("record.start", {"max_seconds": 0.5})
    d = client.wait_event(lambda e: e["event"] == "record" and not e["data"]["active"])["data"]
    client.result("session.stop")
    r = client.result("record.list")["recordings"][0]
    assert json.dumps(r) and r["name"] == Path(d["path"]).name and r["seconds"] == 0.5
    client.result("session.start", {"mode": "iq", "file": r["name"]})
    f = client.spectrum_frames(12)[-1]
    level = np.frombuffer(f.payload, np.float32).copy()
    level[1020:1029] = -200                         # not the DC spike
    at = f.header["start"] + (int(level.argmax()) + 0.5) * f.header["bin_width"]
    assert abs(at - 98.1e6) < 100e3
