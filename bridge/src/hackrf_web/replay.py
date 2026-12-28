"""--replay: check a recording before it takes the place of the board.

The playing itself is done by the stand-in hackrf_transfer (stubtools/), below
hackrfpy, so everything above it is the code that a real board goes through.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
from typing import Any

from sdr_dsp.sources import FileSource


def about_recording(path: str) -> dict[str, Any]:
    """What a page is told about it. Raises OSError or ValueError if it can't be played."""
    source = FileSource(path)                   # reads the sidecar; says what is missing
    rate, count = float(source.sample_rate or 0), source.n_samples
    if source.datatype != "ci8":
        raise ValueError(f"its samples are {source.datatype}, not the HackRF's ci8")
    if not 2e6 <= rate <= 20e6 or not 1e6 <= float(source.center_freq or 0) <= 6e9:
        raise ValueError("its sample rate or frequency is not one a HackRF has")
    if count < rate / 10:
        raise ValueError("it is shorter than a tenth of a second")
    return {"name": os.path.basename(path), "center": float(source.center_freq),
            "sample_rate": rate, "seconds": round(count / rate, 1)}
