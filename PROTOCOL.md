# The bridge protocol

The contract between the page (`web/js/device/`) and the bridge (`bridge/`).
Everything down to [Planned](#planned) exists and works as written in
hackrf-web 0.3.0.dev0. `hello.protocol` is 1; `hello.features` says what the
bridge at the other end can do.

The bridge is a small Python program on the computer the HackRF is plugged
into. It reaches the board through
[hackrfpy](https://github.com/LC-Linkous/hackRF_python), which runs the
`hackrf-tools` programs, and it does its signal math with
[sdr_dsp](https://github.com/LC-Linkous/sdr_dsp_python).

```
  page ──── WebSocket ws://127.0.0.1:8765/?token=… ────► bridge ──► hackrfpy ──► hackrf_sweep
       ◄─── JSON replies, JSON events, binary frames ────    │               ──► hackrf_transfer
                                                             └──► sdr_dsp  (spectrum, health, DC)
```

## Transport

- The bridge listens on `127.0.0.1` only. The port is 8765 unless `--port`
  says otherwise.
- A **token** is made at each launch. The page sends it as the `token` query
  parameter; anything else gets HTTP 401. The bridge opens the page with
  `#bridge=127.0.0.1:8765&token=…`; browsers never send that part of an
  address to a server.
- A browser also has to come from an accepted **origin**: any page
  served from this computer over http, or one named with `--page`, `--hosted` or
  `--allow-origin`. Others get HTTP 403, and so does a request whose `Host` is
  not this computer. Programs that send no `Origin` need only the token.
- `GET /` serves the page. `GET /healthz` answers
  `{ "tool", "version", "protocol" }` and nothing about the board or transmit.
- A page may send messages of up to 64 KiB. Binary frames can be large (4 bytes
  per bin, and a very wide sweep has hundreds of thousands of bins).

## Messages

Text frames are JSON, in three shapes:

```jsonc
{ "id": 7, "method": "session.start", "params": { … } }                        // call, from the page
{ "id": 7, "result": { … } }                                                   // reply
{ "id": 7, "error": { "code": "device_busy", "message": "…", "detail": null } }
{ "event": "session", "data": { "state": "sweep", … } }                        // event
```

`id` is any JSON value; it comes back unchanged. A message that can't be read
is answered with `bad_request` and `id: null`.

**Order.** Starts and stops take effect in the order they are sent, so a stop
always ends a start sent before it. Replies can come back in another order: a
slow call does not hold up a quick one. Match them by `id`.

**Values are checked, not converted.** `"5"` is not a number, `"false"` is not
a switch, and a value out of range is refused with `bad_request`. Leaving a
value out gives its default, where the tables below name one.

**Waiting calls.** One page may have 32 calls waiting for a reply. More are
refused with `busy`, except stops, which always get through.

| Error code | Meaning |
|---|---|
| `bad_request` | unknown method, or a value that is missing or not allowed |
| `not_allowed` | transmit while it is locked, or without `confirm: true` |
| `busy` | the call needs an idle bridge and a session is running, or the other way round |
| `device_busy` | another program is using the HackRF |
| `device_missing` | no board found, or it went away |
| `device_unresponsive` | no data within 30 s, or a process that would not end |
| `unsupported` | not possible with what this bridge is running on (a replayed recording) |
| `environment` | tools missing, disk full, folder not writable |
| `internal` | a bug; please report it |

## Binary frames

A 4-byte little-endian `uint32` with the header's length, the header as UTF-8
JSON, then the payload.

**Spectrum**, payload `Float32Array[points]`, one level per bin in ascending
frequency:

```jsonc
{ "kind": "spectrum", "seq": 120, "t": 1760731200.123,
  "start": 94098046.875, "stop": 102098046.875, "points": 2048, "bin_width": 3906.25,
  "unit": "dBFS",           // see Units
  "level_unit": "dBFS",     // the 0.1 name; always "dBFS". Read `unit`
  "mode": "iq", "settings": { … },
  "dropped": 0,             // passes or blocks not shown since the session began
  "rbw": 5859.375,          // Hz, IQ mode only
  "tuned_offset": 0,        // IQ mode only; always 0 for now
  "dc_removed": false,      // IQ mode only
  "share": 1.0 }            // with detector "peak": the part of the samples it comes from
```

`start` and `stop` are the **outer edges** of the first and last bins, in both
modes. Bin `i` is centred at `start + (i + 0.5) · bin_width`. An FFT's bins are
centred on multiples of the bin width, so in IQ mode the edges sit half a bin
below `center ± sample_rate / 2`, and bin `points / 2` is centred on `center`.

**IQ snapshot**, payload `Int8Array[2 · count]`, interleaved I and Q as the
HackRF sends them:

```jsonc
{ "kind": "iq", "seq": 3, "t": …, "center": 98100000, "sample_rate": 8000000,
  "count": 16384, "mean_dbfs": -18.4,      // the mean power of these samples
  "tuned_offset": 0, "settings": { … } }
```

**A channel from close by** (`zoom.start`), payload `Float32Array[points]`, its spectrum in dBFS per
bin, and then `Float32Array[eye.count]`, a piece of the demodulated wave: Hz beside `freq` for
`"fm"`, the strength for `"am"`:

```jsonc
{ "kind": "zoom", "seq": 7, "t": …, "freq": 915200000, "width": 100000, "wave": "fm",
  "start": 915150000, "stop": 915250000, "points": 512, "rbw": 293, "power": -41.3,
  "sample_rate": 200000, "lost": 0,
  // null if no symbol clock is found. Sample i is at i / per_symbol + first symbols;
  // levels change at whole numbers, and are steady halfway between
  "eye": { "symbol_rate": 20000, "found": true, "per_symbol": 20, "first": 0.36,
           "symbols": 93, "clear": 24.1, "count": 1860 },
  // only for "iq", null without a clock; the wave is then min(1500, count) symbols, I and Q
  "points_iq": { "modulation": "qpsk", "evm": 0.043, "peak": 0.19, "mer": 27.3, "offset": 12.1,
                 "symbol_rate": 20000, "found": true, "count": 3990, "used": 4, "points": 4,
                 "locked": true },
  // only with `spacing`; the spectrum then holds the neighbours, too
  "beside": { "main": -14.3, "beside": [-71.2, -58.4, -57.9, -70.8], "spacing": 50000 } }
```

`evm` is the root mean square of the errors against that of the ideal points (0.043 is 4.3%), after
a filter with the transmitter's roll-off and with the phase followed; `peak` the largest error, `mer`
the same as `evm` in dB. `locked` is false if the symbols don't sit on that modulation's points, if
most of the power is a carrier, or if the frequency found is not the middle of the signal: then
`evm`, `offset` and a `symbol_rate` that was found say nothing. `offset` is in Hz beside `freq`.
`power` is what is inside `width`, without the neighbours. `main` is the power in the channel in dBFS and
`beside` that of the second and first channel below and the first and second above, each as wide as
the channel, in dB against it; `null` for one that is not received.

**Part of a recording or a log**, payload: the bytes as they are in the file:

```jsonc
{ "kind": "file", "offset": 4194304, "bytes": 4194304 }
```

**Sound**, payload `Int16Array[count · channels]`, little-endian; ten a second:

```jsonc
{ "kind": "audio", "seq": 12, "t": …, "sample_rate": 48000, "count": 4800,
  "freq": 98100000, "mode": "wfm",
  "channels": 2,            // left and right take turns then; count is of pairs
  "stereo": true,           // a pilot tone is there, and clean enough to use
  "level": -28.4,           // the channel's power, dBFS
  "open": true,             // false while the squelch keeps it silent
  "lost": 0,
  "station": { "id": "6FD0", "callsign": "WKHK", "name": "Country", "text": "…", "type": "10" } }
```

`station` is what an FM station says about itself (RDS), as far as it is known; `{}`
otherwise. `callsign` is worked out from `id` the way US stations are numbered.

A page that reads too slowly gets the newest spectrum, not a backlog. Replies,
events and snapshots are never skipped, but a page that takes no data at all
for 10 s is disconnected.

### Units

| Mode | `unit` | Meaning |
|---|---|---|
| iq | `dBFS` | power per bin of a windowed FFT; a full-scale complex tone reads 0 |
| sweep | `dB(hackrf_sweep)` | what `hackrf_sweep` prints. Relative, depends on the gains, and not on the same scale as IQ mode |

## Calls

### bridge and device

| Method | Params | Result |
|---|---|---|
| `bridge.ping` | none | `{ t }` |
| `device.preflight` | none | hackrfpy's `preflight()` report, plus `bridge` `{ version, protocol, allow_tx, tx_unlock, fake, source, replay, features, record_dir, selected }`. `selected` is the serial number asked for, or `null` |
| `device.detect` | none | hackrfpy's `detect()`: `found`, `ready`, `count`, `boards[]`, `problem` |
| `device.info` | none | `{ text }`, the output of `hackrf_info` |
| `device.select` | `serial` (text, or `null` for whichever board is found first; required) | `{ serial }`. Every page gets a `board` event |
| `bridge.describe` | none | `{ text }`, the IQ pipeline that is running; empty without one |

`device.*` needs an idle bridge: only one program at a time can use the board.

### session

One session at a time; every change goes through `idle`.

| Method | Params | Notes |
|---|---|---|
| `session.start` | `mode: "sweep"`, `f_min`, `f_max` (Hz, 1 MHz to 6 GHz; 88 and 108 MHz), `bin_width` (Hz, 2445 to 5 MHz; the tool's own), `ppm`, gains | One spectrum per complete pass. Edges move outward to whole MHz, and `hackrf_sweep` may cover more than asked: read `start` and `stop`. A pass with a part missing is counted in `dropped`, not shown |
| `session.start` | `mode: "iq"`, `center` (Hz; 98.1 MHz), `sample_rate` (2 to 20 MHz; 8 MHz), `fft_size` (power of two, 256 to 8192; 2048), `avg` (1 to 16; 4), `detector` (`"average"` of `avg` FFTs, or `"peak"`; `"average"`), `overlap` (0, 50 or 75 percent; 0), `dc` (switch, off), `auto_gain` (switch, off), `window` (`"hann"`, `"hamming"`, `"blackman"`, `"rect"`; `"hann"`), `baseband_bw` (Hz, one of the board's filters, or `null` to fit the rate), `ppm`, `file` and `from` (see [Playing a recording](#playing-a-recording)), gains | One spectrum per 1/`fps` s at most. `dc` removes the centre spike from what is shown, never from a recording. With `peak` a frame is the highest level that each bin had since the frame before, from every sample; `avg` does not count then |
| `session.stop` | none | Ends any session, including a transmission. Forces it after 2 s |
| `session.kill` | none | The same, without the 2 s |
| `session.status` | none | `{ state, mode, settings, seq, fps, dropped, since, recording, audio, monitor, run, health, last_error }` |

Gains are `lna` (0 to 40 dB; 32), `vga` (0 to 62 dB; 28) and `amp` (switch,
off). They are snapped to the board's steps.

`antenna_power` (switch, off; feature `antenna_power`) puts 3.3 V DC on the antenna connector while
the board receives. It has to be asked for in every start, goes off when the session ends, however
it ends, and is ignored for a recording that is played. `settings.antenna_power` says whether it is on.

`ppm` (-100 to 100; 0) is how many millionths the board's clock is too fast. Frequencies in calls
and replies are always the true ones: the board's tuning and sample rate are corrected so that they
are. `hackrf_sweep` takes whole MHz only, so there `start` and `stop` are corrected instead. A
recording that is played needs none.

`session.start` replies `{ state, mode, settings }` once the first data has
arrived, so a missing board is an error, not a start. `settings` always holds
the values in use. A start ended by a stop is answered with `busy`.

**Auto gain.** With `auto_gain: true` the bridge first looks for a good `lna` and
`vga` with sdr_dsp's `search_gain`: it opens the board some 10 to 25 times, which
can take half a minute. A `gain` event names each try, and `session.stop` breaks it off.
`amp` is used as given, never changed. The reply comes when the session has
begun; `settings.auto_gain` is then `{ status, lna, vga, counts, signal_db, tries }`
(`null` otherwise):

| `status` | Meaning |
|---|---|
| `ok` | something stands out, and it fills the converter well |
| `too_weak` | something is there, but even the most gain leaves it small |
| `clipping` | too strong even with the least gain |
| `nothing` | nothing stands out of the noise, or the signal is as wide as the span. The gains asked for are used |

`signal_db` is how far the strongest signal stood above the noise, `counts` the
peak out of 128.

`health` is `null` or sdr_dsp's `capture_health` for the last 262,144 samples, with
`arriving` added: how much of what the board receives reaches the bridge, 1 for all of it,
`null` until that is known. It is renewed every 2 s in IQ mode: `peak_dbfs`,
`adc_counts`, `clip_fraction`,
`dc_offset`, `dc_ratio`, `verdict`, `reasons[]`, `ok`. `null` in a field means
not known. A `stuck_dc` verdict at low `adc_counts` (below about 20) usually
means too little gain.

| State | Running | Entered by |
|---|---|---|
| `idle` | nothing | start-up, a stop, any failure |
| `sweep` | `hackrf_sweep` | `session.start` with `mode: "sweep"` |
| `iq` | `hackrf_transfer -r` | `session.start` with `mode: "iq"` |
| `tx` | `hackrf_transfer -c` or `-t` | `tx.tone`, `tx.send` |

### run

A run needs an idle session. It goes on without a page. Until it ends, only it can start a session:
other calls that need the board are answered with `busy`. `session.stop` and `session.kill` end it, too.

| Method | Params | Result |
|---|---|---|
| `run.start` | `kind`, `iq` (what `session.start` takes for IQ mode, without `auto_gain` and `file`), `seconds`, `settle` (s after each start of the board, 0 to 60; 0.5), `wait` (s before it begins, up to 86,400; 0), [`details`](#details), and what is below | At once, as `run.status`. Everything is checked first |
| `run.stop` | none | As `run.status`, once the board is free |
| `run.status` | none | `{ on: false }` if there was none. Else `{ on, kind, n, of, phase, until, began, rows, seconds, settle }`, the params below, `path` of the CSV, and at the end `ended`: `"done"`, `"stopped"` or what went wrong |

| `kind` | Params | `rows` |
|---|---|---|
| `record` | `seconds` (0.01 to 3600, required), `count` (1 to 1000; 5), `every` (s from start to start; 0 for one right after the other) | `{ name, t, late, seconds, arriving }`: the file, when it began, how many seconds late, how long it is, and the share of samples that arrived |
| `steps` | `vary` (`freq`, `lna`, `vga`, `sample_rate`, `baseband_bw`), `values` (1 to 200 of them), `freq` (Hz, the channel to measure), `width` (Hz; 200 kHz), `seconds` (0.05 to 60; 1) | `{ value, t, level, noise, snr, peak, clipped }` |

`phase` is `waiting`, `starting`, `settling`, `recording` or `measuring`, and `until` the time when it
should be over. In `steps` the bridge chooses the centre itself, beside the channel. `level` is the
power in the channel in dBFS and `noise` what a channel of that width holds elsewhere in the span.
`snr` is the signal without the noise in it, in dB above the noise; `null` if there is no clear one.
`peak` is the highest sample (up to 128), `clipped` the share of samples at the end of the range. The
CSV has the same, with the details in its last line. Recordings have `run: { n, of, every, seconds }`
in their details.

### iq and record

`iq.dc`, `iq.snapshot`, `iq.offset` and `record.start` need a running IQ session. The others are always allowed.

| Method | Params | Notes |
|---|---|---|
| `iq.dc` | `on` (switch, required) | DC removal on or off without a restart: `{ dc_removed }`. Each spectrum says whether it was on |
| `iq.snapshot` | `count` (256 to 65536; 16384) | A binary frame with the newest samples, then the reply `{ "binary": true }` |
| `iq.offset` | `freq` (Hz, required), `kind` (`"fm"` a broadcast station, `"carrier"`; `"fm"`) | Listens for two seconds to a signal that should be at `freq`: `{ freq, offset, ppm }`. `offset` is how many Hz higher it shows up, `ppm` the clock correction that would make it right. Nothing is changed. It has to lie at least 150 kHz beside the centre; `bad_request` if there is no such signal |
| `record.start` | `max_seconds` (required, up to 3600), [`details`](#details) | Interleaved int8 in `<dir>/hackrf-<stamp>.iq` with a `.sigmf-meta` sidecar. Refused if the disk can't hold it |
| `record.stop` | none | `{ active: false, path, bytes, seconds }`, or only `{ active: false }` when there is none |
| `record.status` | none | `{ active: true, path, bytes, seconds, max_seconds }`, or `{ active: false }` when there is none |
| `record.list` | none | `{ folder, recordings: [{ name, t, bytes, center, sample_rate, seconds, details, title, labels }], others }`, newest first. `details`: does it say what it was made with? `title` is the experiment's name, `labels` how many it has. One that can't be played has a `problem` instead. `others`: `[{ name, bytes, t, format }]`, files that `record.import` or `sound` in `tx.prepare` may be able to use |
| `record.overview` | `name` (one of `record.list`), `from` (s; 0), `seconds` (to the end), `rows` (1 to 600; 300), `bins` (128, 256, 512; 256) | A small waterfall of all of it: a `file` frame with `rows`, `bins`, `from`, `seconds`, `center`, `sample_rate` and `every`, then the reply `{ "binary": true }`. One byte for each level, the first row first and the lowest frequency first: 0 is -127.5 dBFS, 255 is 0 dBFS. `every` is false if only samples of each row were looked at, up to 32 spectra |
| `record.labels` | `name` (one of `record.list`) | `{ labels: [{ id, from, seconds, f_min, f_max, label, comment }] }`: the SigMF annotations in its sidecar, in seconds and Hz. `f_min` and `f_max` are `null` for all frequencies |
| `record.label` | `name`, and `from`, `seconds`, `label` (up to 60 characters), `comment`, `f_min`, `f_max` to add one, or `remove` (its `id`) and `label` to take it away | As `record.labels`, afterwards. What other programs wrote is kept |
| `record.import` | `name` (one of `others`), `center` (Hz, required), `sample_rate` (8000 to 20 MHz; required but for WAV), `format` (`cu8`, `cs8`, `cs16`, `cf32`, `wav`; by its name) | Makes a copy that can be played and sent, `<name>-imported.iq`, at 2 MHz or more: `{ name }`. The original stays as it is |
| `record.details` | `name` (one of `record.list`) | `{ details }`: what that recording was made with, or `{}` |
| `record.meta` | none | The last finished recording: `{ name, path, bytes, meta }`. `meta` is its SigMF sidecar |
| `record.read` | `offset`, `length` (up to 4 MiB) | A `file` frame with that part of the same recording, then the reply `{ "binary": true }`. No other file can be read |
| `log.list` | none | `{ folder, logs: [{ name, decode, t, bytes, writing }] }`: what the monitor wrote, see [the log](#monitor), newest first. `writing`: it is being written now |
| `log.read` | `name` (one of `log.list`), `offset`, `length` (up to 4 MiB) | As `record.read`, from that log |

Recordings hold the raw samples, before DC removal. The sidecar is written with
the first samples and again at the end. Its `hackrf-web:session_overruns` says
how often the board lost samples in that session; it is added when the session
ends, because the board doesn't tell earlier.

### details

`record.start`, `audio.save` and `monitor.start` (with `log`) take `details`: an object of up to
32,768 characters of JSON that says what the file is about. The bridge doesn't look into it, except
for `experiment.name` and `experiment.notes`, which become a recording's `core:description`. It adds
`used`: `{ session, signal, written, versions }`, the settings in use, a part of `health`, and which
hackrf-web, hackrfpy and sdr-dsp. A recording has it in its sidecar as `hackrf-web:details`, a WAV
as its comment (`ICMT`), and a log in a `.json` file of the same name. The page's own is
`{ format: "hackrf-web-details", version: 1, experiment, board, setup, … }`.

### audio

Listening to one channel of the running IQ session. Nothing restarts, and the
spectrum and recordings are not affected.

| Method | Params | Notes |
|---|---|---|
| `audio.start` | `freq` (Hz, required), `mode` (`"wfm"` broadcast FM, `"nfm"` narrow FM, `"am"`, `"usb"` and `"lsb"` single sideband with `freq` where its carrier would be; `"wfm"`), `stereo` (switch, off. For `wfm` only), `squelch` (dBFS, -140 to 0, or `null` for none), `deemphasis_us` (75; 50 in Europe. For `wfm` only), `keep` (s, 1 to 1800; 60): how far back `audio.save` can reach, 6 MB a minute, 12 in stereo | Replies as `audio.status` would. Calling it again changes the channel, or only `keep` or the squelch without a break. `bad_request` if the channel is not inside the span, `busy` if another page is listening |
| `audio.scan` | `f_min`, `f_max`, `step` (Hz), or `freqs`: a list of channels in Hz; `stay` (s, 0 to 3600; 5), `mode` (not a sideband), `stereo`, `squelch`, `deemphasis_us`, `keep` | Goes from one active channel to the next, up to 4000 channels, all inside the span. It leaves a channel after 2 s of quiet, or after `stay` seconds; `stay: 0` waits for the quiet. Without a `squelch`, a channel is active when it is 10 dB above the noise |
| `audio.next` | none | Leaves the channel the scan has stopped on |
| `audio.stop` | none | `{ on: false }` |
| `audio.save` | `seconds` (1 to 1800; 60), [`details`](#details) | Writes the last seconds heard, as far as `keep` reaches, to `<dir>/hackrf-<stamp>-<freq>MHz-<mode>.wav` (`-scan-` in place of the frequency after a scan): `{ path, seconds, bytes }`. Works after listening has stopped too, until it starts again. Changing the channel forgets what was heard |

The page that called `audio.start` gets the sound, as `audio` frames. Listening
ends with the session, or when that page disconnects. The sample rate has to be a
multiple of 250 kHz (`unsupported` otherwise). If the computer is too slow, sound
is lost, not recorded samples: `lost` in the frames counts the blocks.

### trigger

Records only while something is sent on one channel. It needs a running IQ session, ends with it, and
goes on without a page. Not together with `record.start`.

| Method | Params | Result |
|---|---|---|
| `trigger.start` | `freq` (Hz, required), `width` (Hz, 1 kHz to half the sample rate; 25 kHz), `above` (dB above the noise, 3 to 60; 10), `before` (s, 0 to 2; 0.2), `after` (s, 0 to 30; 0.5), `max_seconds` (of each file, 0.1 to 600; 30), `count` (files, 1 to 1000; 20), `within` (s, 1 to 86400; 3600), [`details`](#details) | As `trigger.status` |
| `trigger.status` | none | `{ on: true, recording, recorded, noise, level, learning, lost, seconds_left, … }` with what was asked for, or `{ on: false }`. `noise` and `level` are in dBFS in the channel |
| `trigger.stop` | none | `{ on: false, recorded, why }`; what is being written is kept |

Each file has a label where the signal is. The strength is that of a thousandth of a second, or more
in a narrow channel. The noise is measured for half a second first, and followed while it is quiet.
A signal that goes on for longer than `max_seconds` gives one file; the next waits until it has
ended. A pause shorter than `before` and `after` together does not end a file.

### zoom

One channel from close by, for the page that asks: up to four pages at a time. It needs a running
IQ session and ends with it. Nothing restarts.

| Method | Params | Result |
|---|---|---|
| `zoom.start` | `freq` (Hz, required), `width` (Hz, 1 kHz to half the sample rate; 200 kHz), `kind` (`"fm"` if the bits are in the frequency, `"am"` if in the strength, `"iq"` for a constellation; `"fm"`), `symbol_rate` (a second, or `null` to find it), for `"iq"` `modulation` (`bpsk`, `qpsk`, `pi4dqpsk`, `psk8`, `qam16`, `qam64`, `qam256`; `qpsk`) and `rolloff` (0.05 to 1; 0.35), or `spacing` (Hz between channels) for the power beside it | `{ on: true, … }` with all of these, then `zoom` frames, about six a second, or two with a constellation. Again: another channel |
| `zoom.stop` | none | `{ on: false }` |

### monitor

Lists every burst in the span of the running IQ session, or decodes the packets of
one protocol, for every page.

| Method | Params | Notes |
|---|---|---|
| `monitor.start` | `decode` (`"bursts"` or one of the table below; `"bursts"`), `freq` (Hz, or `null` for the usual one), `width` (125, 250 or 500 kHz, in Hz; 250000) and `sf` (7 to 12, or 0 for any; 0) for LoRa, `text` (switch, off) for pagers: tell what messages say, `f_min` and `f_max` (Hz, or `null`) for bursts: only between them, `log` (switch, off): write everything to a file, `resume` (switch, off): go on with the counts and the file of the last monitor with the same `decode`, for taking turns, `spreadsheet_safe` (switch, on; see [the log](#monitor)), `above` (dB over the noise, 6 to 60; 12), `gap_ms` (0.5 to 500; 5), [`details`](#details) | `{ on: true, decode, above, gap_ms, freq, width, sf, text, f_min, f_max, log, resume, spreadsheet_safe }`. `log` is `null` or `{ path, packets, problem }`. `above` and `gap_ms` are for bursts: pauses shorter than `gap_ms` belong to the burst. Calling it again changes the settings. `bad_request` if what it decodes is not in the span, `unsupported` if the sample rate doesn't suit it |
| `monitor.stop` | none | `{ on: false }` |

A burst is `{ t, freq, width, seconds, level, above, steady }`: when it began, its
centre and width in Hz, its length, its power in dBFS and how far that is above
the noise in dB. A signal that lasts longer than 1 s is told once, with
`steady: true`. The time is measured in steps of 2048 samples (0.26 ms at 8 Msps),
so shorter bursts read as one step and weaker than they are. It says that
something was sent, not what. An event holds at most 200 bursts; `total` counts
all. `lost` counts blocks the computer was too slow for.

| `decode` | What | Needs |
|---|---|---|
| `ble` | Bluetooth Low Energy advertisements, on whichever of 2402, 2426 and 2480 MHz are in the span | 4 MHz or more, in whole MHz |
| `adsb` | aircraft: ADS-B and Mode S at 1090 MHz | 8 MHz or more, in steps of 2 MHz |
| `ais` | ships, on 161.975 and 162.025 MHz | a multiple of 250 kHz |
| `acars` | text messages of aircraft: all known channels within 100 kHz of `freq` (131.5 MHz) | a multiple of 250 kHz |
| `aprs` | amateur radio positions and messages at `freq` (144.39 MHz) | a multiple of 250 kHz |
| `same` | NOAA weather alerts, on all seven channels. Told once, about 5 s after the last of three copies | a multiple of 250 kHz |
| `sonde` | weather balloons of type RS41 at `freq` (403 MHz) | a multiple of 250 kHz |
| `lora` | LoRa packets with an explicit header, at `freq` (906.875 MHz) | a multiple of twice `width` |
| `zigbee` | Zigbee, Thread and other IEEE 802.15.4 frames, on the channel at `freq`, or on all in the span | a multiple of 4 MHz |
| `wifi` | Wi-Fi beacons, 802.11b at 1 and 2 Mbit/s and OFDM at 6 Mbit/s | 20 MHz, with the centre on the channel |
| `fobs` | key fobs (PT2262, EV1527, KeeLoq) and weather sensors, on-off keyed, within 100 kHz of `freq` (the centre) | a multiple of 250 kHz |
| `pager` | POCSAG and FLEX at `freq` (the centre). `facts.length` in place of `facts.says` unless `text` is on | a multiple of 250 kHz |
| `meteor` | pictures from Meteor-M satellites at `freq` (the centre) | a multiple of 250 kHz |

The log is a CSV in the recordings folder, `monitor-<decode>-<date and time>.csv`, a new one
for each `monitor.start`. It appears with the first packet, has also those that did not fit
into an event, and ends when less than 1 GB is free on the disk (`problem` says so). Its
column `facts` is the packet's `facts` as JSON.

With `spreadsheet_safe` an apostrophe goes before a sender, name or message that a spreadsheet
would run as a formula, and before one that already begins with apostrophes and such a character:
take one off to have the original. Without it all text is as received, and one more column at the
end, `as_received`, has `yes` in every row. The CSV files that the page saves work the same way.

A packet also has `seen`: how often the same one has come since `monitor.start`, counting
this one. The same means the same bytes from the same sender; for `wifi`, and where `raw` is
empty, the same words. It is `{ t, type, who, name, info, facts, freq, level, raw }`: when, what the
protocol calls it, the sender's address and name (`""` if unknown), one line of what
it says, the same as an object, the frequency, dBFS, and the bytes in hex
(BLE: from the access address to the checksum, with the whitening undone, plus its
`channel`).
Packets of `meteor` also have `picture`: `{ channel, time, width, pixels }`, 8 lines of
one channel. `pixels` is base64 of 8 · `width` bytes, line after line; `time` is
milliseconds of the satellite's day. Strips come 1231.2 ms apart.
Only packets with a good checksum are told, except weather alerts, which have none:
of their three copies each letter is what most agree on. Fobs and some sensors have
none either: they are told when the same bits came at least twice. `raw` is `""` for
pagers and for rolling codes. `bad` counts the others, where
that is known. Mode S replies
that don't carry a checksum of their own are told only for an aircraft heard in the
last minute.

### tx

Transmitting needs all four: transmit enabled for this page, the call with
`confirm: true`, a duration (or something that is sent once), and that it is within the
[limits](#limits).

| Method | Params | Notes |
|---|---|---|
| `tx.tone` | `freq` (Hz, required), `duration` (s, required, up to `--tx-max-seconds`), `confirm: true`, `sample_rate` (2 MHz), `txvga` (0 to 47; 0), `amplitude` (0 to 127; 64), `amp` (switch, off), `ppm`, [`details`](#details) | From `idle` only. The reply comes once the tone has run for 0.3 s; until then a failure is an error reply |
| `tx.prepare` | `signal`, `file` or `sound`, see below; `amplitude` (1 to 127; 64), `once` (switch, off), `pause` (s of silence before it repeats, 0 to 60; 0), `fade` (s at each end, 0 to 10; 0), `impair` | Makes the samples and says what they are. Nothing is sent. `{ id, sample_rate, seconds, once, pause, made, occupied, from, to, reach, faint, peak, clipped, mean_dbfs, crest, spectrum, iq, center }`. A page has one at a time, beside a sequence; the next call replaces it. One that is still being made then ends with `busy` |
| `tx.identify` | `id` (of this page's last `tx.prepare`, of a `file`) | What the decoders recognise in it: `{ found: [{ decode, at, type, who, name, info, freq }], total, looked, skipped: [{ decode, why }], seconds }`. `found` has 20 at most, `looked` the decoders that fit the frequency it was recorded at, `seconds` how much of it was looked through in the 20 s this may take. Pager messages are not told. It only informs: `tx.send` does not depend on it, and what is not found may still be there |
| `tx.sequence` | `items` (1 to 100 of `{ prepare, freq, seconds, txvga, amp }`; `prepare` as for `tx.prepare`, no `seconds` with `once`), `times` (1 to 100; 1), `gap` (s between them, 0 to 60; 0) | Makes several signals that go out one after another, about a second apart. Nothing is sent. `{ id, times, gap, seconds, items }`. Takes the place of the page's last sequence |
| `tx.send` | `id` (of this page's last `tx.prepare` or `tx.sequence`), `freq` (Hz, required), `duration` (as above; not with `once`), `confirm: true`, `txvga`, `amp`, `ppm`, [`details`](#details) | Sends exactly what was prepared, over and over, or once. Replies like `tx.tone`. A sequence brings `freq`, `duration`, `txvga` and `amp` itself. All of its signals are checked before the first goes out, and the time limit counts for them together, with the 1.5 s that starting takes for each that is sent once. `settings` then has `place`: `[number, of how many]` |
| `tx.limits` | none, or all of `ranges` (list of `[from, to]` in Hz, empty for anywhere), `max_txvga`, `amp` (switch), `max_seconds` | Without parameters: the limits. With them: sets them for every page, and keeps them. Not while transmitting |
| `tx.log` | none | `{ path, sent }`: the file that has every transmission, and the last 20 since the bridge started |
| `tx.stop` | none | Ends the transmission. Does nothing to other sessions, or to a run that waits |
| `tx.enable` | `enabled` (switch, required) | Unlocks or locks transmit for the page that calls it, and only that page. It is locked again when the page disconnects. Locking ends that page's tone |

`signal` is an object with `kind`, `sample_rate` (2 to 20 MHz; 2 MHz), `offset` (Hz beside the
centre; 0) and:

| `kind` | Params |
|---|---|
| `carrier` | none |
| `two_tone` | `spacing` (Hz; 10 kHz) |
| `comb` | `carriers` (2 to 200; 11), `spacing` (Hz; 10 kHz) |
| `pulse` | `length` (s; 0.0001), `period` (s; 0.01) |
| `chirp` | `width` (Hz; 100 kHz), `period` (s, 0.0001 to 2; 0.01) |
| `noise` | `width` (Hz; 100 kHz), `notch` (Hz with nothing in it, in the middle, at least a hundredth of the width; 0) |
| `am` | `tone` (Hz; 1 kHz), `depth` (0.01 to 1; 0.5) |
| `fm` | `tone` (Hz; 1 kHz), `deviation` (Hz; 5 kHz) |
| `digital` | `modulation` (`ook`, `ask4`, `fsk`, `fsk4`, `gfsk`, `gmsk`, `msk`, `bpsk`, `dbpsk`, `qpsk`, `oqpsk`, `dqpsk`, `pi4dqpsk`, `psk8`, `qam16`, `qam64`, `qam256`; `gfsk`), `symbol_rate` (a second; 10,000), `deviation` (Hz, for `fsk`, `fsk4` and `gfsk`; half the symbol rate), `rolloff` (0.05 to 1, for phase and QAM; 0.35), `pattern` (`prbs9`, `prbs15`, bits like `"1011"`, bytes like `"0xA53C"`; `prbs9`) |
| `ofdm` | `width` (Hz; 1 MHz), `carriers` (4 to 256; 52), `modulation` (`qpsk`, `qam16`, `qam64`; `qpsk`) |
| `morse` | `text` (up to 60 characters), `wpm` (5 to 40; 15) |
| `stereo` | `left`, `right` (Hz; 1000, 400), `name` (up to 8 characters), `text` (up to 48): FM radio in stereo, with RDS |
| `aprs` | `call`, `text` (up to 60), `every` (s; 1): a status, without a path |
| `lora` | `text` (up to 60), `sf` (7 to 12; 9), `width` (125, 250 or 500 kHz), `every` (s; 1) |
| `ble` | `text` (a name, up to 20), `channel` (37 to 39; 37), `every` (s; 0.1): an advertisement nothing can connect to |

The last four choose their own `sample_rate`.

`file` is a name from `record.list`, with `from` and `seconds` for a part of it, `remove_dc`
(switch, off), and `amplitude` to bring its highest value to that; without, it stays as it is.
Of a longer part only as much is taken as the time limit allows. `channel` sends only one channel of it: `{ offset, width, to }` in Hz, where `offset` is its middle
beside the recording's centre, and `to` where it goes beside the frequency it is sent at (0).

`sound` is a WAV file in the recordings folder, one of `others`, with `from`, `seconds` (up to 60),
`mode` (`nfm`, `fm`, `am`, `usb`, `lsb`; `nfm`) and `ctcss` (Hz, 60 to 260, only for `nfm`).

`impair` adds bad conditions, for trying out receivers: `snr` (dB, -30 to 60, in the band the signal
is in), `cfo` (Hz the frequency is wrong by), `fading` (Hz, 0.1 to 500: how fast the level comes and
goes), `interferer` (dB against the signal, -60 to 20) with `interferer_offset` (Hz beside the
frequency).

In the reply `made` has the values that were really used, because a signal is one loop and has to
fit: a symbol has a whole number of samples, so 115,200 symbols a second need a `sample_rate` like
2,073,600. A signal that would reach past the sample rate with its `offset` is refused, because it
would come out on the other side. `occupied` is the width in Hz that has 99% of the power, `from` and `to` are its edges beside
the frequency. `reach` is what the limits look at: everything less than 30 dB under the peak, all that
was asked for however weak it is (the ends of a sweep, an interferer), and the centre, where every
HackRF leaks a carrier; or the whole sample rate for a recording without `channel`. `faint` is the
same for 45 dB, and counts for the protected frequencies. `crest` is the peak against the mean while it is on, in dB. `spectrum` is 1024 levels in dBFS, the highest seen in each bin, and `iq` the first
2048 samples. `center` is the frequency where the middle of it was recorded.

#### Limits

`tx.limits` replies `{ ranges, max_txvga, amp, max_seconds, problem, bridge, protected }`. The
first four are what a page has set, `bridge` is the same from `bridge/.env`, and both count.
`protected` is a list of `[from, to, what]` where nothing is sent: aircraft, distress calls, ship
positions and satellite navigation. Only `HACKRF_WEB_TX_ANYWHERE=yes` in `bridge/.env` opens those.
Everything else is answered with `not_allowed`. If the file with the limits is damaged, nothing
is sent until they are set again; `problem` says so.

With `--allow-tx` every page starts unlocked. With `--no-tx`, and on macOS, no
page can be unlocked; `hello.tx_unlock` says which it is.

`duration` is a maximum, counted from launch, so the time on air is a little
shorter. If the board is still busy from receiving, the bridge tries again for
about a second. `settings` holds the values that were sent to the board. On
macOS transmitting is not available: nothing there would end a tone if the bridge
were killed.

## When a page goes away

- A transmission stops at once when the page that started it disconnects.
- With no page left, a sweep or IQ session stops after 10 s. A recording runs
  to its time limit first.
- When the bridge ends, it stops the session before anything else.

## Events

| Event | Data | When |
|---|---|---|
| `hello` | see below | first, once the token is accepted |
| `session` | `{ state, mode, settings, reason? }` | on connecting, and at every change of state. `reason` is `"stopped"` or what went wrong |
| `record` | as `record.status` | at the start, every second, and at the end |
| `device` | `{ status, stderr }` | a session ended by itself. `status` is `"lost"` or `"unresponsive"` |
| `health` | as `health` in `session.status` | every 2 s in IQ mode |
| `gain` | `{ try, lna, vga }` | before each try of the gain search |
| `audio` | `{ on: true, freq, mode, stereo, squelch, deemphasis_us, scan }` or `{ on: false }` | listening started, changed or ended, or a scan has moved; for every page. `scan` is `null` or `{ f_min, f_max, step, stay, channels, passes }` (`step` is `null` for a list); `freq` is `null` while it is between channels. `passes` counts how often it has gone through them all |
| `monitor` | `{ on: true, … }` as `monitor.start` replies, or `{ on: false }` | the monitor started, changed or ended |
| `bursts` | `{ bursts, total, lost }`, with `log` if there is one | at most four times a second, with the bursts that ended since |
| `packets` | `{ packets, total, bad, lost, decode }`, with `log` if there is one | the same, for decoded packets. At most 200 in one event |
| `board` | `{ serial }` | another board was chosen |
| `log` | `{ level, text }` | a line for the page's console |
| `tx` | `{ on, freq, seconds_left, place? }`, then `{ on: false }` | every second while transmitting |
| `trigger` | as `trigger.status`, or `{ on: false, recorded, why }` | every second while it waits, when a file begins or ends, and at the end |
| `run` | as `run.status` | each part of a run begins, and at its end |
| `tx_log` | as `tx.log` | after each transmission |
| `tx_limits` | as `tx.limits` | a page changed them |

```jsonc
// hello
{ "version": "0.3.0.dev0", "protocol": 1, "page_version_expected": "0.3",
  "source": "hackrf",      // "stub" for the simulated board of --fake, "replay" for --replay
  "replay": null,          // with --replay: { name, center, sample_rate, seconds }
  "features": ["iq", "dc", "health", "audio", "scan", "scan_list", "monitor", "resume", "play",
               "details", "ppm", "filter", "window", "peak",
               "stereo", "sideband", "zoom", "overview", "import", "constellation", "adjacent", "labels",
               "ble", "adsb", "ais", "acars", "aprs", "same", "sonde", "lora", "zigbee", "wifi", "pager", "fobs", "meteor",
               "sweep", "record", "trigger", "auto_gain", "select", "runs", "antenna_power",
               "tx", "tx_send", "tx_identify", "tx_sequence", "tx_sound", "tx_impair"],
  "fake": false, "tx_max_seconds": 30,
  "allow_tx": false,       // transmit is on for this page from the start
  "tx_unlock": true }      // tx.enable may switch it on
```

## Playing a recording

`session.start` with `mode: "iq"` and `file`, a name from `record.list`, plays that
recording in place of the board, from the second `from` (0), over and over. No board
is needed. `settings.replay` is then `{ name, center, sample_rate, seconds, from }`
(`null` for a live session). Center and sample rate are the recording's, and `lna`,
`vga` and `amp` are `null`. `record.start` and `auto_gain` are answered with
`unsupported`. Everything else works, and the next start without `file` is live again.

## Without a board: `--replay`

With `--replay FILE.iq` a recording takes the place of the board. It is played at
its own speed, over and over, with a jump where it starts again. An IQ session
uses the recording's centre and sample rate, whatever was asked for, and its
`lna`, `vga` and `amp` are `null`. Sweeps, recording, `auto_gain` and
`device.select` are answered with `unsupported`, and transmitting is not
available. `hello.features` leaves them out.

## Planned

The name `unit: "dBm"` is reserved; no frame has it yet. Writing firmware will not be possible
through any call.

## Versions

- **Protocol** (`hello.protocol`): changes only when an older page could no
  longer work.
- **Bridge** (`hello.version`) and **page** (`APP_VERSION`) carry the same
  number; a test checks that. The page warns when a bridge expects another
  version. To update the bridge: `git pull`, then `uv sync` in `bridge/`.
