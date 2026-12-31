"""Labels on parts of a recording: SigMF annotations, in its sidecar, for any program to read."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import json
import math
import os
import tempfile
import threading
import time
from typing import Any, Callable

from .params import BridgeError, number

MOST = 1000                     # in one recording
GENERATOR = "hackrf-web"


_lock = threading.RLock()       # read, change and write is one step, or a label can be lost


def _sidecar(path: str) -> str:
    return os.path.splitext(path)[0] + ".sigmf-meta"


def _load(path: str) -> dict[str, Any]:
    with open(_sidecar(path), encoding="utf-8") as f:
        meta = json.load(f)
    if not isinstance(meta, dict) or not isinstance(meta.setdefault("annotations", []), list):
        raise ValueError("its sidecar is damaged")
    return meta


def _save(path: str, meta: dict[str, Any]) -> None:
    """All of it or nothing: a sidecar cut short would cost the recording."""
    whole, new = _sidecar(path), f"{_sidecar(path)}.{os.getpid()}.new"

    def first(a: Any) -> float:
        start = a.get("core:sample_start") if isinstance(a, dict) else None
        return start if isinstance(start, (int, float)) else 0
    meta["annotations"].sort(key=first)             # SigMF wants them in this order
    try:
        with open(new, "w", encoding="utf-8") as f:
            json.dump(meta, f, indent=2, allow_nan=False)
        for wait in (0.02, 0.1, 0.5, None):
            try:
                os.replace(new, whole)
                return
            except PermissionError:                 # Windows, while anybody reads it
                if wait is None:
                    raise
                time.sleep(wait)
    except BaseException:
        if os.path.exists(new):
            os.remove(new)
        raise


def raw(path: str) -> list[Any]:
    """As they are in the file; none if there is no file yet."""
    try:
        return list(_load(path)["annotations"])
    except (OSError, ValueError):
        return []


def renew(path: str, write: Callable[[str], Any]) -> None:
    """The sidecar anew, with the labels it has. write(path) writes one beside another path."""
    with _lock, tempfile.TemporaryDirectory(prefix="hackrf-web-", ignore_cleanup_errors=True) as d:
        beside = os.path.join(d, os.path.basename(path))        # it has the name of the file in it
        write(beside)
        _save(path, {**_load(beside), "annotations": raw(path)})


def of(path: str, rate: float, count: int) -> list[dict[str, Any]]:
    """What a page is told. `id` is the place in the file, until the next change."""
    out = []
    for i, a in enumerate(raw(path)):
        try:
            start, size = int(a["core:sample_start"]), a.get("core:sample_count")
            size = count - start if size is None else int(size)
            lo, hi = a.get("core:freq_lower_edge"), a.get("core:freq_upper_edge")
            both = lo is not None and hi is not None
            if not all(math.isfinite(v) for v in (start, size, *((lo, hi) if both else ()))):
                continue
            out.append({"id": i, "from": start / rate, "seconds": size / rate,
                        "f_min": float(lo) if both else None, "f_max": float(hi) if both else None,
                        "label": str(a.get("core:label") or a.get("core:description") or ""),
                        "comment": str(a.get("core:comment") or "")})
        except (KeyError, TypeError, ValueError, AttributeError, OverflowError):
            continue                                # somebody else's, and not to be understood
    return out


def add(path: str, start: int, count: int, label: str, comment: str = "",
        lo: float | None = None, hi: float | None = None) -> None:
    with _lock:
        meta = _load(path)
        if len(meta["annotations"]) >= MOST:
            raise ValueError(f"it has {MOST} labels already")
        meta["annotations"].append({
            "core:sample_start": start, "core:sample_count": count, "core:label": label,
            "core:generator": GENERATOR,
            **({"core:freq_lower_edge": lo, "core:freq_upper_edge": hi} if lo is not None else {}),
            **({"core:comment": comment} if comment else {})})
        _save(path, meta)


def change(path: str, about: dict[str, Any], p: dict[str, Any]) -> None:
    """Add one ({ from, seconds, f_min, f_max, label, comment }) or take one away ({ remove })."""
    rate, center = float(about["sample_rate"]), float(about["center"])
    if p.get("remove") is not None:
        with _lock:
            gone, meta = number(p, "remove", 0, 1e6), _load(path)
            if gone != int(gone) or gone >= len(meta["annotations"]):
                raise BridgeError("bad_request", "there is no such label")
            was = meta["annotations"].pop(int(gone))
            # It was counted from a list that may have changed since, by another page
            if not isinstance(was, dict) or str(was.get("core:label") or "") != p.get("label"):
                raise BridgeError("bad_request", "the labels have changed: look again")
            _save(path, meta)
        return
    total = os.path.getsize(path) // 2
    start = int(number(p, "from", 0, total / rate) * rate)
    count = min(total - start, max(1, round(number(p, "seconds", 0, 1e6) * rate)))
    label, comment = p.get("label"), p.get("comment", "")
    if not isinstance(label, str) or not 0 < len(label.strip()) <= 60 or not isinstance(
            comment, str) or len(comment) > 1000 or count < 1:
        raise BridgeError("bad_request", "label must have 1 to 60 characters, and comment "
                                         "1000 at most")
    lo = hi = None
    if p.get("f_min") is not None or p.get("f_max") is not None:
        lo = number(p, "f_min", center - rate / 2, center + rate / 2)
        hi = number(p, "f_max", center - rate / 2, center + rate / 2)
        if lo >= hi:
            raise BridgeError("bad_request", "f_min must be below f_max")
    add(path, start, count, label.strip(), comment.strip(), lo, hi)
