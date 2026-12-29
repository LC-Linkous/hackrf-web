"""The Python scripts that the page exports: each has to run, and find what the board sends."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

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

UI = Path(__file__).resolve().parents[2] / "web" / "js" / "ui"
NODE = shutil.which("node")
if NODE is not None:                        # older ones don't see that the page's files are modules
    said = subprocess.run([NODE, "--version"], capture_output=True, text=True).stdout
    NODE = NODE if said[1:3].isdigit() and int(said[1:3]) >= 22 else None
pytestmark = pytest.mark.skipif(NODE is None, reason="needs Node 22 or newer")
GAINS = {"lna": 32, "vga": 28, "amp": False, "ppm": 0}
IQ = {**GAINS, "center": 98.5e6, "sample_rate": 2e6, "seconds": 0.5}
ABOUT = {"made": "0.3", "experiment": [["Notes", 'a "quoted" \\ line\nand """ another']]}


def run(job: dict[str, Any], folder: Path, tools: str) -> str:
    """Let the page's code write the script, and run it with the simulated board."""
    code = (f"import {{ script }} from {json.dumps((UI / 'pyscript.js').as_uri())};"
            f"process.stdout.write(script({json.dumps(job)}, {json.dumps(ABOUT)}).text)")
    made = subprocess.run([str(NODE), "--input-type=module", "-e", code], capture_output=True,
                          text=True, encoding="utf-8", check=True).stdout
    (folder / "it.py").write_text(made, encoding="utf-8")
    assert max(map(len, made.splitlines())) <= 130
    done = subprocess.run([sys.executable, "it.py"], cwd=folder, capture_output=True, text=True,
                          encoding="utf-8", timeout=120,
                          env={**os.environ, "HACKRFPY_TOOLS_DIR": tools, "PYTHONUTF8": "1"})
    assert not done.returncode, done.stderr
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


@pytest.mark.parametrize("decode", ["bursts", "ble"])
def test_monitor(decode: str, tmp_path: Path, stub_tools: str) -> None:
    said = run({"kind": "monitor", **IQ, "center": 2403e6, "sample_rate": 8e6, "decode": decode,
                "above": 10, "gap_ms": 5, "freq": 2402e6}, tmp_path, stub_tools)
    found = [json.loads(line) for line in said.splitlines() if line.startswith("{")]
    assert found and (decode == "bursts" or found[0]["who"])
