// monitors.js — what the Monitor can look for, and where in the spectrum that is.
// SPDX-License-Identifier: GPL-2.0-only

const range = (from, to, name) => Array.from({ length: to - from + 1 }, (_, i) => name(from + i));

const FIVE = [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165];

/**
 * freq: Hz, or by region. channels: [[name, Hz], …] instead of a free frequency. free: it can be
 * anywhere, so ask. aside: how far from it to tune, to keep the DC spike away; 0 for exactly on it. width: LoRa's.
 * text: may tell what messages say. picture: makes pictures.
 */
export const MONITORS = {
  bursts: { hint: 'Every burst goes into the Packets list below: when, where, how long, how strong. It does not decode them.' },
  ble: { rate: 8e6, aside: 1e6, channels: () => [['37 (2402 MHz)', 2402e6], ['38 (2426 MHz)', 2426e6], ['39 (2480 MHz)', 2480e6]],
    hint: 'Phones, watches, tags and sensors announce themselves on three channels; most use all three.' },
  lora: { rate: 8e6, aside: 1e6, free: true, width: true, channels: r => r === 'us' ? [['Meshtastic, LongFast', 906.875e6, 250e3], ...range(0, 7, i => [`LoRaWAN, sub-band 2, ${i}`, 903.9e6 + 200e3 * i, 125e3])] : [['Meshtastic, LongFast', 869.525e6, 250e3], ['LoRaWAN 868.1', 868.1e6, 125e3], ['LoRaWAN 868.3', 868.3e6, 125e3], ['LoRaWAN 868.5', 868.5e6, 125e3]],
    hint: 'Finds the spreading factor by itself. The sender and the length can be read; the contents are nearly always encrypted.' },
  wifi: { rate: 20e6, aside: 0, channels: () => [...range(1, 13, n => [`${n} (${2407 + 5 * n} MHz)`, 2407e6 + 5e6 * n]), ...FIVE.map(n => [`${n} (${5000 + 5 * n} MHz)`, 5e9 + 5e6 * n])],
    hint: 'The networks around you: name, address, channel, security. Most are on 1, 6 and 11. By sender makes it a list of networks. Only beacons are read, never what people send.' },
  fobs: { rate: 8e6, aside: 1e6, free: true, channels: r => r === 'us' ? [['315 MHz', 315e6], ['433.92 MHz', 433.92e6]] : [['433.92 MHz', 433.92e6], ['868.3 MHz', 868.3e6]],
    hint: 'Press a button and see which fob it was. Simple remotes, KeeLoq fobs and common weather sensors; most car keys since 2005 or so send in ways this does not read.' },
  zigbee: { rate: 8e6, aside: 1.5e6, channels: () => range(11, 26, n => [`${n} (${2405 + 5 * (n - 11)} MHz)`, 2405e6 + 5e6 * (n - 11)]),
    hint: 'Each network stays on one channel: try 11, 15, 20 and 25 first. Addresses can be read; the contents are encrypted.' },
  adsb: { rate: 8e6, aside: 1e6, freq: 1090e6, hint: 'Aircraft send who and where they are. An antenna for 1090 MHz near a window helps a lot.' },
  acars: { rate: 8e6, aside: 1e6, free: true, freq: { us: 131.5e6, eu: 131.75e6 }, hint: 'Text between aircraft and airlines. Listens on every known channel within 100 kHz of this frequency; 130, 130.45 and 136.75 MHz are worth a try too.' },
  ais: { rate: 8e6, aside: 1e6, freq: 162e6, hint: 'Ships send their position every few seconds, and their name every six minutes. Reaches as far as the antenna can see water.' },
  same: { rate: 8e6, aside: 1e6, freq: 162.475e6, regions: ['us'], hint: 'Listens on all seven weather channels at once. Most offices send a test on Wednesdays around noon. Not for your safety: keep a real weather radio.' },
  sonde: { rate: 8e6, aside: 1e6, free: true, freq: 403e6, hint: 'Launched around 11 and 23 UTC. Look for a steady signal between 400 and 406 MHz, right-click it and choose Decode here. Only the Vaisala RS41 is read.' },
  meteor: { rate: 8e6, aside: 1e6, picture: true, channels: () => [['137.9 MHz', 137.9e6], ['137.1 MHz', 137.1e6]],
    hint: 'Meteor-M N2-3 and N2-4 pass a few times a day, for about ten minutes; a pass predictor tells when. Needs an antenna for 137 MHz with a clear view of the sky.' },
  pager: { rate: 8e6, aside: 1e6, free: true, text: true, channels: r => r === 'us' ? [['929.6125 MHz', 929.6125e6], ['Amateur radio (DAPNET)', 439.9875e6]] : [['169.65 MHz (Netherlands)', 169.65e6], ['Amateur radio (DAPNET)', 439.9875e6]],
    hint: 'POCSAG and FLEX. In the US most are between 929 and 932 MHz: right-click a signal there and choose Decode here. Shows who was called, when, and how long the message was.' },
  aprs: { rate: 8e6, aside: 1e6, free: true, freq: { us: 144.39e6, eu: 144.8e6 }, hint: 'Positions, weather and messages of radio amateurs.' },
};
// Where each can be, in Hz: what is worth offering for a signal found there
const NEAR = { ble: [[2400e6, 2484e6]], zigbee: [[2403e6, 2482e6]], wifi: [[2402e6, 2483e6], [5170e6, 5835e6]], fobs: [[300e6, 350e6], [418e6, 440e6], [863e6, 870e6]], lora: [[430e6, 436e6], [863e6, 870e6], [902e6, 928e6]], adsb: [[1088e6, 1092e6]], acars: [[129e6, 137e6]],
  ais: [[161.95e6, 162.05e6]], same: [[162.39e6, 162.56e6]], sonde: [[400e6, 406.1e6]], meteor: [[137e6, 138e6]], pager: [[137.9e6, 174e6], [439.9e6, 470e6], [929e6, 932e6]], aprs: [[144e6, 146e6]] };
/** What could be decoded at f: [{ kind, channel: its number or '', freq }]. A channel if one is near, or else exactly there. */
export function decodersAt(f, region) {
  return Object.keys(NEAR).filter(k => (!MONITORS[k].regions || MONITORS[k].regions.includes(region)) && NEAR[k].some(([lo, hi]) => f >= lo && f <= hi)).map(kind => {
    const chans = channelsOf(kind, region), i = chans.reduce((b, c, k) => b < 0 || Math.abs(c[1] - f) < Math.abs(chans[b][1] - f) ? k : b, -1), free = MONITORS[kind].free;
    return i >= 0 && (!free || Math.abs(chans[i][1] - f) < 50e3) ? { kind, channel: String(i), freq: chans[i][1] } : { kind, channel: '', freq: free ? Math.round(f / 1e3) * 1e3 : usualFreq(kind, region) };
  });
}
/** Must the centre move to decode f? */
export function mustMove(kind, f, center, rate) {
  const m = MONITORS[kind], off = Math.abs(center - f);
  return rate !== m.rate || (m.aside ? off > rate / 2 - 1.3e6 || off < 0.3e6 : off > 1);
}
export const channelsOf = (kind, region) => MONITORS[kind].channels?.(region) || [];
/** Where to look, unless the person says otherwise. */
export function usualFreq(kind, region) { const { freq } = MONITORS[kind]; return typeof freq === 'object' ? freq[region] : freq ?? channelsOf(kind, region)[0]?.[1] ?? null; }
