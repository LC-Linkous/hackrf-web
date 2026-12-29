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
from urllib.parse import urlsplit

from . import __version__, config
from .device import Board
from .replay import about_recording
from .server import WEB_DIR, Bridge
from .txlimits import Guard, Limits, parse_ranges

HOSTED_PAGE = "https://lc-linkous.github.io/hackrf-web/"      # the demo; only with --hosted


def build_device(args: argparse.Namespace) -> Board:
    if args.replay:                         # the stand-in tools read this
        os.environ["HACKRF_WEB_STUB_REPLAY"] = os.path.abspath(args.replay)
    if args.fake or args.replay:
        from .stubtools import make_tools_dir
        return Board(tools_dir=make_tools_dir(), verbose=args.verbose, serial=args.serial)
    return Board(tools_dir=args.tools_dir, verbose=args.verbose, serial=args.serial)


def _page(text: str) -> str:
    """--page: "local", or the address of a page somewhere else."""
    if text.lower() == "local":
        return "local"
    if text.lower() == "hosted":
        return HOSTED_PAGE
    u = urlsplit(text)
    if (u.scheme not in ("http", "https") or not u.netloc or "@" in u.netloc
            or u.query or u.fragment):
        raise argparse.ArgumentTypeError(
            f"{text!r} is not local, hosted or an address like https://name.github.io/hackrf-web/")
    return text


def _needs_https(page: str) -> bool:
    u = urlsplit(page)
    return u.scheme == "http" and u.hostname not in ("localhost", "127.0.0.1", "::1")


def _folder(text: str) -> str:
    return os.path.expanduser(text)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(
        prog="hackrf-web",
        description="Local bridge between the hackrf-web page and a HackRF One.",
        epilog=f"Defaults can be kept in {config.ENV_FILE}; see .env.example next to it.")
    try:
        env = config.load()
        env_open, env_no_tx = config.switch(env, "OPEN", True), config.switch(env, "NO_TX", False)
    except config.ConfigError as e:
        ap.error(str(e))
    page = ap.add_mutually_exclusive_group()
    page.add_argument("--page", type=_page, default=env.get("PAGE", "local"), metavar="WHICH",
                      help="page to open: local (this copy, the default), hosted (the demo at "
                           f"{HOSTED_PAGE}), or the address of your own")
    page.add_argument("--hosted", dest="page", action="store_const", const=HOSTED_PAGE,
                      help="the same as --page hosted")
    page.add_argument("--local-page", dest="page", action="store_const", const="local",
                      help="the same as --page local")
    opening = ap.add_mutually_exclusive_group()
    opening.add_argument("--open", action="store_true", default=env_open, help=argparse.SUPPRESS)
    opening.add_argument("--no-open", dest="open", action="store_false",
                         help="don't open the browser")
    ap.add_argument("--port", type=int, default=env.get("PORT", 8765),
                    help="port on 127.0.0.1 (default: 8765)")
    ap.add_argument("--token", help="use this token instead of a random one (for scripts)")
    tx = ap.add_mutually_exclusive_group()
    tx.add_argument("--allow-tx", action="store_true",
                    help="start with transmit enabled, instead of ticking the box on the page")
    tx.add_argument("--no-tx", action="store_true",
                    help="never transmit: the page can't enable it either")
    ap.add_argument("--tx-max-seconds", type=float, default=env.get("TX_MAX_SECONDS", 30.0),
                    metavar="S", help="longest tone allowed, up to 600 (default: 30)")
    ap.add_argument("--record-dir", metavar="DIR", type=_folder,
                    default=env.get("RECORD_DIR", "~/hackrf-web-recordings"),
                    help="where recordings go (default: ~/hackrf-web-recordings)")
    tools = ap.add_mutually_exclusive_group()
    tools.add_argument("--tools-dir", metavar="DIR", type=_folder, default=env.get("TOOLS_DIR"),
                       help="folder holding hackrf_info, hackrf_transfer and hackrf_sweep")
    tools.add_argument("--fake", action="store_true",
                       help="simulated board: no HackRF and no hackrf-tools needed")
    tools.add_argument("--replay", metavar="FILE", type=_folder,
                       help="play a recording (.iq) over and over in place of a board")
    ap.add_argument("--serial", default=env.get("SERIAL"),
                    help="the board to use, if you have several; the page can change it")
    ap.add_argument("--fps", type=float, default=env.get("FPS", 12.0),
                    help="most spectra per second sent to the page (default: 12)")
    ap.add_argument("--allow-origin", action="append", metavar="URL",
                    default=env.get("ALLOW_ORIGIN", "").replace(",", " ").split(),
                    help="also accept a page hosted here (repeatable)")
    ap.add_argument("--doctor", action="store_true",
                    help="check the tools and the board, print the report and exit")
    ap.add_argument("--verbose", action="store_true", help="print each hackrf-tools command")
    ap.add_argument("--version", action="version", version=__version__)
    args = ap.parse_args(argv)
    if not 0 < args.tx_max_seconds <= 600:
        ap.error("--tx-max-seconds must be above 0 and at most 600")
    if not 0 < args.fps <= 60:
        ap.error("--fps must be above 0 and at most 60")
    if not 0 <= args.port <= 65535:
        ap.error("--port must be 0 to 65535")
    if args.allow_tx and sys.platform == "darwin" and not args.fake:
        ap.error("--allow-tx is not available on macOS. If the bridge were killed there, nothing "
                 "would stop the transmitter; Linux and Windows do that by themselves.")
    try:
        gain = int(env.get("TX_MAX_GAIN", 47))
        if not 0 <= gain <= 47:
            raise ValueError(f"{config.PREFIX}TX_MAX_GAIN must be 0 to 47")
        args.limits = Guard(
            Limits(parse_ranges(env.get("TX_RANGES", "")), gain,
                   config.switch(env, "TX_AMP", True), args.tx_max_seconds),
            anywhere=config.switch(env, "TX_ANYWHERE", False),
            file=None if args.fake or args.replay else config.ENV_FILE.with_name("tx-limits.json"))
    except ValueError as e:
        ap.error(f"limits for transmitting: {e}")
    if env_no_tx and not args.allow_tx:
        args.no_tx = True
    if args.allow_tx and args.replay:
        ap.error("--allow-tx makes no sense with --replay: there is no board")
    args.tx_unlock = not args.no_tx and not args.replay and (sys.platform != "darwin" or args.fake)
    if args.page != "local":                # a page we open must be able to connect
        u = urlsplit(args.page)
        args.allow_origin = [*args.allow_origin, f"{u.scheme}://{u.netloc}".lower()]
    return args


def build_bridge(args: argparse.Namespace) -> Bridge:
    replay = None
    if args.replay:
        try:
            replay = about_recording(args.replay)
        except (OSError, ValueError, KeyError) as e:
            sys.exit(f"hackrf-web: can't replay {args.replay}: {e}\n"
                     "It needs an .iq file with its .sigmf-meta beside it, like those in the "
                     "recordings folder.")
    return Bridge(build_device(args), replay=replay, port=args.port, token=args.token,
                  allow_tx=args.allow_tx,
                  tx_unlock=args.tx_unlock, limits=args.limits,
                  record_dir=args.record_dir, fake=args.fake,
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
        tx = ('ENABLED (--allow-tx)' if args.allow_tx else
              'locked (enable it on the page)' if args.tx_unlock else 'not available')
        device = (f"replaying {args.replay}" if args.replay else 'simulated (--fake)' if args.fake
                  else 'HackRF, through hackrf-tools')
        url = b.page_url(None if args.page == "local" else args.page)
        print(f"hackrf-web bridge {__version__}  ws://127.0.0.1:{b.port}/  token {b.token}")
        print(f"  device: {device}"
              f"   transmit: {tx}"
              f"   recordings: {os.path.abspath(args.record_dir)}")
        print(f"  page:   {url}")
        if _needs_https(args.page):
            print("  Note: Chrome and Edge don't let a plain http page from another computer\n"
                  "  reach the bridge. Host it over https, or leave out --page.")
        if args.page == "local" and not os.path.isdir(WEB_DIR):
            print("  (this copy of the bridge has no page in it; name one with --page)")
        print("  Ctrl-C to stop", flush=True)
        if args.open:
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
