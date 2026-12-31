"""Where, how strong and how long a page may transmit. Every way to transmit goes through check().

Two sets count together: what bridge/.env says, which no page can change, and what was set on
the page, which the bridge keeps. A saved setup has no part in either.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from hackrfpy import constants as C

from .params import BridgeError, integer, number, switch

# Where a mistake can put lives at risk, in every country. Hz.
PROTECTED = (
    (108e6, 137e6, "aircraft navigation and radio"),
    (156.7625e6, 156.8375e6, "distress calls at sea"),
    (161.9625e6, 162.0375e6, "ship positions (AIS)"),
    (242.95e6, 243.05e6, "distress calls"),
    (328.6e6, 335.4e6, "instrument landing"),
    (406e6, 406.1e6, "emergency beacons"),
    (960e6, 1240e6, "aircraft navigation and satellite navigation"),
    (1559e6, 1610e6, "satellite navigation (GPS)"),
    (4200e6, 4400e6, "aircraft altimeters"),
    (5000e6, 5150e6, "aircraft landing systems"),
)
Range = tuple[float, float]


def parse_ranges(text: str) -> list[Range]:
    """'433.05-434.79, 902-928' in MHz → Hz. Raises ValueError."""
    out = []
    for part in filter(None, (x.strip() for x in text.split(","))):
        m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*(?:-|to|–)\s*(\d+(?:\.\d+)?)(?:\s*MHz)?", part, re.I)
        if m is None or not 1 <= float(m[1]) < float(m[2]) <= 6000:
            raise ValueError(f"{part!r} is not a range in MHz like 902-928")
        out.append((float(m[1]) * 1e6, float(m[2]) * 1e6))
    return sorted(out)


class Limits:
    """One set. An empty `ranges` means anywhere."""

    def __init__(self, ranges: list[Range] | None = None, max_txvga: int = C.TXVGA_GAIN[1],
                 amp: bool = True, max_seconds: float = 600.0) -> None:
        self.ranges, self.max_txvga = ranges or [], max_txvga
        self.amp, self.max_seconds = amp, max_seconds

    def as_dict(self) -> dict[str, Any]:
        return {"ranges": [list(r) for r in self.ranges], "max_txvga": self.max_txvga,
                "amp": self.amp, "max_seconds": self.max_seconds}

    @classmethod
    def of(cls, p: dict[str, Any]) -> Limits:
        """From a page or the file. Everything has to be there: a limit is never a guess."""
        given = p.get("ranges")
        if not isinstance(given, list) or len(given) > 50 or not all(
                isinstance(r, (list, tuple)) and len(r) == 2 for r in given):
            raise BridgeError("bad_request", "ranges must be a list of [from, to] in Hz")
        ranges = []
        for lo, hi in given:
            r = {"from": lo, "to": hi}
            a, b = number(r, "from", 1e6, 6e9), number(r, "to", 1e6, 6e9)
            if not a < b:
                raise BridgeError("bad_request", "each range must go from low to high")
            ranges.append((a, b))
        if "amp" not in p:
            raise BridgeError("bad_request", "amp is required")
        return cls(sorted(ranges), integer(p, "max_txvga", 0, C.TXVGA_GAIN[1]),
                   switch(p, "amp"), number(p, "max_seconds", 0.1, 600))


class Guard:
    """Both sets, and the frequencies that are never allowed."""

    def __init__(self, fixed: Limits | None = None, anywhere: bool = False,
                 file: Path | None = None) -> None:
        self.fixed, self.anywhere, self.file = fixed or Limits(), anywhere, file
        self.version = 0                            # how often they were changed
        self.own = Limits(max_seconds=self.fixed.max_seconds)
        self.problem = ""
        if file is not None and file.exists():
            try:
                self.own = Limits.of(json.loads(file.read_text(encoding="utf-8")))
            except (OSError, ValueError, AttributeError, BridgeError) as e:
                # A limit that can't be read must not turn into no limit
                self.problem = f"{file} can't be read ({e}). Set the limits again on the page."

    def as_dict(self) -> dict[str, Any]:
        return {**self.own.as_dict(), "problem": self.problem, "bridge": self.fixed.as_dict(),
                "protected": [] if self.anywhere else [list(p) for p in PROTECTED]}

    def set(self, p: dict[str, Any]) -> dict[str, Any]:
        new = Limits.of(p)
        if self.file is not None:
            try:
                self.file.write_text(json.dumps(new.as_dict(), indent=2), encoding="utf-8")
            except OSError as e:
                raise BridgeError("environment", f"can't keep the limits: {e}") from e
        self.own, self.problem = new, ""
        self.version += 1
        return self.as_dict()

    @property
    def max_seconds(self) -> float:
        return min(self.own.max_seconds, self.fixed.max_seconds)

    def check(self, lo: float, hi: float, txvga: int, amp: bool, seconds: float,
              faint: Range | None = None) -> None:
        """Raises if something from lo to hi Hz must not be sent like this.

        faint: as far as there is anything of it, even weak: for the protected frequencies.
        """
        if self.problem:
            raise BridgeError("not_allowed", f"transmit limits: {self.problem}")
        def words(lo: float, hi: float) -> str:
            return (f"{lo / 1e6:.6g} MHz" if hi - lo < 1e3 else
                    f"{lo / 1e6:.6g} to {hi / 1e6:.6g} MHz")
        span = words(lo, hi)
        low, high = (lo, hi) if faint is None else (min(lo, faint[0]), max(hi, faint[1]))
        for a, b, what in () if self.anywhere else PROTECTED:
            if low < b and high > a:
                raise BridgeError("not_allowed", f"{words(low, high)} is in use for {what} "
                                  f"({a / 1e6:g} to {b / 1e6:g} MHz), so nothing is sent there")
        for limits, where in ((self.fixed, "bridge/.env"), (self.own, "the limits on the page")):
            if limits.ranges and not any(a <= lo and hi <= b for a, b in limits.ranges):
                raise BridgeError("not_allowed", f"{span} is outside what {where} allow"
                                                 f"{'s' if limits is self.fixed else ''}")
            if txvga > limits.max_txvga:
                raise BridgeError("not_allowed", f"TX VGA {txvga} dB is above the limit of "
                                                 f"{limits.max_txvga} dB ({where})")
            if amp and not limits.amp:
                raise BridgeError("not_allowed", f"the RF amplifier is ruled out ({where})")
            if seconds > limits.max_seconds + 1e-6:
                raise BridgeError("not_allowed", f"{seconds:g} s is longer than the limit of "
                                                 f"{limits.max_seconds:g} s ({where})")
