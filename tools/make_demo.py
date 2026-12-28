"""Make the demo's frames (web/demo/) with the bridge, so they are what it really sends.

    cd bridge
    uv run python ../tools/make_demo.py path/to/fm_98.1MHz_8Msps.iq

The recording is in hackrfpy's repository, under hackrfpy/tests/fm_reference/.
IQ frames come from --replay of it, sweeps from the simulated board.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import struct
import subprocess
import sys
from pathlib import Path
from typing import Any

from websockets.sync.client import connect

OUT = Path(__file__).resolve().parents[1] / "web" / "demo"
PORT = 8797
SNAPSHOT = 16384


def frames(start: dict[str, Any], count: int, *options: str) -> dict[str, Any]:
    """Run a bridge, start a session and collect what it sends."""
    bridge = subprocess.Popen([sys.executable, "-m", "hackrf_web.cli", "--no-open",
                               "--token", "demo", "--port", str(PORT), *options],
                              stdout=subprocess.PIPE, text=True)
    got: dict[str, Any] = {"levels": [], "health": None, "iq": None}
    try:
        assert bridge.stdout is not None
        for line in bridge.stdout:
            if "Ctrl-C" in line:
                break
        with connect(f"ws://127.0.0.1:{PORT}/?token=demo", max_size=None) as ws:
            def call(method: str, params: dict[str, Any]) -> None:
                ws.send(json.dumps({"id": 1, "method": method, "params": params}))
            call("session.start", start)
            iq = start["mode"] == "iq"
            asked = False
            while (len(got["levels"]) < count or (iq and not (got["health"] and got["iq"]))):
                raw = ws.recv(timeout=30)
                if isinstance(raw, str):
                    msg = json.loads(raw)
                    if "error" in msg:
                        raise SystemExit(msg["error"]["message"])
                    if msg.get("event") == "health":
                        got["health"] = msg["data"]
                    continue
                size = struct.unpack("<I", raw[:4])[0]
                head, body = json.loads(raw[4:4 + size]), raw[4 + size:]
                if head["kind"] == "iq":
                    got["iq"] = (head, body)
                elif len(got["levels"]) < count:
                    got["levels"].append(body)
                    got["head"] = head
                    if iq and not asked:
                        asked = True
                        call("iq.snapshot", {"count": SNAPSHOT})
            call("session.stop", {})
    finally:
        bridge.terminate()
        bridge.wait(10)
    return got


def write(name: str, source: str, got: dict[str, Any], **settings: Any) -> None:
    h = got["head"]
    head = {"source": source, "frames": len(got["levels"]), "points": h["points"],
            "start": h["start"], "stop": h["stop"], "settings": {**h["settings"], **settings}}
    body = b"".join(got["levels"])
    if got["iq"]:
        head.update(snapshot=got["iq"][0]["count"], mean_dbfs=got["iq"][0]["mean_dbfs"],
                    health=got["health"])
        body += got["iq"][1]
    text = json.dumps(head).encode()
    (OUT / name).write_bytes(struct.pack("<I", len(text)) + text + body)
    print(f"{name}: {head['frames']} frames of {head['points']} bins")


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    path = Path(sys.argv[1])
    made = json.loads(path.with_suffix(".sigmf-meta").read_text(encoding="utf-8"))["global"]
    write("iq_fm98.bin", "a real HackRF One recording of the FM band",
          frames({"mode": "iq"}, 60, "--replay", str(path)),
          lna=made["hackrf:lna_gain_db"], vga=made["hackrf:vga_gain_db"],
          amp=made["hackrf:amp_enabled"])
    for name, f_min, f_max, width, count in (("sweep_fm.bin", 88e6, 108e6, 100e3, 60),
                                             ("sweep_wide.bin", 1e6, 1e9, 1e6, 30)):
        write(name, "simulated hackrf_sweep output",
              frames({"mode": "sweep", "f_min": f_min, "f_max": f_max, "bin_width": width,
                      "lna": 16, "vga": 20}, count, "--fake"))


if __name__ == "__main__":
    main()
