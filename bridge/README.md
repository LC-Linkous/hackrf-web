# hackrf-web bridge

The local half of [hackrf-web](https://github.com/LC-Linkous/hackrf-web). It
runs on the computer the HackRF One is plugged into, drives the board through
[hackrfpy](https://github.com/LC-Linkous/hackRF_python) (which runs the
`hackrf-tools` binaries), and serves spectrum frames to the browser page over
a loopback WebSocket.

```sh
cd bridge && uv sync         # from a checkout; hackrf-web is not on PyPI
uv run hackrf-web            # option 1: the bridge, and the page from this checkout
uv run hackrf-web --hosted   # option 2: the bridge, and the page from GitHub Pages
uv run hackrf-web --fake     # no board needed: real hackrfpy over stub tools
uv run hackrf-web --no-tx    # transmitting can't be enabled, not even on the page
```

The [main README](https://github.com/LC-Linkous/hackrf-web#quick-start) explains the setup and both options.
Preferences go in `.env`; copy `.env.example`.

Requires Python 3.11+, [uv](https://docs.astral.sh/uv/), and the `hackrf-tools` binaries on the PATH (or
`--tools-dir`). `uv run hackrf-web --doctor` prints hackrfpy's preflight report and
exits.

Protocol: [PROTOCOL.md](https://github.com/LC-Linkous/hackrf-web/blob/main/PROTOCOL.md).
License: GPL-2.0.
