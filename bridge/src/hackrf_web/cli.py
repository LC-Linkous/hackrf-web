"""`hackrf-web` command line."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import argparse
import asyncio
import json
import os
import signal
import sys
import webbrowser

from . import __version__
from .device import Board
from .server import PAGES_ORIGIN, WEB_DIR, Bridge

PAGES_URL = PAGES_ORIGIN + "/hackrf-web/"


def build_device(args: argparse.Namespace) -> Board:
    if args.fake:
        from .stubtools import make_tools_dir
        return Board(tools_dir=make_tools_dir(), verbose=args.verbose)
    return Board(tools_dir=args.tools_dir, verbose=args.verbose)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(
        prog="hackrf-web",
        description="Local bridge between the hackrf-web page and a HackRF One.")
    ap.add_argument("--port", type=int, default=8765, help="port on 127.0.0.1 (default: 8765)")
    ap.add_argument("--token", help="use this token instead of a random one (for scripts)")
    ap.add_argument("--allow-tx", action="store_true",
                    help="allow transmitting (each tone still needs a confirmation and a duration)")
    ap.add_argument("--tx-max-seconds", type=float, default=30.0, metavar="S",
                    help="longest tone allowed, up to 600 (default: 30)")
    ap.add_argument("--record-dir", metavar="DIR",
                    default=os.path.join(os.path.expanduser("~"), "hackrf-web-recordings"),
                    help="where recordings go (default: ~/hackrf-web-recordings)")
    tools = ap.add_mutually_exclusive_group()
    tools.add_argument("--tools-dir", metavar="DIR",
                       help="folder holding hackrf_info, hackrf_transfer and hackrf_sweep")
    tools.add_argument("--fake", action="store_true",
                       help="simulated board: no HackRF and no hackrf-tools needed")
    ap.add_argument("--fps", type=float, default=12.0,
                    help="most spectra per second sent to the page (default: 12)")
    ap.add_argument("--no-open", action="store_true", help="don't open the browser")
    ap.add_argument("--local-page", action="store_true",
                    help="open the page from this computer instead of GitHub Pages")
    ap.add_argument("--allow-origin", action="append", default=[], metavar="URL",
                    help="also accept a page hosted here, e.g. your own copy (repeatable)")
    ap.add_argument("--doctor", action="store_true",
                    help="check the tools and the board, print the report and exit")
    ap.add_argument("--verbose", action="store_true", help="print each hackrf-tools command")
    ap.add_argument("--version", action="version", version=__version__)
    args = ap.parse_args(argv)
    if not 0 < args.tx_max_seconds <= 600:
        ap.error("--tx-max-seconds must be above 0 and at most 600")
    if not 0 < args.fps <= 60:
        ap.error("--fps must be above 0 and at most 60")
    if args.allow_tx and sys.platform == "darwin" and not args.fake:
        ap.error("--allow-tx is not available on macOS. If the bridge were killed there, nothing "
                 "would stop the transmitter; Linux and Windows do that by themselves.")
    return args


def build_bridge(args: argparse.Namespace) -> Bridge:
    return Bridge(build_device(args), port=args.port, token=args.token, allow_tx=args.allow_tx,
                  tx_max_seconds=args.tx_max_seconds, record_dir=args.record_dir, fake=args.fake,
                  fps=args.fps, allow_origins=tuple(args.allow_origin))


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    for out in (sys.stdout, sys.stderr):    # a redirected Windows console can't print everything
        if hasattr(out, "reconfigure"):
            out.reconfigure(errors="replace")
    try:
        os.makedirs(args.record_dir, exist_ok=True)
    except OSError as e:
        sys.exit(f"hackrf-web: can't use {args.record_dir} for recordings: {e}")
    if args.doctor:
        report = build_device(args).preflight(args.record_dir)
        print(json.dumps(report, indent=2, default=str))
        sys.exit(1 if report["problems"] else 0)

    b = build_bridge(args)

    def ready() -> None:                    # only now is the port surely ours
        url = b.page_url(None if args.local_page else PAGES_URL)
        print(f"hackrf-web bridge {__version__}  ws://127.0.0.1:{b.port}/  token {b.token}")
        print(f"  device: {'simulated (--fake)' if args.fake else 'HackRF, through hackrf-tools'}"
              f"   transmit: {'ENABLED (--allow-tx)' if args.allow_tx else 'disabled'}"
              f"   recordings: {os.path.abspath(args.record_dir)}")
        print(f"  page:   {url}")
        if args.local_page and not os.path.isdir(WEB_DIR):
            print("  (this copy of the bridge has no page in it; leave out --local-page)")
        print("  Ctrl-C to stop", flush=True)
        if not args.no_open:
            try:
                webbrowser.open(url)
            except Exception:
                pass

    b.on_ready = ready
    for name in ("SIGTERM", "SIGHUP", "SIGBREAK"):     # Ctrl-C is asyncio's; these are ours
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), lambda *_: b.close())
    try:
        asyncio.run(b.run())
    except KeyboardInterrupt:
        pass
    except OSError as e:
        sys.exit(f"hackrf-web: can't listen on port {args.port}: {e.strerror or e}\n"
                 "Is another bridge running? Stop it, or choose another port with --port.")
    finally:
        b.shutdown()


if __name__ == "__main__":
    main()
