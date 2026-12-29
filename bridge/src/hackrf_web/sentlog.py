"""What was transmitted, when, and with which settings: one line for each time, in one CSV file."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import csv
import json
import os
from collections import deque
from datetime import datetime, timezone
from typing import Any

HEAD = ["time_utc", "seconds", "freq_hz", "signal", "sample_rate", "txvga_db", "amp", "amplitude",
        "ppm", "ended", "experiment", "signal_json", "details_json"]


class SentLog:
    def __init__(self, folder: str) -> None:
        self.path = os.path.abspath(os.path.join(folder, "transmit-log.csv"))
        self._last: deque[dict[str, Any]] = deque(maxlen=20)        # since the bridge started

    def add(self, t: float, seconds: float, s: dict[str, Any], details: dict[str, Any] | None,
            ended: str) -> None:
        self._last.appendleft({"t": t, "seconds": round(seconds, 1), "freq": s["freq"],
                               "signal": s["signal"], "txvga": s["txvga"], "amp": s["amp"],
                               "ended": ended})
        e = (details or {}).get("experiment")
        name = str(e.get("name") or "") if isinstance(e, dict) else ""
        name = "'" + name if name[:1] in ("=", "+", "-", "@") else name     # not a formula
        when = datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="milliseconds")
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        with open(self.path, "a", newline="", encoding="utf-8") as f:
            out = csv.writer(f)
            if not f.tell():
                out.writerow(HEAD)
            out.writerow([when, f"{seconds:.1f}", s["freq"], s["signal"]["kind"], s["sample_rate"],
                          s["txvga"], s["amp"], s["amplitude"], s["ppm"], ended, name,
                          json.dumps(s["signal"], ensure_ascii=False),
                          json.dumps(details, ensure_ascii=False) if details else ""])

    def status(self) -> dict[str, Any]:
        return {"path": self.path, "sent": list(self._last)}
