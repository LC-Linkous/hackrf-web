"""The page in a real browser, against a bridge with a simulated board. CI runs it.

    cd bridge
    uv run --with playwright playwright install chromium      # once
    uv run --with playwright python ../tests/browser.py

--bridge names another hackrf-web to start; --keep DIR keeps a picture of each step.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import argparse
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from playwright.sync_api import Browser, sync_playwright

WAIT = 20.0             # seconds: a shared CI machine is slow
WEB = Path(__file__).resolve().parents[1] / "web"
steps: list[tuple[str, Callable[..., None]]] = []


def step(f: Callable[..., None]) -> Callable[..., None]:
    steps.append((f.__name__.replace("_", " "), f))
    return f


class Page:
    """One browser window, which also notes what goes wrong in it."""

    def __init__(self, browser: Browser, url: str, width: int = 1366, height: int = 768) -> None:
        self.problems: list[str] = []
        self.p = browser.new_context(viewport={"width": width, "height": height},
                                     accept_downloads=True,
                                     # the page takes the region from it: 915 or 868 MHz
                                     timezone_id="America/New_York").new_page()
        self.p.on("pageerror", lambda e: self.problems.append(f"error: {e}"))
        self.asked: list[str] = []
        self.agree = True

        def answer(d: Any) -> None:
            self.asked.append(d.message)
            d.accept() if self.agree else d.dismiss()

        self.p.on("dialog", answer)
        self.p.on("request", lambda r: self._asked(r.url))
        self.p.goto(url)

    def _asked(self, url: str) -> None:
        if not re.match(r"(https?|ws)://127\.0\.0\.1[:/]|data:|blob:", url):
            self.problems.append(f"asked for something from the internet: {url}")

    def text(self, id: str) -> str:
        return self.p.evaluate("i => document.getElementById(i).textContent", id)

    def seen(self, id: str) -> bool:
        return self.p.locator("#" + id).is_visible()

    def click(self, id: str) -> None:
        self.p.locator("#" + id).click(timeout=WAIT * 1000)

    def fill(self, id: str, value: object) -> None:
        self.p.locator("#" + id).fill(str(value))

    def choose(self, id: str, value: str) -> None:
        self.p.locator("#" + id).select_option(value)

    def until(self, what: str, test: Callable[[], Any]) -> None:
        end = time.monotonic() + WAIT
        while not test():
            if time.monotonic() > end:
                raise AssertionError(f"{what} did not happen. Button: {self.text('runBtn')!r}, "
                                     f"fault: {self.text('faultText')!r}")
            self.p.wait_for_timeout(50)

    def button(self, says: str) -> None:
        self.until(f"the button saying {says!r}", lambda: self.text("runBtn") == says)

    def frames(self) -> None:
        self.until("frames", lambda: re.search(r"\d.*/s", self.text("runStat")))


@step
def connects_and_scans(a: Page) -> None:
    a.until("connecting", lambda: a.seen("plotArea") and "Simulated" in a.text("statusText"))
    assert "token" not in a.p.url                   # it would be in every picture of the window
    a.click("runBtn")
    a.button("Stop scan")
    a.frames()
    a.click("peakBtn")
    a.until("a marker", lambda: a.text("markerCount") == "1")


@step
def has_room_for_every_field(a: Page) -> None:
    # Regression: a style for something else squeezed these to 22 pixels. fill() doesn't mind that
    for tab in ("modeSweep", "modeIq", "tabListen", "tabMonitor", "tabRecord"):
        a.click(tab)
        narrow = a.p.evaluate("""() => [...document.querySelectorAll('#setupForm .field')]
            .map(f => [f, f.querySelector('input, select')])
            .filter(([, e]) => e && !['checkbox', 'radio', 'range'].includes(e.type)
                 && e.checkVisibility())
            .map(([f, e]) => [e.id, f, e]).filter(([, box, e]) => {
                const r = box.getBoundingClientRect(), i = e.getBoundingClientRect(),
                      top = document.elementFromPoint(i.x + i.width / 2, i.y + i.height / 2);
                const seen = i.top > 60 && i.bottom < innerHeight - 60;
                return r.width < 60 || i.right > r.right + 2 || (seen && top !== e);
            }).map(x => x[0])""")
        assert narrow == [], f"{tab}: {narrow}"
    a.click("modeSweep")


@step
def shows_iq_in_four_windows(a: Page) -> None:
    a.click("modeIq")
    a.click("runBtn")
    a.button("Stop IQ")
    a.frames()
    a.p.locator('button[data-layout="4"]').click()
    a.until("a snapshot", lambda: "samples" in a.text("snapStat"))
    a.until("the signal level", lambda: a.text("healthTitle"))
    assert a.p.locator("#panes canvas").count() == 4
    a.p.locator('button[data-layout="1"]').click()


@step
def gives_one_plot_more_room(a: Page) -> None:
    def tall() -> float:
        return float(a.p.evaluate("document.querySelector('.pane').getBoundingClientRect().height"))

    a.p.locator('button[data-layout="sw"]').click()
    line, before = a.p.locator(".divider.row"), tall()
    box = line.bounding_box()
    assert box is not None
    x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    a.p.mouse.move(x, y)
    a.p.mouse.down()
    a.p.mouse.move(x, y + 25)
    a.p.mouse.move(x, y + 50)
    a.p.mouse.up()
    assert 45 < tall() - before < 55
    a.p.locator('button[data-layout="1"]').click()
    a.p.locator('button[data-layout="sw"]').click()
    assert 45 < tall() - before < 55        # it is kept
    line.dblclick()
    assert abs(tall() - before) < 2
    a.p.locator('button[data-layout="1"]').click()


@step
def plays_sound_and_tunes(a: Page) -> None:
    a.click("tabListen")
    a.fill("listenFreq", 98.1)
    a.click("runBtn")
    a.until("sound", lambda: "Playing" in a.text("listenText"))
    a.click("saveAudio")
    a.until("a WAV file", lambda: a.text("savedText").startswith("Saved"))
    a.click("tuneUp")
    a.until("another channel", lambda: a.p.input_value("#listenFreq") != "98.1")
    a.click("runBtn")
    a.button("Listen")


@step
def lists_what_is_sent(a: Page) -> None:
    a.click("tabMonitor")
    a.choose("decodeSel", "bursts")
    a.fill("above", 8)
    a.click("runBtn")
    a.until("the monitor", lambda: a.text("runBtn") == "Stop monitoring" and a.seen("burstsPanel"))
    a.click("packetsTab")
    assert a.seen("explorer") and not a.seen("panes")
    a.until("something to export", lambda: a.p.locator(
        '#explorer [data-x="export"]').is_enabled())
    a.click("runBtn")
    a.button("Start monitoring")
    for safe in (False, True):
        a.click("prefsTab")
        a.p.locator("#set-csvSafe").set_checked(safe)
        a.click("packetsTab")
        a.p.locator('#explorer [data-x="export"]').click()
        with a.p.expect_download() as d:
            a.p.get_by_text("rows as CSV").click()
        head = d.value.path().read_text("utf-8").split("\n")[0].split(",")
        assert ("as_received" in head) != safe, head
    a.click("plotsTab")


@step
def records_and_plays_it_again(a: Page) -> None:
    a.fill("recMax", 1)
    a.click("tabRecord")
    a.click("runBtn")
    a.button("Stop recording")
    a.button("Record")
    a.until("the file in the list", lambda: a.p.locator("#recList li").count() == 1)
    a.p.locator("#recList li button", has_text="Play").click()
    a.until("playing", lambda: a.seen("player"))
    with a.p.expect_download() as d:
        a.click("pngBtn")
    assert d.value.suggested_filename.endswith(".png")
    a.click("playStop")
    a.until("the end of it", lambda: not a.seen("player"))


@step
def says_how_a_file_was_made(a: Page) -> None:
    a.click("prefsTab")
    a.fill("exp-name", "Attic")
    a.click("plotsTab")
    a.click("modeIq")
    a.fill("center", 98.5)
    a.click("runBtn")
    a.button("Stop IQ")
    a.frames()
    a.click("tabRecord")
    with a.p.expect_download() as d:
        a.click("csvBtn")
    a.click("modeIq")
    a.fill("center", 433.9)
    a.p.locator("#detailsFile").set_input_files(d.value.path())
    a.until("what it was made with", lambda: a.seen("details"))
    assert a.text("detailsTitle") == "Attic" and "98.5" in a.text("detailsTable")
    a.click("detailsUse")
    assert a.p.input_value("#center") == "98.5"
    a.click("pyBtn")
    assert "CENTER = 98.5e6" in a.text("scriptText")
    a.p.locator("#script [data-close]").click()


@step
def hears_stereo_and_a_sideband(a: Page) -> None:
    a.click("tabListen")
    a.fill("listenFreq", 98.1)
    a.click("runBtn")
    a.button("Stop listening")
    a.until("stereo", lambda: "in stereo" in a.text("listenText"))
    a.choose("listenMode", "usb")
    a.fill("listenFreq", 14.2)
    a.p.keyboard.press("Tab")
    a.until("the sideband", lambda: "14.2 MHz" in a.text("listenText")
            and "Playing" in a.text("listenText"))
    assert not a.seen("stereoField")
    a.click("runBtn")
    a.button("Listen")
    a.choose("listenMode", "wfm")
    a.fill("listenFreq", 98.1)


@step
def looks_at_one_channel_closely(a: Page) -> None:
    a.click("modeIq")
    a.fill("center", 915.5)
    a.choose("sampleRate", "2000000")
    a.click("runBtn" if a.text("runBtn") == "Start IQ" else "applyBtn")
    a.frames()
    a.p.locator('button[data-layout="2"]').click()
    for pane, view in ((0, "channel"), (1, "eye")):
        a.p.locator(f'[data-pane="{pane}"] [data-view={view}]').click()
    a.fill("zoomFreq", 915.2)
    a.choose("zoomWidth", "100000")
    a.until("the channel", lambda: "dBFS in the channel" in a.text("zoomAbout"))
    a.p.locator('[data-pane="0"] [data-view=spectrum]').click()
    a.p.locator('[data-pane="1"] [data-view=waterfall]').click()
    assert not a.seen("zoomBar")
    a.p.locator('button[data-layout="1"]').click()


@step
def looks_at_every_sample(a: Page) -> None:
    a.click("modeIq")
    a.choose("detSel", "peak")
    a.choose("overlapSel", "50")
    a.click("applyBtn")
    a.until("every sample", lambda: re.search(r"every sample|% of the", a.text("runStat")))
    a.choose("detSel", "average")
    a.click("applyBtn")
    a.until("the average", lambda: re.search(r"\d.*bins", a.text("runStat"))
            and "sample" not in a.text("runStat"))


@step
def steps_a_setting_and_compares(a: Page) -> None:
    a.click("runsTab")                      # IQ is running: the run ends that first
    for field, value in (("stepFrom", 20), ("stepTo", 30), ("stepBy", 10), ("stepSecs", 0.2),
                         ("stepSettle", 0)):
        a.fill(field, value)
    a.click("stepGo")
    a.until("the run", lambda: "of 2" in a.text("runState"))
    a.until("its end", lambda: "Done: 2 steps" in a.text("runState"))
    assert a.seen("stepLevels") and a.p.locator("#stepTable tbody tr").count() == 2
    with a.p.expect_download() as d:
        a.click("stepCsv")
    for name in ("aFile", "bFile"):
        a.p.locator("#" + name).set_input_files(
            {"name": "steps.csv", "mimeType": "text/csv",
             "buffer": Path(d.value.path()).read_bytes()})
    a.until("comparing", lambda: a.seen("pairPlot") and "+0.0 dB" in a.text("pairSaid"))
    a.click("plotsTab")
    a.click("modeIq")
    a.click("runBtn")
    a.button("Stop IQ")


@step
def powers_the_antenna_only_after_asking(a: Page) -> None:
    a.click("runBtn")                       # IQ is still running
    a.button("Start IQ")
    box, a.agree = a.p.locator("#antPower"), False
    assert not box.is_checked() and box.is_enabled()
    box.click()
    assert "3.3 V" in a.asked[-1] and not box.is_checked()
    a.agree = True
    box.click()
    assert box.is_checked() and not a.seen("powerBadge")
    a.click("runBtn")
    a.until("the power showing", lambda: a.seen("powerBadge"))
    a.click("powerBadge")
    a.until("it being off", lambda: not a.seen("powerBadge"))
    a.button("Start IQ")
    assert not box.is_checked()
    a.click("runBtn")
    a.button("Stop IQ")


def focus(a: Page) -> str:
    return str(a.p.evaluate("() => document.activeElement?.id"))


def contrast(a: Page, what: str) -> float:
    """Of an element's text against what is behind it, as WCAG counts it."""
    return float(a.p.evaluate("""what => {
        const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const rgb = color => { c.clearRect(0, 0, 1, 1); c.fillStyle = color; c.fillRect(0, 0, 1, 1);
                               return c.getImageData(0, 0, 1, 1).data; };
        const light = v => [0, 1, 2].reduce((s, i) => { const x = v[i] / 255;
            return s + [0.2126, 0.7152, 0.0722][i]
                * (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4); }, 0);
        const e = document.querySelector(what); let b = e;
        while (b.parentElement && rgb(getComputedStyle(b).backgroundColor)[3] < 255)
            b = b.parentElement;
        const [x, y] = [light(rgb(getComputedStyle(e).color)),
                        light(rgb(getComputedStyle(b).backgroundColor))].sort((p, q) => q - p);
        return (x + 0.05) / (y + 0.05); }""", what))


@step
def transmits_only_when_asked_and_stops(a: Page) -> None:
    a.click("runBtn")                       # IQ is still running
    a.button("Start IQ")
    a.click("transmitTab")
    assert a.p.locator("#txBtn").is_disabled()
    assert "can damage equipment or break the law" in a.text("txWarning")   # it got lost once
    a.p.locator("#txEnable").check()
    a.until("transmitting being unlocked", lambda: a.p.locator("#txBtn").is_enabled())
    a.fill("txDur", 20)
    a.p.locator("[data-kind=digital]").click()
    a.until("what goes out", lambda: "Occupied" in a.text("txNumbers"))
    assert a.seen("txSpectrum") and not a.seen("txBadge")
    a.fill("txFreq", 1575.42)
    a.until("the refusal", lambda: "satellite" in a.text("txNo"))
    assert a.p.locator("#txBtn").is_disabled()
    a.fill("txFreq", 433.92)
    a.p.locator("#txFreq").press("Enter")       # never sends anything
    assert not a.seen("txBadge")
    a.until("the button", lambda: a.p.locator("#txBtn").is_enabled())
    a.click("txBtn")
    a.until("going on air", lambda: a.seen("txStop") and "left" in a.text("txLeft"))
    a.until("Stop having the focus", lambda: focus(a) == "txStop")
    assert "On air at 433.92 MHz" in (a.p.locator("#saidAloud").text_content() or "")
    assert a.p.locator("#txFreq").is_disabled()
    for theme in ("light", "dark"):
        a.p.evaluate("t => { document.documentElement.dataset.theme = t; }", theme)
        for what in ("#txWarning", "#txBadge", "#txAir .badge", "#txState"):
            assert contrast(a, what) >= 4.5, (theme, what, contrast(a, what))
    a.click("plotsTab")
    a.click("txBadge")
    a.until("the end of it", lambda: not a.seen("txBadge"))
    a.click("transmitTab")
    a.until("the log", lambda: "stopped" in a.text("txLogList"))


@step
def sends_one_channel_of_a_recording_and_a_sequence(a: Page) -> None:
    a.click("plotsTab")
    a.click("tabRecord")
    a.p.locator("#recList").get_by_text("Transmit this").first.click()
    a.until("its waterfall", lambda: a.seen("txFall") and a.p.locator("#tx-seconds").is_visible())
    a.p.locator("#txCut").check()
    pic = a.p.locator("#txFall canvas")
    pic.scroll_into_view_if_needed()
    box = pic.bounding_box()
    assert box is not None
    a.p.mouse.move(box["x"] + 0.2 * box["width"], box["y"] + 0.2 * box["height"])
    a.p.mouse.down()
    a.p.mouse.move(box["x"] + 0.5 * box["width"], box["y"] + 0.4 * box["height"], steps=4)
    a.p.mouse.up()
    assert float(a.p.locator("#tx-from").input_value()) > 0
    a.until("what goes out", lambda: a.p.locator("#txBtn").is_enabled())
    a.until("a word on what is in it", lambda: "ooking for" not in a.text("txInNote"))
    # It is only information: whatever it says, the button works
    assert a.p.locator("#txBtn").is_enabled()
    a.click("seqAdd")
    a.p.locator("[data-kind=lora]").click()
    a.fill("txFreq", 433.92)
    a.fill("txDur", 2)
    a.until("the packet", lambda: "LoRa" in a.text("txSeenText") and a.p.locator(
        "#txBtn").is_enabled())
    a.click("seqAdd")
    assert a.p.locator("#seqList li").count() == 2
    a.p.locator("#seqList .open").first.click()     # back into the fields, and changed there
    a.until("its fields", lambda: a.text("seqAdd") == "Update signal 1" and a.seen("txFall")
            and a.p.locator("#seqAdd").is_enabled() and a.p.locator("#txCut").is_checked())
    a.fill("txDur", 3)
    a.click("seqAdd")
    a.until("the change", lambda: "3 s" in a.p.locator("#seqList li").first.inner_text())
    assert a.p.locator("#seqList li").count() == 2 and "Add" in a.text("seqAdd")
    a.click("seqGo")
    a.until("the first of two", lambda: "1 of 2" in a.text("txLeft"))
    a.click("txStop")
    a.until("the end of all", lambda: not a.seen("txBadge"))
    a.click("seqClear")
    # Levels in steps and the call sign: what the bridge says it sent
    a.fill("txDur", 0.5)
    a.until("the packet again", lambda: a.p.locator("#seqAdd").is_enabled())
    a.p.locator("#seqStepBox summary").click()
    a.choose("seqWhat", "txvga")
    for name, value in (("seqFrom", 1), ("seqTo", 2), ("seqBy", 1)):
        a.fill(name, value)
    a.click("seqStepAdd")
    a.p.locator("#seqHow summary").click()
    a.fill("seqCall", "E")
    a.click("seqGo")
    a.until("the identification", lambda: "Morse" in a.text("txLogList") and not a.seen("txBadge"))
    sent = [x.inner_text() for x in a.p.locator("#txLogList li").all()[:3]]
    assert ["VGA 2 dB" in sent[0], "VGA 2 dB" in sent[1], "VGA 1 dB" in sent[2]] == [True] * 3, sent
    assert not any("amplifier" in x for x in sent), sent
    a.click("txBtn")                                # and what was checked before still can be sent
    a.until("the signal by itself", lambda: a.seen("txBadge"))
    a.until("the end of it", lambda: not a.seen("txBadge"))
    assert "prepare it first" not in a.text("txStatus")
    a.click("seqClear")


@step
def waits_for_a_signal_and_labels_it(a: Page) -> None:
    a.click("plotsTab")
    a.click("modeIq")
    a.fill("center", 434.3)
    a.choose("sampleRate", "2000000")
    a.click("runBtn")
    a.button("Stop IQ")
    a.click("tabRecord")
    for name, value in (("trigFreq", 433.92), ("trigWidth", 100), ("trigMost", 0.5),
                        ("trigCount", 1)):
        a.fill(name, value)
    a.click("trigGo")
    a.until("waiting", lambda: a.text("trigGo") == "Stop waiting")
    a.until("a recording", lambda: "1 recorded" in a.text("trigText"))
    one = a.p.locator("#recList li", has_text="-trigger").first
    one.get_by_text("Labels (1)").click()
    a.until("its label", lambda: "signal" in a.text("labList") and a.seen("labFall"))
    a.fill("labName", "mine")
    a.fill("labFrom", 0.1)                          # without dragging
    a.fill("labLong", 0.2)
    a.fill("labLow", 433.5)
    a.fill("labHigh", 434)
    a.until("the part", lambda: "0.1 s, 0.2 s long, 433.5 to 434 MHz" in a.text("labPart"))
    a.click("labAdd")
    a.until("a second one", lambda: a.p.locator("#labList li").count() == 2)
    assert "433.5 to 434 MHz" in a.text("labList")
    a.p.locator("#labels [data-close]").click()
    a.until("the new count", lambda: "Labels (2)" in a.text("recList"))
    one.get_by_text("Transmit this").click()
    a.until("the labels there", lambda: a.seen("txLabelField"))
    a.choose("txLabel", a.p.locator("#txLabel option", has_text="signal").get_attribute(
        "value") or "")
    a.until("its channel", lambda: a.p.locator("#txCh").input_value() == "433.92")
    a.click("plotsTab")


@step
def measures_a_modulation(a: Page) -> None:
    for view, word in (("symbols", "Modulation"), ("adjacent", "Channels every")):
        a.p.locator(f"[data-view={view}]:visible").first.click()
        a.until(f"the {view} fields", lambda word=word: word in a.text("zoomBar"))
    a.fill("zoomFreq", 433.92)
    a.choose("zoomWidth", "50000")
    a.until("the channels beside it", lambda: "dBc" in a.text("zoomAbout"))
    a.p.locator("[data-view=spectrum]:visible").first.click()
    a.click("modeIq")
    a.click("runBtn")
    a.button("Start IQ")


@step
def makes_room_for_transmitting(a: Page) -> None:
    a.click("plotsTab")
    a.click("modeSweep")
    a.click("runBtn")
    a.button("Stop scan")
    a.click("transmitTab")
    a.p.locator("[data-kind=chirp]").click()
    a.fill("tx-stop", 432)
    assert a.p.locator("#txBtn").is_disabled() and "Scan" in a.text("txRxText")
    a.click("txRxBtn")
    a.until("the button", lambda: a.p.locator("#txBtn").is_enabled())
    assert "430.000 to 432.000 MHz" in a.text("txNumbers")
    grip = a.p.locator("#txStrip .end").last
    grip.scroll_into_view_if_needed()
    end = grip.bounding_box()
    assert end is not None
    a.p.mouse.move(end["x"] + 9, end["y"] + 15)
    a.p.mouse.down()
    a.p.mouse.move(end["x"] + 40, end["y"] + 15)
    a.p.mouse.up()
    assert float(a.p.input_value("#tx-stop")) > 432.1
    a.click("limEdit")
    a.p.locator("#limSome").check()
    a.click("limSave")
    a.p.evaluate("""() => { const e = document.querySelector('#limGain'); e.value = 20;
        e.dispatchEvent(new Event('input', { bubbles: true })); }""")
    a.p.locator("#limAmp").uncheck()
    a.until("a band being asked for", lambda: "No band" in a.text("limSaid"))
    a.p.locator("#limRows li", has_text="915 MHz").locator("input").check()
    a.click("limSave")
    a.until("the limits holding", lambda: "902-928" in a.text("txNo"))
    assert "up to 20 dB" in a.text("limNow") and "off" in a.text("limNow"), a.text("limNow")
    assert a.p.locator("#txBtn").is_disabled()
    a.click("limEdit")
    a.p.locator("#limAll").check()
    a.p.locator("#limAmp").check()
    a.click("limSave")
    a.until("all being open again", lambda: not a.seen("txNo"))
    a.click("txRxBtn")
    a.until("the scan going on", lambda: "Scan" in a.text("txRxText"))
    a.click("txRxBtn")
    a.until("the end of it", lambda: "off" in a.text("txRxText"))


@step
def remembers_how_it_was_left(a: Page) -> None:
    a.click("prefsTab")
    a.p.locator("#setNav button", has_text="Sound").click()
    a.until("that section", lambda: a.p.locator("#keepSound").is_visible() and a.p.evaluate(
        "document.getElementById('set-keep').getBoundingClientRect().top < innerHeight / 2"))
    a.choose("keepSound", "300")
    assert a.p.locator("#set-csvSafe").is_checked()
    a.p.locator("#set-csvSafe").uncheck()
    a.p.locator("#gainCard h2 button").click()
    a.click("sidebarBtn")
    a.p.reload()
    a.until("the page", lambda: a.seen("plotArea"))     # connected again, without the link
    assert "token" not in a.p.url
    assert not a.seen("sidebar") and a.p.input_value("#saveSecs") == "300"
    a.click("sidebarBtn")
    assert a.seen("tuneFreq") and not a.seen("lna")
    assert not a.p.locator("#set-csvSafe").is_checked()


def fits(browser: Browser, url: str) -> None:
    """No tab is wider than the window, on a phone either."""
    for width, height in ((1920, 1080), (1024, 768), (390, 844)):
        a = Page(browser, url, width, height)
        a.until("connecting", lambda a=a: a.seen("plotArea"))
        for tab in ("packetsTab", "runsTab", "transmitTab", "prefsTab", "plotsTab", "tabListen",
                    "tabRecord"):
            a.click(tab)
            wide = a.p.evaluate("document.documentElement.scrollWidth - innerWidth")
            assert wide <= 0, f"{tab} is {wide} px too wide at {width}"
        assert not a.problems, a.problems
        a.p.close()


def demo(browser: Browser, url: str) -> None:
    """Without a bridge, as on GitHub Pages."""
    a = Page(browser, url)
    a.click("demoBtn")
    a.button("Stop IQ")
    a.frames()
    assert a.p.evaluate("document.fonts.check('15px \"Atkinson Hyperlegible\"', 'A')")
    assert not a.problems, a.problems
    a.p.close()


def main() -> int:
    ask = argparse.ArgumentParser(description=__doc__.split("\n")[0] if __doc__ else "")
    ask.add_argument("--bridge", help="the hackrf-web to start instead of this Python's")
    ask.add_argument("--keep", type=Path, help="a folder for pictures")
    opt = ask.parse_args()
    start = [opt.bridge] if opt.bridge else [sys.executable, "-m", "hackrf_web.cli"]
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        port, files = 8790, 8791
        site = subprocess.Popen([sys.executable, "-m", "http.server", str(files), "--bind",
                                 "127.0.0.1", "-d", str(WEB)], stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL)
        bridge = subprocess.Popen([*start, "--fake", "--no-open", "--token", "t", "--port",
                                   str(port), "--record-dir", folder],
                                  stdout=subprocess.PIPE, text=True)
        failed = 0
        try:
            assert bridge.stdout is not None
            for line in bridge.stdout:
                if "Ctrl-C" in line:
                    break
            url = f"http://127.0.0.1:{port}/#bridge=127.0.0.1:{port}&token=t"
            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                a = Page(browser, url)

                def picture(name: str) -> None:
                    if opt.keep and not a.p.is_closed():
                        opt.keep.mkdir(parents=True, exist_ok=True)
                        a.p.screenshot(path=str(opt.keep / f"{name}.png"))

                def try_it(name: str, run: Callable[[], None]) -> bool:
                    began = time.monotonic()
                    try:
                        run()
                        assert not a.problems, a.problems
                    except Exception as e:
                        print(f"FAILED  {name}: {e}", flush=True)
                        picture("failed")
                        return False
                    picture(name.replace(" ", "-"))
                    print(f"ok      {name} ({time.monotonic() - began:.1f} s)", flush=True)
                    return True

                for name, f in steps:                   # each goes on where the last one ended
                    if not try_it(name, lambda f=f: f(a)):
                        failed += 1
                        break
                a.p.close()
                failed += not try_it("fits the window", lambda: fits(browser, url))
                failed += not try_it("demo", lambda: demo(browser, f"http://127.0.0.1:{files}/"))
                browser.close()
        finally:
            for p in (bridge, site):
                p.terminate()
                p.wait(10)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
