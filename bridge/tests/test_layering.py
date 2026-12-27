"""The layering contract in docs/ARCHITECTURE.md section 2, as tests.

    page    view only: never computes a level from samples
    bridge  orchestration only: no FFTs, no DSP, no child processes
    hackrfpy owns the board; sdr_dsp owns the math

Rules the code already keeps are plain tests (guards). Rules the code breaks
today are xfail(strict=True) with the PLAN-0.3 phase that fixes them: when
that phase lands, the test "unexpectedly passes", strict turns that into a
failure, and whoever finished the phase removes the marker. The contract
cannot be met silently, and cannot be broken again silently afterwards.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
BRIDGE_SRC = ROOT / "bridge" / "src" / "hackrf_web"
WEB_JS = ROOT / "web" / "js"


def _py_files() -> list[Path]:
    # src/hackrf_web/web/ is the bundled copy of the page (built, gitignored)
    bundled = BRIDGE_SRC / "web"
    return sorted(p for p in BRIDGE_SRC.rglob("*.py") if bundled not in p.parents)


def _imports(path: Path) -> set[str]:
    """Every module name imported by a file, at any depth (incl. lazy imports)."""
    names: set[str] = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            names.update(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            names.add(node.module)
            names.update(f"{node.module}.{a.name}" for a in node.names)
    return names


def _attr_chains(path: Path) -> set[str]:
    """Dotted attribute uses like 'np.fft.fft' (catches `import numpy as np`)."""
    out: set[str] = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Attribute):
            parts: list[str] = []
            cur: ast.expr = node
            while isinstance(cur, ast.Attribute):
                parts.append(cur.attr)
                cur = cur.value
            if isinstance(cur, ast.Name):
                parts.append(cur.id)
                out.add(".".join(reversed(parts)))
    return out


def _offenders(pred: object) -> list[str]:
    assert callable(pred)
    return [str(p.relative_to(ROOT)) for p in _py_files() if pred(p)]


def test_sources_found() -> None:
    # A path typo here would make every rule below pass vacuously.
    assert len(_py_files()) >= 4
    assert (WEB_JS / "main.js").is_file()


# ---------------------------------------------------------------- bridge

def test_bridge_never_spawns_processes() -> None:
    # hackrfpy is the only thing that runs hackrf-tools. device.py may name
    # subprocess, because it ends a child that hackrfpy started.
    bad = _offenders(lambda p: p.name != "device.py" and any(
        m == "subprocess" or m.startswith("subprocess.") for m in _imports(p)))
    assert bad == [], f"subprocess used in {bad}: go through hackrfpy"
    device = (BRIDGE_SRC / "device.py").read_text(encoding="utf-8")
    calls = {ast.unparse(n.func) for n in ast.walk(ast.parse(device))
             if isinstance(n, ast.Call)}
    assert not [c for c in calls if c.startswith("subprocess.")]


def test_bridge_never_imports_scipy() -> None:
    bad = _offenders(lambda p: any(m == "scipy" or m.startswith("scipy.")
                                   for m in _imports(p)))
    assert bad == [], f"scipy imported in {bad}: DSP belongs in sdr_dsp"


def test_bridge_never_ffts() -> None:
    def ffts(p: Path) -> bool:
        if any("fft" in m.split(".") for m in _imports(p)):
            return True
        return any(".fft." in c + "." for c in _attr_chains(p))
    bad = _offenders(ffts)
    assert bad == [], f"FFT in {bad}: spectra come from sdr_dsp"


def test_nothing_imitates_the_hackrfpy_api() -> None:
    # A class that defines the receive entry point IS a second copy of the
    # hackrfpy API, and drifts from it. Simulation happens below hackrfpy
    # (stub tools), never beside it.
    def imitates(p: Path) -> bool:
        tree = ast.parse(p.read_text(encoding="utf-8"))
        return any(isinstance(n, ast.ClassDef)
                   and any(isinstance(f, ast.FunctionDef) and f.name == "open_receiver"
                           for f in n.body)
                   for n in ast.walk(tree))
    bad = _offenders(imitates)
    assert bad == [], f"hackrfpy API imitated in {bad}"


# ---------------------------------------------------------------- page

# Files allowed to take logs: trace math on levels the bridge already sent
# (power-domain averaging, max/min hold) and axis tick spacing. Neither turns
# samples into a level.
_LOG_ALLOWED = {"sa.js"}
_LOG = re.compile(r"Math\.log10|Math\.log\b|Math\.LOG10E")


@pytest.mark.xfail(strict=True, reason="PLAN-0.3 phase 5: plot/iq.js computes "
                   "dBFS from raw snapshot samples; the bridge will send it")
def test_page_never_computes_levels_from_samples() -> None:
    bad = sorted(str(p.relative_to(ROOT)) for p in WEB_JS.rglob("*.js")
                 if p.name not in _LOG_ALLOWED
                 and _LOG.search(p.read_text(encoding="utf-8")))
    assert bad == [], f"level math in {bad}: the page renders frame headers"
