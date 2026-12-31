"""The Python scripts that the page exports: each has to run, and find what the board sends."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import csv
import json
import os
import shutil
import subprocess
import sys
import wave
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from hackrfpy.sigmf import write_sigmf_meta

UI = Path(__file__).resolve().parents[2] / "web" / "js" / "ui"
NODE = shutil.which("node")
if NODE is not None:                        # older ones don't see that the page's files are modules
    said = subprocess.run([NODE, "--version"], capture_output=True, text=True).stdout
    NODE = NODE if said[1:3].isdigit() and int(said[1:3]) >= 22 else None
pytestmark = pytest.mark.skipif(NODE is None, reason="needs Node 22 or newer")
GAINS = {"lna": 32, "vga": 28, "amp": False, "ppm": 0}
IQ = {**GAINS, "center": 98.5e6, "sample_rate": 2e6, "seconds": 0.5}
ABOUT = {"made": "0.3", "experiment": [["Notes", 'a "quoted" \\ line\nand """ another']]}


def run(job: dict[str, Any], folder: Path, tools: str, typed: str = "",
        code: int = 0) -> str:
    """Let the page's code write the script, and run it with the simulated board."""
    js = (f"import {{ script }} from {json.dumps((UI / 'pyscript.js').as_uri())};"
          f"process.stdout.write(script({json.dumps(job)}, {json.dumps(ABOUT)}).text)")
    made = subprocess.run([str(NODE), "--input-type=module", "-e", js], capture_output=True,
                          text=True, encoding="utf-8", check=True).stdout
    (folder / "it.py").write_text(made, encoding="utf-8")
    assert max(map(len, made.splitlines())) <= 130
    done = subprocess.run([sys.executable, "it.py"], cwd=folder, capture_output=True, text=True,
                          encoding="utf-8", timeout=120, input=typed,
                          env={**os.environ, "HACKRFPY_TOOLS_DIR": tools, "PYTHONUTF8": "1"})
    assert done.returncode == code, done.stderr
    return done.stdout


def test_scan(tmp_path: Path, stub_tools: str) -> None:
    run({"kind": "scan", "f_min": 88e6, "f_max": 108e6, "bin_width": 100e3, **GAINS},
        tmp_path, stub_tools)
    (made,) = tmp_path.glob("scan-*.csv")
    lines = made.read_text().splitlines()
    assert lines[0] == "time,freq_hz,level_db" and len(lines) > 20 * 200


def test_iq(tmp_path: Path, stub_tools: str) -> None:
    said = run({"kind": "iq", **IQ, "fft_size": 2048, "window": "blackman", "baseband_bw": None},
               tmp_path, stub_tools)
    (made,) = tmp_path.glob("iq-*.iq")
    assert made.stat().st_size == 2e6 and made.with_suffix(".sigmf-meta").exists()
    assert "98.1" in said
    assert "noise floor" in run({"kind": "iq", **IQ, "fft_size": 1024, "baseband_bw": None,
                                 "detector": "peak"}, tmp_path, stub_tools)


@pytest.mark.parametrize(("mode", "freq"), [("wfm", 98.1e6), ("nfm", 98.9e6), ("am", 98.9e6)])
def test_listen(mode: str, freq: float, tmp_path: Path, stub_tools: str) -> None:
    run({"kind": "listen", **IQ, "freq": freq, "mode": mode, "deemphasis_us": 75},
        tmp_path, stub_tools)
    with wave.open(str(tmp_path / "channel.wav")) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), "<i2") / 32768
    assert abs(len(x) - 24000) < 500
    if mode == "wfm":                                   # the station plays 1 kHz and 3.3 kHz
        level = np.abs(np.fft.rfft(x[4800:] * np.hanning(len(x) - 4800)))
        loudest = np.argmax(level) * 48000 / (len(x) - 4800)
        assert abs(loudest - 1000) < 20


def test_listen_in_stereo_and_to_a_sideband(tmp_path: Path, stub_tools: str) -> None:
    def heard(f: float, x: np.ndarray) -> float:
        n = np.arange(len(x))
        return float(abs(np.sum(x * np.hanning(len(x)) * np.exp(-2j * np.pi * f * n / 48000))))

    run({"kind": "listen", **IQ, "freq": 98.1e6, "mode": "wfm", "deemphasis_us": 75,
         "stereo": True}, tmp_path, stub_tools)
    with wave.open(str(tmp_path / "channel.wav")) as w:
        assert w.getnchannels() == 2
        x = np.frombuffer(w.readframes(w.getnframes()), "<i2").reshape(-1, 2)[4800:]
    assert heard(1000, x[:, 0]) > 20 * heard(3300, x[:, 0])
    assert heard(3300, x[:, 1]) > 5 * heard(1000, x[:, 1])
    for mode, freq in (("usb", 14.2e6), ("lsb", 7.15e6)):
        run({"kind": "listen", **IQ, "center": freq - 3e5, "freq": freq, "mode": mode,
             "deemphasis_us": 75}, tmp_path, stub_tools)
        with wave.open(str(tmp_path / "channel.wav")) as w:
            x = np.frombuffer(w.readframes(w.getnframes()), "<i2")[4800:]
        assert heard(700, x) > 1.5 * heard(1900, x) > 20 * heard(1300, x)


def test_antenna_power(tmp_path: Path, stub_tools: str) -> None:
    log, on = Path(stub_tools) / "argv.log", {"antenna_power": True}
    for job in ({"kind": "iq", **IQ, "fft_size": 1024, "baseband_bw": None},
                {"kind": "scan", "f_min": 88e6, "f_max": 108e6, "bin_width": 1e5, **GAINS}):
        for extra, value in (({}, "0"), (on, "1")):
            log.unlink(missing_ok=True)
            run({**job, **extra}, tmp_path, stub_tools)
            used = [json.loads(line) for line in log.read_text().splitlines()]
            assert [a[a.index("-p") + 1] for a in used if "-p" in a] == [value]
            assert not (Path(stub_tools) / "board.power").exists()
    said = [json.loads(f.read_text())["global"]["hackrf:bias_tee"]
            for f in tmp_path.glob("iq-*.sigmf-meta")]
    assert True in said


@pytest.mark.parametrize("decode", ["bursts", "ble"])
def test_monitor(decode: str, tmp_path: Path, stub_tools: str) -> None:
    said = run({"kind": "monitor", **IQ, "center": 2403e6, "sample_rate": 8e6, "decode": decode,
                "above": 10, "gap_ms": 5, "freq": 2402e6}, tmp_path, stub_tools)
    found = [json.loads(line) for line in said.splitlines() if line.startswith("{")]
    assert found and (decode == "bursts" or found[0]["who"])


SEND = {"kind": "transmit", "name": "Test", "freq": 433.92e6, "duration": 1, "txvga": 3,
        "amp": False, "ppm": 0, "amplitude": 50}


@pytest.mark.parametrize("what", [
    {"what": "tone"},
    {"what": "fm", "params": {"signal": {"kind": "fm", "tone": 1000}, "impair": {"snr": 10}}},
    {"what": "once", "params": {"signal": {"kind": "digital", "pattern": "0xA5"}, "once": True}},
    {"what": "file", "params": {"file": "rec.iq", "from": 0, "seconds": 0.1, "remove_dc": True}}],
    ids=lambda w: w["what"])
def test_transmit(what: dict[str, Any], tmp_path: Path, stub_tools: str, radio_log: Any) -> None:
    np.full(800_000, 9, np.int8).tofile(tmp_path / "rec.iq")
    write_sigmf_meta(str(tmp_path / "rec.iq"), 433.92e6, 2e6)
    assert "done" not in run({**SEND, **what}, tmp_path, stub_tools, "no\n", 1)
    assert radio_log("hackrf_transfer") == []
    assert "done" in run({**SEND, **what}, tmp_path, stub_tools, "yes\n")
    (got,) = radio_log("hackrf_transfer")
    assert (got["-f"], got["-x"], got["-a"]) == (433_920_000, 3, 0)
    assert sorted(p.name for p in tmp_path.glob("send-*")) == []        # it tidies up


def test_transmit_not_where_lives_depend_on_it(tmp_path: Path, stub_tools: str,
                                               radio_log: Any) -> None:
    run({**SEND, "what": "tone", "freq": 121.5e6}, tmp_path, stub_tools, "yes\n", 1)
    beside = {"kind": "am", "sample_rate": 20e6, "offset": 7e6}     # 1604 MHz is not free
    run({**SEND, "what": "am", "freq": 1604e6, "params": {"signal": beside}}, tmp_path,
        stub_tools, "yes\n", 1)
    assert radio_log("hackrf_transfer") == []


def test_recordings_on_a_schedule(tmp_path: Path, stub_tools: str) -> None:
    run({"kind": "record", **IQ, "baseband_bw": None, "seconds": 0.2, "count": 3, "every": 0.4,
         "wait": 0, "settle": 0.1}, tmp_path, stub_tools)
    made = sorted(tmp_path.glob("run-*.iq"))
    assert len(made) == 3 and all(p.stat().st_size == 0.2 * 2e6 * 2 for p in made)
    assert all(p.with_suffix(".sigmf-meta").exists() for p in made)


@pytest.mark.parametrize(("vary", "values"), [
    ("vga", list(range(10, 32, 2))), ("freq", [97.3e6, 98.1e6]), ("sample_rate", [2e6, 4e6]),
    ("baseband_bw", [1.75e6, 2.5e6])])
def test_steps(vary: str, values: list[float], tmp_path: Path, stub_tools: str) -> None:
    run({"kind": "steps", **IQ, "baseband_bw": None, "vary": vary, "values": values,
         "freq": 98.1e6, "width": 200e3, "seconds": 0.1, "settle": 0}, tmp_path, stub_tools)
    (made,) = tmp_path.glob("steps-*.csv")
    rows = list(csv.DictReader(made.read_text().splitlines()))
    assert [float(r[vary]) for r in rows] == values
    if vary == "vga":
        assert abs(float(rows[-1]["level_dbfs"]) - float(rows[0]["level_dbfs"]) - 20) < 1.5
    if vary == "freq":
        assert float(rows[1]["snr_db"]) > 15
