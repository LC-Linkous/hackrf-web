# hackrf-web 0.3.0 — implementation plan

Companion to `ARCHITECTURE.md` (what) and `PROTOCOL.md` v2 (the wire
contract). This file is the *how* and the *order*. Each phase ends in a
working tree with green CI; nothing in a later phase is needed to ship the
earlier one. Tick boxes as you go; the file is deleted when 0.3.0 is tagged
and its content becomes the changelog.

**Where it stands (2026-12-27):** phases 0 to 2 are done, audited and repaired
(see *Audit fixes* below). Next: test on a real board, then Phase 3.

**Libraries:** hackrfpy 1.3.1 and sdr-dsp 1.0, both on PyPI and both frozen. If
something is missing, hackrf-web works around it.

**Ground rules for every phase** (from ARCHITECTURE §2):
- `web/js/` never computes a level, an axis, or a gain. It renders headers.
- `bridge/src/` never imports `numpy.fft`, `scipy`, or `subprocess`.
  Device I/O is hackrfpy's; math is sdr_dsp's.
- Every call into sdr_dsp uses **keyword arguments**. It once reordered
  `(iq, sample_rate, freq)` and a swapped positional call runs silently
  with the wrong answer.
- Every value from the WebSocket is checked in `params.py` before it reaches a
  library. Nothing is converted: `"5"` and `"false"` are refused.
- Constants come from the libraries by name (`C.RECOMMENDED_LNA`, not `32`).

---

## Phase 0 — scaffolding and the install story (no behaviour change)

Goal: `uv sync && uv run hackrf-web --fake` works from a clean clone, with
real tests in CI, before any logic moves.

- [x] `bridge/pyproject.toml`: uv project. `dependencies = ["numpy>=1.26",
      "websockets>=13", "hackrfpy>=1.3,<2", "sdr-dsp>=0.3,<0.4"]`; dev group
      `pytest`, `pytest-asyncio`, `ruff`, `mypy`; `[tool.ruff]`/`[tool.mypy]`
      copied from hackrfpy (the libraries share one config). Commented
      `[tool.uv.sources]` block for sibling checkouts. Commit `uv.lock`.
      **Fixes the `websockets>=12` bug** (the bridge imports the ≥13 API).
- [x] `hackrf_web/__init__.py`: `__version__` via `importlib.metadata`
      (same snippet as hackrfpy). Add `PROTOCOL_VERSION = 2` here — one
      constant, imported by server.py.
- [x] `tests/` → pytest. Convert `smoke.py` into `tests/test_session.py`
      with a fixture that starts the bridge in-process (`Bridge.run()` on a
      background task, random port, known token) and a small async client
      helper. **Every print becomes an assert.** Keep the sequence (preflight
      → sweep 5 frames → stop → iq 5 frames → record 1 s → snapshot → tx
      refused → stop → status idle).
- [x] `tests/test_layering.py`: the grep rules above, as tests that read the
      source tree. They will *fail* until Phase 2 removes `frames.py`'s FFT;
      mark `xfail(strict=True)` now so flipping them to pass is a visible
      event.
- [x] `.github/workflows/bridge.yml`: `astral-sh/setup-uv`, `uv sync
      --locked`, `uv run ruff check`, `uv run mypy src`, `uv run pytest`.
      Matrix ubuntu/windows × 3.11/3.12. Drop the hand-rolled `pip install
      numpy websockets`. Wheel build step stays (it's how `--local-page`
      gets its bundled copy) but no longer attaches to releases.
- [x] README: replace the `pip install hackrf-web` block with the uv block
      from ARCHITECTURE §7; delete every sentence that implies PyPI.

Exit: CI green; `--fake` still uses `fake.py` (Phase 1 replaces it).

*Done 2026-11-10. Deviations from the list above:* hackrfpy is pinned
`>=1.3,<2` (raised 2026-12-23: earlier versions corrupt live streams on
Windows) and sdr-dsp is not yet a dependency — it is not on PyPI, nothing
imports it before Phase 2, and pinning it now would break `uv lock`.
**Phase 2 adds `sdr-dsp>=0.3,<0.4`.** Tests live in `bridge/tests/` (next to the project,
so `uv run pytest` finds them). Pre-existing files get a temporary ruff
E501/E702 exemption, listed in `pyproject.toml`, removed as each is
rewritten. Also found and fixed: the worker-failure `NameError` (see
CHANGELOG) and `--local-page` 404ing from a checkout.

## Phase 1 — stub tools replace `fake.py`

Goal: the real `hackrfpy.HackRF` runs in CI against synthetic bytes;
nothing in the repo imitates the hackrfpy API.

- [x] `bridge/stubtools/hackrf_info`, `hackrf_transfer`, `hackrf_sweep`
      (Python, shebang, executable bit) + `.bat` launchers for Windows
      (hackrfpy resolves `.bat` on Windows already — check `_host.py`
      `resolve()` for the exact rule and match it).
  - `hackrf_info`: prints the text in hackrfpy's
    `tests/fixtures/hackrf_info_real.txt` with a stub serial
    (`0000000000000000f4ke0000deadbeef`) and firmware `2024.02.1`.
  - `hackrf_transfer -r - -f F -s S -l L -g G -a A [-d SERIAL]`: writes
    int8 IQ to stdout at *wall-clock pace* (`S` samples per second,
    chunks of 262144 bytes): FM carriers at 98.1 / 103.7 / 101.3 MHz with
    real deviation, a keyed 433.92 MHz OOK transmitter, Gaussian noise at
    −72 dBFS/√(2 Msps), a +0.02 DC offset. Port `fake.py`'s signal model
    verbatim — it was good; only its *API imitation* goes. Honour SIGINT /
    CTRL_BREAK by flushing and exiting 0 (hackrfpy's clean-interrupt
    contract; see its `test_interrupt_clean.py` stub for the handler).
    `-c AMP` (CW transmit) sleeps for the duration and exits 0.
  - `hackrf_sweep -f LO:HI -l L -g G -a A [-w BW] [-1] [-N n]`: CSV rows in
    the real interleaved segment order, **one timestamp per row** (the
    real tool's behaviour, which `fake.py` got wrong), 5 MHz segments.
- [x] `cli.py`: `--fake` becomes `--tools-dir <pkg>/stubtools`; `hello.source
      = "stub"` when the tools dir is the stub dir. Delete `fake.py`.
- [x] Tests: `test_stubtools.py` — each stub's output parses with hackrfpy
      (`parse_sweep_line`, `InfoMixin` parser, `decode_iq`); `sweep_passes()`
      over the stub yields contiguous 88–108 MHz passes; `HackRF(tools_dir=
      stubtools).preflight()` reports no problems. Session tests from
      Phase 0 now run over the stubs.
- [x] CI: no change needed — the session tests exercise it.

Exit: `grep -r "class FakeHackRF"` finds nothing in the repo.

*Done 2026-12-23. Deviations from the list above:*
- The stubs are modules in `src/hackrf_web/stubtools/`, and `--fake` writes
  their launchers to a temporary folder at start-up. Launchers kept in git
  would need an executable bit (lost by git on Windows) and the right Python.
- `SweepStitcher` was removed now, not in Phase 2: `sweep_passes()` is already
  released, and the stubs reproduce the bug it had.
- The IQ noise is about 0.8 ADC codes. `fake.py`'s was below one code, so it
  rounded away to nothing.
- The stub sweep also rounds the span up to 20 MHz steps and adjusts the bin
  width, as the real tool does.
- Bugs the fake had hidden were fixed here (see CHANGELOG), including a Stop
  button for transmit on the page.
- `HACKRF_WEB_STUB_UNPLUG_AFTER=<seconds>` makes the stubs fail like a pulled
  cable.

## Phase 2 — the bridge core: device thread + sdr_dsp pipeline

Goal: all math is sdr_dsp's, all device I/O is hackrfpy's, one thread owns
the board. Page untouched (v1 page keeps working against this bridge).

- [x] `device.py` (new): `DeviceOwner` — one thread, a command queue,
      `call(fn, *a, **k) -> Future`. Owns the single `HackRF(serial=…)`
      instance. `server.py` and `session.py` never touch `dev` directly.
      `kill()` is the one cross-thread exception (calls `stop()` on the live
      handle). Safe for hackrfpy's `_Process`; for `PersistentReceiver` it
      needs the 1.3.1 fix, see ARCHITECTURE §4.1.
- [x] `HackRFSource(IQSource)`, in `pipeline.py` — `sample_rate`,
      `center_freq`, `block_size`, `blocks()` over
      `PersistentReceiver.read(block_size)`; `close()`.
- [x] `pipeline.py` (new): builds the sdr_dsp `Pipeline` per ARCHITECTURE
      §4.3 — taps `recorder`, `health`, `spectrum`; optional `remove_dc`.
      (`StreamingMixer`, `channelize` and the `audio` tap: Phase 4.)
      `StreamingPSD(nfft, avg=avg, sample_rate=fs, center_freq=fc,
      scaling="dbfs")`. The health tap keeps its own rolling ≥ 1 s buffer
      and calls `capture_health(..., channel_bw_hz=...)` every ~2 s.
- [x] `pyproject.toml`: add `sdr-dsp` (now `>=1.0,<2`); `uv lock`.
- [x] hackrfpy 1.3 extras: `buffer_stats=True` on the receiver (overruns in
      diagnostics and the recording sidecar); `write_sigmf_meta(start_time=)`
      so a recording is stamped with its start, not its end.
- [x] `no_carrier` is a fourth non-ok health verdict; it does not block
      `record.start` (an empty band is valid data).
- [x] `session.py`: rewrite on top of `DeviceOwner` + `pipeline.py`. Sweep
      mode already consumes `dev.sweep_passes()` (Phase 1). IQ mode runs the pipeline on
      the device thread. Recorder uses `hackrfpy.encode_iq`. Defaults from
      `C.RECOMMENDED_LNA/VGA`. `dc` and `health` are ready for
      Phase 3 to wire up; `autogain` is Phase 3, `tune` Phase 4.
- [x] `frames.py`: reduce to `pack_frame` + header builders. Delete
      `IqSpectrum`, `iq_to_int8`.
- [x] Frame headers gain `unit`, `rbw`, `tuned_offset`, `dc_removed` (keep
      `level_unit` for v1 pages; sweep `unit = "dB(hackrf_sweep)"`).
- [x] Tests:
  - `test_spectrum_conformance.py`: the bridge's spectrum frame for a block
    of the 98.1 MHz reference equals `sdr_dsp.core.psd(block, sample_rate=
    8e6, nfft=2048, scaling="dbfs")` to float32 precision (fetch the
    payload via `sdr_dsp`'s `tools/fetch_sample_data.py`, or skip if
    offline — but *not* skip in CI: cache the asset).
  - `test_record_roundtrip.py`: stub session records 1 s → `FileSource`
    reads rate/centre/length; `hackrfpy.read_sigmf_meta` validates; bytes
    == `encode_iq(decoded)`.
  - `test_device_thread.py`: concurrent `preflight` during a session returns
    `busy` without touching the device; `kill` from the loop thread works.
  - Flip `test_layering.py` from xfail to pass.

Exit: `frames.py` < 60 lines; `test_layering` green; the 0.1 page works
against this bridge unchanged.

*Done 2026-12-24. Deviations from the list above:*
- Only the samples behind a displayed frame are transformed. Every sample
  would cost most of a core at 20 Msps, and small FFTs could not keep up.
- Health uses 262,144 samples every 2 s, not a full second (160 MB at
  20 Msps), and passes no channel width: the bridge can't know which part of
  the span matters. So `no_carrier` never appears.
- Moved to Phase 3: `LoopingFileSource` and autogain, which need the protocol
  to be used. Moved to Phase 4: the mixer and channelizer, which only feed
  audio.
- The conformance test uses generated noise, not the 80 MB recording: it
  checks for exact equality with `psd()`, which any input shows.
- `kill` also goes through the job; a stalled child is ended from outside.

## Audit fixes — between Phases 2 and 3

Four independent reviews of phases 0 to 2, then the repairs. The changelog has
the list.

- [x] Transmit: order of starts and stops, bad values refused, page closed,
      board still busy, early exit, macOS.
- [x] What the page shows: IQ frequencies, waterfall, units, lost board or
      bridge, recording counter.
- [x] Robustness: frozen pages, sessions without a page, incomplete sweep passes,
      stalled sweeps, sidecar from the start.
- [x] PROTOCOL.md separates what exists from what is planned; a test compares it
      with the server.
- [x] Request validation (`params.py`), moved here from Phase 3.
- [ ] **On a real board:** receive first; then a tone into a dummy load at low
      power, watching on a second receiver that Stop ends it.

## Phase 3 — protocol v2 surface

Goal: every call and field in PROTOCOL.md v2 exists and is tested.

- [ ] `server.py`: `hello` v2 (`protocol`, `source`, `features`, `boards`,
      `selected`, `units`, `replay`); `/healthz` gains `protocol`, `source`.
- [ ] Handlers: `device.select`, `iq.tune`, `iq.dc`, `iq.health`,
      `iq.autogain` (sdr_dsp `gain_search` on short probes via the device
      thread, then restart with the result — emit the `session` events),
      `bridge.describe` (`Pipeline.describe()`), `record.start` health gate
      with `force`, `audio.save` (Phase 4), `audio.start/stop` → `unsupported`.
- [ ] `health` event every ~2 s and on verdict change.
- [ ] `--replay FILE.iq`: `LoopingFileSource` (a `FileSource` whose `blocks()`
      wraps around); `features` excludes `sweep`,
      `tx`; `hello.replay` filled.
- [ ] Tests: one test per new method (happy path + the `busy`/`unsupported`
      /`bad_request` edge), run over stub tools and over `--replay`.
- [ ] `PROTOCOL.md`: move each call from *Planned* to its section, first there
      and then in code.

Exit: PROTOCOL.md and `server.py` agree line for line (`test_protocol_doc.py`
checks the method names).

## Phase 4 — audio (WAV save)

- [ ] `iq.tune` and the `audio` tap in `pipeline.py`: `StreamingMixer(offset)` → `channelize(
      channel_bw_hz=200e3)` → `StreamingFMDemod` → `StreamingDeemphasis(75e-6)`
      → `StreamingResampler(48_000)` into a ring buffer of ≤ 60 s. All
      keyword calls. Rebuilt on `iq.tune`.
- [ ] `audio.save {seconds}` → `sinks.write_wav` to `<record_dir>/hackrf-
      <stamp>.wav`; `"audio_wav"` added to `features`.
- [ ] Test: `--replay` of the 98.1 MHz reference → `audio.save 2` → WAV
      exists, 48 kHz mono, and a 19 kHz pilot is present in the demodulated
      output before the audio lowpass (reuse sdr_dsp's `fm_pilot_excess_db`
      on the pre-lowpass tap — this is the "it really demodulated" test).
- [ ] Reserve, don't build: `audio` frame kind and `audio.start/stop`.

## Phase 5 — the page

Goal: view-only page on protocol v2. Can be developed against `--replay`
with no board.

- [ ] `js/device/hackrf.js`: new methods for every v2 call; `hello.features`
      drives `disabled` on controls; compare `hello.protocol`, not version
      strings. `fake` → `source`.
- [x] Units: every axis label, markers table column and CSV header reads
      `frame.unit` (done with the audit fixes).
- [ ] Delete the Settings "dBFS reference" offset
      (the bridge's dBFS is now exact); keep the floor
      setting.
- [ ] Sidebar reorganised: Board (picker from `hello.boards`) · Span
      ("wide scan" = sweep / "live window" = iq) · Tune · Gain (defaults
      from `hello`, not literals; Auto button) · Health · Record · Export ·
      Transmit · Settings · About.
- [ ] Health panel: renders the `health` event; `None` → "—"; verdict
      colour; `reasons[]` as the tooltip; record button shows the gate.
- [ ] Tune: click a marker → `iq.tune`; marker drawn at `tuned_offset`; the
      RF-retune button is separate and labelled "restarts stream".
- [ ] `web/bands.json` + overlay renderer (`js/plot/bands.js`): shaded,
      labelled regions; category filter; region toggle (`us` / `eu`); click
      → set span. Start with the list in ARCHITECTURE §9; keep each entry
      `{ name, category, region[], f_min, f_max, span?, sample_rate?,
      gains?, note }`. This is the fun part; it is also pure view code.
- [ ] Demo: `tools/make-demo-frames.py` runs `--replay` on the 98.1 MHz
      reference (fetched via `fetch_sample_data.py --only …`) and writes
      `web/demo/*.bin`; demo-link unchanged otherwise. CI regenerates and
      diffs.
- [x] `APP_VERSION` matches `bridge/pyproject.toml`; `tests/page.test.mjs`
      checks it.
- [ ] About page: three-layer story, links to both libraries, "not yet"
      list rewritten (live audio, dBm UI, tx from file, other boards).

Exit: the page computes no spectrum; markers, hold, average and axes are its own.

## Phase 6 — docs, changelog, tag

- [ ] README rewrite: what it is (application on two libraries), the
      diagram with sdr_dsp in it, uv install, `--replay` / `--fake`,
      layering rule, units table, "shared with nanovna-web/tinysa-web" table
      refreshed.
- [ ] `CHANGELOG.md` 0.3.0 from this file; `docs/PLAN-0.3.md` deleted.
- [ ] `bridge/README.md` (the wheel's long description) matches.
- [ ] Tag `v0.3.0`; Pages deploys on push.

---

## Dependencies between phases

```
0 ──► 1 ──► 2 ──► 3 ──► 4
                   └──► 5 ──► 6
```
Phase 5 needs Phase 3's `hello` and handlers but not Phase 4; the page's
Audio button simply greys out until `audio_wav` appears in `features`.

## Risks worth naming now

- **Throughput on the device thread.** 20 Msps = 40 MB/s decoded to
  complex64 (160 MB/s) plus a 2048-pt FFT per frame is fine; `capture_health`
  on a 65k-sample window every 2 s is fine; `gain_search` probes restart the
  child several times — expect 5–10 s for `iq.autogain`, say so in the UI.
- **Windows stub launch.** hackrfpy handles `.bat` tools; the stubs must
  flush stdout in binary mode (`sys.stdout.buffer`) and handle
  `CTRL_BREAK_EVENT`. Copy hackrfpy's stub-factory approach rather than
  inventing one.
- **Reference payload in CI.** The 80 MB file is a release asset, not in
  git; cache it with `actions/cache` keyed on the sha256 from the sidecar.
- **v1 page compatibility** is a Phase 2 exit criterion; drop it only at
  Phase 5 when the new page lands, and say so in the changelog.
