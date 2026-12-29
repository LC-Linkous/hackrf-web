"""Decoders: from the span's samples to packets that mean something.

Each is a class made with (rate, center, want) that raises BridgeError if it can't
work there, and has block(number, iq) -> list of packets. `bad` counts packets
whose checksum was wrong. A packet is a dict:

    at      seconds since the first block
    type    what the protocol calls it
    who     the sender's address
    name    the sender's name, if it is known by now, or ""
    info    one line of what it says
    facts   the same as {name: value}, to add up what is known of a sender
    freq    Hz        level   dBFS        raw   hex, as it was on the air
    picture only from satellites: 8 lines of one channel, see PROTOCOL.md

The filters and demodulators are sdr_dsp's. What is here is the protocols.
"""
# SPDX-License-Identifier: GPL-2.0-only
from __future__ import annotations

from typing import Any, Protocol

import numpy as np

from .acars import AcarsDecoder
from .adsb import AdsbDecoder
from .ais import AisDecoder
from .aprs import AprsDecoder
from .ble import BleDecoder
from .fobs import FobDecoder
from .lora import LoraDecoder
from .lrpt import LrptDecoder
from .pager import PagerDecoder
from .rs41 import SondeDecoder
from .same import SameDecoder
from .wifi import WifiDecoder
from .zigbee import ZigbeeDecoder


class Decoder(Protocol):
    @property
    def bad(self) -> int: ...

    def block(self, number: int, iq: np.ndarray) -> list[dict[str, Any]]: ...


class MakeDecoder(Protocol):
    def __call__(self, rate: float, center: float, want: dict[str, Any]) -> Decoder:
        """want: `freq` in Hz or None; for LoRa also `width` in Hz, and `sf`, 0 for any;
        for pagers `text`, whether to tell what they say."""


DECODERS: dict[str, MakeDecoder] = {
    "ble": BleDecoder, "adsb": AdsbDecoder, "ais": AisDecoder, "acars": AcarsDecoder,
    "aprs": AprsDecoder, "same": SameDecoder, "sonde": SondeDecoder, "lora": LoraDecoder,
    "zigbee": ZigbeeDecoder, "wifi": WifiDecoder, "pager": PagerDecoder, "fobs": FobDecoder,
    "meteor": LrptDecoder}
