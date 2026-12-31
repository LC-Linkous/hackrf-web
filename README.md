# hackrf-web

**Everyday SDR tools for a HackRF One, collected in one place and ready to go (yes, on Windows too).**

A small Python program on your computer, the **bridge**, runs the board, and you use it from a
page in your browser: live spectrum and waterfall up to 6 GHz, FM, AM and sideband sound,
decoders from Bluetooth to weather balloons, IQ recording, and test signals to send, which stay
locked until you enable them.


<p align="center"><img src="web/media/screenshot.png" alt="hackrf-web playing a real HackRF recording of the FM band: spectrum above waterfall, the card with the Scan, IQ, Listen and Monitor tabs below them, and the list of signals that stand out at the bottom" width="900"></p>

This is the browser companion to the [hackrfpy](https://github.com/LC-Linkous/hackRF_python)
library. What you set up on the page can be saved as a Python script, to go on from there.

## What it does

| | |
|---|---|
| **Scan** | any span from 1 MHz to 6 GHz, with 21 band presets |
| **IQ** | one centre frequency, up to 20 MHz wide: spectrum, waterfall, time and constellation views; one channel from close by with its own spectrum, eye diagram and sound; recording to SigMF |
| **Listen** | FM radio in stereo with station names, narrow FM, AM and single sideband; scan a range or your saved stations; save as WAV |
| **Monitor** | lists every burst, or decodes Bluetooth LE, Wi-Fi beacons, key fobs and weather sensors, LoRa, Zigbee, aircraft (ADS-B, ACARS), ships (AIS), weather alerts, weather balloons, APRS, pagers and Meteor-M pictures; several in turn |
| **Signals** | everything that stands out, and what is new since a baseline |
| **Packets** | all that was decoded in one table: filter, follow one sender, name it, open old logs |
| **Recordings** | play one again in every view, without a board |
| **Experiments** | notes and all settings go into every file, and can be read back from it; clock and level correction; any job as a Python script |
| **Runs** | timed recordings in numbered files; one setting in steps, with a table and plot of signal and noise; compare two files |
| **Antenna power** | 3.3 V for an active antenna or amplifier while receiving; off at every start |
| **Transmit** | test signals from a carrier to 256-QAM, an FM station, packets, your own sound, and recordings: choose a part, cut out one channel, move it, add noise; sequences; limits and a log; off until you enable it |

**[How to use all of it](docs/USING.md)** is a guide of its own.

## Quick start

hackrf-web runs on **your own computer**, the one the HackRF is plugged into. Two parts work
together there: the **bridge**, a small Python program that talks to the board, and the **page**
in your browser. Your samples and recordings stay on that computer.

**Set it up, once.** Install [uv](#2-install-uv) and the [HackRF tools](#1-get-the-hackrf-tools), then:

```sh
git clone https://github.com/LC-Linkous/hackrf-web
cd hackrf-web/bridge
uv sync
uv run hackrf-web --doctor       # checks the tools and the board
```

If it doesn't find the tools (the usual case on Windows), [say where they are](#4-check-everything).

**Then start it, in one of two ways.** Both use your board. They differ in where the page comes from:

| | Option 1: all of it on your computer | Option 2: the page from GitHub |
|---|---|---|
| Start it, in `hackrf-web/bridge` | `uv run hackrf-web` | `uv run hackrf-web --hosted` |
| What opens | `http://127.0.0.1:8765/` | https://lc-linkous.github.io/hackrf-web/ |
| Internet | not needed | needed for the page |
| Browser | one on this computer | Chrome, Edge or Firefox on this computer |
| Version of the page | always fits your bridge | always the newest |

If you are not sure, take option 1. The page opens already connected. Next time, this is the only
step. [Start it](#start-it) has the details of both.

### No HackRF?

Open **https://lc-linkous.github.io/hackrf-web/** and press *Try without hardware*.
In IQ mode it replays frames computed from a real HackRF One recording of the FM
band; its scans are simulated. Nothing to install.

With the bridge installed, `uv run hackrf-web --fake` runs everything with a simulated board. It
needs no HackRF tools.

## Setup, step by step

### 1. Get the HackRF tools

> **hackrf-web can't talk to the board without the HackRF project's own programs, and
> doesn't come with them.** It drives the board through the
> [hackrfpy](https://github.com/LC-Linkous/hackRF_python) library, and hackrfpy runs
> `hackrf_info`, `hackrf_sweep` and `hackrf_transfer` for everything it does. Neither
> `uv sync` nor `pip` installs these. They come from the
> [HackRF repository](https://github.com/greatscottgadgets/hackrf) by Great Scott
> Gadgets, or from your system's package manager.

You don't need GNU Radio or any other SDR software.

**Windows**

1. **Sign in to GitHub.** You have to be logged in to see and download the artifacts in
   step 3. A free account is enough.
2. Open the [Actions tab of the HackRF repository](https://github.com/greatscottgadgets/hackrf/actions/workflows/build.yml?query=branch%3Amain+is%3Asuccess)
   and click a recent run of **Build** with a green check mark. GitHub deletes these files after
   a while, so take a new one.
3. At the bottom of that page, under **Artifacts**, download **hackrf-tools-windows**.
4. Unzip it to a folder that stays, such as `C:\hackrf-tools-windows`. Keep the `.dll`
   files next to the `.exe` files.
5. Plug in the HackRF and run `C:\hackrf-tools-windows\hackrf_info.exe` in PowerShell.

You don't have to add the folder to the PATH. In [step 4](#4-check-everything) you tell
hackrf-web where it is.

If you have [radioconda](https://github.com/ryanvolz/radioconda), you already have the tools.

**Linux** (use the line for your system)

```sh
sudo apt install hackrf        # Debian, Ubuntu
sudo dnf install hackrf        # Fedora
sudo pacman -S hackrf          # Arch
```

Then plug in the HackRF and run `hackrf_info`.

If `hackrf_info` finds the board only with `sudo`, your user may not use it yet. On
Debian and Ubuntu, join the group that may, log out and in again, and replug the board:

```sh
sudo usermod -aG plugdev "$USER"
```

Don't run hackrf-web with `sudo` instead.

**macOS** (not tried with a real board yet, and without the transmit section)

```sh
brew install hackrf
hackrf_info
```

On every system, `hackrf_info` should print `Found HackRF`, a serial number and the
firmware version. The HackRF project has more on
[installing the tools](https://hackrf.readthedocs.io/en/latest/installing_hackrf_software.html)
and on [updating the firmware](https://hackrf.readthedocs.io/en/latest/updating_firmware.html),
which may be needed if yours is much older than the tools.

### 2. Install uv

[uv](https://docs.astral.sh/uv/) installs the Python libraries, and Python itself (3.11 or
newer) if you have none.

```powershell
winget install --id=astral-sh.uv -e                  # Windows
```

```sh
curl -LsSf https://astral.sh/uv/install.sh | sh      # Linux, macOS
```

Then open a new terminal, so that it finds `uv`.

### 3. Get hackrf-web

```sh
git clone https://github.com/LC-Linkous/hackrf-web
cd hackrf-web/bridge
uv sync
```

`uv sync` makes a `.venv` folder with the bridge and its libraries, among them
[hackrfpy](https://github.com/LC-Linkous/hackRF_python) and
[sdr-dsp](https://github.com/LC-Linkous/sdr_dsp_python). hackrf-web itself is not on PyPI.

No git? Use *Code*, *Download ZIP* on
[the repository's page](https://github.com/LC-Linkous/hackrf-web), and unzip it. The folder
is then called `hackrf-web-main`.

### 4. Check everything

If the tools are not on the PATH (the usual case on Windows), tell hackrf-web once where
they are. In `hackrf-web/bridge`, copy the example settings:

```sh
cp .env.example .env
```

Open `.env` in a text editor, find this line, remove the `#` in front, and put in your folder:

```ini
HACKRF_WEB_TOOLS_DIR=C:\hackrf-tools-windows
```

Then, with the board plugged in:

```sh
uv run hackrf-web --doctor
```

**Where it looks for the tools:** first in the folder from `--tools-dir` or
`HACKRF_WEB_TOOLS_DIR`, then on the PATH. It goes by the file names, and can't tell an old
set from a new one. If another program brought its own set and your folder is misspelled,
that one is used. `--doctor` prints the full path of each tool, so check that they are yours.

You want to see `OK` beside `hackrf_info`, `hackrf_transfer` and `hackrf_sweep`,
`boards detected : 1`, and `no problems found`. The other tools in the list are optional.

## Start it

Plug in the board, then choose one of the two. Leave the terminal open while you use the page:
Ctrl+C there stops the bridge and lets go of the board.

### Option 1: all of it on your computer

```sh
cd hackrf-web/bridge
uv run hackrf-web
```

Your browser opens the page at `http://127.0.0.1:8765/`, already connected: the green dot at
the top names your board.

This way works offline, the page always fits your bridge, and you can change it: edit the files
in `web/` and reload.

### Option 2: the page from GitHub

```sh
cd hackrf-web/bridge
uv run hackrf-web --hosted
```

This opens https://lc-linkous.github.io/hackrf-web/, connected to your bridge. If the browser
asks whether the page may reach devices on your local network, choose **Allow**: that is
the bridge. Use Chrome, Edge or Firefox; Safari doesn't allow it. The page is always
the newest version, so if it says that your bridge is older, [update](#update).

Only the page comes from GitHub. The bridge still runs on your computer, and your samples go no
further than from there to your browser. Opening the address by itself, without the bridge, gives
you the demo but not your board.

### Once it is open

The controls are in the card **below the plot**, with the tabs *Scan*, *IQ*, *Listen*,
*Monitor* and *Recording*. Choose a band on **Scan** and press **Start scan**, the button at
the right end of those tabs. Frequency, gains and signal level are on the left. *Runs*,
*Transmit* and *Settings* are tabs above the plot, beside *Plots* and *Packets*.

**No browser opened, or you closed the tab?** The terminal shows how to get back:

```
hackrf-web bridge 1.0.0  ws://127.0.0.1:8765/  token kT3…
  device: HackRF, through hackrf-tools   transmit: locked (enable it on the page)   recordings: …
  page:   http://127.0.0.1:8765/#bridge=127.0.0.1:8765&token=kT3…
```

Open the whole `page:` address. Or open `http://127.0.0.1:8765/`, paste the token under
*The bridge is already running*, and press *Connect*. The token is new each time the bridge
starts. It keeps other web pages away from your board.

The browser has to be on the same computer as the bridge.

### Host the page yourself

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

### Update

```sh
cd hackrf-web
git pull
cd bridge
uv sync
```

Then start the bridge again. If you downloaded a ZIP instead, download a new one, and copy your
`.env` into its `bridge` folder.

### If it doesn't work

| What you see | What to do |
|---|---|
| `--doctor` says `NOT FOUND`, or `missing core binary` | The [HackRF tools](#1-get-the-hackrf-tools) are missing, or `HACKRF_WEB_TOOLS_DIR` names another folder. It is the folder that has `hackrf_info` in it |
| `boards detected : 0` | Try another cable (many only charge) and another USB port, without a hub. Press RESET on the board |
| Windows doesn't find the board, but the lights are on | It may lack the USB driver. [Zadig](https://zadig.akeo.ie/) can install *WinUSB* for it. Be sure to choose the HackRF in its list, and no other device |
| It works only with `sudo` | See [Linux](#1-get-the-hackrf-tools): the `plugdev` group |
| The board is busy | Only one program can use it. Close SDR#, GNU Radio or a second bridge |
| *can't listen on port 8765* | Another bridge is running. Stop it, or use `--port 8766` |
| `uv` is not recognized, or not found | Open a new terminal after installing it |
| The page opens but isn't connected | Start the bridge, and open the `page:` address that it prints. An old address has an old token |
| The page says that the bridge is older | [Update](#update), and start the bridge again |
| *This computer is losing some* | Choose a lower sample rate, and plug the board straight into the computer |
| The sound is choppy | The line under the *Listen* fields says why. 8 MHz is easier than 20, and the Monitor costs time, too |
| No *hackrf-tools-windows* to download on GitHub | Log in to GitHub: the artifacts are only for people who are. If you are, the run is too old; choose a newer one |

Still stuck? *Bridge and diagnostics* under *Settings*, or `--doctor`, makes a report for
[an issue](https://github.com/LC-Linkous/hackrf-web/issues). It has the serial number of
your board in it.

## Keep your preferences

To avoid typing options each time, keep them in `bridge/.env`, the file from
[step 4](#4-check-everything). Remove the `#` in front of the lines you want:

```ini
HACKRF_WEB_PAGE=https://your-name.github.io/hackrf-web/
HACKRF_WEB_TOOLS_DIR=C:\hackrf-tools-windows
HACKRF_WEB_RECORD_DIR=D:\recordings
```

Git ignores `.env`, so it stays yours when you update. Options on the command
line win over it. `.env.example` lists every setting. Two things can't be kept
there on purpose: the token, which is new at each start, and `--allow-tx`.

## Status

This is version 1.0. Scanning, IQ mode, listening (FM stereo and station
names, too), auto gain, a short test tone and unplugging the board have been tried on a real HackRF
One (firmware 2024.02.1, Windows). So far tested only with simulated hardware and other people's
recordings: the monitor with its decoders, recording and replay, single sideband, runs, antenna
power, and test signals other than the tone. Reports are very welcome.

## Documents

| | |
|---|---|
| [docs/USING.md](docs/USING.md) | every tab and button, filters, logs, and what the levels mean |
| [docs/DESIGN.md](docs/DESIGN.md) | how the code is built, and why |
| [PROTOCOL.md](PROTOCOL.md) | the messages between page and bridge |
| [CHANGELOG.md](CHANGELOG.md) | what is new |
| [CONTRIBUTING.md](CONTRIBUTING.md) | running the tests, releasing |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the issue templates. Please read
the short [code of conduct](CODE_OF_CONDUCT.md).

## Credits

The decoders were written for hackrf-web, but other people worked out what many of these
signals mean. Thanks to:

- **Weather balloons (RS41):** [rs1729/RS](https://github.com/rs1729/RS), where the radiosonde
  hobbyists documented the format in code.
- **LoRa:** Matthew Knight and Balint Seeber's *Decoding LoRa* (2016), and
  [gr-lora_sdr](https://github.com/tapparelj/gr-lora_sdr) from EPFL.
- **ACARS:** [acarsdec](https://github.com/TLeconte/acarsdec) by Thierry Leconte. A test uses one
  message of its sample recording.
- **ADS-B:** [The 1090 Megahertz Riddle](https://mode-s.org/1090mhz/) by Junzi Sun, TU Delft.

None of their code is copied here. What had to be the same is what the protocols fix, such as
scrambling sequences and field positions.

The fonts are [Atkinson Hyperlegible](https://www.brailleinstitute.org/freefont/) by the Braille
Institute and [Spline Sans Mono](https://github.com/SorkinType/SplineSansMono) by its project
authors, both under the SIL Open Font License, which is beside them in `web/fonts/`.

## License

GPL-2.0 only — see [LICENSE](LICENSE). hackrfpy and sdr-dsp are GPL-2.0 or later. The fonts have
their own licence, above.

hackrf-web is not affiliated with or endorsed by Great Scott Gadgets or the
HackRF project. Read the [official documentation](https://hackrf.readthedocs.io/)
before transmitting anything.
