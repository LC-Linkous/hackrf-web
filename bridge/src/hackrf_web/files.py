"""New files that never take the place of an old one."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
from typing import Any


def create(stem: str, ext: str, mode: str = "xb", **options: Any) -> Any:
    """Opens stem.ext, or stem-2.ext, stem-3.ext, … if that is there. Makes the folder."""
    os.makedirs(os.path.dirname(stem) or ".", exist_ok=True)
    n = 1
    while True:
        try:
            return open(stem + (f"-{n}" if n > 1 else "") + ext, mode, **options)
        except FileExistsError:
            n += 1
