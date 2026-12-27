# hackrf-web architecture (v0.3)

Status, 2026-12-27: agreed 2026-11-07 and partly built. **Done:** the device
thread, the session state machine, the sdr_dsp pipeline (recorder, health, DC
removal, spectrum), stub tools, installing with uv, CI. **Not built yet:**
everything marked *(planned)* below, and §9. `PROTOCOL.md` says exactly what the
bridge does today; `PLAN-0.3.md` has the order of the rest.

Both libraries are finished as far as hackrf-web is concerned: hackrfpy 1.3.1 and
sdr-dsp 1.0, both on PyPI. What hackrf-web still needs goes into hackrf-web.

When code and this document disagree, one of them is wrong; fix whichever it is
and say so in the changelog.

## 1. What hackrf-web is

A browser bench page for the HackRF One, built as an *application* on two
libraries:

- **hackrfpy** (`hackRF_python`) — owns the board: process lifecycle around the
  hackrf-tools binaries, parameter validation and snapping, the int8 ↔ complex64
  codec, SigMF sidecars, device discovery.
- **sdr_dsp** (`sdr_dsp_python`) — owns the math: PSD, mixing, channelizing,
  demodulation, calibration, capture health, streaming stages, SigMF reading.

hackrf-web adds exactly two things: a **bridge** that wires those libraries to a
WebSocket, and a **page** that draws what the bridge sends. It implements no
device protocol and no DSP of its own. The previous version carried a private
copy of both (`frames.py`, `fake.py`); 0.3.0 removes them.

hackrf-web is not published to PyPI and is not planned to be. It is installed
from a checkout with uv (§7).

## 2. The layering rule

```
 page (web/)        VIEW ONLY.  Plots, markers, trace math (max/min/avg/hold),
                    exports, settings, band overlays. Consumes frames; never
                    computes a dB, a frequency axis, or a gain.
 ───────────── ws://127.0.0.1:8765  (PROTOCOL.md, v2) ─────────────────────
 bridge (bridge/)   ORCHESTRATION.  One device thread, one session state
                    machine, one sdr_dsp Pipeline. Calls libraries; implements
                    neither device I/O nor DSP. Packs frames.
 ─────────────────────────────────────────────────────────────────────────
 hackrfpy           the only code that runs hackrf-tools
 sdr_dsp            the only code that touches samples
 ─────────────────────────────────────────────────────────────────────────
 hackrf-tools       hackrf_info · hackrf_transfer · hackrf_sweep   (or the
                    stub tools behind --fake, see §6)
```

Tests for the rule (CI, §8):

- Source-level: nothing under `web/js/` computes a spectrum; nothing under
  `bridge/src/` imports `numpy.fft` or `scipy`, or starts a process. (`device.py`
  names `subprocess` because it ends one that hackrfpy started.)
- Behavioural: the bridge's spectrum frame equals `sdr_dsp.core.psd(...,
  scaling="dbfs")` on the same block, to float precision.

Why: with four places shaping signal data in 0.1 (hackrf_sweep rows, bridge
FFT, baked demo frames, page trace math) there was no single place to put a
breakpoint. Now there is one: the bridge's pipeline, and it is inspectable
(`Pipeline.describe()` is exposed as `bridge.describe`).

## 3. Units

| Mode | `level_unit` in every frame | Reference |
|---|---|---|
| iq | `dBFS` | per-bin power of a windowed FFT; a full-scale complex tone (\|x\| = 1 after hackrfpy's /128) reads 0 dBFS. Produced by `sdr_dsp.core.psd(scaling="dbfs")` / `StreamingPSD`. |
| sweep | `dB(hackrf_sweep)` | hackrf_sweep's own per-bin dB, passed through unchanged. Not asserted equal to the IQ scale. |
| dBm (later) | `dBm` | `sdr_dsp.core.Calibration` applied bridge-side when a calibration file is loaded. |

The page prints whatever unit the frame carries and never assumes one. A
bench measurement (one known tone observed in both modes) will document the
sweep ↔ IQ offset; until it exists the two modes are labelled differently on
purpose.

## 4. The bridge

### 4.1 Device ownership

One `hackrfpy.HackRF` instance, created once, owned by one **device thread**.
hackrfpy documents that an instance is not thread-safe; this makes that true by
construction rather than by comment.

- The asyncio loop never calls `dev.*`. It posts a command to the device
  thread's queue and awaits a future.
- While a session (sweep / iq / tx) runs, the device thread *is* the worker: it
  drains the hackrfpy generator or receiver and pushes blocks into the pipeline.
  Idle-only commands (preflight, detect, info, identify) queue behind the
  running session and are answered with `busy` immediately rather than waiting,
  exactly as in 0.1.
- Ending a child that has stopped responding is the one thing done from another
  thread: `Job.force` calls the live stream's or tone's own `stop()`, which
  hackrfpy 1.3.1 allows. A stalled `hackrf_sweep` has no such handle, so `Board`
  (a small subclass in `device.py`) keeps hold of the process hackrfpy starts and
  ends that. It relies on one private method, `_run`, which a test guards.
- Starts and stops are admitted on the event loop, in the order they arrive; only
  the waiting happens elsewhere. So a stop can't be overtaken by the start before
  it.
- After the stop flag is set, however the child ends is a normal stop, not a
  lost board.

Pure functions that take values rather than the device (`estimate_capture`,
`encode_iq`, constants) may be called from any thread.

### 4.2 Session state machine (unchanged shape)

`idle → sweep | iq | tx → idle`. Every transition goes through idle; one child
process at a time. New in 0.3: `iq` has sub-state that does **not** restart the
child — `tune` (digital offset inside the span), `dc` (remove DC on/off),
`audio` (FM chain on/off). Retuning the RF centre still restarts the child
because hackrf_transfer cannot retune; the page says which kind of tune it is
doing.

### 4.3 The IQ pipeline (tune and audio are *planned*)

```
HackRFSource (IQSource adapter around hackrfpy.PersistentReceiver)
  └─ Pipeline
       ├─ tap   recorder        hackrfpy.encode_iq → .iq file (every block, never dropped)
       ├─ tap   health          sdr_dsp.capture_health on 262,144 samples of its own, every
       │                        ~2 s; independent of the page's iq.snapshot size
       ├─ add   remove_dc       (optional)
       ├─ tap   spectrum        sdr_dsp StreamingPSD → spectrum frame (≤ fps)
       ├─ add   StreamingMixer  (optional: tune to offset)
       ├─ add   channelize      (optional)
       └─ tap   audio           StreamingFMDemod → Deemphasis → Resampler
                                → WAV ring buffer (0.3.0) → audio frames (stretch)
```

`HackRFSource` is the only hackrf-specific class in the bridge and follows
sdr_dsp's `IQSource` protocol (`sample_rate`, `center_freq`, `blocks()`); it is
the shape sdr_dsp's `examples/hackrf_capture.py` already has. The recorder tap
sits first so what is recorded is the raw stream regardless of what the display
chain does.

The sweep pipeline is simpler: `hackrfpy.sweep_passes()` yields one stitched
array per pass; the bridge rate-limits and packs. No sdr_dsp involvement.

### 4.4 Sources other than a board (`--replay` is *planned*)

| Flag | Source | Purpose |
|---|---|---|
| (default) | `HackRFSource` over the real tools | normal use |
| `--replay FILE.iq` | `LoopingFileSource` (a `FileSource` subclass whose `blocks()` wraps around, so the pipeline never sees end-of-file and no stage state is flushed at the seam) | deterministic debugging of page + bridge with a known signal; also generates the demo frames |
| `--fake` | real hackrfpy over **stub tools** (§6) | CI, state-machine tests, sweep without a board |

`fake.py` is deleted.

### 4.5 Recording

Unchanged contract: interleaved int8 + SigMF sidecar, mandatory time cap, disk
check first, display blocks may drop, recorded bytes never do. Changes: bytes
come from `hackrfpy.encode_iq` (the library's tested inverse of `decode_iq`),
default gains are hackrfpy's `RECOMMENDED_LNA / RECOMMENDED_VGA` (32 / 28), and
the `health` tap warns on the page before you record an under-driven capture.

## 5. The protocol (v2 additions, *planned*)

Transport unchanged: JSON call/reply/event plus binary frames
(`uint32 LE header length · JSON header · payload`). Protocol version is
independent of package version and is carried in `hello`.

New or changed:

- `hello.protocol: 2`, `hello.features: [...]` — e.g. `["sweep","iq","record",
  "tune","dc","health","audio_wav","tx"]`. The page greys out what is absent.
- `hello.boards: [...]` and `device.select {serial}` — board picker (hackrfpy
  `HackRF(serial=…)`, `detect()`). With one board it is preselected.
- Spectrum frame header gains `rbw`, `tuned_offset`, `dc_removed`, `unit` per
  §3 (`level_unit` kept for 0.1 pages).
- `iq.tune {offset_hz}`, `iq.dc {on}`, `iq.health` (returns the last
  `capture_health` dict), `iq.autogain` (runs `sdr_dsp.gain_search`; restarts
  the child with the result).
- `audio.save {seconds}` → WAV path (0.3.0).
- **Reserved:** frame kind `audio` (48 kHz mono int16 PCM) and
  `audio.start / audio.stop`, so live audio is additive later.
- `bridge.describe` → `Pipeline.describe()` text, for the console.
- `session.stop` keeps the device-thread semantics of 0.1.

## 6. Stub tools instead of a fake class

`bridge/src/hackrf_web/stubtools/` holds three small Python programs that
print what `hackrf_info`, `hackrf_transfer` and `hackrf_sweep` print: the info
text with a simulated board, int8 IQ on stdout at the requested rate (FM
carriers, a keyed 433.92 MHz transmitter, noise, a DC offset), and sweep CSV
rows out of order with a timestamp each. They never transmit.

`--fake` writes a launcher for each into a temporary folder (a `.bat` on
Windows) and gives hackrfpy that folder as its `tools_dir`. The real `HackRF`
class, parser, process handling and SigMF writer all run. There is no second
copy of the hackrfpy API, so there is nothing to drift.

## 7. Install

```sh
git clone https://github.com/LC-Linkous/hackrf-web
cd hackrf-web/bridge
uv sync                    # .venv with numpy, websockets, hackrfpy, sdr_dsp
uv run hackrf-web          # bridge + page
uv run hackrf-web --fake
```

`pyproject.toml`: `dependencies = ["numpy>=1.26", "websockets>=13",
"hackrfpy>=1.3.1,<2", "sdr-dsp>=1.0,<2"]`. A commented `[tool.uv.sources]` block
shows the sibling-checkout override (`sdr_dsp = { path = "../../sdr_dsp_python/sdr_dsp", editable = true }`)
for working on the library and the bridge together. `uv.lock` is committed;
CI uses `uv sync --locked`.

Versions: `hackrf_web.__version__` comes from `importlib.metadata`; the page's
`APP_VERSION` is the same number, and a test checks that they match. `hello`
carries package version *and* protocol version; the page compares protocol.

## 8. CI

Single workflow, matrix ubuntu/windows × py3.11/3.12, `uv sync --locked`.

1. **Lint:** ruff + mypy (same config as the libraries).
2. **Layering:** the grep tests from §2.
3. **Contract tests** (the ones that catch drift):
   - spectrum frame == `psd(scaling="dbfs")` on the shared 98.1 MHz reference
     block;
   - `--fake` session records 1 s → `sdr_dsp.sources.FileSource`
     reads back rate, centre, byte count, and `hackrfpy.sigmf.read_sigmf_meta`
     validates;
   - stub `hackrf_sweep` output parses with hackrfpy and `sweep_passes()`
     yields contiguous, sorted passes;
   - `hackrf-web --doctor` runs (import-level check that hackrfpy and sdr_dsp
     still fit).
4. **State machine:** pytest (with `assert`s) over stub tools and `--replay`:
   busy/idle, TX gates, recording cap, kill, tune without restart.
5. **Demo frames** *(planned)*: regenerate `web/demo/*.bin` from `--replay` and fail if
   they differ from the committed files (so baked data cannot drift silently).

Browser tests are out of scope for 0.3.0. The page's arithmetic has tests in
`tests/page.test.mjs`, run with Node.

## 9. The page (*planned*)

Sidebar is organised by what you see, not by which tool runs:
**Board · Span · Tune · Gain · Health · Record · Export · Transmit (locked) ·
Settings · About.** Sweep vs IQ becomes a Span choice ("wide scan" vs "live
window"), not two apps.

- **Bands:** `web/bands.json` — categories, region tags (`us`, `eu`, `itu1-3`),
  ranges, suggested span/rate/gains and a one-line "what you'll see". Rendered
  as labelled shaded overlays on the spectrum; one click sets the span. Not
  tied to hackrfpy's presets. Starting list: broadcast FM; VHF airband; marine
  VHF; NOAA weather radio 162 MHz; 137 MHz weather satellites; APRS 144.39;
  amateur 2 m / 70 cm; POCSAG pagers; TPMS / key fobs 315 & 433; ISM
  433 / 868 / 915; LoRa channels; ADS-B 1090; GPS L1; Iridium 1616–1626;
  GOES LRIT 1694; Zigbee / Bluetooth / Wi‑Fi 2.4 GHz channels; DECT; cellular
  blocks by region. TX stays locked regardless of band.
- **Health panel:** ADC utilisation, clipping count, DC level, pilot/burst
  hints from `capture_health`; "gain too low / too high" advice; *Auto gain*
  button.
- **Tune:** click a marker → digital tune inside the span (no restart) with
  the RF-retune button kept separate and labelled "restarts stream".
- **Audio:** "Save last N s as WAV" (0.3.0); live playback via `AudioWorklet`
  as the stretch goal (§5 reserved slot).
- **Demo:** "Try without hardware" replays baked frames (no bridge) exactly
  as today; the frames are a build product of `--replay`.

## 10. Out of scope for 0.3.0

Live audio playback, dBm calibration UI beyond "load a calibration file",
transmit from a file, WebUSB, non-HackRF boards (though `HackRFSource` is the
only place that would change), publishing hackrf-web to PyPI.
