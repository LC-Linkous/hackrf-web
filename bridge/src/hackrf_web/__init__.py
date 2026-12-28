"""hackrf-web bridge: loopback WebSocket server in front of hackrfpy."""
# SPDX-License-Identifier: GPL-2.0-only
from importlib.metadata import PackageNotFoundError, version as _pkg_version

try:
    # One source of truth: bridge/pyproject.toml. A hardcoded string here
    # drifted from pyproject in sdr_dsp; this cannot.
    __version__ = _pkg_version("hackrf-web")
except PackageNotFoundError:                      # running from a bare checkout
    __version__ = "0.0.0+unknown"

# The wire contract in PROTOCOL.md. Independent of __version__: bumped only on
# an incompatible change. v2 comes with phase 3 (docs/DESIGN.md); until then the bridge
# speaks v1 and says so.
PROTOCOL_VERSION = 1

__all__ = ["__version__", "PROTOCOL_VERSION"]
