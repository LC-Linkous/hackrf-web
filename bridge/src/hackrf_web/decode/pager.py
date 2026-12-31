"""Pagers: POCSAG (512, 1200 and 2400 bit/s) and FLEX (1600 to 6400 bit/s, the usual in the US).

Tells which pager was called, when and how much was sent. What it says is somebody's
message, often a hospital's, and reading it may be against the law. So it is left out
unless the page asks for it with `text`.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from itertools import combinations
from typing import Any

import numpy as np

from .narrow import RATE, Levels, Once, Phases, Slice, Voice, packet

HALF = 8e3                  # Hz to each side: 4.8 kHz of deviation, and the bits
WORD = 32                   # both use the same code words: 21 bits, 10 to check, parity
_DIGITS = "0123456789*U -)("
_FLEX_DIGITS = "0123456789 U -]["


# ------------------------------------------------------------------ the code words
def _rest(word: int) -> int:
    """What is left of the first 31 bits after dividing by the generator: 0 if right."""
    x = word >> 1
    for bit in range(30, 9, -1):
        if x >> bit & 1:
            x ^= 0x769 << (bit - 10)
    return x


_FIXES = {_rest(sum(1 << b for b in wrong)): sum(1 << b for b in wrong)
          for many in (2, 1) for wrong in combinations(range(1, 32), many)}
_FIXES[0] = 0


def fix(word: int) -> tuple[int, int] | None:
    """A word with up to two wrong bits put right -> word, how many. None: too many."""
    flip = _FIXES.get(_rest(word))
    if flip is None:
        return None
    word ^= flip
    wrong = flip.bit_count()
    if word.bit_count() & 1:                        # the parity bit, or a third error
        if wrong == 2:
            return None
        word, wrong = word ^ 1, wrong + 1
    return word, wrong


def _match(bits: str, word: int) -> np.ndarray:
    """How well 32 bits fit at each place: 32 for all of them, -32 for none."""
    if len(bits) < WORD:
        return np.zeros(0, np.int32)
    signs = np.frombuffer(bits.encode(), np.uint8).astype(np.int32) * 2 - 97
    want = np.array([int(b) * 2 - 1 for b in f"{word:032b}"], np.int32)
    return np.correlate(signs, want, "valid")


def _clean(text: str) -> str:
    return "".join(c if " " <= c < "\x7f" else " " for c in text.rstrip("\0\3\4\x17")).strip()


# ------------------------------------------------------------------ POCSAG
SYNC = 0x7CD215D8
IDLE = 0x7A89C197


class _Page:
    def __init__(self, at: float, address: int, function: int) -> None:
        self.at, self.address, self.function = at, address, function
        self.bits, self.wrong, self.lost = "", 0, 0

    def says(self) -> tuple[str, str]:
        """-> kind, text"""
        if not self.bits:
            return "tone", ""
        swapped = [self.bits[i:i + 4][::-1] for i in range(0, len(self.bits) // 4 * 4, 4)]
        digits = "".join("?" if "?" in x else _DIGITS[int(x, 2)] for x in swapped).strip()
        sevens = (self.bits[i:i + 7][::-1] for i in range(0, len(self.bits) // 7 * 7, 7))
        letters = "".join("?" if "?" in x else chr(int(x, 2)) for x in sevens)
        odd = sum(not (" " <= c <= "~" or c in "\r\n\0\3\4\x17") for c in letters)
        if self.function == 0 or odd * 4 > len(letters):
            return "numbers", digits
        return "text", _clean(letters)


class Pocsag:
    """One speed, on audio with a mean of zero."""

    def __init__(self, speed: int) -> None:
        self.speed = speed
        self._levels = Levels(RATE / speed, 64)
        self._phases = Phases(RATE / speed, 2 * 544 + 64)
        many = len(self._phases.bits)
        self._page: list[_Page | None] = [None] * many
        self._flip = [0] * many                     # all ones where the signal is upside down
        self._next = [-1] * many                    # where the next sync should be, in bits
        self.bad = 0

    def feed(self, audio: np.ndarray) -> list[_Page]:
        ph = self._phases
        ph.feed(self._levels(audio))
        out: list[_Page] = []
        for i in range(len(ph.bits)):
            while self._batch(i, out):
                pass
            if self._next[i] < 0:
                ph.drop(i, max(0, len(ph.bits[i]) - 31))
        # The same page from several places in the bit: the one with the fewest errors
        best: list[_Page] = []
        for p in sorted(out, key=lambda p: (p.lost, p.wrong)):
            if all(abs(p.at - q.at) * self.speed > 16 for q in best):
                best.append(p)
        return sorted(best, key=lambda p: p.at)

    def _batch(self, i: int, out: list[_Page]) -> bool:
        """The next sync and the 16 words after it, if they are there."""
        ph = self._phases
        bits = ph.bits[i]
        if self._next[i] >= 0:
            if len(bits) < 32:
                return False
            if ((int(bits[:32], 2) ^ self._flip[i]) ^ SYNC).bit_count() > 4:
                self._end(i, out)                   # the transmission is over
                self._next[i] = -1
                return True
            at = 0
        else:
            if len(bits) < 32:
                return False
            match = _match(bits, SYNC)
            hits = np.flatnonzero(np.abs(match) >= 32 - 2 * 2)      # up to two wrong bits
            if not len(hits):
                return False
            self._flip[i] = 0 if match[hits[0]] > 0 else 0xFFFFFFFF
            ph.drop(i, int(hits[0]))
            self._next[i] = 0
            bits, at = ph.bits[i], 0
        if len(bits) < 544:
            return False
        for n in range(16):
            place = at + 32 + 32 * n
            fixed = fix(int(bits[place:place + 32], 2) ^ self._flip[i])
            page = self._page[i]
            if fixed is None:
                if page:
                    page.lost += 1
                    page.bits += "?" * 20           # not zeros: they would look like digits
                continue
            word, wrong = fixed
            if word >> 31:                          # part of a message
                if page:
                    page.bits += f"{word >> 11 & 0xFFFFF:020b}"
                    page.wrong += wrong
                continue
            self._end(i, out)
            if word != IDLE:
                self._page[i] = _Page(ph.time(i, place), (word >> 13 & 0x3FFFF) << 3 | n >> 1,
                                      word >> 11 & 3)
                self._page[i].wrong = wrong         # type: ignore[union-attr]
        ph.drop(i, 544)
        return True

    def _end(self, i: int, out: list[_Page]) -> None:
        page, self._page[i] = self._page[i], None
        # noise can look like an address, less often like one without a wrong bit
        if page and (page.lost * 40 > len(page.bits) or not page.bits and page.wrong > 1):
            self.bad += 1
        elif page:
            out.append(page)


# ------------------------------------------------------------------ FLEX
MARK = 0xA6C6AAAA
MODES = {0x870C: (1600, 2), 0xB068: (1600, 4), 0x7B18: (3200, 2), 0xDEA0: (3200, 4)}
BAUD = RATE // 1600                                 # samples of a symbol in the header
FRAME = int(1.9 * RATE)                             # samples from the sync to the end
GROUPS = range(2029568, 2029584)                    # addresses that stand for many pagers


def _backwards(word: int) -> int:
    """The 21 bits of a word, which FLEX sends lowest first."""
    return int(f"{word >> 11:021b}"[::-1], 2)


class Flex:
    def __init__(self) -> None:
        self._audio = np.zeros(0, np.float32)
        self._from = 0                              # number of its first sample
        self._levels = Levels(BAUD, 48)
        self._phases = Phases(BAUD, 200, 6)
        self._waiting: list[tuple[int, int, bool]] = []     # sample, mode, upside down
        self._groups: dict[int, list[int]] = {}
        self._parts: dict[tuple[int, int], str] = {}
        self.bad = 0

    def feed(self, audio: np.ndarray) -> list[dict[str, Any]]:
        self._audio = np.concatenate([self._audio, audio.astype(np.float32)])
        ph = self._phases
        ph.feed(self._levels(audio))
        found = []
        for i, bits in enumerate(ph.bits):
            # A sync has the low tone for a 1, everything after it the high one
            match = _match(bits, MARK)
            for at in np.flatnonzero(np.abs(match) >= 32 - 2 * 3).tolist():
                if not 16 <= at <= len(bits) - 48:
                    continue
                over = bool(match[at] > 0)
                flip = 0 if over else 0xFFFF
                code = int(bits[at - 16:at], 2) ^ flip
                check = int(bits[at + 32:at + 48], 2) ^ flip ^ 0xFFFF
                for mode in MODES:
                    if (code ^ mode).bit_count() < 4 and (check ^ mode).bit_count() < 4:
                        # Levels hands its samples on 24 symbols late
                        sample = round(ph.time(i, at + 48) * RATE) - 24 * BAUD
                        found.append((sample, mode, over))
            ph.drop(i, max(0, len(bits) - 63))
        if found:                                   # at several places in the bit: the middle
            found.sort()
            near = [f for f in found if f[0] - found[0][0] < BAUD]
            middle = near[len(near) // 2]
            if not self._waiting or middle[0] - self._waiting[-1][0] > RATE // 2:
                self._waiting.append(middle)
        out: list[dict[str, Any]] = []
        while self._waiting and self._from + len(self._audio) >= self._waiting[0][0] + FRAME:
            out += self._frame(*self._waiting.pop(0))
        spare = len(self._audio) - FRAME - RATE
        if spare > 0:
            self._audio, self._from = self._audio[spare:], self._from + spare
        return out

    def _symbols(self, at: float, many: int, samples: float) -> np.ndarray:
        """The mean of the middle of each symbol. at: the sample where the first begins."""
        size = max(3, int(samples * 0.6))
        first = at + (samples - size) / 2 + np.arange(many)[:, None] * samples
        where = np.rint(first).astype(np.intp) + np.arange(size)
        mean: np.ndarray = self._audio[where.clip(0, len(self._audio) - 1)].mean(axis=1)
        return mean

    def _frame(self, sample: int, mode: int, over: bool) -> list[dict[str, Any]]:
        baud, levels = MODES[mode]
        # Levels takes the middle of a symbol; its smoothing is 3/5 of one
        start = sample - self._from - BAUD / 2 - 0.3 * BAUD
        if start < 64 * BAUD:
            return []
        head = self._symbols(start - 64 * BAUD, 64, BAUD)
        # fine: the sync's own edges
        best = max(np.arange(-12, 13, 2), key=lambda d: float(
            np.abs(self._symbols(start + d - 64 * BAUD, 64, BAUD) - np.median(head)).sum()))
        start += float(best)
        head = self._symbols(start - 64 * BAUD, 64, BAUD)
        middle = (np.percentile(head, 80) + np.percentile(head, 20)) / 2
        size = (np.percentile(head, 80) - np.percentile(head, 20)) / 2
        sign = -1.0 if over else 1.0

        def slices(at: float, many: int, samples: float) -> np.ndarray:
            return (self._symbols(at, many, samples) - middle) * sign / size
        info = (slices(start + 16 * BAUD, 32, BAUD) > 0).astype(np.uint8)
        raw = int("".join(map(str, info)), 2)
        fixed = fix(raw) or fix(raw ^ 1)            # it has a checksum of its own, below
        if fixed is None:
            self.bad += 1
            return []
        word = _backwards(fixed[0])
        if sum(word >> k & 15 for k in range(0, 21, 4)) & 15 != 15:
            self.bad += 1
            return []
        cycle, frame = word >> 4 & 15, word >> 8 & 127
        samples = RATE / baud
        x = slices(start + 48 * BAUD + 0.025 * RATE, baud * 1760 // 1000, samples)
        streams = [x] if baud == 1600 else [x[0::2], x[1::2]]
        out = []
        for n, part in enumerate(streams):
            for bits, name in ((part > 0, "AC"[n]), (np.abs(part) < 2 / 3, "BD"[n]))[:levels // 2]:
                # 11 blocks of 8 words, sent across: a bit of each word in turn
                table = bits.reshape(11, WORD, 8).transpose(0, 2, 1).reshape(88, WORD)
                for page in self._phase(np.packbits(table, axis=1), cycle, frame):
                    page |= {"at": (self._from + start) / RATE, "phase": name,
                             "system": f"FLEX {baud * levels // 2}"}
                    out.append(page)
        return out

    def _phase(self, table: np.ndarray, cycle: int, frame: int) -> list[dict[str, Any]]:
        words: list[int | None] = []
        for row in table:
            got = fix(int.from_bytes(row.tobytes(), "big"))
            words.append(None if got is None else _backwards(got[0]))
        first = words[0]
        if first is None:
            self.bad += 1
            return []
        if first in (0, 0x1FFFFF):
            return []
        begin, vectors = (first >> 8 & 3) + 1, first >> 10 & 63
        out, i = [], begin
        while i < vectors < 88:
            one, at, long = words[i], vectors + i - begin, False
            two = words[i + 1] if i + 1 < vectors else None
            i += 1
            if one is None or one in (0, 0x1FFFFF) or at >= 88:
                continue
            # An address of two words. Those that stand for a group, 0x1F7800 on, have one
            if one <= 0x8000 or one > 0x1F7FFE:
                long, i = True, i + 1
                if two is None:
                    continue
                who = one + ((two ^ 0x1FFFFF) << 15) + 0x1F9000
            else:
                who = one - 0x8000
            vector = words[at]
            if vector is None:
                self.bad += 1
                continue
            page = self._page(words, vector, words[at + 1] if long and at < 87 else None, who)
            if page is not None:
                out.append(page | {"who": who, "frame": f"{cycle}.{frame}"})
        return out

    def _page(self, words: list[int | None], vector: int, second: int | None,
              who: int) -> dict[str, Any] | None:
        kind = vector >> 4 & 7
        start, size = vector >> 7 & 127, vector >> 14 & 127
        if kind == 1:                               # this pager joins a group for a moment
            self._groups.setdefault(GROUPS[vector >> 17 & 15], []).append(who)
            return None
        members = len(self._groups.pop(who, [])) if who in GROUPS else 0
        facts: dict[str, Any] = {"to": f"{members or 'several'} pagers"} if who in GROUPS else {}
        if kind == 2:
            return {"kind": "tone", "text": "", "facts": facts}
        if kind in (3, 4, 7):
            size = size & 7
            body = words[start:start + size + 1] if second is None else [
                second, *words[start:start + size]]
            if None in body:
                self.bad += 1
                return None
            bits = "".join(f"{w:021b}"[::-1] for w in body if w is not None)
            bits = bits[10 if kind == 7 else 2:]
            digits = [int(bits[k:k + 4][::-1], 2) for k in range(0, len(bits) // 4 * 4, 4)]
            text = "".join(_FLEX_DIGITS[d] for d in digits if d != 12).strip()
            return {"kind": "numbers", "text": text, "facts": facts}
        if kind != 5:
            return {"kind": "data", "text": "", "facts": facts | {"words": size}}
        # With a long address the second vector word is the header
        rest = words[start:start + size] if second is None else [
            second, *words[start:start + size - 1]]
        long = second is not None
        if not rest or rest[0] is None or start + size - long > 88:
            self.bad += 1
            return None
        part, more = rest[0] >> 11 & 3, rest[0] >> 10 & 1
        number = rest[0] >> 13 & 63
        letters = ["\1\1\1" if w is None else "".join(chr(w >> k & 127) for k in (0, 7, 14))
                   for w in rest[1:]]
        text = "".join(letters)[1 if part == 3 else 0:].replace("\3", "")
        if part != 3:
            text = self._parts.pop((who, number), "… ") + text
        if more:                                    # the rest comes in a later frame
            self._parts[who, number] = text
            self._parts = dict(list(self._parts.items())[-50:])
            return None
        return {"kind": "text", "text": _clean(text.replace("\1", "?")), "facts": facts}


# ------------------------------------------------------------------ both
class PagerDecoder:
    def __init__(self, rate: float, center: float, want: dict[str, Any]) -> None:
        self.freq = want["freq"] or center
        self._slice = Slice(rate, center, self.freq, "Pagers")
        self._voice = Voice(0.0, HALF, "fm")
        self._pocsag = [Pocsag(speed) for speed in (512, 1200, 2400)]
        self._flex = Flex()
        self._once = Once(0.3)
        self._text = bool(want.get("text"))

    @property
    def bad(self) -> int:
        return self._flex.bad + sum(p.bad for p in self._pocsag)

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]:
        x = self._slice(iq)
        if x is None:
            return []
        audio = np.clip(self._voice(x), -10, 10)
        out = []
        for p in self._pocsag:
            for page in p.feed(audio):
                kind, text = page.says()
                facts = {"system": f"POCSAG {p.speed}", "function": page.function}
                if page.lost:                       # one of them can have been the next address
                    facts["damaged"] = "part of it was unreadable, what follows may be another's"
                if self._once(page.at, f"{page.address}{kind}".encode()):
                    out.append(self._tell(page.at, str(page.address), kind, text, facts))
        for f in self._flex.feed(audio):
            facts = {"system": f["system"], "frame": f["frame"]} | f["facts"]
            out.append(self._tell(f["at"], str(f["who"]), f["kind"], f["text"], facts))
        return out

    def _tell(self, at: float, who: str, kind: str, text: str,
              facts: dict[str, Any]) -> dict[str, Any]:
        if text:
            facts = facts | ({"says": text} if self._text else {"length": len(text)})
        return packet(at, kind, who, "", facts, self.freq, self._voice.level, b"")
