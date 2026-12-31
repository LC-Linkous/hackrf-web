# How hackrf-web is built, and what comes next

For people who work on the code. To *use* hackrf-web, read the README and
`docs/USING.md`; for the exact messages between page and bridge, `PROTOCOL.md`; for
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
 sdr_dsp             FFTs, levels, filters, demodulators
 ────────────────────────────────────────────────────────────────────────
 hackrf-tools        hackrf_info, hackrf_transfer, hackrf_sweep; or the
                     stand-ins behind --fake
```

The point is that each number is made in one place, so there is one place to
look when it is wrong.

- **The page** has markers, hold, average and axes of its own. It never turns
  samples into levels, and shows the unit that the frame carries.
- **The bridge** never does an FFT of its own or runs a program. What is special to a
  protocol (bits, checksums, corrections) is in `decode/`, and `channel.py` has a faster
  version of one of sdr_dsp's filters, which a test compares with it.
- **Both libraries are finished** as far as hackrf-web is concerned (hackrfpy
  1.4.0, sdr-dsp 1.0). If something is missing, hackrf-web works around it.

`bridge/tests/test_layering.py` checks what can be checked of this: no FFT, scipy or
subprocess in the bridge, nothing that imitates hackrfpy, no level math on the page.

### Where things are

```
web/                       the page — this is what GitHub Pages deploys
  index.html  bands.json  css/  fonts/  demo/  media/
  js/main.js               puts the page together
  js/app/                  the page's parts, one for each job; state.js is what they share
  js/device/               the connection, and the demo in its place
  js/plot/  js/ui/         drawing, lists, panels, files: none of them knows the page
bridge/                    the Python package (uv sync; not on PyPI)
  pyproject.toml  uv.lock  README.md
  src/hackrf_web/
    cli.py                 `hackrf-web` command
    server.py              WebSocket + tiny HTTP on 127.0.0.1; token and origin
    session.py             idle/sweep/iq/tx state machine, TX gates
    device.py              the one thread that touches the board
    pipeline.py            the sdr_dsp pipeline: health, DC removal, spectrum
    peak.py                the spectrum that looks at every sample
    gain.py                auto gain: sdr_dsp decides, this opens the board
    listen.py              one channel as live sound, and WAV files
    stereo.py              left minus right of an FM station, in step with left plus right
    scan.py                which channel to listen to next
    zoom.py                one channel from close by: its spectrum and eye diagram
    monitor.py             the list of bursts, or of decoded packets
    packetlog.py           counts repeats, writes the log file and reads it back
    decode/                one file for each kind, and rds.py for station names
    channel.py             cuts one channel out of the span
    files.py               new files that never replace an old one
    details.py             what a file was made with, kept in the file
    runs.py                timed recordings, and one setting in steps
    signals.py             test signals to send, as loops without a seam
    quality.py             constellation, error vector, and the power beside a channel
    trigger.py             records only while something is sent
    labels.py              SigMF annotations in a recording's sidecar
    content.py             signals that say something: an FM station, APRS, LoRa, a Bluetooth name
    sound.py               a WAV file as FM, AM or SSB
    excerpt.py             one channel of a recording, cut out and moved
    impair.py              noise, frequency error, fading and an interferer, added on purpose
    prepare.py             the file that is sent, made before it is asked about; and sequences
    identify.py            what the decoders recognise in it, to tell the person who sends it
    importer.py            recordings of other programs
    overview.py            a small waterfall of a whole recording
    txlimits.py            where, how strong and how long; the one check for all of it
    sentlog.py             transmit-log.csv
    measure.py             how far a known signal is from where it should be
    worker.py              threads for work that must not hold up the board
    replay.py              the recordings folder, and playing from it
    recorder.py            .iq files and their SigMF sidecars
    params.py              checks every value a page sends
    config.py              preferences from bridge/.env
    frames.py              binary frames
    stubtools/             stand-ins for the hackrf-tools programs, for --fake
  tests/                   pytest: the bridge end to end over the WebSocket,
                           and the layering contract (test_layering.py)
tests/page.test.mjs        the page's arithmetic, with Node's own test runner
tests/browser.py           every tab of the page in Chromium, with a simulated board
tools/make_demo.py         makes web/demo/ with the bridge
docs/USING.md              the guide to the page
docs/DESIGN.md             this file
PROTOCOL.md                the contract between the two
tools-sync-page.py         copies web/ into the package before building a wheel
tools-render-docs.py       turns the documents into pages of the site
```

## The bridge

**One thread owns the board.** A `HackRF` object is not thread-safe, so only the
device thread (`device.py`) calls it. While a session runs, that thread does the
session's work, and anything else that needs the board is answered with `busy`.

**Stopping is the exception.** A child process that hangs has to be ended from
outside. hackrfpy offers that for IQ streams and tones, not for sweeps, so
`Board` in `device.py` overrides hackrfpy's private `_run` to keep hold of the
process. A test covers it (`test_stalled_sweep_can_be_stopped`): look there first
if a hackrfpy update breaks something.

**Antenna power** goes off when a HackRF tool closes the board. A tool that was killed never
does, so after a session that had power on, `_power_off` in `session.py` opens and closes the
board once more. The simulated board keeps its power in the same way (`board.power`), and
`test_antenna_power.py` checks each way a session can end.

**Who may connect.** The page is static and works from anywhere, so the bridge decides: only
pages from this computer, the one named with `--page` or `--hosted`, and any added with
`--allow-origin`, and each needs the token. It reaches the page behind the `#` of the address,
which browsers never send to a server.

**Runs** (`runs.py`) are a thread in the bridge that calls the session manager as a page would.
The bridge does them because a browser slows down the timers of a tab that nobody looks at, and
so that they go on without one. While a run is on, a session can only be started by it, also in
the moment between two steps; any stop ends the whole run. It is checked completely before it
begins. A timed run keeps one session open for all its recordings. A measurement is
`ChannelMeter` in `measure.py`: the mean power density in the channel against the median beside
it, from at most 60 blocks however long it takes. The exported scripts use the same class.

**The eye diagram** (`zoom.py`) needs the symbol clock. A level only changes at the edge of a
symbol, so the squared steps of the demodulated wave have a line in their spectrum at the symbol
rate, whatever the bits are; its phase says where symbols begin. Noise is dealt with by trying four
lowpasses and taking the clearest line. The bridge sends one piece of the wave and where its symbols
begin; the page lays the pieces over each other. Each page has its own channel.

**Stereo** (`stereo.py`) is made in pieces, because sdr_dsp's `fm_stereo_decode` needs a whole
recording; a test compares the two. The pilot is mixed to 0 Hz and thinned out before its phase is
read, so it costs 3 ms for each 100 ms of sound. How steady the pilot is decides how much stereo
there is. **A single sideband** is the voice's 200 to 2900 Hz moved to the middle, filtered and
moved back. The oscillator of a channel can be 150 Hz off, for speed; here the rest is corrected.

**Transmitting** has two steps. `tx.prepare` makes a file and describes it; `tx.send` can only send
that file. The page prepares anew whenever a field changes, and *Transmit* works only while the
*Check and send* card shows what the fields say. So what a person saw is what goes out. It is always started as an endless
repeat, also when it is to be sent once (then silence follows): only so does hackrfpy return a
handle that ends it at once. `Guard.check()` is the only place that decides about frequency, gain
and time.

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

**Replay works the same way.** `--replay` makes the stand-in `hackrf_transfer` play a
file instead of making a signal, so a recording goes through hackrfpy and the
whole pipeline. The session takes the centre and rate from the recording's sidecar.

**Auto gain** (`gain.py`) is sdr_dsp's `search_gain`: it says what to try, and the
bridge opens the board for each try. What it is after is the strongest thing in
the span standing as far as possible above the noise, then a level that fills the
converter. A signal as wide as the whole span doesn't stand out, so there it finds
nothing and leaves the gains alone. The RF amplifier is never part of the search,
because a strong signal can damage it.

**Listening and the monitor** have threads of their own (`worker.py`). The device
thread only puts blocks into a short queue, and when that is full they lose a block.
So a slow computer costs sound or bursts, never samples of a recording.

**Listening** (`listen.py`): the channel is cut out in two
steps, because only the first sees every sample and it can be a short filter. At
20 Msps it needs about a fifth of one processor core, and numpy is kept to one thread
(`__init__.py`): with one for each core they mostly wait for each other. `Thin` in `channel.py` gives the
same numbers as sdr_dsp's filter and decimator, without working out the samples that are
thrown away; a test compares the two. To check that it really
demodulates, replay hackrfpy's 98.1 MHz recording: two of its stations show the
19 kHz stereo pilot more than 40 dB above the noise.

**Scanning** (`scan.py`) looks at the span's spectrum ten times a second and picks the
next channel that stands out. The bridge only scans what it receives. A wider range
is cut up by the page (`ui/scanplan.js`), which moves IQ mode on when the bridge has
gone through a part.

**The monitor** (`monitor.py`) finds the cells of a spectrogram that stand out of the
noise, and joins neighbours in time and frequency into bursts.

**The log** (`packetlog.py`) is written by the monitor's own thread, before anything is left
out for the page. What counts as the same packet is written twice, there and in
`ui/packets.js`: change both.

**The clock** is corrected in `session.py` and nowhere else. Above it, on the page, in files and in
the decoders, a frequency is always the true one.

**Details** (`details.py`, `ui/details.js`) are the page's form, as in a setup, and what the bridge
really used. They go into the file itself where the format has a place for it. `ui/pyscript.js`
writes the Python scripts; `test_scripts.py` lets node write each kind and runs it against the
simulated board.

**Decoders** (`decode/`) turn samples into packets. A new one is a class with
`block(number, iq)` and a line in `DECODERS`; the protocol, the list on the page and
the filter then work for it. sdr_dsp does the filtering and, where it can, the
demodulation. Each needs a test against packets that somebody else made, not only
against our own encoder. `narrow.py` has what the voice-width ones share: cutting out a
channel, telling two tones apart, and trying every bit phase at once instead of
recovering a clock, which works because every packet has a checksum. What the page
needs to know about each (where it is, how to tune) is in `ui/monitors.js`.

**What they were checked against:** RS41, ACARS, RDS, Wi-Fi
(one beacon of each kind), POCSAG, FLEX (US and Dutch), fobs and sensors (67 recordings of
rtl_433, 64 right) and Meteor-M N2 against real recordings; AIS and
APRS against other people's decoders; LoRa against another encoder; Zigbee against
the chip table of the standard; SAME against our own signal, in noise;
the offset QPSK of Meteor-M N2-3 and N2-4 against real frames that we modulated. Only a few
bytes of each are in the tests, because the recordings have other licences.

**Privacy.** Decoders tell what is meant for everybody. Wi-Fi reads beacons only, pagers
don't say what the message is unless `text` is on, and fobs leave out the rolling code.

**Satellites** (`lrpt.py`) have no loops: each tenth of a second is measured by itself, and
the phase is carried on from the last one. `viterbi.py` exists because sdr_dsp's decoder
goes bit by bit, which is too slow for 72,000 of them a second.

**Playing a recording** from the page uses a second `Board` that runs the stand-in
tools, so the real board is not touched. For the moment in which the tool starts,
environment variables tell it the file and the position.

## The page

**The page's parts** (`web/js/app/`) call each other freely, so their imports go in circles. That
works because of two rules. `main.js` loads `parts.js` first, which makes the lists and panels.
And a part does nothing while it loads: what it has to do at the start is in its `wire()`, which
`main.js` calls when all of them are there.

**Drawing** (`web/js/plot/`, and `app/plots.js`): a plot is drawn once for each
frame, about 12 times a second, and never because the mouse moved. The line under the pointer and
its text are elements that lie over the canvas. The waterfall keeps its picture as a ring of lines
and paints only new ones. All of this runs on the same computer as the bridge, so what the page
wastes, the sound pays for.

**Packets** are held once, in `ui/packetdb.js`, whatever the protocol. It answers questions about
them in one pass, about 40 ms for 50,000, knows nothing of the screen and is tested without one.
Two lists draw from it: `ui/packets.js` at the bottom, one kind at a time, and `ui/explorer.js`,
the Packets tab. In the second, only the rows in view are on the
page. The text of the filter is the only state of the tick boxes: they read it with
`clauses()` and write it with `withValues()`, so that typing and ticking cannot disagree.

**Taking turns** (`ui/rounds.js`, and `app/turns.js`) is the page's work, like a
scan over more than one span: the bridge knows only the monitor that runs now. With `resume`
it goes on with the counts and the file of the last one of the same kind.

**Signals** (`ui/signals.js`) are found on the page, five times a second, in the frames it
draws anyway. The noise under each bin is the median around it; what stands out of a short
average twice within four seconds is a signal. A finer look (IQ after a scan) corrects its
frequency and width. A baseline is the highest level of each bin for ten seconds, and only
frames with the same gains and bin width are compared with it. The levels are the bridge's:
the page compares them, and measures none.

**Files of packets** (`ui/packetfile.js`) are read from the end, 4 MiB at a time, until there
are as many packets as the page holds, so a log of any size opens. A log and a file from disk
go through the same reader, into a store of their own: what is live goes on collecting. The
bridge hands out only files that are named like its logs and lie in the recordings folder.
`ui/labels.js` has the saved filters and the names for addresses.

**Setups** (`ui/configs.js`) are a list of field ids. A new field on a tab belongs in it, unless
it transmits, can damage something or uncovers what is private.

**The demo** (`web/demo/`) is made by `tools/make_demo.py`, which runs the bridge
with `--replay` and `--fake`. Run it again when the frames change.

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

**Before a release is tagged,** on a real board: the README says what has been tried. Of the rest, two
matter most. With a meter and nothing connected, that antenna power is there while the board
receives and gone after each way of stopping. And on a second receiver, into a dummy load at low
power, that each way of stopping a transmission ends it.

**Next decoders,** if someone asks: fobs and tyre sensors that use FSK, other
weather sensors, the 80,000 symbol mode of Meteor-M, 2.4 GHz remote controls.

**Later, maybe:** an external clock and a hardware trigger, which hackrfpy has already; measuring how
scan and IQ levels relate; other boards (`HackRFSource` in `pipeline.py` and `Board` are where that
would start).

**Not planned:** publishing to PyPI, WebUSB, a flowgraph editor, writing firmware.
