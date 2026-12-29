"""The stub tools, checked through the real hackrfpy that consumes them."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path

import numpy as np
import pytest
from hackrfpy import HackRF
from hackrfpy.exceptions import HackRFDeviceError

from hackrf_web.stubtools import common, hackrf_transfer, make_tools_dir
from hackrf_web.stubtools.common import SERIAL


@pytest.fixture
def dev(stub_tools: str) -> HackRF:
    return HackRF(tools_dir=stub_tools)


def spectrum(iq: np.ndarray, n: int = 2048) -> np.ndarray:
    blocks = iq[: len(iq) // n * n].reshape(-1, n) * np.hanning(n)
    p = np.abs(np.fft.fftshift(np.fft.fft(blocks), axes=1)) ** 2 / np.hanning(n).sum() ** 2
    return 10 * np.log10(p.mean(axis=0) + 1e-20)


def test_board_is_found(dev: HackRF) -> None:
    assert dev.preflight()["problems"] == []
    d = dev.detect()
    assert d["ready"] and d["count"] == 1
    assert d["boards"][0]["serial"] == SERIAL and d["boards"][0]["is_hackrf"]


def test_unknown_serial_is_refused(stub_tools: str) -> None:
    with HackRF(tools_dir=stub_tools, serial=SERIAL).open_receiver(98.1e6, 2e6) as rx:
        assert len(rx.read(1000)) == 1000
    with pytest.raises(HackRFDeviceError, match="not found"):
        HackRF(tools_dir=stub_tools, serial="123").open_receiver(98.1e6, 2e6).read(1000)


def test_iq_has_the_stations_the_noise_and_the_dc_spike(dev: HackRF) -> None:
    with dev.open_receiver(100e6, 8e6, lna=32, vga=28) as rx:
        iq = rx.read(800_000)
    db = spectrum(iq)
    f = 100e6 + (np.arange(2048) - 1024) * 8e6 / 2048

    def near(freq: float) -> float:
        return float(db[np.abs(f - freq) < 100e3].max())

    floor = float(np.median(db))
    assert -85 < floor < -65
    assert near(98.1e6) > near(103.7e6) > floor + 15
    assert near(100e6) > floor + 20                       # DC


@pytest.mark.parametrize("freq,rate", [(98.0e6, 2e6), (100e6, 8e6), (433.9e6, 2e6)])
def test_loop_has_no_seam(freq: float, rate: float) -> None:
    # Wrapping from the last sample to the first must be no bigger a step than
    # any other. Noise off, so that a jump would stand out.
    a = np.frombuffer(hackrf_transfer.synth(freq, rate, noise=0.0)[1], dtype=np.int8).astype(float)
    x = a[0::2] + 1j * a[1::2]
    assert np.ptp(x.real) > 10
    assert abs(x[0] - x[-1]) <= np.abs(np.diff(x)).max()


def test_stream_is_paced_and_clean(dev: HackRF) -> None:
    rx = dev.open_receiver(98.1e6, 2e6, buffer_stats=True)
    rx.read(1000)
    t0 = time.monotonic()
    assert len(rx.read(2_000_000)) == 2_000_000
    assert 0.7 < time.monotonic() - t0 < 2.0
    rx.close()
    assert rx.transfer_stats is not None and rx.transfer_stats["overruns"] == 0


def test_file_capture_has_exactly_n_samples(dev: HackRF, tmp_path: Path) -> None:
    out = tmp_path / "x.iq"
    dev.capture(98.1e6, 2e6, num_samples=300_001, out=str(out))
    assert out.stat().st_size == 600_002


@pytest.mark.parametrize("lo,hi,swept_to", [(88e6, 108e6, 108e6), (430e6, 440e6, 450e6),
                                            (2.4e9, 2.5e9, 2.5e9)])
def test_sweep_passes_are_whole(dev: HackRF, lo: float, hi: float, swept_to: float) -> None:
    passes = list(dev.sweep_passes(lo, hi, bin_width=100e3, num_sweeps=3))
    assert len(passes) == 3
    for p in passes:
        assert p["contiguous"]
        assert (p["start"], p["stop"]) == (lo, swept_to)   # whole 20 MHz steps
        assert p["bin_width"] == pytest.approx(20e6 / 204, abs=0.01)


def test_sweep_rows_are_awkward_on_purpose(dev: HackRF) -> None:
    rows = dev.sweep_collect(88e6, 108e6, num_sweeps=1)
    assert [r["hz_low"] / 1e6 for r in rows] == [88, 98, 93, 103]   # hackrfpy's real fixture
    assert len({r["time"] for r in rows}) == 4                      # one stamp per row


def test_fake_tools_dir_is_usable() -> None:
    assert HackRF(tools_dir=make_tools_dir()).detect()["ready"]


@pytest.mark.parametrize("name", ["UNPLUG", "STALL"])
def test_unplugged_at_once_means_before_any_sample(name: str,
                                                   monkeypatch: pytest.MonkeyPatch) -> None:
    # as on Windows, where two looks at the clock can give the same time
    class Gone(Exception):
        pass

    def leave(code: int) -> None:
        raise Gone

    monkeypatch.setenv(f"HACKRF_WEB_STUB_{name}_AFTER", "0")
    monkeypatch.setattr(common.os, "_exit", leave)
    clock = iter([5.0, 5.0, 5.0, 100.0, 100.0])
    monkeypatch.setattr(common.time, "monotonic", lambda: next(clock))
    with pytest.raises(Gone):
        common.Unplug("hackrf_transfer").check()


@pytest.mark.skipif(os.name != "nt", reason="elsewhere the launcher becomes the stand-in")
@pytest.mark.parametrize("wait", [0.0, 0.2, 1.5])
def test_no_stand_in_outlives_its_launcher(dev: HackRF, stub_tools: str, wait: float) -> None:
    # Regression: killing cmd.exe left Python behind, which kept the board for minutes
    tool = str(Path(stub_tools, "hackrf_transfer.bat"))
    p = subprocess.Popen([tool, "-c", "64", "-f", "433920000", "-s", "2000000"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(wait)
    p.kill()
    p.wait(5)
    time.sleep(3)                                   # if it was still starting, it has by now
    with dev.open_receiver(98.1e6, 2e6) as rx:
        assert len(rx.read(1000)) == 1000
