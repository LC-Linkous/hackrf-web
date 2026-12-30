// pyscript.js — the current job as a short Python script for hackrfpy and sdr_dsp.
// SPDX-License-Identifier: GPL-2.0-only

const REPO = 'https://github.com/LC-Linkous/hackrf-web';
/** Any value as Python writes it. */
export const py = v => v && typeof v === 'object' ? `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${py(x)}`).join(', ')}}` : v == null ? 'None' : v === true ? 'True' : v === false ? 'False' : typeof v === 'string' ? JSON.stringify(v) : Number.isInteger(v) && Math.abs(v) >= 1e6 && v % 1000 === 0 ? `${v / 1e6}e6` : String(v);
/** Text for a docstring or a comment: one line, and nothing that could end it. */
const plain = s => String(s).replace(/[\\"\r\n]+/g, ' ').trim();
const MHZ = f => +(f / 1e6).toFixed(6);

function head(title, needs, notes) {
  return `# /// script
# requires-python = ">=3.11"
# dependencies = [${needs.map(n => JSON.stringify(n)).join(', ')}]
# ///
"""${plain(title)}

Made by hackrf-web${notes.made ? ` ${plain(notes.made)}` : ''}. Close hackrf-web first: one program at a time can use the board.
Run it with uv, which fetches what it needs:   uv run ${notes.file}
It needs the HackRF tools, on the PATH or in the folder that HACKRFPY_TOOLS_DIR names.
${notes.experiment?.length ? `\n${notes.experiment.map(([k, v]) => `${plain(k)}: ${plain(v)}`).join('\n')}\n` : ''}"""
`;
}
const HACKRFPY = 'hackrfpy>=1.4.0,<2', DSP = 'sdr-dsp>=1.0,<2';
const gains = j => `LNA, VGA = ${py(j.lna)}, ${py(j.vga)}        # dB
AMP = ${py(!!j.amp)}             # the RF amplifier, about +11 dB. Check what is on the antenna port first
POWER = ${py(!!j.antenna_power)}           # 3.3 V DC on the antenna port. Only for an antenna or amplifier that needs it
PPM = ${py(j.ppm || 0)}               # how many millionths this board's clock is too fast`;

const JOBS = {
  scan: j => [`Scan ${MHZ(j.f_min)} to ${MHZ(j.f_max)} MHz and write every pass to a CSV file.`, [HACKRFPY], `import csv
import time

import numpy as np
from hackrfpy import HackRF

F_MIN, F_MAX = ${py(j.f_min)}, ${py(j.f_max)}      # Hz, whole MHz
BIN_WIDTH = ${py(j.bin_width)}          # Hz; None lets the tool choose
${gains(j)}
PASSES = 20
OUT = time.strftime("scan-%Y-%m-%d-%H-%M-%S.csv")


def main() -> None:
    clock = 1 + PPM / 1e6
    passes = HackRF().sweep_passes(F_MIN, F_MAX, bin_width=BIN_WIDTH, lna=LNA, vga=VGA, amp=AMP,
                                   bias_tee=POWER, num_sweeps=PASSES)
    with open(OUT, "w", newline="") as f:
        out = csv.writer(f)
        out.writerow(["time", "freq_hz", "level_db"])
        for p in passes:
            freqs = (p["start"] + (np.arange(p["points"]) + 0.5) * p["bin_width"]) * clock
            now = time.time()
            out.writerows([f"{now:.3f}", round(hz), f"{db:.2f}"] for hz, db in zip(freqs, p["level"]))
            top = int(np.argmax(p["level"]))
            print(f"strongest: {freqs[top] / 1e6:.3f} MHz, {p['level'][top]:.1f} dB")
    print("wrote", OUT)
`],
  iq: j => [`Record ${py(j.seconds)} s of IQ at ${MHZ(j.center)} MHz as SigMF, and list what stands out.`, [HACKRFPY, DSP], `import time
from datetime import datetime, timezone

import numpy as np
from hackrfpy import HackRF, encode_iq, write_sigmf_meta
from sdr_dsp import psd

CENTER = ${py(j.center)}          # Hz
RATE = ${py(j.sample_rate)}             # samples per second
FILTER = ${py(j.baseband_bw)}          # Hz, the board's analog filter; None fits it to the rate
FFT, WINDOW = ${py(j.fft_size)}, ${py(j.window || 'hann')}
${gains(j)}
SECONDS = ${py(j.seconds)}
OUT = time.strftime("iq-%Y-%m-%d-%H-%M-%S.iq")


def main() -> None:
    began, left, last = datetime.now(timezone.utc), int(SECONDS * RATE), np.empty(0)
    with HackRF().open_receiver(CENTER, RATE, lna=LNA, vga=VGA, amp=AMP, bias_tee=POWER, ppm=PPM,
                                baseband_bw=FILTER) as rx, open(OUT, "wb") as f:
        while left:
            block = rx.read(min(left, 262144))
            if not len(block):
                raise SystemExit("the stream ended early")
            f.write(encode_iq(block))
            left -= len(block)
            if len(block) >= FFT:
                last = block
    write_sigmf_meta(OUT, CENTER, RATE, lna=LNA, vga=VGA, amp=AMP, start_time=began,
                     extra={"hackrf:bias_tee": POWER})
    print("wrote", OUT, "and its .sigmf-meta")
    if len(last):
        freqs, level = psd(last, RATE, nfft=FFT, window=WINDOW, center_freq=CENTER, scaling="dbfs"${j.detector === 'peak' ? `,
                           average="max"` : ''})
        print(f"noise floor {np.median(level):.1f} dBFS")
        for i in np.argsort(level)[-5:][::-1]:
            print(f"{freqs[i] / 1e6:.4f} MHz  {level[i]:.1f} dBFS")
`],
  listen: j => [`Record ${py(j.seconds)} s at ${MHZ(j.freq)} MHz and turn it into sound (${{ wfm: 'FM radio', nfm: 'narrow FM', am: 'AM', usb: 'upper sideband', lsb: 'lower sideband' }[j.mode]}).`, [HACKRFPY, DSP], `import numpy as np
from hackrfpy import HackRF, write_sigmf_meta
from sdr_dsp import design_iir, design_lowpass, fm_stereo_decode, ssb_demod
from sdr_dsp.sinks import write_wav
from sdr_dsp.sources import FileSource
from sdr_dsp.stream import (StreamingDecimator, StreamingDeemphasis, StreamingFIR, StreamingFMDemod,
                            StreamingIIR, StreamingMixer, StreamingResampler)

FREQ = ${py(j.freq)}            # Hz, the channel
CENTER = ${py(j.center)}          # Hz. Beside the channel, because of the spike in the centre
RATE = ${py(j.sample_rate)}             # samples per second, a multiple of 250 kHz
MODE = ${py(j.mode)}             # "wfm" FM radio, "nfm" narrow FM, "am", "usb" or "lsb"
STEREO = ${py(!!j.stereo)}         # FM radio only. A weak station has less noise in mono
DEEMPHASIS = ${py(j.deemphasis_us)}         # microseconds: 75 in the Americas, 50 in Europe
${gains(j)}
SECONDS = ${py(j.seconds)}
IQ, WAV = "channel.iq", "channel.wav"
CHANNEL, SOUND = 250_000, 50_000


def lower(rate: float, factor: int, keep: float) -> list:
    """Filters that keep what is within \`keep\` Hz, and every factor-th sample."""
    stop = rate / factor - keep
    taps = int(3.3 * rate / (stop - keep)) | 1
    return [StreamingFIR(design_lowpass(rate, (keep + stop) / 2, num_taps=taps)),
            StreamingDecimator(factor)]


def through(steps: list, x: np.ndarray) -> np.ndarray:
    for step in steps:
        x = step(x)
    return x


def main() -> None:
    HackRF().capture(CENTER, RATE, out=IQ, num_samples=int(SECONDS * RATE),
                     lna=LNA, vga=VGA, amp=AMP, bias_tee=POWER, ppm=PPM)
    write_sigmf_meta(IQ, CENTER, RATE, lna=LNA, vga=VGA, amp=AMP,
                     extra={"hackrf:bias_tee": POWER})
    half = {"wfm": 15.5e3, "nfm": 7.5e3, "am": 5e3, "usb": 3.5e3, "lsb": 3.5e3}[MODE]
    channel = [StreamingMixer(RATE, CENTER - FREQ), *lower(RATE, round(RATE / CHANNEL), 100e3)]
    if MODE == "wfm":
        channel.append(StreamingFMDemod(CHANNEL, 75e3))
    else:
        channel += lower(CHANNEL, CHANNEL // SOUND, half)
    x = np.concatenate([through(channel, block) for block in FileSource(IQ).blocks()])
    if MODE == "wfm":
        sides = fm_stereo_decode(x, CHANNEL) if STEREO else [x]
        sound = [through([StreamingDeemphasis(CHANNEL, DEEMPHASIS),
                          *lower(CHANNEL, CHANNEL // SOUND, half)], side) for side in sides]
    elif MODE == "nfm":
        sound = [StreamingFMDemod(SOUND, 5e3)(x)]
    elif MODE == "am":
        sound = [StreamingIIR(design_iir(SOUND, 100.0, order=2, btype="highpass"))(np.abs(x))]
    else:
        voice = design_lowpass(SOUND, 2900.0, num_taps=501)
        sound = [StreamingFIR(voice)(ssb_demod(x, SOUND, MODE))]
    sound = [StreamingResampler(24, 25)(side) for side in sound]        # 50 to 48 kHz
    write_wav(WAV, np.stack(sound, axis=1) if len(sound) > 1 else sound[0], 48_000)
    print("wrote", IQ, "and", WAV)


`],
  record: j => [`Record ${py(j.seconds)} s of IQ at ${MHZ(j.center)} MHz, ${py(j.count)} times.`, [HACKRFPY], `import time
from datetime import datetime, timezone

from hackrfpy import HackRF, encode_iq, write_sigmf_meta

CENTER = ${py(j.center)}          # Hz
RATE = ${py(j.sample_rate)}             # samples per second
FILTER = ${py(j.baseband_bw ?? null)}          # Hz, the board's analog filter; None fits it to the rate
${gains(j)}
COUNT, SECONDS = ${py(j.count)}, ${py(j.seconds)}
EVERY = ${py(j.every)}              # seconds from start to start; 0: one right after the other
WAIT, SETTLE = ${py(j.wait)}, ${py(j.settle)}      # seconds before the board starts, and until the first recording
OUT = time.strftime("run-%Y-%m-%d-%H-%M-%S")


def main() -> None:
    time.sleep(WAIT)
    with HackRF().open_receiver(CENTER, RATE, lna=LNA, vga=VGA, amp=AMP, bias_tee=POWER,
                                ppm=PPM, baseband_bw=FILTER) as rx:
        rx.read(max(1, int(SETTLE * RATE)))
        first = time.monotonic()
        for n in range(COUNT):
            while time.monotonic() < first + n * EVERY:     # the board goes on: nothing may pile up
                rx.read(65536)
            name, began, left = f"{OUT}-{n + 1:02d}.iq", datetime.now(timezone.utc), int(SECONDS * RATE)
            with open(name, "wb") as f:
                while left:
                    block = rx.read(min(left, 262144))
                    if not len(block):
                        raise SystemExit("the stream ended early")
                    f.write(encode_iq(block))
                    left -= len(block)
            write_sigmf_meta(name, CENTER, RATE, lna=LNA, vga=VGA, amp=AMP, start_time=began,
                             extra={"hackrf:bias_tee": POWER})
            print("wrote", name)
`],
  steps: j => [`Measure a signal while ${{ freq: 'the frequency', lna: 'the LNA gain', vga: 'the VGA gain', sample_rate: 'the sample rate', baseband_bw: 'the analog filter' }[j.vary]} changes in steps.`, [HACKRFPY, `hackrf-web @ git+${REPO}#subdirectory=bridge`], `import csv
import time

from hackrfpy import HackRF
from hackrf_web.measure import ChannelMeter, tuned_for      # the same code the page uses

VARY = ${py(j.vary)}
VALUES = [
${Array.from({ length: Math.ceil(j.values.length / 8) }, (_, i) => `    ${j.values.slice(8 * i, 8 * i + 8).map(py).join(', ')},`).join('\n')}
]
FREQ, WIDTH = ${py(j.freq)}, ${py(j.width)}      # Hz, the channel that is measured
SECONDS, SETTLE = ${py(j.seconds)}, ${py(j.settle)}    # at each step
SETUP = {"sample_rate": ${py(j.sample_rate)}, "lna": ${py(j.lna)}, "vga": ${py(j.vga)}, "baseband_bw": ${py(j.baseband_bw ?? null)}}
AMP = ${py(!!j.amp)}             # the RF amplifier, about +11 dB. Check what is on the antenna port first
POWER = ${py(!!j.antenna_power)}           # 3.3 V DC on the antenna port. Only for an antenna or amplifier that needs it
PPM = ${py(j.ppm || 0)}               # how many millionths this board's clock is too fast
OUT = time.strftime(f"steps-{VARY}-%Y-%m-%d-%H-%M-%S.csv")


def main() -> None:
    board = HackRF()
    with open(OUT, "w", newline="") as f:
        out = csv.writer(f)
        out.writerow([VARY, "level_dbfs", "noise_dbfs", "snr_db", "adc_peak", "clipped"])
        for value in VALUES:
            step = {**SETUP, "freq": FREQ, VARY: value}
            freq, rate = step.pop("freq"), step.pop("sample_rate")
            center = tuned_for(rate, freq, WIDTH)
            meter = ChannelMeter(rate, center, freq, WIDTH, SECONDS)
            with board.open_receiver(center, rate, amp=AMP, bias_tee=POWER, ppm=PPM, **step) as rx:
                rx.read(max(1, int(SETTLE * rate)))
                while not meter.ready.is_set():
                    meter(rx.read(65536))
            r = meter.result()
            out.writerow([value, r["level"], r["noise"], r["snr"], r["peak"], r["clipped"]])
            print(f"{value:>12g}  {r['level']:7.1f} dBFS  noise {r['noise']:7.1f}  S/N {r['snr']}")
    print("wrote", OUT)
`],
  transmit: j => [`Transmit: ${j.name}, at ${MHZ(j.freq)} MHz.`, [HACKRFPY, `hackrf-web @ git+${REPO}#subdirectory=bridge`], `import numpy as np
from hackrfpy import HackRF
from hackrf_web.signals import look, make, to_int8
from hackrf_web.txlimits import Guard

FREQ = ${py(j.freq)}            # Hz
SECONDS = ${py(j.duration)}             # at most this long
TX_VGA = ${py(j.txvga)}              # dB, 0 to 47
AMP = ${py(!!j.amp)}             # the RF amplifier, about +11 dB
AMPLITUDE = ${py(j.amplitude ?? null)}          # the highest value, up to 127${j.what === 'file' ? '; None leaves it as it was recorded' : ''}
PPM = ${py(j.ppm || 0)}               # how many millionths this board's clock is too fast
${j.what === 'tone' ? '' : `ONCE, PAUSE = ${py(!!j.once)}, ${py(j.pause || 0)}      # or over and over, with this many seconds of silence between
`}${j.what === 'file' ? `RECORDING = ${py(j.file)}        # with its .sigmf-meta beside it
FROM, LENGTH = ${py(j.from)}, ${py(j.seconds)}          # seconds of it
` : j.what === 'tone' ? '' : `SIGNAL = {
${Object.entries(j.signal).map(([k, v]) => `    ${JSON.stringify(k)}: ${py(v)},`).join('\n')}
}
`}

def ask(lo: float, hi: float) -> None:
    """Nothing is sent by accident, or where lives depend on it."""
    Guard().check(FREQ + lo, FREQ + hi, TX_VGA, AMP, SECONDS)
    print(f"{(FREQ + lo) / 1e6:.4f} to {(FREQ + hi) / 1e6:.4f} MHz, TX VGA {TX_VGA} dB, "
          f"amplifier {'ON' if AMP else 'off'}")
    print("Is a dummy load connected, or an antenna you may use on this frequency?")
    if input("Type yes to transmit: ").strip() != "yes":
        raise SystemExit("nothing was sent")


def main() -> None:
    board = HackRF()
${j.what === 'tone' ? `    ask(0, 0)
    board.set_mode("tx")
    board.transmit_cw(FREQ, 2e6, amplitude=AMPLITUDE, txvga=TX_VGA, amp=AMP, ppm=PPM,
                      duration=SECONDS)
` : `${j.what === 'file' ? `    from sdr_dsp.sources import FileSource
    rate = FileSource(RECORDING).sample_rate
    raw = np.fromfile(RECORDING, np.int8, count=2 * int(LENGTH * rate), offset=2 * int(FROM * rate))
    pairs = raw.reshape(-1, 2).astype(np.float32)
${j.remove_dc ? '    pairs -= pairs.mean(axis=0)                     # the spike of the receiver that made it\n' : ''}    if AMPLITUDE is not None:
        pairs *= AMPLITUDE / np.abs(pairs).max()
    codes = np.clip(np.rint(pairs), -127, 127).astype(np.int8).reshape(-1)
    lo, hi = -rate / 2, rate / 2
` : `    x, rate, made = make(SIGNAL)
    codes = to_int8(x, AMPLITUDE)
    seen = look(codes, rate)
    lo, hi = min(0, seen["from"]), max(0, seen["to"])        # every HackRF leaks a carrier at FREQ
    print(made)
`}    seconds = len(codes) / 2 / rate + 1.5 if ONCE else SECONDS     # it takes a moment to start
    quiet = np.zeros(2 * int((3 if ONCE else PAUSE) * rate), np.int8)
    np.concatenate([codes, quiet]).tofile("send.iq")
    ask(lo, hi)
    board.set_mode("tx")
    board.transmit(FREQ, rate, "send.iq", txvga=TX_VGA, amp=AMP, ppm=PPM, repeat=True,
                   duration=seconds)
`}    print("done")
`],
  monitor: j => [`${j.decode === 'bursts' ? 'List every burst' : `Decode ${j.label || j.decode}`} at ${MHZ(j.center)} MHz for ${py(j.seconds)} s.`, [HACKRFPY, `hackrf-web @ git+${REPO}#subdirectory=bridge`], `import json
import time

from hackrfpy import HackRF
${j.decode === 'bursts' ? 'from hackrf_web.monitor import BurstFinder' : 'from hackrf_web.decode import DECODERS'}      # the same code the page uses

CENTER = ${py(j.center)}          # Hz
RATE = ${py(j.sample_rate)}             # samples per second
${gains(j)}
SECONDS = ${py(j.seconds)}
BLOCK = 65536


def main() -> None:
    finder = ${j.decode === 'bursts' ? `BurstFinder(RATE, CENTER, above=${py(j.above)}, gap=${py(j.gap_ms)} / 1e3, f_min=${py(j.f_min)}, f_max=${py(j.f_max)})`
    : `DECODERS[${py(j.decode)}](RATE, CENTER, {"freq": ${py(j.freq)}, "width": ${py(j.width || 250e3)}, "sf": 0, "text": False})`}
    began, blocks = time.time(), int(SECONDS * RATE / BLOCK)
    # If this computer is too slow for it, record first and decode the file afterwards
    with HackRF().open_receiver(CENTER, RATE, lna=LNA, vga=VGA, amp=AMP, bias_tee=POWER,
                                ppm=PPM) as rx:
        for n in range(blocks):
            for found in finder.block(n, rx.read(BLOCK)):
                found.pop("picture", None)
                print(json.dumps({"t": round(began + found.pop("at"), 3), **found}, ensure_ascii=False))
`],
};

/** job: { kind: 'scan' | 'iq' | 'listen' | 'monitor', … }. about: { made, experiment: [[name, text], …] }. → { name, text } */
export function script(job, about = {}) {
  const [title, needs, body] = JOBS[job.kind](job), file = `hackrf-${job.kind}.py`;
  return { name: file, text: `${head(title, needs, { ...about, file })}${body.trimEnd()}\n\n\nif __name__ == "__main__":\n    main()\n` };
}
