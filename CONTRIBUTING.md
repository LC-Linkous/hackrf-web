# Contributing to hackrf-web

There are two ways to contribute: **open an issue** with one of the templates, or 
**send a small pull request that documents what it changes**. 

## Open an issue

[Choose a template](https://github.com/LC-Linkous/hackrf-web/issues/new/choose):

| Template | For |
|---|---|
| **Bridge problem** | the bridge, the board, or a recording or level that is wrong |
| **Decoder report** | a signal that the Monitor missed, read wrongly, or found where there was none |
| **Bug report** | the page itself |
| **Field report** | you tried it with a real board: what worked, and what didn't |
| **Feature request** | something you want to measure or do and can't |

**Leave out what is private:** the bridge's token, addresses of devices around you, what pager
messages say, and raw recordings that have any of these. The diagnostics report holds your board's
serial number and the folder your recordings go to, so look through it before you attach it.

**Wanted most:** reports from a real HackRF One as people try things out. Most everything has been tested
on a real device, but there's a lot of features so it's very possible there's something overlooked or conflicting.
Linux and macOS, firmware other than 2024.02.1, and decoders on signals you
received yourself are missing or not well tested. "It works" is useful too, as a *Field report*.

**A security problem** goes to the maintainer privately: see [SECURITY.md](SECURITY.md).

## Send a pull request

Keep it small: one contained change that can be looked over. For anything larger, or a new feature,
open an issue first, so that we can make sure it'll merge before you put in the work.

Every pull request needs:

- **A description** of what changes, why, and how you tested it. The template asks for this.
- **The documentation that goes with it:** always a line in `CHANGELOG.md`. Also
  [docs/USING.md](docs/USING.md) if someone using the page would notice the change, and
  [PROTOCOL.md](PROTOCOL.md) if the messages between page and bridge change.
- **A test,** if it changes how something behaves. A change to transmitting or antenna power needs
  one that fails without it. A decoder also needs one that shows it finds nothing in noise.

Pull requests that only improve the documentation are welcome too, and need no hardware.

### Run it and check it

You need [uv](https://docs.astral.sh/uv/) and Node 22 or newer, but no HackRF. From `bridge/`:

```sh
uv sync                                  # once, and after every pull
uv run hackrf-web --fake                 # the page and bridge, with a simulated board
uv run pytest && uv run ruff check && uv run mypy
node --test ../tests/page.test.mjs
```

If you changed the page, look at it in light and dark, and run the browser test:

```sh
uv run --with playwright playwright install chromium      # once
uv run --with playwright python ../tests/browser.py
```

[docs/DESIGN.md](docs/DESIGN.md) says where things are in the code and which rules a change has to
keep. For the page, also:

- Text from the bridge goes in with `textContent`, never as HTML.
- Colours come from the CSS variables, and frequencies go through `fmtHz` and its relatives.
- Labels and messages are in sentence case and plain words.