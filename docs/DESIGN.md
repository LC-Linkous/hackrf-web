# How hackrf-web is built, and what comes next

For people who work on the code. To *use* hackrf-web, read the README or the
About page; for the exact messages between page and bridge, `PROTOCOL.md`; for
what has changed, `CHANGELOG.md`.

If the code and this document disagree, one of them is wrong. Fix whichever it
is.

## The layers

```
 page (web/)         draws, and nothing else
 ─────────────────── ws://127.0.0.1:8765, PROTOCOL.md ───────────────────
 bridge (bridge/)    decides what runs when: one device thread, one session
                     at a time, one sdr_dsp pipeline
 ────────────────────────────────────────────────────────────────────────
 hackrfpy            the only code that runs hackrf-tools
 sdr_dsp             the only code that does math on samples
 ────────────────────────────────────────────────────────────────────────
 hackrf-tools        hackrf_info, hackrf_transfer, hackrf_sweep; or the
                     stand-ins behind --fake
```

The point is that each number is made in one place, so there is one place to
look when it is wrong.

- **The page** has markers, hold, average and axes of its own. It never turns
  samples into levels, and shows the unit that the frame carries.
- **The bridge** never imports an FFT or runs a program.
- **Both libraries are finished** as far as hackrf-web is concerned (hackrfpy
  1.3.1, sdr-dsp 1.0). If something is missing, hackrf-web works around it.

`bridge/tests/test_layering.py` checks these rules. One is still broken: the IQ
time view computes a mean power from the snapshot (`plot/iq.js`). That test is
marked as an expected failure until phase 5.

## The bridge

**One thread owns the board.** A `HackRF` object is not thread-safe, so only the
device thread (`device.py`) calls it. While a session runs, that thread does the
session's work, and anything else that needs the board is answered with `busy`.

**Stopping is the exception.** A child process that hangs has to be ended from
outside. hackrfpy offers that for IQ streams and tones, not for sweeps, so
`Board` in `device.py` overrides hackrfpy's private `_run` to keep hold of the
process. A test covers it (`test_stalled_sweep_can_be_stopped`): look there first
if a hackrfpy update breaks something.

**Order is decided on arrival.** Starts and stops take effect in the order they
reach the event loop; only the waiting happens elsewhere. Otherwise a stop could
be overtaken by the start before it, which for a transmitter is the one bug you
can't have.

**Every session goes through idle:** `idle → sweep | iq | tx → idle`. The tools
can't retune or change gain while they run, so any change is a restart. However
the child ends after a stop was asked for, it is a normal stop, not a lost board.

**The IQ pipeline** (`pipeline.py`), in this order:

| Step | What it does | Sees |
|---|---|---|
| recorder | int8 to the `.iq` file | every sample, before anything changes it |
| health | `capture_health`, every 2 s | 262,144 samples in a row |
| `remove_dc` | optional | what is displayed |
| spectrum | `StreamingPSD`, at most `fps` a second | only the samples behind the frames shown |

Transforming every sample would take most of a core at 20 Msps for frames that
nobody sees. Sweep mode has no pipeline: hackrfpy's `sweep_passes()` gives whole
passes, and the bridge limits the rate and sends them on.

**Stand-in tools, not a fake HackRF.** `--fake` and the tests put three small
Python programs in place of the hackrf-tools (`stubtools/`). The real hackrfpy
runs on top of them, so there is no copy of its interface to go out of date.
Their launchers are written to a temporary folder at start, because git on
Windows loses the executable bit. The `HACKRF_WEB_STUB_…` variables make them
fail on purpose, like a pulled cable.

## Rules for changes

- Call sdr_dsp with **keyword arguments**. Its argument order changed once, and a
  swapped call runs without an error and gives wrong answers.
- Check every value from a page in `params.py`. Refuse, don't convert: `"false"`
  is not `false`.
- Take constants from the libraries by name (`C.RECOMMENDED_LNA`, not `32`).
- Anything that touches transmit needs a test that fails without it.
- A new call goes into `PROTOCOL.md` first, then into the code. A test compares
  the two.
- To change a library and the bridge together, use the `[tool.uv.sources]` block
  in `bridge/pyproject.toml`.

## What comes next

Phases 0 to 2 (the rebuild on the two libraries), the repairs after the audit and
the new page layout are done.

**Before anything else, on a real board:** IQ mode, a recording, and unplugging
while it runs. Then a tone into a dummy load at low power, watching on a second
receiver that each way of stopping ends it.

**Phase 3: signal health and gain**
- [ ] A health panel under the gain sliders: too much or too little gain, clipping,
      DC, and why.
- [ ] *Auto gain* with sdr_dsp's `gain_search`. It restarts the board several
      times, so expect 5 to 10 s, and say so on the page.
- [ ] A board picker, for more than one HackRF.
- [ ] DC removal as a switch.
- [ ] `--replay FILE.iq`: a recording in place of the board, looping without a
      seam. Good for debugging, and for the tests below.
- [ ] `hello` says what the bridge can do, and the page disables the rest. The
      protocol becomes version 2.

**Phase 4: sound**
- [ ] Listen to one channel inside the span, without a restart.
- [ ] Save the last seconds of FM as a WAV file. To test that it really
      demodulated: replay the 98.1 MHz recording and look for the 19 kHz pilot
      before the audio filter.

**Phase 5: the rest of the page**
- [ ] Bands drawn over the spectrum, with a line on what you may see there. In
      `web/bands.json`, by category and region. To start with: FM, airband, marine,
      NOAA weather radio, 137 MHz satellites, APRS, 2 m and 70 cm, pagers, key fobs
      and TPMS, ISM 433/868/915, LoRa, ADS-B, GPS L1, Iridium, GOES, 2.4 GHz
      channels, DECT, cellular.
- [ ] Mean power of a snapshot from the bridge, not the page.
- [ ] Demo frames made by a script from `--replay`, so they can't drift from what
      the bridge sends.

**Then:** tag 0.3.0.

**Later, maybe:** live sound, levels in dBm with a calibration file, transmit from
a file, measuring how sweep and IQ levels relate, other boards (`HackRFSource` in
`pipeline.py` and `Board` are where that would start).

**Not planned:** publishing to PyPI, WebUSB, writing firmware.
