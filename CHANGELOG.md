# Changelog

## v1.0.0 — 2026-12-31

It was called 0.3.0 while it was being made, so files from that time say 0.3.0.dev0.

Rebuilt on two libraries: [hackrfpy](https://github.com/LC-Linkous/hackRF_python) runs the
board and [sdr-dsp](https://github.com/LC-Linkous/sdr_dsp_python) does most of the signal math.

### Please note

- **IQ recordings made on Windows with an earlier version are suspect.** The HackRF tools
  corrupt live streams there. hackrfpy 1.3 repairs that, and hackrf-web needs 1.4.
- `uv run hackrf-web` opens the page from your own copy now. The demo on GitHub Pages opens
  only with `--hosted`, and may connect only then.
- Transmitting is switched on with a box on the page, for that page only. `--allow-tx` starts
  with it on, `--no-tx` makes it impossible. It is not available on macOS. Frequencies of
  aircraft, distress calls and satellite navigation are refused.
- The RF amplifier adds about 11 dB, not the 14 dB that the page said. If you set levels in dBm
  with the amplifier on, do it again.
- Scan levels are in dB on `hackrf_sweep`'s own scale. They were labelled dBFS, which is wrong.

### New

- **Antenna power** (3.3 V on the antenna connector) for active antennas and amplifiers while
  receiving. Off at every start, never saved, and shown in the top bar while it is on.
- **Listen:** FM radio in stereo with station names (RDS), narrow FM, AM and single sideband.
  Scan a range, save stations and scan only those, pass by the ones you don't want, save the
  sound as WAV.
- **Monitor:** a list of every burst, or decoded packets: Bluetooth LE, Wi-Fi beacons, key
  fobs, weather sensors, LoRa, Zigbee and Thread, ADS-B, ACARS, AIS, NOAA alerts, weather
  balloons, APRS, pagers and pictures from Meteor-M. It can take turns with several.
- **Packets:** everything decoded in one table, with filters written like Wireshark's, boxes
  to tick, a timeline, all about one sender, saved filters with colours, your own names for
  addresses, and export as CSV, JSON or PCAP. All of it is also written to a log file, which
  opens again in the same tab.
- **Signals and baselines:** what stands out in a scan or IQ, and what is new since you took
  a baseline.
- **Send a recording:** choose the part on a small waterfall, cut out one channel, move it to
  another frequency, set its peak, fade the ends and loop it with a pause. The page says what the
  decoders recognise in it. Files from RTL-SDR, GNU Radio and WAV with I and Q can be brought in.
- **Modulation quality:** the *Modulation* view shows the constellation of BPSK to 256-QAM with its
  error (EVM, MER), frequency error and symbol rate. *Adjacent* shows the power that lands in the
  channels beside it.
- **Labels:** name parts of a recording. They are SigMF annotations, so other programs read them,
  and a labelled part can be sent with one choice.
- **Record when something is sent:** waits on a channel and makes a file for each signal, from a
  moment before it began.
- **More to send:** an FM station in stereo with RDS, APRS and LoRa packets, a Bluetooth name, WAV
  files as sound, 17 digital modulations, OFDM, combs, pulses and noise with a notch. Noise,
  frequency error, fading and an interferer can be added to any of them. Sequences and steps, with
  Morse identification.
- **Recordings:** record, stop and download at the top of the page. Play a recording in every
  view, without a board, from the page or with `--replay`.
- **Doing it again:** what an experiment is about, what is connected and every setting go into
  each file, and can be read back from it. The board's clock can be measured and corrected,
  levels shown in dBm, and any job saved as a Python script for hackrfpy and sdr_dsp.
- **IQ mode:** can look at every sample and show the highest level, so that short signals are
  not missed; overlap of 50 or 75%. It says whether the level is right, finds good gains by
  itself, and can hide the DC spike. 17 sample rates, 4 FFT windows, and the board's analog
  filter by hand.
- **Channel, Eye and Sound:** views of one channel from close by. The eye diagram finds the
  symbol rate of FSK, GFSK, MSK and on-off keying by itself.
- **Runs:** the same recording several times on a schedule; or one setting (frequency, gain,
  sample rate, filter) in steps, with signal, noise and their distance at each. The bridge does
  them without a page. Two files can be compared: their traces, and which settings differ.
- **Transmit:** besides the tone, test signals (two tones, sweeps from start to stop, noise, AM,
  FM, digital with known bits, Morse) and recordings. Each says what it measures and what a
  receiver should show, and the page shows exactly what will go out. The level at the end of a
  cable, limits for bands, gain and time that the bridge checks, protected frequencies, and a log.
- **The page:** one card with a tab for each job and a named row for each group of
  settings, small cards for frequency, gain, level and reception that are always in view (or
  hidden), 21 band presets, names of bands over the spectrum, plots as large as you like, a waterfall that goes back up to an hour, light and
  dark, fonts that need no internet, Transmit and Settings as tabs, setups to
  save and share, an About page with a quick start for your own computer.
- **The bridge:** preferences in `bridge/.env`, a choice of board if there are several, `--fake`
  for a simulated one.

### Fixed since 0.1

- **Transmitting:** a stop could be overtaken by the start before it; a tone went on after
  its page was closed; bad values were accepted. Each of these ends or refuses the tone now.
- **Frequencies and levels:** IQ mode read half a bin too high (2 kHz at 8 MHz), band power
  1.8 dB too high, and wide scans could be drawn in pieces.
- **Stopping:** a stalled scan could not be stopped, and a lost board was not reported.
- **Files:** one damaged sidecar hid all the other recordings. Labels are kept if two things
  change them at once.
- **Decoding:** a malformed packet costs only itself, not the whole run.
- **Sound:** pieces were lost when the computer was busy, which moving the mouse was enough
  for, and a WAV with lost pieces played too fast.
- **Memory:** a page that stopped reading, or a monitor that was stopped while it was behind,
  made the bridge grow.
- **Exports:** a name with a line break in it could break a row of a CSV. Names and messages are
  written as they were received. The one addition is an apostrophe before what a spreadsheet would
  run as a formula, and opening the file on the page takes it off again. *Make CSV files safe for
  spreadsheets* in the settings turns that off.
- **Security:** text from outside is never put into the page as HTML or into a CSV as a formula.
  The token doesn't stay in the address bar.
  The bridge refuses web pages it doesn't know, even with the token.

What changed in the messages between page and bridge is in [PROTOCOL.md](PROTOCOL.md), and every
step is in the git history.

## v0.1.0 — first release

- Bridge: loopback WebSocket server in front of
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
