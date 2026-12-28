// monitors.js — what the Monitor can look for, and where in the spectrum that is.
// SPDX-License-Identifier: GPL-2.0-only

const range = (from, to, name) => Array.from({ length: to - from + 1 }, (_, i) => name(from + i));

/**
 * freq: Hz, or by region. channels: [[name, Hz], …] instead of a free frequency. free: it can be
 * anywhere, so ask. aside: how far from it to tune, to keep the DC spike away. width: LoRa's.
 */
export const MONITORS = {
  bursts: { hint: 'Every burst goes into the Packets list below: when, where, how long, how strong. It does not decode them.' },
  ble: { rate: 8e6, aside: 1e6, channels: () => [['37 (2402 MHz)', 2402e6], ['38 (2426 MHz)', 2426e6], ['39 (2480 MHz)', 2480e6]],
    hint: 'Phones, watches, tags and sensors announce themselves on three channels; most use all three.' },
  lora: { rate: 8e6, aside: 1e6, free: true, width: true, channels: r => r === 'us' ? [['Meshtastic, LongFast', 906.875e6, 250e3], ...range(0, 7, i => [`LoRaWAN, sub-band 2, ${i}`, 903.9e6 + 200e3 * i, 125e3])] : [['Meshtastic, LongFast', 869.525e6, 250e3], ['LoRaWAN 868.1', 868.1e6, 125e3], ['LoRaWAN 868.3', 868.3e6, 125e3], ['LoRaWAN 868.5', 868.5e6, 125e3]],
    hint: 'Finds the spreading factor by itself. The sender and the length can be read; the contents are nearly always encrypted.' },
  zigbee: { rate: 8e6, aside: 1.5e6, channels: () => range(11, 26, n => [`${n} (${2405 + 5 * (n - 11)} MHz)`, 2405e6 + 5e6 * (n - 11)]),
    hint: 'Each network stays on one channel: try 11, 15, 20 and 25 first. Addresses can be read; the contents are encrypted.' },
  adsb: { rate: 8e6, aside: 1e6, freq: 1090e6, hint: 'Aircraft send who and where they are. An antenna for 1090 MHz near a window helps a lot.' },
  acars: { rate: 8e6, aside: 1e6, free: true, freq: { us: 131.5e6, eu: 131.75e6 }, hint: 'Text between aircraft and airlines. Listens on every known channel within 100 kHz of this frequency; 130, 130.45 and 136.75 MHz are worth a try too.' },
  ais: { rate: 8e6, aside: 1e6, freq: 162e6, hint: 'Ships send their position every few seconds, and their name every six minutes. Reaches as far as the antenna can see water.' },
  same: { rate: 8e6, aside: 1e6, freq: 162.475e6, regions: ['us'], hint: 'Listens on all seven weather channels at once. Most offices send a test on Wednesdays around noon. Not for your safety: keep a real weather radio.' },
  sonde: { rate: 8e6, aside: 1e6, free: true, freq: 403e6, hint: 'Launched around 11 and 23 UTC. Look for a steady signal between 400 and 406 MHz, right-click it and choose Decode here. Only the Vaisala RS41 is read.' },
  aprs: { rate: 8e6, aside: 1e6, free: true, freq: { us: 144.39e6, eu: 144.8e6 }, hint: 'Positions, weather and messages of radio amateurs.' },
};
export const channelsOf = (kind, region) => MONITORS[kind].channels?.(region) || [];
/** Where to look, unless the person says otherwise. */
export function usualFreq(kind, region) { const { freq } = MONITORS[kind]; return typeof freq === 'object' ? freq[region] : freq ?? channelsOf(kind, region)[0]?.[1] ?? null; }
