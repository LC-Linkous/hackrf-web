# Contributing to hackrf-web

Thanks for helping. Please read [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) first.

Most of hackrf-web was tested only against simulated hardware (the README says what
was not), so the most useful thing you can send is **evidence from a real HackRF**: that it works with your board,
firmware and operating system, or how it doesn't.

## Ways to contribute

- **Something wrong with a real board** — use the *Bridge problem* template.
  Attach the output of `uv run hackrf-web --doctor` and the file from
  *Settings → Bridge and diagnostics → Download report*. Look through the report first: it holds your
  board's serial number and the folder your recordings go to.
- **It works** — say so too. "Works with firmware X and hackrf-tools Y on Z" is
  useful.
- **Bugs in the page itself** — *Bug report* template.
- **Ideas** — *Feature request* template.
- **Docs** — no hardware needed.
- **Code** — see below.

## The shape of the code

Two programs, one contract (`PROTOCOL.md`). Change the contract first, then
both sides; a test compares it with the server.

- `bridge/src/hackrf_web/` — Python. `server.py` is transport (WebSocket,
  token, origin, HTTP); `params.py` checks what a page sends; `session.py` is
  the state machine; `device.py` is the one thread that touches the board;
  `pipeline.py` decides when sdr_dsp runs; `recorder.py` and `frames.py` write
  files and frames. `stubtools/` stands in for the hackrf-tools programs, so
  `--fake` and the tests run the real hackrfpy.
- The bridge orchestrates. Talking to the board is
  [hackrfpy](https://github.com/LC-Linkous/hackRF_python)'s job and signal math
  is mostly [sdr_dsp](https://github.com/LC-Linkous/sdr_dsp_python)'s
  (`docs/DESIGN.md` says why; `bridge/tests/test_layering.py` enforces it).
- `web/js/device/` — the page's view of the bridge. `bridge-link.js` is
  transport; `hackrf.js` names its methods after hackrfpy's; `demo-link.js`
  replays recorded frames with the same surface.
- `web/js/plot/`, `web/js/ui/`, `web/css/` — drawing and controls. Nothing in there knows
  about the page as a whole.
- `web/js/app/` — the page itself, one file for each job: `listening.js`, `monitoring.js`,
  `transmit.js` and so on. `state.js` has what they share, and `main.js` puts them together.

To run it without a board, and the checks before a pull request, from `bridge/`:

```sh
uv sync                                  # once, and after every pull
uv run hackrf-web --fake                 # page and bridge, with a simulated board
uv run pytest && uv run ruff check && uv run mypy
node --test ../tests/page.test.mjs       # the page's arithmetic; Node 22 or newer
```

If you changed the page, use all of it in a real browser:

```sh
uv run --with playwright playwright install chromium      # once
uv run --with playwright python ../tests/browser.py
```

To change hackrfpy or sdr_dsp and the bridge together, uncomment the
`[tool.uv.sources]` block in `bridge/pyproject.toml` (it points at sibling checkouts)
and run `uv sync`. Don't commit `uv.lock` in that state.

The Python tests start a real bridge and drive it over the WebSocket; new calls
get a test there. If you change dependencies, commit the updated `uv.lock`.
Page changes also need a look of your own, with `uv run hackrf-web
--fake` and with *Try without hardware*, in light and dark.

**Changes to transmitting** need a test in `bridge/tests/test_transmit.py` or
`test_tx_send.py` that fails without the change; antenna power has `test_antenna_power.py`. The stand-in tools log how they were called, so a
test can check what would have gone to the board.

## Style

- Two-space indent in the page; modules export what they need and nothing
  touches `window`.
- Text from the bridge goes into the page with `textContent`, never as HTML.
- Colours come from the CSS variables. `--trace`, `--maxhold`, `--minhold` and
  `--avg` are the only trace colours.
- Frequencies go through `fmtHz`, `fmtHzTo` or `fmtHzExact`; units come from the
  frame. No raw floats.
- Copy in sentence case, plain words. The audience is someone with a HackRF on
  the desk, not necessarily someone who has read the firmware.

## Commits and pull requests

- One logical change per pull request; name the issue it closes.
- Add a line to `CHANGELOG.md`.

## Releasing

- **The page:** push to `main`. When the `bridge` workflow has passed, the `pages` workflow puts
  `web/` on the site and renders the documents beside it. If a test fails, the site stays as it
  was. In the repository's settings, Pages must have **Source: GitHub Actions**.
- **The bridge** is not published. A release is a tag, and people update with `git pull` and
  `uv sync`. The `bridge` workflow runs the tests on Linux and Windows, and builds the wheel to
  prove that the page gets into it (`tools-sync-page.py`).

For a release:

1. Try it on a real board: scan, record, a transmission into a dummy load that is stopped in every
   way (*Stop*, closing the page, Ctrl-C), and that the antenna power is off after each.
2. Take `.dev0` off the version in `bridge/pyproject.toml` and `web/js/app/state.js`, and in the
   text of `README.md` and `PROTOCOL.md`. Then `uv lock` in `bridge/`.
3. Put the date into `CHANGELOG.md`.
4. Commit, push, and wait until both workflows are green.
5. Tag it: `git tag v0.3.0 && git push origin v0.3.0`. Scripts that the page saves ask for that tag,
   so it has to be there.
6. Set the next version with `.dev0` in the same places.

## License

By contributing, you agree that your contributions are licensed under the
project's **GPL-2.0** license.
