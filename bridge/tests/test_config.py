"""Which page opens, and the preferences in bridge/.env."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pytest

from hackrf_web import cli, config

ROOT = Path(__file__).resolve().parents[2]
DEMO = "https://lc-linkous.github.io"


@pytest.fixture
def env(tmp_path: Path) -> Any:
    """env(text) writes the .env that the bridge reads."""
    return lambda text, **kw: (tmp_path / ".env").write_text(text, **{"encoding": "utf-8", **kw})


def opened(argv: list[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """What a start with these arguments shows in the browser."""
    urls: list[str] = []
    monkeypatch.setattr(cli.webbrowser, "open", urls.append)
    monkeypatch.setattr(cli.signal, "signal", lambda *_: None)

    async def run(self: Any) -> None:
        self.on_ready()
    monkeypatch.setattr(cli.Bridge, "run", run)
    cli.main(["--fake", "--token", "t", "--record-dir", str(tmp_path / "rec"), *argv])
    return urls


@pytest.mark.parametrize("argv,text,url", [
    ([], "", "http://127.0.0.1:8765/"),
    (["--hosted"], "", DEMO + "/hackrf-web/"),
    (["--page", "https://me.example/sdr"], "", "https://me.example/sdr/"),
    (["--page", "https://me.example/sdr.html"], "", "https://me.example/sdr.html"),
    ([], "HACKRF_WEB_PAGE=https://me.example/x/", "https://me.example/x/"),
    ([], "HACKRF_WEB_PAGE=hosted", DEMO + "/hackrf-web/"),
    (["--page", "local"], "HACKRF_WEB_PAGE=hosted", "http://127.0.0.1:8765/"),
    (["--local-page"], "HACKRF_WEB_PAGE=hosted", "http://127.0.0.1:8765/"),
    (["--hosted"], "HACKRF_WEB_PAGE=https://me.example/", DEMO + "/hackrf-web/"),
    (["--no-open"], "", None), ([], "HACKRF_WEB_OPEN=no", None)])
def test_which_page_opens(env: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                          argv: list[str], text: str, url: str | None) -> None:
    env(text)
    want = [url + "#bridge=127.0.0.1:8765&token=t"] if url else []
    assert opened(argv, tmp_path, monkeypatch) == want


def test_a_page_elsewhere_is_accepted_only_when_chosen() -> None:
    def origins(*argv: str) -> tuple[str, ...]:
        return cli.build_bridge(cli.parse_args(["--fake", *argv])).allow_origins
    assert origins() == ()
    assert origins("--hosted") == (DEMO,)
    assert origins("--page", "https://Me.example:8443/a/b/") == ("https://me.example:8443",)
    assert origins("--allow-origin", "https://x.example/") == ("https://x.example",)


@pytest.mark.parametrize("page", ["ftp://x.example", "me.example", "javascript:alert(1)", "",
                                  "https://x.example/#token=1", "https://a@b.example/"])
def test_odd_pages_are_refused(page: str) -> None:
    with pytest.raises(SystemExit):
        cli.parse_args(["--page", page])


def test_every_setting_is_used_and_the_command_line_wins(env: Any) -> None:
    # Saved by Notepad, with a byte order mark; Windows paths need no escaping.
    env("""# mine
HACKRF_WEB_PORT = 9000
HACKRF_WEB_TOOLS_DIR="C:\\hackrf tools\\new"   # quoted
HACKRF_WEB_RECORD_DIR=~/rec # a comment
HACKRF_WEB_FPS=5
HACKRF_WEB_ALLOW_ORIGIN=https://a.example, https://b.example
HACKRF_WEB_NO_TX=yes
HACKRF_WEB_TX_MAX_SECONDS=7
HACKRF_WEB_PAGE=
""", encoding="utf-8-sig")
    a = cli.parse_args([])
    assert (a.port, a.tools_dir, a.fps, a.tx_max_seconds, a.page) == (
        9000, "C:\\hackrf tools\\new", 5, 7, "local")
    assert a.record_dir == os.path.expanduser("~/rec")
    assert a.allow_origin == ["https://a.example", "https://b.example"]
    assert a.no_tx and not a.tx_unlock
    assert cli.parse_args(["--port", "1"]).port == 1
    assert cli.parse_args(["--fake", "--allow-tx"]).tx_unlock


def test_environment_wins_over_the_file(env: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    env("HACKRF_WEB_PORT=9000")
    monkeypatch.setenv("HACKRF_WEB_PORT", "9001")
    assert cli.parse_args([]).port == 9001


@pytest.mark.parametrize("line", [
    "HACKRF_WEB_PROT=1", "PORT=1", "HACKRF_WEB_PORT", "HACKRF_WEB_PORT=abc", "HACKRF_WEB_FPS=0",
    "HACKRF_WEB_OPEN=maybe", "HACKRF_WEB_PAGE=nowhere", 'HACKRF_WEB_PAGE="local',
    "HACKRF_WEB_ALLOW_TX=yes", "HACKRF_WEB_TOKEN=x"])
def test_mistakes_are_explained_not_ignored(env: Any, capsys: pytest.CaptureFixture[str],
                                            line: str) -> None:
    env(line)
    with pytest.raises(SystemExit):
        cli.parse_args([])
    assert "error:" in capsys.readouterr().err


def test_env_in_the_current_folder_is_not_read(tmp_path: Path,
                                               monkeypatch: pytest.MonkeyPatch) -> None:
    (tmp_path / "other").mkdir()
    (tmp_path / "other" / ".env").write_text("HACKRF_WEB_TOOLS_DIR=/tmp/evil")
    monkeypatch.chdir(tmp_path / "other")
    assert cli.parse_args([]).tools_dir is None


def test_example_lists_every_setting_and_works(env: Any) -> None:
    text = (ROOT / "bridge/.env.example").read_text(encoding="utf-8")
    lines = [x[1:] for x in text.splitlines() if x.startswith("#" + config.PREFIX)]
    assert {x.split("=")[0].removeprefix(config.PREFIX) for x in lines} == set(config.NAMES)
    env("\n".join(lines))
    assert cli.parse_args([]).page == "https://your-name.github.io/hackrf-web/"
    assert ".env" in (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()


@pytest.mark.parametrize("page,warns", [
    ("http://192.168.1.50:8000/", True), ("https://192.168.1.50/", False),
    ("http://localhost:8000/", False), ("http://127.0.0.1:8000/", False), ("local", False)])
def test_plain_http_from_another_computer_is_warned_about(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
        page: str, warns: bool) -> None:
    opened(["--page", page], tmp_path, monkeypatch)
    assert ("over https" in capsys.readouterr().out) is warns
