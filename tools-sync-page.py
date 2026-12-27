#!/usr/bin/env python3
"""Copy web/ into the bridge package, so that a built wheel can serve the page.

Run before `uv build` in bridge/. A checkout doesn't need it: there the bridge
serves web/ directly. The copy is git-ignored.
"""
# SPDX-License-Identifier: GPL-2.0-only
import pathlib
import shutil

root = pathlib.Path(__file__).parent
dst = root / "bridge" / "src" / "hackrf_web" / "web"
shutil.rmtree(dst, ignore_errors=True)
shutil.copytree(root / "web", dst, ignore=shutil.ignore_patterns("*.png"))
print("copied web/ to", dst)
