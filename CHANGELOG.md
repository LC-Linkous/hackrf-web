# Changelog

## Unreleased — toward v0.3.0

### Settings as a tab

- **Changed:** *Settings* is a tab beside *Plots* and *Packets*. Settings and Packets can be
  opened before you connect, for example to look at an old log.
- **Changed:** the README has the setup in more detail: where the tools come from, how
  hackrf-web finds them, and where the start button is.

### Choppy sound

- **Fixed:** listening could lose much of the sound on computers with many cores, because
  numpy's math library kept all of them busy waiting. It uses one thread now.
- **Fixed:** a WAV with lost pieces played too fast. They are silence now.
- **Added:** the Listen tab says when the samples don't get from the board to the computer
  fast enough. `health` has that as `arriving`.

### Stations and taking turns

- **Added:** *Stations*: frequencies saved with a name, kind and squelch. Scans can go
  through only those, or pass by the ones you don't want. They are part of a setup.
- **Added:** the Monitor can take turns with several decoders and channels.
- **Added:** `audio.scan` takes a list, `freqs`. `monitor.start` has `resume`: go on with the
  counts and the log file of the last one of that kind.

### Signals and baselines

- **Added:** *Signals* at the bottom lists what stands out in a scan or IQ, with buttons to
  listen, centre IQ or decode, and a CSV export.
- **Added:** baselines: remember what is usual, and see what is new.

### Old logs, saved filters and names

- **Added:** the Packets tab opens log files from the recordings folder, and files from disk.
- **Added:** saved filters, with a colour for the packets that fit. They are part of a setup.
- **Added:** your own names for addresses. They stay in this browser and are never in a setup.
- **Added:** the log has a column `facts` with every detail, and the bridge has `log.list` and
  `log.read`.
- **Fixed:** a key press was missed when noise ran straight into it.
- **Changed:** exports have the length, width and height above the noise of bursts.

### The Packets tab

- **Added:** a tab beside the plots with all packets and bursts in one list, whatever the
  protocol: tick boxes with counts, a timeline to drag over, columns to choose and sort, and
  a panel with everything about one packet and its sender.
- **Added:** *Follow* a sender: its level and the numbers it sends, over time.
- **Added:** `in { }`, `protocol` and `new` in filters. Export as JSON.

### Room for the plots, filters, a log and saved setups

- **Added:** 15 more band presets, and 10 more sample rates.
- **Added:** drag the bar under the plots to make them taller. Two windows are side by side
  on a wide screen, and no layout is squeezed flat any more.
- **Added:** the waterfall has a time axis and goes back 15 seconds to an hour. A short burst
  stays visible however much time a line stands for.
- **Added:** the constellation enlarges weak signals.
- **Added:** filters for packets and bursts, written like Wireshark's, also by right-click.
- **Added:** how often each packet has been seen, and a list with repeats as one.
- **Added:** the bridge writes everything the Monitor finds to a CSV file.
- **Added:** *From* and *To* for bursts, and the IQ settings on the *Monitor* tab.
- **Added:** Settings is a page, with saved setups that can be exported as JSON.
- **Changed:** the page holds 50,000 packets instead of 20,000, or up to 200,000.
- **Fixed:** listening needs about a quarter of the processor time it did, and the decoders
  need less too. "This computer can't keep up" stayed for good after one short
  hiccup. It now says how much of the sound was lost in the last five seconds.
- **Protocol:** `f_min`, `f_max` and `log` in `monitor.start`, `seen` in packets.

### Wi-Fi, pagers, key fobs and pictures from satellites

- **Added:** the Monitor decodes Wi-Fi beacons, pagers (POCSAG, FLEX), key fobs, four
  families of weather sensors, and pictures from the Meteor-M satellites.
- **Added:** *Picture* at the bottom, with colour or single channels, and PNG to save.
- **Added:** Wi-Fi beacons can be saved for Wireshark.
- **Protocol:** `text` in `monitor.start`, `picture` in the packets of satellites.

### More to decode

- **Added:** *Listen* shows the names and texts of FM stations (RDS).
- **Added:** the Monitor decodes LoRa (Meshtastic, LoRaWAN), Zigbee and Thread, ships
  (AIS), aircraft messages (ACARS), NOAA weather alerts (SAME), weather balloons
  (RS41) and amateur positions (APRS).
- **Added:** right-click a signal and choose *Decode here*, for kinds that can be
  on any frequency.
- **Changed:** choosing what to look for tunes only if its frequency is not in the span.
- **Fixed:** with `--replay`, *Apply* stopped with "there is no recording called …"
  unless the file was in the recordings folder.
- **Protocol:** `freq`, `width` and `sf` in `monitor.start`, `station` in audio frames.

### Decoding packets, and playing recordings

- **Added:** the Monitor decodes Bluetooth LE advertisements and ADS-B (aircraft).
  Packets can be filtered, grouped by sender, and saved as CSV or (BLE) as PCAP.
- **Added:** *Your recordings* lists the recordings folder, and plays one in every
  view, in Listen and in the Monitor, with a slider for the position.
- **Protocol:** `record.list`, `file` and `from` in `session.start`, `decode` in
  `monitor.start`, and the `packets` event.

### One card for every job

- **Changed:** the controls are on a card under the plot, with tabs for *Scan* (which
  was *Sweep*), *IQ*, *Listen* and *Monitor*. Gains and signal health stay on the left.
- **Added:** scanning for something to hear between two frequencies, over any range.
- **Added:** *Monitor* lists every burst in the span, with a CSV to download.
- **Added:** right-click a plot to listen there, centre IQ there or place a marker.
- **Changed:** the arrows of *Listen*'s frequency move by 0.1 MHz for FM radio, and by
  one channel for narrow FM (12.5 kHz) and AM (25 kHz).
- **Fixed:** *Run preflight* and *Detect board* seemed to do nothing. Both now show
  what they found, and when; while something is running, the page says why they wait.
- **Protocol:** `audio.scan`, `audio.next`, `monitor.start`, `monitor.stop`, and the
  `monitor` and `bursts` events.

### Listening

- **Added:** *Listen* plays one channel of the IQ stream live: FM radio, narrow FM
  or AM, with volume and squelch. *Save as WAV* keeps the last seconds.
- **Changed:** losing the board is reported in one line. What the tool said goes to
  the console.
- **Fixed:** next to a long message, *Dismiss* was squeezed to two letters a line.
- **Changed:** the diagnostics report has the last IQ session's settings and signal
  health, and the console.
- **Protocol:** `audio.start`, `audio.stop`, `audio.save`, the `audio` event and
  `audio` frames.

### Signal health, auto gain, replay and bands

- **Added:** IQ mode says whether the level is right, and what to do if not.
- **Added:** *Auto gain* tries LNA and VGA settings and keeps the best. It never
  switches the RF amplifier. If nothing stands out, your gains stay.
- **Added:** *Hide the DC spike*, without a restart. Recordings keep it.
- **Added:** a board picker, shown when more than one HackRF is plugged in;
  `--serial` and `HACKRF_WEB_SERIAL` do the same.
- **Added:** `--replay FILE.iq` plays a recording in place of the board.
- **Added:** names over the spectrum of what usually lives there, for the United
  States or Europe (`web/bands.json`).
- **Changed:** the mean power of a snapshot comes from the bridge. The page no
  longer turns samples into levels anywhere.
- **Changed:** the demo's frames are made by the bridge (`tools/make_demo.py`).
- **Changed:** if the board is still claimed for a moment when IQ mode starts, the
  bridge tries again for about a second.
- **Protocol:** `iq.dc`, `device.select`, `bridge.describe`, `auto_gain`, the
  `health`, `gain` and `board` events, `hello.features` and the error
  `unsupported`. Older pages keep working.

### Documentation

- Examples for `--page` with a copy on this computer or your network. The bridge
  and the page say so when an address can't work because it is not https.
- `docs/DESIGN.md` replaces the architecture document and the 0.3 plan. The
  sections below that mention them refer to files in the git history.

### New layout

- **Changed:** the controls are always in view, in the order you use them, with
  one button that starts, stops or switches between sweep and IQ. *Apply changes*
  appears when you edit something while it runs, and Enter works in every field.
- **Changed:** the plot fills the window. Markers and console share one panel
  under it, minimized until you open it; a red number on *Console* means that
  something went wrong.
- **Added:** *Spectrum + waterfall* as a window choice.
- **Added:** before you connect, the plot area shows how to get started. The demo
  starts by itself.
- **Added:** an About page with a quick start, how to use the page, and a section
  on the console. README, protocol and changelog are linked from there.
- **Added:** a light/dark button. The page follows the computer until you press it.
- **Fixed:** the README and protocol links led nowhere on a local copy.
- **Fixed:** *Mark top 4 peaks* could put all four on one wide station.
- **Fixed:** the saved picture had only the first window; frequency labels ran
  into each other.
- A tab that joins a running session shows that session's settings.
- Problems are shown in full under the top bar.
- The portfolio link is gone.

### Recording bar, transmit switch, your own page and preferences

- **Changed:** `uv run hackrf-web` opens the page from your own copy. The demo on
  GitHub Pages opens only with `--hosted`, and a copy you host with `--page URL`.
- **Changed:** the bridge no longer accepts the GitHub Pages demo unless you ask
  for it. Only pages from this computer and the one you name can connect.
- **Added:** preferences in `bridge/.env` (see `.env.example`).
- **Added:** *● Record*, *■ Stop* and *Download* at the top of the page, as in
  espsdr-web. In IQ mode *Download* gives the recording as one `.sigmf` archive
  (new calls `record.meta` and `record.read`); in sweep mode, the frame log.
- **Added:** an *Enable transmit* checkbox, so the bridge needs no restart. It
  counts for the page it was ticked on, ends with that page, and unticking it
  ends a tone (new call `tx.enable`).
- **Added:** `--no-tx`, for a bridge that must never transmit. `--allow-tx` now
  means "start with transmit enabled".
- **Changed:** the README separates the hosted page from running your own copy.
- **Changed:** a sweep recording ends when its sweep ends.
- Sweep mode was run on a real HackRF One: about 407 passes a second over
  20 MHz, the board's rated 8 GHz/s.

### Audit fixes — after Phases 0 to 2

Four reviews of the bridge, the page, security and readiness, then these
repairs. Tested on simulated hardware only.

**Transmitting**

- **Fixed:** a stop sent right after `tx.tone` could be handled first. The
  bridge said "idle" and then transmitted for the full duration. Starts and
  stops now take effect in the order they arrive.
- **Fixed:** a tone went on after its page was closed. It now stops at once.
- **Fixed:** bad values were accepted: no frequency meant 433.92 MHz, and
  `amp: "false"` turned the amplifier on. Frequency and duration are now
  required, and anything invalid is refused.
- **Fixed:** the reply said "on air" before knowing that it was. It now waits
  until the tone has run for 0.3 s, tries again if the board is still busy from
  receiving, and reports an early end as an error.
- **Changed:** `--allow-tx` is refused on macOS, where nothing would end a tone
  if the bridge were killed.
- Ending the bridge (Ctrl-C, or being told to terminate) stops the radio before
  anything else.

**What the page shows**

- **Fixed:** IQ-mode frequencies read half a bin too high: 2 kHz at 8 Msps with
  2048 points, 39 kHz at 20 Msps with 256. Recordings were never affected.
- **Fixed:** the waterfall could hide a narrow signal when there were more bins
  than pixels, and was slow enough to hold up *Stop* for over a minute.
- **Fixed:** a lost board or bridge is an error in the top bar until something
  works again, old traces are marked *NOT LIVE*, and *REC* no longer stays on.
- **Fixed:** sweep levels were labelled dBFS. They have their own scale and now
  say dB.
- **Fixed:** band power read 1.8 dB high in IQ mode.
- **Fixed:** frequencies above 1 GHz were shown only to the nearest 1 MHz.
- **Fixed:** clicking a plot rebuilt every window; markers couldn't be deleted
  while running; saved PNGs were transparent; the console download left out the
  replies.
- The recording counter moves while recording.
- Gains start at the recommended 32/28.
- Disconnecting one tab no longer ends a session that another one started.
- Recording sweep frames on the page stops at 10 million points, before the tab
  runs out of memory.

**Bridge**

- **Fixed:** a stalled sweep could not be stopped, and outlived the bridge.
- **Fixed:** a sweep without a board said it had started.
- **Fixed:** a sweep pass with a part missing was shown as if complete.
- **Fixed:** a page that stopped reading made the bridge's memory grow without
  limit. Only the newest spectrum waits for it now, and after 10 s without
  reading anything it is disconnected.
- With no page left, a session stops after 10 s; a recording runs to its limit.
- A recording's sidecar is written with the first samples, so a killed bridge
  still leaves a usable file.
- A single overrun is no longer reported as lost samples: closing the stream can
  cause one.
- The browser opens once the port is ours; a port in use is explained instead of
  ending in a traceback; `--help` shows the defaults.

**Security**

- The page puts everything it gets from outside in as text, not HTML, and only
  connects to a bridge on this computer, whatever its link says.
- The bridge refuses web pages from unknown origins, even with the token
  (`--allow-origin` adds one), and `/healthz` no longer says whether transmit is
  enabled.

**Project**

- **sdr-dsp 1.0 from PyPI** replaces the pinned commit.
- PROTOCOL.md describes what exists, with the plans in a section of their own.
- The page's arithmetic has tests. Contributing guide and issue templates are
  about this project now. The wheel includes the licence.

### Phase 2 — sdr_dsp does the math, one thread owns the board

- IQ spectra come from `sdr_dsp` (`StreamingPSD`), and the bridge's own FFT is
  gone. Each one now averages consecutive samples; before, it averaged the
  ends of separate blocks.
- Only the device thread touches the board. Sessions and transmissions run on
  it from start to finish, so a transmission's time limit no longer needs a
  timer of its own.
- **Requires hackrfpy 1.3.1**, so a stalled IQ stream can be stopped.
- **New:** capture health (clipping, under-driven, DC) in `session.status`,
  and DC removal (`dc: true` in `session.start`). Recordings stay raw.
- **New:** a recording's sidecar has the time it *started*, not when it ended,
  and `hackrf-web:session_overruns` once the session ends: how often the board
  lost samples during that session.
- **Fixed:** two recordings started in the same second overwrote each other.
- **Fixed:** stopping a recording could race with a write and end the session.
- **Fixed:** stopping a session while it was still opening was reported as an
  internal error.
- A full disk ends the recording and leaves the session running.
- A recording holds exactly the seconds asked for.
- `iq.snapshot` can return all 65,536 samples; it was capped at 16,384.
- Frames carry `unit`. Sweeps say `dB(hackrf_sweep)`, not dBFS; `level_unit`
  still says dBFS for older pages. IQ frames add `rbw`, `tuned_offset` and
  `dc_removed`.
- Gains default to hackrfpy's recommended 32/28 when a call gives none.

### Phase 1 — stub tools replace the fake board

`--fake` and the tests now run the real hackrfpy over small stand-ins for
`hackrf_info`, `hackrf_transfer` and `hackrf_sweep` (`hackrf_web/stubtools/`).
`fake.py`, a hand-written copy of the hackrfpy API, is gone. It had been
hiding these:

- **Fixed (transmit):** the bridge reported "idle" for the whole of a
  transmission, and nothing could stop it early. `transmit_cw(duration=…)`
  blocks until the tone ends; the fake returned at once. The bridge now holds
  the running process and enforces the time limit on its own thread, so
  `tx.stop`, `session.stop`, shutdown and the limit all end the tone.
- **Added:** the page's Transmit button becomes "Stop transmitting" while on
  air. There was no way to stop from the page.
- **Fixed:** wide sweeps on a real board could be drawn in pieces, because
  passes were split by timestamp and `hackrf_sweep` stamps rows
  individually. Uses hackrfpy's `sweep_passes()`; `SweepStitcher` is gone.
- **Fixed:** preflight showed a real board as "board · serial ?".
- **Fixed:** two quick starts could both launch; a stop now waits for a start
  in progress; `kill` leaves the board in receive mode.
- A failed transmission is reported as a `device` event.
- A sweep that ends by itself is reported instead of going quietly idle.
- `hello`, `/healthz` and preflight carry `source` (`stub` or `hackrf`).
- `--fake` and `--tools-dir` can't be combined.
- The page's own install steps now use uv; they still said `pip install`.

### Phase 0 — scaffolding

- **Fixed:** when the board was unplugged or the child process died
  mid-session, the page never got the `device: lost` event. The worker
  posted `lambda: self._failed(e)` to the event loop after the `except`
  block had already unbound `e`, so the callback raised `NameError` on the
  loop thread instead of reporting. Regression test:
  `test_worker_failure_reaches_the_page`.
- **Fixed:** a normal stop in IQ mode sometimes told the page the board was
  lost, because closing the receiver under a read raises in the worker.
  Regression test: `test_normal_stop_is_not_a_lost_device`.
- **Requires hackrfpy 1.3.** Earlier versions corrupt live streams on Windows,
  and the bridge records from that stream: treat IQ recordings made by
  hackrf-web on Windows before this as suspect.
- **Fixed:** `websockets>=12` was too low; the bridge uses the
  `websockets.asyncio` API added in 13.
- Installed from a checkout with uv (`cd bridge && uv sync && uv run
  hackrf-web`); `uv.lock` committed. hackrf-web is not published to PyPI and
  the docs no longer say it is.
- `__version__` comes from package metadata (one source: `pyproject.toml`).
  New `PROTOCOL_VERSION` (1 until phase 3), reported in `hello`,
  `/healthz` and the preflight `bridge` block — additive.
- `--local-page` from a checkout serves the repo's own `web/`.
- Tests: `tests/smoke.py` (printed, never asserted) replaced by a pytest
  suite that runs a real bridge in-process and drives it over the
  WebSocket, plus `test_layering.py` — the ARCHITECTURE §2 contract, with
  strict xfails for the rules phases 1, 2 and 5 will make true.
- CI: `uv lock --check`, `uv sync --locked`, ruff and mypy with the same
  settings as hackrfpy and sdr_dsp, pytest; Linux and Windows × 3.11/3.12.
  The wheel is still built (it proves `--local-page` bundling) but no longer
  attached to releases.

## v0.1.0 — first release

- Bridge (`pip install hackrf-web`): loopback WebSocket server in front of
  unmodified hackrfpy; per-launch token; `--fake` simulated board;
  `--doctor`; serves the page itself as a fallback to GitHub Pages.
- Session manager with idle / sweep / iq / tx states, one child process at a
  time, every transition through idle. Sweep rows stitched into frames; IQ
  blocks windowed, FFT'd and averaged in the bridge; frames at ≤ 12/s.
- IQ recording to interleaved int8 + SigMF sidecar through hackrfpy, with a
  mandatory time cap and a disk check; display blocks may drop, recorded
  bytes never do.
- Transmit (`tx.tone`) behind three gates: `--allow-tx`, `confirm: true`,
  a capped duration. The page shows the section locked with the reason.
- Page: Bridge / Sweep / IQ / Gains / Recording / Export / Transmit /
  Diagnostics / Settings / About; windows with Spectrum, Waterfall, IQ time
  and Constellation; markers with interpolated peaks, −3 dB bandwidth, band
  power, and "tune IQ to marker"; page-side max/min/average/hold.
- Demo replays spectrum frames computed from a real HackRF One recording
  (hackrfpy's `fm_98.1MHz_8Msps.iq`) and sweep frames from the fake device.
- CI: smoke test of the bridge on Linux and Windows; wheel built on push and
  attached to releases.
