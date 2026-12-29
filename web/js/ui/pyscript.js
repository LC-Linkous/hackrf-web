// pyscript.js — the current job as a short Python script for hackrfpy and sdr_dsp.
// SPDX-License-Identifier: GPL-2.0-only

const REPO = 'https://github.com/LC-Linkous/hackrf-web';
/** Any value as Python writes it. */
export const py = v => v == null ? 'None' : v === true ? 'True' : v === false ? 'False' : typeof v === 'string' ? JSON.stringify(v) : Number.isInteger(v) && Math.abs(v) >= 1e6 && v % 1000 === 0 ? `${v / 1e6}e6` : String(v);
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
const HACKRFPY = 'hackrfpy>=1.3.1,<2', DSP = 'sdr-dsp>=1.0,<2';
const gains = j => `LNA, VGA = ${py(j.lna)}, ${py(j.vga)}        # dB
AMP = ${py(!!j.amp)}             # the RF amplifier, +14 dB. Check what is on the antenna port first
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
                                   num_sweeps=PASSES)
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
    tuned = CENTER / (1 + PPM / 1e6)
    with HackRF().open_receiver(tuned, RATE, lna=LNA, vga=VGA, amp=AMP,
                                baseband_bw=FILTER) as rx, open(OUT, "wb") as f:
        while left:
            block = rx.read(min(left, 262144))
            if not len(block):
                raise SystemExit("the stream ended early")
            f.write(encode_iq(block))
            left -= len(block)
            if len(block) >= FFT:
                last = block
    write_sigmf_meta(OUT, CENTER, RATE, lna=LNA, vga=VGA, amp=AMP, start_time=began)
    print("wrote", OUT, "and its .sigmf-meta")
    if len(last):
        freqs, level = psd(last, RATE, nfft=FFT, window=WINDOW, center_freq=CENTER, scaling="dbfs")
        print(f"noise floor {np.median(level):.1f} dBFS")
        for i in np.argsort(level)[-5:][::-1]:
            print(f"{freqs[i] / 1e6:.4f} MHz  {level[i]:.1f} dBFS")
`],
  listen: j => [`Record ${py(j.seconds)} s at ${MHZ(j.freq)} MHz and turn it into sound (${{ wfm: 'FM radio', nfm: 'narrow FM', am: 'AM' }[j.mode]}).`, [HACKRFPY, DSP], `import numpy as np
from hackrfpy import HackRF, write_sigmf_meta
from sdr_dsp import design_iir, design_lowpass
from sdr_dsp.sinks import write_wav
from sdr_dsp.sources import FileSource
from sdr_dsp.stream import (StreamingDecimator, StreamingDeemphasis, StreamingFIR, StreamingFMDemod,
                            StreamingIIR, StreamingMixer, StreamingResampler)

FREQ = ${py(j.freq)}            # Hz, the channel
CENTER = ${py(j.center)}          # Hz. Beside the channel, because of the spike in the centre
RATE = ${py(j.sample_rate)}             # samples per second, a multiple of 250 kHz
MODE = ${py(j.mode)}             # "wfm" FM radio, "nfm" narrow FM, "am"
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


def main() -> None:
    HackRF().capture(CENTER / (1 + PPM / 1e6), RATE, out=IQ, num_samples=int(SECONDS * RATE),
                     lna=LNA, vga=VGA, amp=AMP)
    write_sigmf_meta(IQ, CENTER, RATE, lna=LNA, vga=VGA, amp=AMP)
    half = {"wfm": 15.5e3, "nfm": 7.5e3, "am": 5e3}[MODE]
    steps = [StreamingMixer(RATE, CENTER - FREQ), *lower(RATE, round(RATE / CHANNEL), 100e3)]
    if MODE == "wfm":
        steps += [StreamingFMDemod(CHANNEL, 75e3), StreamingDeemphasis(CHANNEL, DEEMPHASIS),
                  *lower(CHANNEL, CHANNEL // SOUND, half)]
    else:
        steps += lower(CHANNEL, CHANNEL // SOUND, half)
        steps += ([StreamingFMDemod(SOUND, 5e3)] if MODE == "nfm" else
                  [np.abs, StreamingIIR(design_iir(SOUND, 100.0, order=2, btype="highpass"))])
    steps.append(StreamingResampler(24, 25))                # 50 to 48 kHz
    sound = []
    for block in FileSource(IQ).blocks():
        for step in steps:
            block = step(block)
        sound.append(block)
    write_wav(WAV, np.concatenate(sound), 48_000)
    print("wrote", IQ, "and", WAV)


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
    with HackRF().open_receiver(CENTER / (1 + PPM / 1e6), RATE, lna=LNA, vga=VGA, amp=AMP) as rx:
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
