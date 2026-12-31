# Using hackrf-web

How to install and start it is in the [README](../README.md#quick-start). This is what the page can
do once it runs.

- [Where things are](#where-things-are)
- Receiving: [Scan and IQ](#scan-and-iq), [Listen](#listen), [Monitor](#monitor), [Packets](#packets)
- Looking: [Finding things](#finding-things), [The plots](#the-plots),
    [Gains and antenna power](#gains-and-antenna-power), [Levels and accuracy](#levels-and-accuracy)
- Keeping: [Recording](#recording), [Doing it again](#doing-it-again), [Runs](#runs)
- [Transmit](#transmit)
- [Everything else](#everything-else)

## Where things are

The card under the plot has a tab for each job, and one button that starts and
stops it. A green dot shows what is running: listening and the monitor work on top
of IQ mode, and can run at the same time. If you change something while it runs,
*Apply changes* appears. In the tab, each row is one group of settings, with its name on the left.

The cards on the left are always in view:

- **Frequency**: what you hear while you listen, or else the centre of the span. Type another
    one, or step with − and +. While you listen, that is one channel; the span moves only
    if it has to.
- **Gain**: LNA, VGA, the RF amplifier and antenna power.
- **Signal level**: whether that is right, in IQ mode.
- **Reception**: what is running, and whether all of it gets through, from the HackRF to the
    bridge and from there to your speakers. Look here first if the sound has holes.

Click a card's title to minimize it. The button at the top left hides all of them.

Above the plot, *Plots*, *Packets*, *Runs*, *Transmit* and *Settings* choose what the large part shows.
Markers, signals, stations, packets and console share the panel at the bottom, which is one row high
until you open it. Right-click the spectrum to listen there, to centre IQ there or
to place a marker. Before you connect, the plot area shows how to get started.

Drag the line between two plots to give one of them more room, for example the spectrum over the
waterfall. Drag the bar under the plots to make all of them taller. Each choice of windows keeps its
own sizes.
If they no longer fit, they scroll, and the tabs, the button and the bottom panel stay in
view. Double-click a line or the bar for the usual size.

## Scan and IQ

- **Scan** — `hackrf_sweep` over any span with 21 band presets, from
    shortwave to 6 GHz, and bin width. Edges snap outward
    to whole MHz.
- **IQ** — `hackrf_transfer -r -` at a centre frequency and sample rate
    (2–20 Msps), with the FFT size and averaging done in the bridge.
- **Short signals** — usually a frame shows a few thousand samples and skips the
    rest, which at 8 MHz is about 99 of 100: a short burst is mostly missed. With *Each frame is:
    the highest, for short signals* the bridge looks at every sample and keeps the highest level
    of each bin. Noise reads 8 to 10 dB higher then, so don't compare levels with the average.
    *Overlap* uses each sample two or four times, so that a burst between two FFTs doesn't look
    weaker; it also makes the average smoother. It costs computing time: the line beside the button
    says if not every sample could be looked at.
- **Window and filter** — *Blackman* shows weak signals beside strong ones,
    *none* is the sharpest. The filter is the board's own, before the converter: a narrow one
    keeps strong neighbours out.

## Listen

- **One channel** — plays one channel through your speakers: FM radio, narrow FM, AM or
    a single sideband, with squelch. It needs no second program and no restart; if the frequency is
    outside the span, IQ mode moves there first. *Listen here* in the right-click menu
    and *Listen to marker 1* pick the kind from the band. *Save this one* keeps a frequency with its name,
    kind and squelch under *Stations* at the bottom, to go back to with one click.
- **Scan a range** — *Start scanning* goes
    through a range and stops at each channel where something is sent. It looks at the
    whole span at once, so empty channels cost no time; a range wider than the span is
    done in parts. *Saved stations* scans only those, and *Always pass by* keeps scans from stopping
    at a channel again.
- **Save as WAV** — writes the last minute you heard to the
    recordings folder. *Settings*, *Sound and packets*, keeps up to 30 minutes; each takes 6 MB of
    memory, or 12 in stereo.
- **Stereo** — for FM radio, when *Stereo* is ticked and the station's signal is clean; the line
    under the fields says so. A weaker one fades to mono, which has much less noise.
- **Single sideband** — voice on the amateur bands below 30 MHz: *lower* below 10 MHz, *upper*
    above. The frequency is where the carrier would be, and 50 Hz off already sounds odd: turn it
    with the arrow keys (100 Hz each), and set the clock correction under *Settings*,
    *Accuracy*. Scans can't stop at a sideband. The HackRF is not very sensitive down there: use a
    long antenna.
- **Station names** — in *Listen*, FM stations that send them (RDS) show their name
    and often what is playing. It takes a few seconds and a clear signal.

## Monitor

Lists what is sent in the span, live or from a recording:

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

**Take turns:** the HackRF decodes one thing at a time, but it can go from one to the
next: Wi-Fi 1, 6 and 11 for ten seconds each, then Bluetooth, then key fobs. Choose a
ready-made round or add your own turns. Moving takes about a second, and what is sent
while it is elsewhere is missed. The Packets tab has all of it in one list, and each kind
keeps one log file.

**Filter** the list the way Wireshark does. Plain words search everything. To compare
fields: `channel == 6`, `level > -50`, `name contains "guest"`, `says matches "^WPA"`,
joined by `&&`, `||`, `!` and brackets;
`channel in {1, 6}` is short for two of them. Every value in the *Says* column is a field, with
`_` for spaces; `freq` is in MHz, `width` in kHz, `length` in ms. Or right-click a value.

**Repeats:** each packet shows how often it has been seen. *Repeats as one* lists each
only once, *By sender* adds up what is known of each.

**The log:** everything found is also written to `monitor-….csv` in the recordings
folder, with those counts. The page holds the newest 50,000 (more in *Settings*); the
file has no such limit. It holds addresses of devices around you, so look through it before
you share it. *Settings* turns it off.

Save what is listed as CSV, or for BLE and Wi-Fi as a PCAP file for Wireshark.

## Packets

Beside *Plots*. It is the large version of the Monitor's list, with everything collected so far in
one place, whatever the protocol:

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
    In a CSV, an apostrophe goes before text that a spreadsheet would run as a formula. To have
    everything exactly as received, for a script, untick *Make CSV files safe for spreadsheets*
    on the *Settings* tab.
- *Saved* keeps filters under a name. Give one a colour and it marks the packets that fit,
    whatever else you filter on.
- Name a sender, *my phone* or *neighbour's router*, and the name stands wherever the
    address did. Names stay in this browser. Phones change their Bluetooth address every few
    minutes, so a name helps with things that keep theirs.
- *Live ▾* opens a log file from an earlier day in the same tab, or a CSV or JSON from
    this page that somebody sent you. Of a very large one it reads the newest part.

The log at the bottom stays, and makes room while this tab is open.

## Finding things

- **Signals** — a tab at the bottom that lists everything standing out of the noise while a
    scan or IQ runs: where, how wide, how strong, how much of the time it is on, when it was
    last heard and what usually lives there. It stays listed when it goes quiet or you look
    elsewhere. From each row you can listen, centre IQ beside it, or decode it with what
    could be there.
    *Save* keeps it under *Stations*, and *Hide saved* leaves only what you don't know yet.
- **Baselines** — *Take a baseline* on the Scan or IQ tab remembers for ten seconds what is
    usual. Choose it later under *Compare with*, and whatever is new is marked in the plot
    and in *Signals*. It counts only with the same gains and bin width; *Use its settings*
    brings them back. The newest twelve are kept in this browser.
- **Bands** — names over the spectrum of what usually lives there, for the United
    States or Europe (choose in *Settings*). Point at the plot to read what you may
    see. They are in `web/bands.json`; corrections are welcome.
- **Markers** — up to six; peak and top-4 finders; interpolated peak
    frequency, −3 dB bandwidth, band power between markers 1 and 2; *Tune IQ
    to marker 1* switches to IQ mode centred on it.

## The plots

- **Windows** — one plot, spectrum over waterfall on the same frequency axis,
    two or four.
- **Views** — spectrum (with the median as a dashed noise-floor
    line and the DC bin marked in IQ mode), waterfall, IQ time (I and Q as
    int8, mean power, clipping count), constellation (log-density histogram
    with rings at 32/64/96/127).
- **One channel from close by** — three more views, in IQ mode. Right-click a signal in the
    spectrum and choose *Look at this channel closely*, or type its frequency over the plots.
    *The one I hear* follows what you listen to.
    - *Channel*: its own spectrum, 1024 bins over about twice its width, so a 12.5 kHz channel
        shows details of some 40 Hz.
    - *Eye*: pieces of the demodulated signal, two symbols long, drawn over each other. If the
        bits are clean, there is a clear opening in the middle; noise, a wrong width or a
        neighbour closes it. The symbol rate is found by itself, down to about 14 dB of signal
        over noise, or you type it. For FSK, GFSK and MSK (*frequency*) and on-off keying
        (*strength*). Not for PSK and QAM.
    - *Modulation*: the constellation of BPSK, QPSK, π/4-DQPSK, 8-PSK and 16 to 256-QAM, with crosses
        where the points should be. Choose the modulation and the transmitter's roll-off; the symbol
        rate is found if you leave it empty. The channel must be a third wider than the symbol rate.
        *EVM* is how far the symbols are off: the noise alone gives 3% at 30 dB of signal to noise
        and 10% at 20 dB. *MER* is the same in dB. Without a clear constellation it gives no number.
        For what differs only in the frequency, such as FSK and GFSK, use *Eye*.
    - *Adjacent*: the power in the channel and in two channels to each side, in dB against it (dBc).
        The receiver has noise and mixing products of its own, which put a limit on what can be seen:
        repeat it with 10 dB less gain, and what comes from the transmitter stays the same.
        *Channel*, *Eye*, *Modulation* and *Adjacent* look at the same channel. Of the last three
        one at a time can be open.
    - *Sound*: what you hear, over the last 5 ms to 10 s, with left and right if it is stereo.
- **Trace math on the page** — max hold, min hold, power average, Hold.
- **Hide the DC spike** — in the plots, without a restart. Recordings keep it.

## Gains and antenna power

- **Gains** — LNA (8 dB steps), VGA (2 dB steps), and an RF amplifier that adds about
    11 dB. The page takes the nearest step that the board has.
- **Signal health** — in IQ mode, whether the level is too low, too high or
    right, how much of the converter's range it uses, and what to change.
- **Auto gain** — tries LNA and VGA settings and keeps the best. The board
    restarts for each try, so it can take half a minute. It never touches the RF
    amplifier, and leaves your gains alone when nothing stands out.
- **Antenna power** — 3.0 to 3.3 V DC on the antenna connector, at most 50 mA, for an active
    antenna or an amplifier at the antenna. It is off each time the page opens, and the page asks
    before it switches it on: some antennas are a short circuit for DC, and other equipment can
    be damaged. It is on only while the board receives, and the top bar says so all that time;
    a click there stops both. It is never saved in a setup and never on while transmitting. If a
    HackRF tool dies, the bridge switches the power off itself; if it can't, a red number
    on the *Console* says so. Then unplug the board to be sure.

## Levels and accuracy

The HackRF is not a calibrated instrument, and levels depend on the gains. The two modes also use
different scales, so don't compare one with the other:

- **IQ mode** is in dBFS: a tone that fills the 8-bit range reads 0.
- **Scan mode** is in dB on `hackrf_sweep`'s own scale.

The unit is on the axis, in the markers table and in every export. Under *Settings*, *Accuracy*, there
are two corrections:

- **Clock correction** — a HackRF's clock is off by some millionths (ppm),
    so everything shows up a little too high or low. Type the frequency of a station you know,
    press *Measure*, then *Correct for it*. It is as good as the station: try a few, or a steady
    carrier. It belongs to one board; measure again if you change boards.
- **Levels in dBm** — put marker 1 on a carrier whose strength you know, from a signal
    generator for example, and type that strength. IQ levels are then shown in dBm for all
    gains, as long as the antenna power is as it was. Expect a few dB of error. The squelch, the Monitor and scans stay as they were.

## Recording

- **Recording** — *● Record*, *■ Stop* and *Download* at the top of the page.
    In IQ mode every raw sample goes into a file on your computer, with a time
    limit and the size shown first; *Download* packs it as one `.sigmf` archive
    (up to 2 GB; larger files are still in the recordings folder). In Scan mode
    the page records the frames it shows: frame log or waterfall CSV, or JSON.
- **Play a recording** — the *Recording* tab lists the recordings folder. Press
    *Play*, and every view works on the recording, as do Listen and the Monitor, with
    no board plugged in. Drag the slider to move in it. To play a file from somewhere
    else, copy the `.iq` and its `.sigmf-meta` into the folder.
- **Replay** — `uv run hackrf-web --replay FILE.iq` plays a recording over and over
    in place of the board, with every view. The `.sigmf-meta` file has to be beside
    it, as in the recordings folder.
- **Export** — frame CSV, a picture of every window (PNG), snapshot CSV (int8
    I,Q rows).

### Label parts of a recording

*Labels*, beside a recording, opens its small waterfall. Drag a box over a part, type a name and press
*Add label*. *All frequencies* labels the time only. The labels are SigMF annotations in the
recording's own `.sigmf-meta` file: other SigMF programs show them, and this page shows theirs. On the
*Transmit* tab *Labelled part* chooses the time and the channel of one.

### Record when something is sent

On the *Recording* tab, while IQ runs: type a channel and press *Wait for a signal*. It measures the
noise for half a second. Then each signal that is stronger than that by *Above the noise* gives a file,
from a moment before it began until it has been quiet for a while, with a label where the signal is.

- Set the channel as wide as the signal. A wider one has more noise in it.
- If noise starts it, raise *Above the noise*; if it misses weak signals, lower it.
- What is there all the time when you start counts as noise. It is noticed when it ends.
- *Files, at most*, *Each at most* and *Wait at most* end it. The page may be closed meanwhile.

## Doing it again

- **Experiment** — the first section of *Settings*. Write down what you are doing and what is connected:
    antenna, cable, attenuator. That goes into every recording, WAV, monitor log, CSV and picture,
    with all settings, the board, the versions and how good the signal was. *Settings from a
    file…* opens any of these, shows what is different now, and sets everything the same again.
    In the list of recordings, the button is *Settings*. If you share files, know that the
    board's serial number and your notes are in them; both can be switched off.
    A CSV has it in its last line, which starts with `#`. pandas skips that with
    `read_csv(…, comment="#")`.
- **Python** — the button on the card makes a script of what the tab is set to, for hackrfpy
    and sdr_dsp. `uv run hackrf-scan.py` runs it. The *About* page has more.

## Runs

The *Runs* tab does a thing several times. The bridge does it by itself: you can close the page,
and connect again later to see how far it is. Nothing else can use the board meanwhile, and *Stop
the run* on the card ends it.

- **Timed recordings** — the same recording several times, in files that end in `-run01`,
    `-run02` and so on. *From start to start* is the time between two beginnings; 0 makes them one
    right after the other. The board stays on in between, so that it doesn't warm up anew each
    time. The list says if one began late or if samples were lost.
- **One setting in steps** — changes the frequency, the LNA or VGA gain, the sample rate or the
    analog filter, and measures a channel at each step: the signal in it, the noise that a channel
    of that width has beside it, and how far the signal is above that noise. *Range* is the
    highest sample; *clipped* means that the step had too much gain. You get a table, two plots
    and a CSV file in the recordings folder.
- **Settings** — all else is as on the IQ tab and the gain card, with the clock correction. The
    board restarts at each step, which takes about a second; *Settle* waits some more. A run never
    switches the RF amplifier or the antenna power by itself.
- **Compare two files** — draws two saved traces, or two runs in steps, over each other, and says
    how far apart they are. Below are the settings that differ. That part also works with
    recordings, WAVs, logs and pictures. *What is on screen* takes the current trace. Files with
    many frames count as their average.

To repeat a run, choose one of its files under *Settings from a file…* on the *Settings* tab.

## Transmit

Off until you tick *Enable transmit*. That counts for the one page you tick it on, and ends when you
untick it, disconnect or close the page.

*RF output*, at the top, is what you set once: the transmitter, what is on the antenna port, and the
limits. Then *Choose* a signal, *Set up*, and *Check and send*. The *Sequence*, for several signals in a
row, is in there, too.

- **Receiving** — the board does one or the other. *Stop receiving* is under the tick, and *Resume*
    starts the same scan, IQ, listening or monitoring again afterwards.
- **Antenna port** — a load, a cable or an antenna. For a cable, type the attenuation and compare what
    arrives with what the receiver stands: a HackRF One sends up to 15 dBm, depending on the
    frequency, and its input is rated for -5 dBm. So 20 dB of attenuation is the least between two of
    them, and 30 dB leaves some margin. The page can't measure any of this.
- **Signals** — each has a line on what it measures, and *On the receiver* says what to expect there:
    - *Carrier*: frequency offset, level, the loss of a cable.
    - *Narrow FM* and *AM*, with a steady tone: a receiver's audio, squelch and gain control.
    - *GFSK, PRBS9*: a known bit sequence, to count bit errors.
    - *Sweep*: from start to stop, up to 16 MHz, for the response of a filter, cable, amplifier or
        antenna. Type both ends, or drag them. The receiver needs *Max hold*.
    - *Two tones*: whether an amplifier is linear.
    - *Morse*: station identification.
    - *FM station*: stereo with a tone on each side, a station name and a text (RDS).
    - *APRS packet*, *LoRa packet* and *Bluetooth name*: packets that the *Monitor* of another
        HackRF can read again. The APRS packet needs a call sign, and a licence on the amateur bands.
    - *Sound*: a WAV file from the recordings folder as narrow FM, FM radio, AM or single sideband,
        with a CTCSS tone if the receiver needs one.
    - *Recording*: see [below](#send-a-recording).
    - *Custom*: 17 kinds of digital modulation from OOK to 256-QAM, OFDM, noise with or without a
        notch, combs of carriers, pulses, FM and AM, with all parameters.
- **Bad conditions** — adds noise, a frequency error, fading or an interfering carrier to any signal,
    to see when a receiver gives up. Signal to noise counts in the band the signal is in.
- **More settings** — the sample rate is chosen to fit. *Offset* moves the signal away from the
    carrier that every HackRF leaks at the frequency it is tuned to. *Pause* is silence between
    repeats.
- **Check and send** — what would go out: its spectrum, range, width, band and level, and whether the limits
    allow it. It is made anew each time you change something, and nothing goes on air for that. What
    it shows is exactly what is sent.
- **Transmit** — starts at once, for the time on the button, or once. *Stop* takes the button's place,
    and *ON AIR · Stop* is in the top bar whatever you look at. It also ends when you untick the
    box, close the page or end the bridge.
- **Limits** — *Edit* chooses the bands, the highest gain, whether the amplifier may be used, and the
    longest time. The bridge checks them, for every page. Lines in `bridge/.env` do the same, and no
    page can go beyond those: useful for a lab that several people use. The longest time is 30 s until
    you start the bridge with another one, up to 600 s: `--tx-max-seconds 120`, or
    `HACKRF_WEB_TX_MAX_SECONDS` in `bridge/.env`. Frequencies of aircraft, distress calls, ship
    positions (AIS) and satellite navigation are refused, also if only the leaked carrier would be
    there. Only `HACKRF_WEB_TX_ANYWHERE=yes` in `bridge/.env` changes that, for a shielded room.
- **Sequence** — several signals, one after another, each with its own frequency, level and time.
    *Add to sequence*, under *Transmit*, adds the signal you have just checked. *or add it in steps*
    adds it many times with one thing changed: the frequency, a level or the noise. That also makes a
    sweep wider than 16 MHz. Click a signal in the list to have it back in *Set up*; the button then
    says *Update signal 2*. A call sign under *Morse identification* is sent at the end. All of it is
    checked against the limits before the first one goes out; the longest time counts for all of them
    together.
- **The log** — `transmit-log.csv` in the recordings folder has every transmission: when, where,
    what, how strong, how long and how it ended.

### Send a recording

*Transmit this*, beside a recording on the *Recording* tab, opens it here.

- **The part** — the small waterfall shows all of the file. Drag a box over what you want, or type
    *From* and *Length*. *Labelled part* takes one that has a [label](#label-parts-of-a-recording).
- **One channel** — tick *Send only one channel of it*, and the box chooses the frequencies, too.
    Everything beside it is filtered out. Without it a recording goes out with everything that was
    in the span.
- **Another frequency** — type it. Until you do, it is the one it was recorded at.
- **Level and ends** — *Set its peak* brings a weak recording up. *Fade the ends* and *Pause between*
    are under *More settings*. *Remove the centre spike* is on, because the receiver's own would be
    sent, too.
- **In this recording** — what the decoders recognise. It is there to tell you what you are about to
    send, and decides nothing: they know only some kinds of signal, so there can be more in it.

Files of other programs work after *Bring in a file from another program* on the *Recording* tab:
RTL-SDR (`.cu8`), HackRF (`.cs8`), 16 bit (`.cs16`), GNU Radio (`.cf32`, `.cfile`) and WAV with I and
Q. Put them into the recordings folder first.

There are no generators for the messages of aircraft, ships, emergency or weather services, for
satellite navigation, pagers or key fobs, nor for jamming.

HackRF One has not been tested for compliance with transmission rules. On an antenna, operating it
legally is up to you: the band, the power and the licence.

`--allow-tx` starts the bridge with transmit enabled; `--no-tx` makes it impossible. It is not
available on macOS, where nothing would end a transmission if the bridge were killed.

## Everything else

- **More than one HackRF** — a picker appears above the gains. `--serial`
    chooses one at the start.
- **Settings** — the last tab. The list on its left goes to a section. It works before you connect,
    too: colours, levels, how far back the waterfall goes, region, snapshots, the packet log.
- **Setups** — save the settings and everything typed into the tabs under a name, or as a
    JSON file for another computer. The bridge's token, transmitting, the RF amplifier, antenna power and
    what pagers say are never part of it.
- **Light and dark** — follows your computer until you press the button at the
    top right.
- **Bridge and diagnostics** — under *Settings*: *Run preflight* (tools, board, firmware, disk),
    *Detect board*, and a report to attach to an issue.
- **Console** — every call and reply, and what the bridge reports. Type
    `method.name {json}` to call the bridge directly. Minimized until you open it;
    a red number means something went wrong. The About page has examples.
- **About** — quick start, how to use the page and the console, and links to the
    documentation.
