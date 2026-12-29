# hackrf-web

A quick bench page for the HackRF One. Run a small bridge on the computer the
board is plugged into, open the page, and you have live spectrum and waterfall
across any span to 6 GHz, IQ at one centre frequency with the FFT done locally,
IQ snapshots as time-domain and constellation views, IQ recording to SigMF, and
a transmit section that stays locked until you enable it.

## Three ways to use it

| | You need | The page comes from |
|---|---|---|
| **[Run your own](#run-your-own)** with your HackRF | the bridge | your computer |
| **[Quick test](#quick-test-the-hosted-demo)** with your HackRF | the bridge, internet | the demo on GitHub Pages |
| **[Look around](#look-around-no-hardware)** | a browser | the demo on GitHub Pages |

With a HackRF you always run the bridge on your own computer, and your samples
and recordings stay there. The only difference is where the page is loaded from.

### Run your own

[Set up the bridge](#set-up-the-bridge) once, then:

```sh
cd hackrf-web/bridge
uv run hackrf-web
```

This opens the page from your own copy, at `http://127.0.0.1:8765/`. It works
offline, always matches your bridge, and changes only when you change it. To
modify the page, edit the files in `web/` and reload.

### Quick test, the hosted demo

[Set up the bridge](#set-up-the-bridge) once, then:

```sh
cd hackrf-web/bridge
uv run hackrf-web --hosted
```

This opens the demo at https://lc-linkous.github.io/hackrf-web/, connected to
your bridge. If the browser asks whether the page may reach devices on your
local network, choose **Allow**: that is the bridge. The demo always shows the
newest version of this repository, so if it says that your bridge is older,
update the bridge.

### Look around, no hardware

Open the demo, **https://lc-linkous.github.io/hackrf-web/**, and press *Try
without hardware*. It replays frames computed from a real HackRF One recording
of the FM band. Nothing to install.

### Host your own copy

Fork this repository and turn on GitHub Pages for it (source: *GitHub Actions*).
Then name your page when you start the bridge:

```sh
uv run hackrf-web --page https://your-name.github.io/hackrf-web/
```

`--page` takes any address where you serve the `web/` folder:

| Where the page is | Example |
|---|---|
| another web server on this computer | `--page http://localhost:8000/` (from `python -m http.server 8000` in `web/`) |
| another computer on your network | `--page https://192.168.1.50/` |

From another computer it has to be **https**: Chrome and Edge don't let a plain
http page from there reach a program on your own computer. The bridge itself
always runs on the computer with the HackRF, and only a browser on that computer
can connect to it.

## Keep your preferences

To avoid typing options each time, keep them in `bridge/.env`. Copy the example
and remove the `#` in front of the lines you want:

```sh
cd hackrf-web/bridge
cp .env.example .env
```

```ini
HACKRF_WEB_PAGE=https://your-name.github.io/hackrf-web/
HACKRF_WEB_TOOLS_DIR=C:\hackrf-tools-windows
HACKRF_WEB_RECORD_DIR=D:\recordings
```

Git ignores `.env`, so it stays yours when you update. Options on the command
line win over it. `.env.example` lists every setting. Two things can't be kept
there on purpose: the token, which is new at each start, and `--allow-tx`.

## Set up the bridge

```sh
git clone https://github.com/LC-Linkous/hackrf-web
cd hackrf-web/bridge
uv sync                       # makes .venv with the bridge and its libraries
uv run hackrf-web --doctor    # checks the tools, the board and the disk
```

To update later: `git pull`, then `uv sync` in `bridge/`.

hackrf-web is installed from a checkout with [uv](https://docs.astral.sh/uv/);
it is not published to PyPI. Its two libraries,
[hackrfpy](https://github.com/LC-Linkous/hackRF_python) and
[sdr-dsp](https://github.com/LC-Linkous/sdr_dsp_python), are, and `uv sync`
fetches them.

You also need:

- **Python 3.11 or newer.** uv installs one if you have none.
- **The HackRF tools** (`hackrf_info`, `hackrf_transfer`, `hackrf_sweep`) on the
  PATH, or in a folder you name with `--tools-dir`. The HackRF project explains
  [how to install them](https://hackrf.readthedocs.io/en/latest/installing_hackrf_software.html).
- **On Linux, permission to use the board.** If `hackrf_info` works only with
  `sudo`, the udev rules are missing. Most packages of the HackRF tools include
  them; unplug the board and plug it in again after installing.

This is version 0.3 in progress. Sweep mode, IQ mode, auto gain, a short test tone
and unplugging the board have been tried on a real HackRF One (firmware 2024.02.1,
Windows). Recording, listening, scanning for channels, the monitor and its decoders have so far
been tested only against simulated hardware, so reports are very welcome.

The rendered README is at
[/readme/](https://lc-linkous.github.io/hackrf-web/readme/) and the protocol at
[/protocol/](https://lc-linkous.github.io/hackrf-web/protocol/).

<p align="center"><img src="web/media/screenshot.png" alt="hackrf-web with four windows: spectrum of the FM band from a real HackRF recording with markers on the stations, waterfall, IQ time domain, and constellation; sidebar with IQ-mode controls on the left" width="900"></p>

This is the browser companion to the
[hackRF_python](https://github.com/LC-Linkous/hackRF_python) library
(`hackrfpy`). It is deliberately **not** the whole library: the page covers
the plug-in-and-look workflow, and scripts cover everything else.

## How it fits together

The HackRF is not a serial device, so unlike
[nanovna-web](https://github.com/LC-Linkous/nanovna-web) and
[tinysa-web](https://github.com/LC-Linkous/tinysa-web) the browser cannot talk
to it directly. A Python **bridge** stands in:

```
          GitHub Pages (or the bridge's own copy at http://127.0.0.1:8765/)
   ┌──────────────────────────────────────────────────────────────────┐
   │ hackrf-web page                                                  │
   │   js/device/bridge-link.js   WebSocket client, binary frames     │
   │   js/device/hackrf.js        method names follow hackrfpy        │
   │   js/plot/  js/ui/           windows, markers, recorder, console │
   └───────────────┬──────────────────────────────────────────────────┘
                   │  ws://127.0.0.1:8765/?token=…      (PROTOCOL.md)
                   │  JSON calls and events; spectrum + IQ as binary
   ┌───────────────▼──────────────────────────────────────────────────┐
   │ hackrf-web bridge   (uv sync → `uv run hackrf-web`)              │
   │   session manager   idle ─ sweep ─ iq ─ tx, one child at a time │
   │   pipeline.py       sdr_dsp: spectrum · health · DC removal      │
   │   recorder          int8 .iq + .sigmf-meta, time cap, disk check │
   └───────────────┬──────────────────────────────────────────────────┘
                   │  hackrfpy  (unmodified, from PyPI)
   ┌───────────────▼──────────────────────────────────────────────────┐
   │ hackrf-tools        hackrf_info · hackrf_sweep · hackrf_transfer │
   └───────────────┬──────────────────────────────────────────────────┘
                   │  USB
                HackRF One
```

Reading it top to bottom:

- **The page never sees a binary, an argv, or a raw stream it did not ask
  for.** It calls `session.start`, `iq.snapshot`, `record.start`; the bridge
  turns those into `hackrfpy` calls (`sweep_passes`, `open_receiver`,
  `estimate_capture`, `write_sigmf_meta`, `transmit_cw`), and `hackrfpy` runs
  the tools. Every layer validates: the page against `models.js`, the bridge
  against the protocol, the library against its envelope.
- **The signal math is sdr_dsp's, and runs in the bridge.** 20 Msps of int8 IQ is 40 MB/s; what crosses
  the socket is one spectrum frame per 80 ms and, on request, one IQ block.
  The page shows the frame rate and how many blocks it did not get to see.
- **Recordings are written by the bridge**, on the same decoded blocks the
  FFT uses, re-encoded to int8 exactly (hackrfpy normalises by 128, so
  `round(x·128)` is lossless). A time cap is mandatory and the disk is
  checked first; display blocks may be dropped, recorded bytes never are.
- **Files are the hand-off to Python.** A recording is interleaved int8 with
  a SigMF sidecar, which `hackrfpy.load_iq` and `read_sigmf_meta` read back;
  the page's frame CSVs have the unit in their header.

`hackrf-web --fake` runs the whole bridge against a simulated board — every
state transition is real, only the samples are synthesised — and
`hackrf-web --doctor` prints hackrfpy's preflight report and exits.

### Where the page is served from

The page is static, so every copy works the same way:

- **The bridge itself** (default), at `http://127.0.0.1:8765/`. From a checkout
  it serves the repo's own `web/`, so the page you are editing is the page you
  get.
- **The hosted demo** (`--hosted`) or **a copy of your own** (`--page URL`). The
  bridge opens it with `#bridge=127.0.0.1:8765&token=…` at the end; that part of
  an address never leaves the browser. Chrome and Firefox let an https page
  open a WebSocket to this computer, and Chrome asks you first. Safari doesn't
  allow it.

The bridge accepts only pages from this computer and the one you named. To accept
another without opening it, use `--allow-origin https://that.site`. The handshake
carries both versions, and the page says if they disagree.

## Layout

```
┌────────────────────────────────────────────────────────────────────┐
│ hackrf-web [Disconnect] ● HackRF One   ● Record  Stop  Download    │
│                                      Settings About Source ☀ Light │
├───────────────┬────────────────────────────────────────────────────┤
│ LNA, VGA, amp │ Spectrum Waterfall …   Max  Min  Average Hold Clear │
│ ● Good level  │ live  Level  Waterfall   Windows [1][S+W][2][4]     │
│ ───────────── │ ┌────────────────────────────────────────────────┐ │
│ Transmit    + │ │            the plot gets the rest              │ │
│ Recording   + │ └────────────────────────────────────────────────┘ │
│ Bridge      + │ ┌ Scan │ IQ │ Listen │ Monitor ───── [Start scan] ┐ │
│               │ │ Band   Start   Stop   Bin width                │ │
│               │ └────────────────────────────────────────────────┘ │
│               ├────────────────────────────────────────────────────┤
│               │ [Markers] [Packets] [Console]   Mark peak  Top 4   │
└───────────────┴────────────────────────────────────────────────────┘
```

The card under the plot has a tab for each job, and one button that starts and
stops it. A green dot shows what is running: listening and the monitor work on top
of IQ mode, and can run at the same time. If you change something while it runs,
*Apply changes* appears. Gains are on the left, because every tab uses them.
Markers, packets and console share the panel at the bottom, which is one row high
until you open it. Right-click the spectrum to listen there, to centre IQ there or
to place a marker. Before you connect, the plot area shows how to get started.

Drag the bar under the plots to make them taller, for each choice of windows.
If they no longer fit, they scroll, and the tabs, the button and the bottom panel stay in
view. Double-click the bar to fit the window again.

## What it does

- **Scan** — `hackrf_sweep` over any span with 21 band presets, from
  shortwave to 6 GHz, and bin width. Edges snap outward
  to whole MHz.
- **IQ** — `hackrf_transfer -r -` at a centre frequency and sample rate
  (2–20 Msps), with the FFT size and averaging done in the bridge.
- **Gains** — LNA (8 dB steps), VGA (2 dB steps), RF amp, snapped the way the
  library snaps them.
- **Signal health** — in IQ mode, whether the level is too low, too high or
  right, how much of the converter's range it uses, and what to change.
- **Auto gain** — tries LNA and VGA settings and keeps the best. The board
  restarts for each try, so it can take half a minute. It never touches the RF
  amplifier, and leaves your gains alone when nothing stands out.
- **Hide the DC spike** — in the plots, without a restart. Recordings keep it.
- **Monitor** — lists what is sent in the span, live or from a recording:
  - *any burst*: when, where, how wide, how long and how strong. Bursts shorter than
    about 0.3 ms (at 8 Msps) read longer and weaker than they are.
  - *Bluetooth LE advertisements*: address, name, maker, services, iBeacons.
  - *Wi-Fi networks*: name, address, channel, security, from the beacons of 802.11b
    and 802.11a/g. Uses 20 MHz, so it needs a fast computer and USB port. What
    people send is never read.
  - *key fobs and weather sensors*: which fob and which button, for simple remotes
    (PT2262, EV1527) and KeeLoq fobs (HCS200 to HCS301). The rolling part of a code is
    left out. Sensors: Acurite, LaCrosse, Nexus, Prologue and their copies.
  - *LoRa*: Meshtastic senders, hops and channel, LoRaWAN device addresses. The
    contents are nearly always encrypted. Follows one channel at a time.
  - *Zigbee and Thread*: addresses and network, on one channel. Contents are encrypted.
  - *aircraft positions (ADS-B)*: callsign, altitude, position, speed, squawk.
  - *aircraft messages (ACARS)*: registration, flight and the text.
  - *ships (AIS)*: position, speed, name, callsign, destination.
  - *NOAA weather alerts (SAME)*: what, for which counties, for how long. United
    States only. **Do not rely on it for safety.**
  - *weather balloons (RS41)*: number, position, height, speed.
  - *amateur positions (APRS)*: position, weather, messages.
  - *satellite pictures*: Meteor-M N2-3 and N2-4, line by line as they pass, under
    *Picture* at the bottom. Needs an antenna for 137 MHz outdoors. Pictures are kept
    by the page only: press *Save PNG* before you close it.
  - *pagers (POCSAG, FLEX)*: who was called, when, and how long the message was.
    What it says is hidden until you tick a box. In the US and many other
    countries you may only read messages that are meant for you or for everybody.

  Pick what to look for and the page tunes to where it is. For LoRa, ACARS, balloons,
  APRS, pagers and fobs you can also right-click a signal and choose *Decode here*.

  For bursts, *From* and *To* keep it to a part of the spectrum, up to 18 MHz wide. The
  sample rate, FFT and the rest of IQ mode can be set on the same tab.

  **Filter** the list the way Wireshark does. Plain words search everything. To compare
  fields: `channel == 6`, `level > -50`, `name contains "guest"`, `says matches "^WPA"`,
  joined by `&&`, `||`, `!` and brackets;
  `channel in {1, 6}` is short for two of them. Every value in the *Says* column is a field, with
  `_` for spaces; `freq` is in MHz, `width` in kHz, `length` in ms. Or right-click a value.

  **The Packets tab**, beside *Plots*, is the large version of the list, with everything
  collected so far in one place, whatever the protocol:
  - *Narrow down* lists the types, senders, channels and so on with their numbers. Tick
    what you want, or hide what you don't: your own router, for example. Ticking writes the
    filter for you, so you can go on from there by hand.
  - Drag over the timeline to keep to a stretch of time.
  - Click a packet for all its fields and bytes, and for its sender: how often it is heard,
    how strong over time, and any number it sends, such as a temperature. *Follow* shows only
    that sender.
  - Sort by a column, change its width, or choose others: any field can be one.
  - *New senders* shows the first packet of each. *Pause* holds the list still while
    packets are collected. *Export* saves the rows as CSV, JSON or, for BLE and Wi-Fi, PCAP.

  - *Saved* keeps filters under a name. Give one a colour and it marks the packets that fit,
    whatever else you filter on.
  - Name a sender, *my phone* or *neighbour's router*, and the name stands wherever the
    address did. Names stay in this browser. Phones change their Bluetooth address every few
    minutes, so a name helps with things that keep theirs.
  - *Live ▾* opens a log file from an earlier day in the same tab, or a CSV or JSON from
    this page that somebody sent you. Of a very large one it reads the newest part.

  The log at the bottom stays, and makes room while this tab is open.

  **Repeats:** each packet shows how often it has been seen. *Repeats as one* lists each
  only once, *By sender* adds up what is known of each.

  **The log:** everything found is also written to `monitor-….csv` in the recordings
  folder, with those counts. The page holds the newest 50,000 (more in *Settings*); the
  file has no such limit. It holds addresses of devices around you, so look through it before
  you share it. *Settings* turns it off.

  Save what is listed
  as CSV, or for BLE and Wi-Fi as a PCAP file for Wireshark.
- **Station names** — in *Listen*, FM stations that send them (RDS) show their name
  and often what is playing. It takes a few seconds and a clear signal.
- **Play a recording** — *Recording and export* lists the recordings folder. Press
  *Play*, and every view works on the recording, as do Listen and the Monitor, with
  no board plugged in. Drag the slider to move in it. To play a file from somewhere
  else, copy the `.iq` and its `.sigmf-meta` into the folder.
- **Bands** — names over the spectrum of what usually lives there, for the United
  States or Europe (choose in *Settings*). Point at the plot to read what you may
  see. They are in `web/bands.json`; corrections are welcome.
- **More than one HackRF** — a picker appears above the mode buttons. `--serial`
  chooses one at the start.
- **Windows** — one plot, spectrum over waterfall on the same frequency axis,
  two or four.
- **Views** — spectrum (with the median as a dashed noise-floor
  line and the DC bin marked in IQ mode), waterfall, IQ time (I and Q as
  int8, mean power, clipping count), constellation (log-density histogram
  with rings at 32/64/96/127).
- **Trace math on the page** — max hold, min hold, power average, Hold.
- **Markers** — up to six; peak and top-4 finders; interpolated peak
  frequency, −3 dB bandwidth, band power between markers 1 and 2; *Tune IQ
  to marker 1* switches to IQ mode centred on it.
- **Listen** — plays one channel through your speakers: FM radio, narrow FM or AM,
  with squelch. It needs no second program and no restart; if the frequency is
  outside the span, IQ mode moves there first. *Listen here* in the right-click menu
  and *Listen to marker 1* pick the kind from the band. *Start scanning* goes
  through a range and stops at each channel where something is sent. It looks at the
  whole span at once, so empty channels cost no time; a range wider than the span is
  done in parts. *Save as WAV* writes up to the last 5 minutes you heard to the
  recordings folder.
- **Recording** — *● Record*, *■ Stop* and *Download* at the top of the page.
  In IQ mode every raw sample goes into a file on your computer, with a time
  limit and the size shown first; *Download* packs it as one `.sigmf` archive
  (up to 2 GB; larger files are still in the recordings folder). In sweep mode
  the page records the frames it shows: frame log or waterfall CSV, or JSON.
- **Replay** — `uv run hackrf-web --replay FILE.iq` plays a recording over and over
  in place of the board, with every view. The `.sigmf-meta` file has to be beside
  it, as in the recordings folder.
- **Export** — frame CSV, a picture of every window (PNG), snapshot CSV (int8
  I,Q rows).
- **Transmit** — test tone (`transmit_cw`), locked until you tick
  *Enable transmit*. That counts for the one page you tick it on, and ends when
  you untick it, disconnect or close the page. Each tone then has a confirm dialog naming frequency, gain and
  duration; duration capped (`--tx-max-seconds`, default 30); on-air badge. The
  tone also ends when you press Stop, untick the box, close the page or end the
  bridge. `--allow-tx` starts the bridge with transmit enabled; `--no-tx` makes
  it impossible, for a shared setup. Not available on macOS, where nothing would end a tone if the bridge were killed.
- **Bridge and diagnostics** — *Run preflight* (tools, board, firmware, disk),
  *Detect board*, and a report to attach to an issue.
- **Console** — every call and reply, and what the bridge reports. Type
  `method.name {json}` to call the bridge directly. Minimized until you open it;
  a red number means something went wrong. The About page has examples.
- **Settings** — a page of its own, from the top bar: colours, levels, how far back the
  waterfall goes, region, snapshots, the packet log.
- **Setups** — save the settings and everything typed into the tabs under a name, or as a
  JSON file for another computer. The bridge's token, transmitting, the RF amplifier and
  what pagers say are never part of it.
- **Light and dark** — follows your computer until you press the button at the
  top right.
- **About** — quick start, how to use the page and the console, and links to the
  documentation.

Not yet: stereo and single sideband, calibration files (dBm), transmit from a
file. Changing the centre frequency still restarts the HackRF tools.

## Levels are relative

The HackRF is not a calibrated instrument, and levels depend on the gains. The
two modes also use different scales, so don't compare one with the other:

- **IQ mode** is in dBFS: a tone that fills the 8-bit range reads 0.
- **Sweep mode** is in dB on `hackrf_sweep`'s own scale.

The unit is on the axis, in the markers table and in every export.

## Shared with the other two tools

The look, the windows, the console and the palettes started as copies of
tinysa-web's. They have since changed here, so a fix to one of these files may
be worth carrying over by hand: `css/`, `js/plot/common.js`,
`js/plot/palettes.js`, `js/ui/`. The rest is specific to the HackRF.

## Repository layout

```
web/                       the page — this is what GitHub Pages deploys
  index.html  bands.json  css/  js/  demo/  media/
bridge/                    the Python package (uv sync; not on PyPI)
  pyproject.toml  uv.lock  README.md
  src/hackrf_web/
    cli.py                 `hackrf-web` command
    server.py              WebSocket + tiny HTTP on 127.0.0.1; token and origin
    session.py             idle/sweep/iq/tx state machine, TX gates
    device.py              the one thread that touches the board
    pipeline.py            the sdr_dsp pipeline: health, DC removal, spectrum
    gain.py                auto gain: sdr_dsp decides, this opens the board
    listen.py              one channel as live sound, and WAV files
    scan.py                which channel to listen to next
    monitor.py             the list of bursts, or of decoded packets
    packetlog.py           counts repeats, and writes the log file
    decode/                one file for each kind, and rds.py for station names
    channel.py             cuts one channel out of the span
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
tools/make_demo.py         makes web/demo/ with the bridge
docs/DESIGN.md             how the code is built, and what comes next
PROTOCOL.md                the contract between the two
tools-sync-page.py         copies web/ into the package before building a wheel
```

## Running locally

```sh
cd bridge
uv sync                                  # once, and after every pull
uv run hackrf-web --fake    # no board: page + bridge on :8765
uv run pytest                            # what CI runs, plus:
uv run ruff check && uv run mypy
node --test ../tests/page.test.mjs       # the page's arithmetic (Node 22 or newer)
```

To work on hackrfpy or sdr_dsp and the bridge together, uncomment the
`[tool.uv.sources]` block in `bridge/pyproject.toml` (it points at sibling
checkouts) and `uv sync`. Don't commit `uv.lock` in that state.

## Releasing

- Page: push to `main`; the `pages` workflow deploys `web/` to the site root
  and renders README, PROTOCOL, CHANGELOG and CONTRIBUTING under `/readme/`,
  `/protocol/`, `/changelog/`, `/contributing/` (`tools-render-docs.py`).
  Pages must be set to **Source: GitHub Actions** — with the default branch
  deploy, GitHub renders only README.md through Jekyll and the app never
  appears.
- Bridge: not published. A release is a tag; users update with `git pull &&
  uv sync`. The `bridge` workflow runs lint, types and the tests on
  Linux and Windows (Python 3.11 and 3.12) from the locked environment, and
  builds the wheel on every push to prove the page bundling
  (`tools-sync-page.py`) still works.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the issue templates. Please read
the short [code of conduct](CODE_OF_CONDUCT.md).

## License

GPL-2.0 — see [LICENSE](LICENSE). Same as hackRF_python.

hackrf-web is not affiliated with or endorsed by Great Scott Gadgets or the
HackRF project. Read the [official documentation](https://hackrf.readthedocs.io/)
before transmitting anything.
