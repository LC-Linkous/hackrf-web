<!-- One logical change per PR, please. -->

## Summary

Closes #

## What this touches

- [ ] Bridge: sessions or the board
- [ ] Bridge: **transmit**
- [ ] Protocol (PROTOCOL.md changed first)
- [ ] Page: plots, markers, export
- [ ] Page: connecting and controls
- [ ] Demo or stand-in tools
- [ ] Docs only

## How it was tested

- [ ] From `bridge/`: `uv run pytest && uv run ruff check && uv run mypy`
- [ ] `node --test tests/page.test.mjs`
- [ ] In a browser with `uv run hackrf-web --fake --local-page`, light **and** dark (page changes)
- [ ] On a real board. Board, firmware, hackrf-tools version and OS:

## Checklist

- [ ] Transmit changes have a test that fails without them
- [ ] Text from the bridge goes in with `textContent`; colours come from the CSS variables
- [ ] No new page dependencies; `uv.lock` committed if the bridge's changed
- [ ] CHANGELOG.md updated

## Notes for reviewers
