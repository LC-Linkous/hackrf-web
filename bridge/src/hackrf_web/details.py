"""What a file was made with, kept inside the file.

The page sends what only it knows (the experiment's name and notes, the fields of its
tabs) as `details`. The bridge adds what it used, which can differ from what was asked.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import os
import struct
import time
from importlib.metadata import version
from typing import Any

from . import __version__
from .files import create
from .params import BridgeError

MOST = 32768                    # characters of JSON; a message can hold twice that
KEY = "hackrf-web:details"      # in a SigMF sidecar
MARK = "# hackrf-web details: "  # the last line of a CSV, as the page writes it, too


def given(p: dict[str, Any]) -> dict[str, Any] | None:
    """The `details` of a call, checked. None if the page sent none."""
    d = p.get("details")
    if d is None:
        return None
    if not isinstance(d, dict):
        raise BridgeError("bad_request", "details must be an object")
    if len(json.dumps(d)) > MOST:
        raise BridgeError("bad_request", "details is too long")
    return d


def complete(details: dict[str, Any], session: dict[str, Any],
             health: dict[str, Any] | None = None) -> dict[str, Any]:
    known = {k: (health or {}).get(k) for k in ("verdict", "adc_counts", "peak_dbfs",
                                                "clip_fraction", "arriving")}
    return {**details, "used": {
        "session": session, "signal": known if health else None,
        "written": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "versions": {"hackrf-web": __version__, "hackrfpy": version("hackrfpy"),
                     "sdr-dsp": version("sdr-dsp")}}}


def for_sigmf(details: dict[str, Any] | None) -> dict[str, Any]:
    """Keys for a sidecar's global object. Name and notes go where every SigMF tool looks."""
    if details is None:
        return {}
    e = details.get("experiment")
    e = e if isinstance(e, dict) else {}
    said = [str(e[k]).strip() for k in ("name", "notes") if e.get(k)]
    return {KEY: details, **({"core:description": ". ".join(said)} if said else {})}


def of_recording(path: str) -> dict[str, Any]:
    """The details in a recording's sidecar, or {}."""
    with open(os.path.splitext(path)[0] + ".sigmf-meta", encoding="utf-8") as f:
        d = json.load(f).get("global", {}).get(KEY)
    return d if isinstance(d, dict) else {}


def into_wav(path: str, details: dict[str, Any]) -> None:
    """Add them as the file's comment, after the sound. Players skip what they don't know."""
    text = json.dumps(details).encode() + b"\0"
    text += b"\0" * (len(text) % 2)
    body = b"INFO" + b"ICMT" + struct.pack("<I", len(text)) + text
    with open(path, "r+b") as f:
        f.seek(0, os.SEEK_END)
        if f.tell() % 2:
            f.write(b"\0")
        f.write(b"LIST" + struct.pack("<I", len(body)) + body)
        size = f.tell() - 8
        f.seek(4)
        f.write(struct.pack("<I", size))


def beside(path: str, details: dict[str, Any]) -> None:
    """As name.json, for a file that has no room for them."""
    with create(os.path.splitext(path)[0], ".json", "x", encoding="utf-8") as f:
        json.dump(details, f, indent=2)
