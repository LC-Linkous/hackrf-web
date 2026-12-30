"""Stub hackrf_transfer: int8 I/Q at the requested rate, or a pretend tone.

A tenth of a second of signal is made once and repeated: computing every
sample live could not keep up at 20 Msps. Each signal completes whole cycles
in that time, so there is no click at the seam. Nothing is ever transmitted.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
import sys
import time
from typing import Callable

import numpy as np

from .common import SIGNALS, Unplug, keyed_on, on_interrupt, open_board, parser, write_all

DC = 0.02                  # the centre spike every HackRF has
CHUNK = 262144             # bytes per write, as the real tool
MAX_TX_SECONDS = 600       # never outlive a parent that forgot us


# As they are on the air, with preamble. The BLE ones were made with sdr_dsp's
# examples/ble_beacon.py; the ADS-B ones are the examples in every textbook.
BLE = ("aad6be898ecfc81c9451f6f15a773017589f1f99802d9bcdfde93651f8defd654bc3461f",
       "aad6be898ecfcb564fc267b8707730174769eefce65415f8445d2f33dc45640c12e911")
ADSB = ("8d4840d6202cc371c32ce0576098", "8d40621d58c382d690c8ac2863a7",
        "8d40621d58c386435cc412692ad6", "8d485020994409940838175b284f")


def packets(kind: str, rate: float, n: int) -> np.ndarray:
    """A tenth of a second with a few real packets in it, at full scale."""
    out = np.zeros(n, np.complex64)
    for i, text in enumerate(BLE if kind == "ble" else ADSB):
        raw = np.frombuffer(bytes.fromhex(text), np.uint8)
        if kind == "ble":
            if rate % 1e6:
                continue
            from sdr_dsp import gfsk_modulate       # only here: it is slow to load
            wave = gfsk_modulate(np.unpackbits(raw, bitorder="little"), rate, int(rate // 1e6),
                                 250e3)
        else:
            bits = np.unpackbits(raw)
            chips = np.zeros(16 + 2 * len(bits), np.float32)
            chips[[0, 2, 7, 9]] = 1
            chips[16 + 2 * np.arange(len(bits)) + (1 - bits)] = 1
            wave = chips[(np.arange(int(len(chips) * rate / 2e6)) * 2e6 / rate).astype(int)]
        at = int((0.008 + 0.021 * i) * rate)
        out[at:at + len(wave)] = wave
    return out


def synth(freq: float, rate: float, seed: int = 0, lna: int = 32, vga: int = 28,
          amp: bool = False, noise: float = 1.0) -> tuple[bytes, bytes]:
    """Return a loop of int8 I/Q with the keyed transmitter off, and on.

    More gain makes everything larger. Only the LNA and the amplifier also make
    a signal stand further above the noise, as in a real receiver.
    """
    front = lna + 11 * amp
    scale = 10 ** ((front + vga - 60) / 20)
    hiss = 0.62 * scale * ((1 + 10 ** ((20 - front) / 10)) / (1 + 10 ** ((20 - 32) / 10))) ** 0.5
    codes_rms = noise * (0.5 ** 2 + hiss ** 2) ** 0.5       # and the converter's own noise
    n = int(round(rate / 10))
    t = np.arange(n) / rate
    rng = np.random.default_rng(seed)
    base = np.full(n, DC, dtype=np.complex128)
    keyed = np.zeros(n, dtype=np.complex128)
    for fc, level, kind, bw in SIGNALS:
        off = round((fc - freq) / 10) * 10.0          # whole cycles per loop
        if abs(off) >= rate / 2:                      # the baseband filter's job
            continue
        phase = 2 * np.pi * off * t
        if kind in ("wfm", "nfm"):
            dev = 75e3 if kind == "wfm" else 2.5e3
            audio = np.sin(2 * np.pi * 1e3 * t) + 0.5 * np.sin(2 * np.pi * 3.3e3 * t)
            if kind == "wfm":                       # the pilot of a stereo station
                audio += 0.13 * np.sin(2 * np.pi * 19e3 * t)        # 1 kHz left, 3.3 right
                audio += np.sin(2 * np.pi * 38e3 * t) * (
                    np.sin(2 * np.pi * 1e3 * t) - 0.5 * np.sin(2 * np.pi * 3.3e3 * t))
            phase += 2 * np.pi * (dev / (3.2 if kind == "wfm" else 1.5)) * np.cumsum(audio) / rate
        elif kind == "wide":
            phase += rng.uniform(0, 2 * np.pi, n)
        x = scale * 10 ** (level / 20) * np.exp(1j * phase)
        if kind in ("ble", "adsb"):
            x = x * packets(kind, rate, n)
        if kind == "pkt":                   # two tones, 50 kHz apart: 5 ms and 2 ms long
            bits = np.where((t * 20e3).astype(int) * 7 % 11 < 6, 1.0, -1.0)
            x = x * np.exp(1j * 2 * np.pi * 25e3 * np.cumsum(bits) / rate)
            x[~(((t >= 0.010) & (t < 0.015)) | ((t >= 0.060) & (t < 0.062)))] = 0
        if kind in ("usb", "lsb"):
            side = 1 if kind == "usb" else -1
            x = x * (np.exp(2j * np.pi * side * 700 * t)
                     + 0.5 * np.exp(2j * np.pi * side * 1900 * t)) / 1.5
        if kind == "ook":
            keyed += x
        else:
            base += x
    grain = codes_rms * (rng.standard_normal(n) + 1j * rng.standard_normal(n))

    def pack(x: np.ndarray) -> bytes:
        codes = np.empty(2 * n)
        y = x * 128 + grain
        codes[0::2], codes[1::2] = y.real, y.imag
        return np.clip(np.rint(codes), -128, 127).astype(np.int8).tobytes()

    off_loop = pack(base)
    return off_loop, pack(base + keyed) if keyed.any() else off_loop


def replay(path: str, fd: int, rate: int, total: int | None, unplug: Unplug,
           count: Callable[[int], None]) -> None:
    """A recording at its own speed, over and over. Where it starts again there is a jump."""
    sent, t0, clocked = 0, time.monotonic(), 0
    with open(path, "rb") as fh:
        fh.seek(2 * int(os.environ.get("HACKRF_WEB_STUB_REPLAY_FROM", 0)))
        while total is None or sent < total:
            unplug.check()
            data = fh.read(CHUNK if total is None else min(CHUNK, total - sent))
            if len(data) < 2:
                fh.seek(0)
                continue
            data = data[:len(data) // 2 * 2]
            write_all(fd, data)
            sent += len(data)
            clocked += len(data)
            count(len(data))
            ahead = t0 + clocked / (2 * rate) - time.monotonic()
            if ahead > 0:
                time.sleep(ahead)
            elif ahead < -0.25:                     # a file can wait, so nothing is lost
                t0, clocked = time.monotonic(), 0


def main() -> None:
    ap = parser("hackrf_transfer")
    ap.add_argument("-r", dest="rx")
    ap.add_argument("-c", dest="cw", type=int)
    ap.add_argument("-t", dest="tx")
    ap.add_argument("-R", dest="repeat", action="store_true")
    ap.add_argument("-f", dest="freq", type=int, default=900_000_000)
    ap.add_argument("-s", dest="rate", type=int, default=10_000_000)
    ap.add_argument("-n", dest="count", type=int)
    ap.add_argument("-B", dest="stats", action="store_true")
    for name in ("-l", "-g", "-x", "-a", "-b", "-p"):
        ap.add_argument(name, type=int)
    if "-h" in sys.argv[1:]:
        # hackrfpy looks for "[-B]" here to learn that overruns can be counted
        print("Usage:\n\t[-B] # Print buffer statistics during transfer")
        return
    args = ap.parse_args()
    if sum(x is not None for x in (args.rx, args.cw, args.tx)) != 1 or args.repeat != (
            args.tx is not None):
        ap.error("this stub needs one of -r (receive), -c (tone) and -t with -R (a file)")
    open_board(args)

    if args.tx is not None:
        if not os.path.getsize(args.tx):
            ap.error("nothing to send")
        args.cw = 0
    if args.cw is not None:
        unplug = Unplug("hackrf_transfer")
        if not 0 <= args.cw <= 127:
            ap.error("the amplitude must be 0 to 127")
        on_interrupt(lambda: None)
        end = time.monotonic() + MAX_TX_SECONDS
        while time.monotonic() < end:
            unplug.check()
            time.sleep(0.05)
        return

    sent = overruns = 0

    def summary() -> None:
        if args.stats:
            sys.stderr.write(f"Transfer statistics:\n{sent} bytes transferred by M0\n"
                             f"{sent} bytes transferred by M4\n"
                             f"{overruns} overruns, longest 0 bytes\n")

    on_interrupt(summary)
    fd = (sys.stdout.fileno() if args.rx == "-" else
          os.open(args.rx, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0)))
    total = None if args.count is None else 2 * args.count
    recording = os.environ.get("HACKRF_WEB_STUB_REPLAY")
    if recording:
        unplug = Unplug("hackrf_transfer")

        def count(n: int) -> None:
            nonlocal sent
            sent += n
        replay(recording, fd, args.rate, total, unplug, count)
        summary()
        return
    clock = 1 + float(os.environ.get("HACKRF_WEB_STUB_PPM", 0)) / 1e6      # a crystal that is off
    off_loop, on_loop = (memoryview(b) for b in synth(
        args.freq * clock, args.rate, lna=32 if args.l is None else args.l,
        vga=28 if args.g is None else args.g, amp=bool(args.a)))
    unplug = Unplug("hackrf_transfer")              # its clock starts with the samples
    pos, t0, clocked = 0, time.monotonic(), 0
    while total is None or sent < total:
        unplug.check()
        take = min(CHUNK, len(off_loop) - pos)
        if total is not None:
            take = min(take, total - sent)
        write_all(fd, (on_loop if keyed_on() else off_loop)[pos:pos + take])
        pos = (pos + take) % len(off_loop)
        sent += take
        clocked += take
        ahead = t0 + clocked / (2 * args.rate) - time.monotonic()
        if ahead > 0:
            time.sleep(ahead)
        elif ahead < -0.25:            # the reader fell behind; a board would drop
            overruns += 1
            t0, clocked = time.monotonic(), 0
    summary()


if __name__ == "__main__":
    main()
