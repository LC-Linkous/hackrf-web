"""Stand-ins for hackrf_info, hackrf_transfer and hackrf_sweep.

`--fake` points the real hackrfpy at these instead of the real hackrf-tools,
so its parsing, process handling and SigMF code all run; only the samples are
made up. Nothing here copies the hackrfpy API, so nothing here can drift from
it.

What the stand-ins were asked to do is noted, a line each, in argv.log next to
the launchers. The tests read it to check what a real radio would have done.

The launchers hackrfpy looks for are written to a temporary folder at start-up
rather than stored in the repo: they need this interpreter's path, an
executable bit that git on Windows does not keep, and a .bat on Windows.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import atexit
import os
import shutil
import sys
import tempfile

TOOLS = ("hackrf_info", "hackrf_transfer", "hackrf_sweep")


def install(folder: str) -> str:
    """Write the three launchers into folder and return it."""
    for tool in TOOLS:
        module = f"{__name__}.{tool}"
        path = os.path.join(folder, tool)
        if os.name == "nt":
            with open(path + ".bat", "w", newline="", encoding="oem") as fh:      # as cmd reads it
                fh.write(f'@echo off\r\nset "HACKRF_WEB_STUB_DIR={folder}"\r\n'
                         f'"{sys.executable}" -m {module} %*\r\n')
        else:
            exe, where = (x.replace("'", "'\\''") for x in (sys.executable, folder))
            with open(path, "w") as fh:
                # exec keeps the pid, so hackrfpy's interrupt reaches the stub
                fh.write(f"#!/bin/sh\nHACKRF_WEB_STUB_DIR='{where}' exec '{exe}' "
                         f"-m {module} \"$@\"\n")
            os.chmod(path, 0o755)
    return folder


def make_tools_dir() -> str:
    """install() into a temporary folder that is removed at exit."""
    folder = tempfile.mkdtemp(prefix="hackrf-web-stubs-")
    atexit.register(shutil.rmtree, folder, ignore_errors=True)
    return install(folder)
