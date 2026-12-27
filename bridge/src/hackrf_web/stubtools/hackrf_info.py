"""Stub hackrf_info: one simulated board, in the real tool's layout."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from .common import SERIAL

TEXT = f"""\
hackrf_info version: 2024.02.1
libhackrf version: 2024.02.1 (0.9)
Found HackRF
Index: 0
Serial number: {SERIAL}
Board ID Number: 2 (HackRF One, simulated)
Firmware Version: 2024.02.1 (API:1.08)
Part ID Number: 0xa000cb3c 0x00000000
Hardware Revision: older than r6
Hardware supported by installed firmware:
    HackRF One
"""

if __name__ == "__main__":
    print(TEXT, end="")
