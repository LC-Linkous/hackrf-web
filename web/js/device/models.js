// models.js — the HackRF One operating envelope, from hackrfpy/constants.py.
// SPDX-License-Identifier: GPL-2.0-only
//
// One model only (the HackRF One); the page checks requests against these
// before they reach the bridge, and hackrfpy checks them again.
export const LIMITS = {
  name: 'HackRF One',
  freqMin: 1e6, freqMax: 6e9,
  srMin: 2e6, srMax: 20e6, srWarnBelow: 8e6,
  lna: [0, 40, 8],        // IF gain, 8 dB steps
  vga: [0, 62, 2],        // baseband gain, 2 dB steps
  txvgaMax: 47, ampDb: 14,
  fftSizes: [256, 512, 1024, 2048, 4096, 8192],
  // all are multiples of 250 kHz, which listening and most decoders need
  sampleRates: [2e6, 2.5e6, 3e6, 4e6, 5e6, 6e6, 7e6, 8e6, 9e6, 10e6, 12e6, 12.5e6, 14e6, 15e6, 16e6, 18e6, 20e6],
  basebandBw: [1.75e6, 2.5e6, 3.5e6, 5e6, 5.5e6, 6e6, 7e6, 8e6, 9e6, 10e6, 12e6, 14e6, 15e6, 20e6, 24e6, 28e6],
};
/** Snap a gain to the device's steps, the way hackrfpy's _snap_gain does. */
export function snapGain(which, v) { const [lo, hi, step] = LIMITS[which]; return Math.min(hi, Math.max(lo, Math.round(v / step) * step)); }
/**
 * Quick picks for Scan and IQ. The first six are hackrfpy's band presets. bin_width: where
 * the usual 100 kHz would give more bins than anyone can look at.
 */
export const PRESETS = [
  { key: 'fm', group: 'Broadcast', name: 'FM broadcast', f_min: 88e6, f_max: 108e6, center: 98.1e6, sample_rate: 10e6 },
  { key: 'sw', group: 'Broadcast', name: 'AM and shortwave (1–30 MHz)', f_min: 1e6, f_max: 30e6, center: 10e6, sample_rate: 16e6 },
  { key: 'tv', group: 'Broadcast', name: 'UHF television', f_min: 470e6, f_max: 698e6, center: 539e6, sample_rate: 20e6 },
  { key: 'airband', group: 'Voice', name: 'Airband', f_min: 118e6, f_max: 137e6, center: 127.5e6, sample_rate: 8e6 },
  { key: 'milair', group: 'Voice', name: 'Military airband', f_min: 225e6, f_max: 400e6, center: 243e6, sample_rate: 20e6 },
  { key: 'vhf', group: 'Voice', name: 'VHF: 2 m, marine, weather radio', f_min: 137e6, f_max: 174e6, center: 156e6, sample_rate: 20e6 },
  { key: 'uhf', group: 'Voice', name: 'UHF: 70 cm, FRS, GMRS, PMR446', f_min: 420e6, f_max: 470e6, center: 462.6e6, sample_rate: 8e6 },
  { key: 'fobs', group: 'Devices', name: 'Key fobs, 315 MHz', f_min: 300e6, f_max: 350e6, center: 316e6, sample_rate: 8e6 },
  { key: 'ism433', group: 'Devices', name: 'ISM 433', f_min: 430e6, f_max: 440e6, center: 433.92e6, sample_rate: 8e6 },
  { key: 'ism868', group: 'Devices', name: 'ISM 868 / 915', f_min: 860e6, f_max: 930e6, center: 915e6, sample_rate: 20e6 },
  { key: 'pagers', group: 'Devices', name: 'US pagers and 900 MHz', f_min: 928e6, f_max: 960e6, center: 931e6, sample_rate: 8e6 },
  { key: 'wifi24', group: 'Devices', name: '2.4 GHz', f_min: 2400e6, f_max: 2500e6, center: 2437e6, sample_rate: 20e6 },
  { key: 'wifi5', group: 'Devices', name: '5 GHz Wi-Fi', f_min: 5150e6, f_max: 5895e6, center: 5180e6, sample_rate: 20e6, bin_width: 250e3 },
  { key: 'cell', group: 'Cellular', name: 'Cellular, 600 to 900 MHz', f_min: 617e6, f_max: 960e6, center: 751e6, sample_rate: 20e6 },
  { key: 'pcs', group: 'Cellular', name: 'Cellular, 1.7 to 2.2 GHz', f_min: 1700e6, f_max: 2200e6, center: 1960e6, sample_rate: 20e6 },
  { key: 'cband', group: 'Cellular', name: 'Cellular, 3.3 to 4 GHz', f_min: 3300e6, f_max: 4000e6, center: 3700e6, sample_rate: 20e6, bin_width: 250e3 },
  { key: 'wxsat', group: 'Space and aircraft', name: 'Weather satellites, 137 MHz', f_min: 136e6, f_max: 139e6, center: 138.5e6, sample_rate: 8e6, bin_width: 20e3 },
  { key: 'adsb', group: 'Space and aircraft', name: 'Aircraft transponders', f_min: 1020e6, f_max: 1100e6, center: 1091e6, sample_rate: 8e6 },
  { key: 'lband', group: 'Space and aircraft', name: 'GPS and L-band satellites', f_min: 1525e6, f_max: 1710e6, center: 1575.42e6, sample_rate: 8e6 },
  { key: 'wide', group: 'Everything', name: '1 MHz – 1 GHz', f_min: 1e6, f_max: 1000e6, center: 500e6, sample_rate: 20e6 },
  { key: 'all', group: 'Everything', name: '1 MHz – 6 GHz', f_min: 1e6, f_max: 6000e6, center: 915e6, sample_rate: 20e6, bin_width: 1e6 },
];
