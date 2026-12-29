"""The usual convolutional code (rate 1/2, 7 bits, 171 and 133), many pieces at a time.

sdr_dsp's viterbi_decode goes through the bits one by one, which is too slow for a
stream. This cuts the stream into pieces that overlap and takes one step in all of them.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

import numpy as np

STATES = 64
PIECE, EDGE = 160, 48       # bits kept of a piece, and extra ones to each side


def _tables() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    state = np.arange(STATES)
    before = np.stack([state << 1 & 63, state << 1 & 63 | 1])       # the newest bit is the highest
    register = state << 1 | np.arange(2)[:, None]

    def sign(taps: int) -> np.ndarray:
        x = register & taps
        return np.array([[1 if int(v).bit_count() & 1 else -1 for v in row] for row in x],
                        np.float32)
    return before, sign(0o171), sign(0o133)


BEFORE, FIRST, SECOND = _tables()


def decode(soft: np.ndarray, from_zero: bool = False) -> np.ndarray:
    """soft: two values for each bit, above zero for a likely 1. from_zero: the coder was."""
    pairs = np.asarray(soft, np.float32).reshape(-1, 2)
    n = len(pairs)
    # a short one in one piece, without edges
    piece, edge = (PIECE, EDGE) if n > PIECE + EDGE else (n, 0)
    count = max(1, -(-n // piece))
    steps = piece + 2 * edge
    padded = np.zeros((count * piece + 2 * edge, 2), np.float32)
    padded[edge:edge + n] = pairs
    at = np.arange(count)[:, None] * piece + np.arange(steps)
    y = padded[at]                                                  # piece, step, 2
    cost = np.zeros((count, STATES), np.float32)
    choice = np.zeros((steps, count, STATES), bool)
    for t in range(steps):
        if t == edge and from_zero:
            cost[0, 1:] = -1e9
        a, b = y[:, t, 0:1], y[:, t, 1:2]
        zero = cost[:, BEFORE[0]] + a * FIRST[0] + b * SECOND[0]
        one = cost[:, BEFORE[1]] + a * FIRST[1] + b * SECOND[1]
        choice[t] = one > zero
        cost = np.maximum(zero, one)
    state = np.argmax(cost, axis=1)
    out = np.zeros((count, steps), np.uint8)
    row = np.arange(count)
    for t in range(steps - 1, -1, -1):
        out[:, t] = state >> 5
        state = BEFORE[choice[t, row, state].astype(np.intp), state]
    result: np.ndarray = out[:, edge:edge + piece].reshape(-1)[:n]
    return result
