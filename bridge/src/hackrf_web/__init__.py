"""hackrf-web bridge: loopback WebSocket server in front of hackrfpy."""
# SPDX-License-Identifier: GPL-2.0-only
import os
from importlib.metadata import PackageNotFoundError, version as _pkg_version

# Before numpy is imported. Its math library starts a thread for every core, and for the
# many small products in a filter those only wait for each other: three times the work for
# the same result, and sound that can't keep up when the computer has anything else to do.
for _name in ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS"):
    os.environ.setdefault(_name, "1")

try:
    # One source of truth: bridge/pyproject.toml. A hardcoded string here
    # drifted from pyproject in sdr_dsp; this cannot.
    __version__ = _pkg_version("hackrf-web")
except PackageNotFoundError:                      # running from a bare checkout
    __version__ = "0.0.0+unknown"

# The wire contract in PROTOCOL.md. Independent of __version__: bumped only on
# an incompatible change. For what was added since, there is hello.features.
PROTOCOL_VERSION = 1

__all__ = ["__version__", "PROTOCOL_VERSION"]
