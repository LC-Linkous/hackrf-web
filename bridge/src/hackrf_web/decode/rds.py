"""RDS: the name of an FM station and what it is playing. IEC 62106.

Not one of the Monitor's decoders: Listen feeds it with what the FM demodulator gives.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from collections import Counter

import numpy as np
from sdr_dsp.core import design_lowpass
from sdr_dsp.stream import StreamingFIR, StreamingMixer, StreamingResampler

from ..channel import down

CARRIER = 57_000.0
BITS = 1187.5
PER_BIT = 16                                # samples
OFFSETS = {0x0FC: "A", 0x198: "B", 0x168: "C", 0x350: "C", 0x1B4: "D"}
AFTER = {"A": "B", "B": "C", "C": "D", "D": "A"}


def _check(data: int) -> int:
    """The ten check bits of a 16-bit word, before the offset is added."""
    r = data << 10
    for i in range(25, 9, -1):
        if r >> i & 1:
            r ^= 0x5B9 << (i - 10)
    return r


def callsign(pi: int) -> str:
    """A US station's letters, which its number stands for; "" where it doesn't."""
    if not 4096 <= pi < 39247:
        return ""
    first, n = ("W", pi - 21672) if pi >= 21672 else ("K", pi - 4096)
    return first + "".join(chr(65 + n // 26 ** k % 26) for k in (2, 1, 0))


class Groups:
    """Bits in; what the station says about itself collects in `facts`."""

    def __init__(self) -> None:
        self._word, self._count, self._want, self._errors = 0, 0, "", 0
        self._group: dict[str, int] = {}
        self._name = [" "] * 8
        self._names: Counter[str] = Counter()
        self._text = [" "] * 64
        self._flag = -1
        self._pi: Counter[int] = Counter()
        self.facts: dict[str, str] = {}

    def bit(self, b: int) -> None:
        self._word = (self._word << 1 | b) & 0x3FFFFFF
        self._count += 1
        if self._want and self._count < 26:
            return
        data = self._word >> 10
        kind = OFFSETS.get(self._word & 1023 ^ _check(data), "")
        if not self._want:                          # looking for the first good block
            if self._count >= 26 and kind:
                self._count, self._want, self._errors = 0, AFTER[kind], 0
                self._group = {kind: data}
            return
        self._count = 0
        if kind != self._want:
            self._errors += 1
            if self._errors > 10:
                self._want = ""
                return
        else:
            self._errors = max(0, self._errors - 1)
            self._group[kind] = data
        if self._want == "D":
            self._read(self._group)
            self._group = {}
        self._want = AFTER[self._want]

    def _read(self, g: dict[str, int]) -> None:
        if "A" in g:
            self._pi[g["A"]] += 1
        if "B" not in g:
            return
        kind, second = g["B"] >> 12, g["B"] >> 11 & 1
        if self._pi:
            pi = self._pi.most_common(1)[0][0]
            self.facts["id"] = f"{pi:04X}"
            self.facts["callsign"] = callsign(pi)
        self.facts["type"] = str(g["B"] >> 5 & 31)
        if kind == 0 and "D" in g:
            at = 2 * (g["B"] & 3)
            self._name[at:at + 2] = [_letter(g["D"] >> 8), _letter(g["D"] & 255)]
            if at == 6:
                name = "".join(self._name)
                if len(self._names) > 100:          # mostly errors by now
                    self._names.clear()
                self._names[name] += 1
                if self._names[name] >= 2:          # twice the same: no error in it
                    self.facts["name"] = name.strip()
        if kind == 2 and not second and "C" in g and "D" in g:
            flag, at = g["B"] >> 4 & 1, 4 * (g["B"] & 15)
            if flag != self._flag:
                self._flag, self._text = flag, [" "] * 64
            letters = [g["C"] >> 8, g["C"] & 255, g["D"] >> 8, g["D"] & 255]
            self._text[at:at + 4] = ["\r" if c == 13 else _letter(c) for c in letters]
            self.facts["text"] = " ".join("".join(self._text).split("\r")[0].split())


def _letter(code: int) -> str:
    return chr(code) if 32 <= code < 127 else " "


class Rds:
    """What the FM demodulator gives in, 250,000 samples a second; read `facts`."""

    def __init__(self, rate: int = 250_000) -> None:
        self._shift = StreamingMixer(rate, -CARRIER)
        # a tenth of the samples first: the odd ratio that is left is a lot of work
        self._thin = down(rate, 10, 2.4e3, rate / 10 - 2.4e3)[0]
        self._rate = StreamingResampler(round(BITS * PER_BIT), rate // 10)
        self._filter = StreamingFIR(design_lowpass(BITS * PER_BIT, 2400, num_taps=61))
        half = PER_BIT // 2                         # a bit is one way up, then the other
        self._shape = StreamingFIR(np.concatenate([np.ones(half), -np.ones(half)]) / PER_BIT)
        self._turn = 0.0
        self._soft = np.empty(0)
        self._energy = np.zeros(PER_BIT)
        self._phase = -1
        self._last = 0
        self._groups = Groups()

    @property
    def facts(self) -> dict[str, str]:
        return self._groups.facts

    def feed(self, x: np.ndarray) -> None:
        z = self._shape(self._filter(self._rate(self._thin(self._shift(x)))))
        if not len(z):
            return
        # Two phases are left, for the carrier is suppressed: the square shows which line
        # it is on. The bits are sent as changes, so which end is up doesn't matter.
        turn = float(np.angle(np.sum(z ** 2))) / 2
        turn += np.pi * round((self._turn - turn) / np.pi)
        self._soft = np.concatenate([self._soft, (z * np.exp(-1j * np.linspace(
            self._turn, turn, len(z)))).real])
        self._turn = turn
        whole = len(self._soft) // PER_BIT * PER_BIT
        if whole < 40 * PER_BIT:
            return
        table = self._soft[:whole].reshape(-1, PER_BIT)
        self._energy = 0.7 * self._energy + 0.3 * np.mean(table ** 2, axis=0)
        best = int(np.argmax(self._energy))
        if self._phase < 0:
            self._phase = best
        step = (best - self._phase + PER_BIT // 2) % PER_BIT - PER_BIT // 2
        self._phase += int(np.sign(step))           # follows the station's clock slowly
        use = whole
        if self._phase < 0:                         # went round: one bit more, or less
            self._phase += PER_BIT
            use -= PER_BIT
        elif self._phase >= PER_BIT:
            self._phase -= PER_BIT
        for v in self._soft[self._phase:use:PER_BIT]:
            b = int(v > 0)
            self._groups.bit(b ^ self._last)
            self._last = b
        self._soft = self._soft[use:]
