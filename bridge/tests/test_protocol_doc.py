"""PROTOCOL.md says what the bridge can do; hold the two together."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import re
from pathlib import Path

from conftest import Client

ROOT = Path(__file__).resolve().parents[2]
NOW, PLANNED = (ROOT / "PROTOCOL.md").read_text(encoding="utf-8").split("\n## Planned\n")
SERVER = (ROOT / "bridge/src/hackrf_web/server.py").read_text(encoding="utf-8")


def _calls(text: str) -> set[str]:
    """Method names in the first column of the tables."""
    return {m for row in re.findall(r"^\| (`[a-z].*?) \|", text, re.M)
            for m in re.findall(r"`([a-z]+\.[a-z]+)`", row)}


def test_documented_calls_are_the_ones_that_exist() -> None:
    body = SERVER[SERVER.index("def _begin"):SERVER.index("def _preflight")]
    assert _calls(NOW) == set(re.findall(r'method == "([a-z.]+)"', body))


def test_planned_calls_do_not_exist_yet(client: Client) -> None:
    names = set(re.findall(r"`([a-z]+\.[a-z]+)`", PLANNED))
    assert names
    for name in names - {"hello.protocol", "hello.version"}:
        assert client.error(name)["code"] == "bad_request"


def test_hello_is_as_documented(client: Client) -> None:
    example = NOW[NOW.index("// hello"):]
    keys = set(re.findall(r'"(\w+)":', example[:example.index("```")]))
    assert keys == set(client.hello)
    listed = re.search(r'"features": \[(.*?)\]', example, re.S)
    assert listed
    # with transmitting, as with --allow-tx or a box to tick
    send = {"tx", "tx_send", "tx_identify", "tx_sequence", "tx_sound", "tx_impair"}
    assert set(re.findall(r'"(\w+)"', listed[1])) == {*client.hello["features"], *send}
