"""APRS: amateur radio positions, weather and messages, on one frequency per continent."""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import re
from typing import Any

import numpy as np

from .narrow import RATE, Hdlc, Slice, Tones, Voice, packet


def _call(raw: bytes) -> str:
    name = "".join(chr(b >> 1) for b in raw[:6]).strip()
    ssid = raw[6] >> 1 & 15
    return f"{name}-{ssid}" if ssid else name


def _degrees(text: str, digits: int) -> float:
    value = float(text[:digits].replace(" ", "5")) + float(text[digits:-1].replace(" ", "5")) / 60
    return -value if text[-1] in "SW" else value


def _mic_e(to: str, info: bytes) -> dict[str, Any]:
    """A compressed form that puts the latitude into the address."""
    digits, flags = "", []
    for c in to[:6]:
        n = ord(c)
        digits += chr(n) if 48 <= n <= 57 else chr(n - 17) if 65 <= n <= 74 else (
            chr(n - 32) if 80 <= n <= 89 else "5")
        flags.append(n >= 80 or 65 <= n <= 75)
    lat = int(digits[:2]) + float(f"{digits[2:4]}.{digits[4:6]}") / 60
    d, m, h = info[1] - 28 + 100 * flags[4], info[2] - 28, info[3] - 28
    d = d - 80 if 180 <= d <= 189 else d - 190 if 190 <= d <= 199 else d
    lon = d + ((m - 60 if m >= 60 else m) + h / 100) / 60
    a, b, c3 = info[4] - 28, info[5] - 28, info[6] - 28
    speed, course = (a * 10 + b // 10) % 800, (b % 10 * 100 + c3) % 400
    facts = {"position": f"{lat if flags[3] else -lat:.4f}, {-lon if flags[5] else lon:.4f}"}
    if speed:
        facts |= {"speed": f"{speed} kt", "course": f"{course}°"}
    text = info[9:].decode("latin-1").strip()
    high = re.search(r"(.{3})\}", text)
    if high:
        v = [ord(x) - 33 for x in high[1]]
        facts["altitude"] = f"{v[0] * 8281 + v[1] * 91 + v[2] - 10000} m"
        text = text.replace(high[0], "", 1)
    text = text.lstrip(">]`'").strip()
    return facts | ({"says": text} if text else {})


def read(to: str, info: bytes) -> tuple[str, dict[str, Any]]:
    """What an APRS message says: its type and facts."""
    text = info.decode("utf-8", "replace").strip("\r\n")
    kind, facts = text[:1], {}
    if kind in "`'" and len(info) >= 9 and len(to) >= 6:
        return "position", _mic_e(to, info)
    if kind == ">":
        return "status", {"says": text[1:]}
    if kind == ":" and text[10:11] == ":":
        return "message", {"to": text[1:10].strip(), "says": text[11:]}
    if kind == "T":
        return "telemetry", {"says": text[1:]}
    name = ""
    if kind == ";" and len(text) > 18:                  # an object: name, then a dated position
        name, text = text[1:10].strip(), "@" + text[11:]
        kind = "@"
    if kind and kind in "!=/@":
        body = text[8:] if kind in "/@" else text[1:]
        plain = re.match(r"([\d ]{4}\.[\d ]{2}[NS])(.)([\d ]{5}\.[\d ]{2}[EW])(.)(.*)", body, re.S)
        if plain:
            lat, _, lon, symbol, rest = plain.groups()
            facts["position"] = f"{_degrees(lat, 2):.4f}, {_degrees(lon, 3):.4f}"
        elif len(body) >= 13 and re.match(r"[/\\A-Za-j][!-|]{8}[!-~][ -|]{2}[!-|]", body):
            y, x = (sum((ord(c) - 33) * 91 ** (3 - i) for i, c in enumerate(body[a:a + 4]))
                    for a in (1, 5))
            facts["position"] = f"{90 - y / 380926:.4f}, {-180 + x / 190463:.4f}"
            symbol, rest = body[9], body[13:]
            c, s = ord(body[10]) - 33, ord(body[11]) - 33
            if c >= 0 and (ord(body[12]) - 33) & 0x18 == 0x10:      # from a GGA sentence
                facts["altitude"] = f"{1.002 ** (c * 91 + s):.0f} ft"
            elif 0 <= c <= 89 and 0 <= s <= 93 and symbol != "_":
                facts |= {"speed": f"{1.08 ** s - 1:.0f} kt", "course": f"{4 * c}°"}
        else:
            return "position", {"says": text}
        if name:
            facts["object"] = name
        if symbol == "_":
            wind = re.match(r"(\d{3})/(\d{3})", rest)
            if wind:
                facts["wind"] = f"{int(wind[2])} mph from {int(wind[1])}°"
            for k, label, unit, scale in (("t", "temperature", "°F", 1), ("h", "humidity", "%", 1),
                                          ("b", "pressure", "hPa", 0.1), ("g", "gusts", "mph", 1)):
                got = re.search(k + r"(-?\d{2,5})", rest)
                if got:                             # two digits for the humidity: 00 is 100
                    value = int(got[1]) * scale or (100 if k == "h" else 0)
                    facts[label] = f"{value:g} {unit}"
            return "weather", facts
        moving = re.match(r"(\d{3})/(\d{3})", rest)
        if moving:
            facts |= {"speed": f"{int(moving[2])} kt", "course": f"{int(moving[1])}°"}
            rest = rest[7:]
        high = re.search(r"/A=(-?\d{5,6})", rest)
        if high:
            facts["altitude"] = f"{int(high[1])} ft"
            rest = rest.replace(high[0], "")
        if rest.strip():
            facts["says"] = rest.strip()
        return "object" if name else "position", facts
    return "packet", {"says": text}


class AprsDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        self.bad = 0
        self.freq = want["freq"] or 144.39e6
        self._slice = Slice(rate, center, self.freq, "APRS")
        self._voice = Voice(0, 7.5e3, "fm")
        samples = RATE // 1200
        self._tones, self._frames = Tones(1200, 2200, samples), Hdlc(samples, 340, 17)

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        x = self._slice(iq)
        return [] if x is None else self.audio(self._voice(x))

    def audio(self, x: np.ndarray) -> list[dict[str, Any]]:
        out = []
        for at, data in self._frames.feed(self._tones(x)):
            end = next((i for i in range(6, len(data), 7) if data[i] & 1), None)
            if end is None or end < 13 or len(data) < end + 3:
                continue
            to, who = _call(data[:7]), _call(data[7:14])
            path = [_call(data[i:i + 7]) + ("*" if data[i + 6] & 128 else "")
                    for i in range(14, end, 7)]
            try:
                kind, facts = read(to, data[end + 3:])
            except (ValueError, IndexError):            # somebody's own format
                kind, facts = "packet", {"says": data[end + 3:].decode("latin-1")}
            if path:
                facts["path"] = ",".join(path)
            out.append(packet(at, kind, who, "", facts, self.freq, self._voice.level, data))
        return out
