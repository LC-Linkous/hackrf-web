// scanplan.js — cuts a range of channels into pieces that fit into one IQ span each.
// SPDX-License-Identifier: GPL-2.0-only

const USABLE = 0.75;      // of the span: the filter's edges are deaf

/** Returns [{ f_min, f_max, center }] in Hz, every channel in exactly one of them. */
export function scanWindows(f_min, f_max, step, rate) {
  const n = Math.floor((f_max - f_min) / step + 1e-6) + 1, per = Math.max(1, Math.floor(USABLE * rate / step) + 1), count = Math.ceil(n / per), out = [];
  for (let i = 0; i < count; i++) {
    const a = Math.floor(i * n / count), b = Math.floor((i + 1) * n / count) - 1, lo = Math.round(f_min + a * step), hi = Math.round(f_min + b * step);
    out.push({ f_min: lo, f_max: hi, center: Math.round((lo + hi + step) / 2) });         // the DC spike goes between two channels
  }
  return out;
}

/** The channels of one of those pieces, without those near a frequency to pass by. */
export function channelsIn({ f_min, f_max }, step, passBy) {
  const n = Math.round((f_max - f_min) / step) + 1; return Array.from({ length: n }, (_, i) => Math.round(f_min + i * step)).filter(f => !passBy.some(p => Math.abs(p - f) < step * 0.6));
}
/**
 * The same for a list of stations: [{ freqs, mode, center }]. Pieces with the same centre come one
 * after the other, so that the span moves as seldom as it can.
 */
export function listWindows(stations, rate) {
  const out = [], list = [...stations].sort((a, b) => a.freq - b.freq);
  for (let i = 0; i < list.length;) {
    let j = i; while (j < list.length && list[j].freq - list[i].freq <= USABLE * rate) j++;
    const part = list.slice(i, j), middle = (part[0].freq + part.at(-1).freq) / 2; i = j;
    // The DC spike in the centre must not be on a station
    let center = middle, best = -1; for (let k = -20; k <= 20; k++) { const c = middle + k * 0.005 * rate, away = part.map(s => Math.abs(s.freq - c)), room = Math.min(...away); if (Math.max(...away) > 0.44 * rate) continue; if (room > best * 1.2 + 1) { best = room; center = c; } }
    for (const mode of new Set(part.map(s => s.mode))) out.push({ freqs: part.filter(s => s.mode === mode).map(s => s.freq), mode, center: Math.max(1e6, Math.round(center)) });
  }
  return out;
}

/** Where people listen, by region. Hz. */
export const RANGES = {
  us: [
    { name: 'FM radio', mode: 'wfm', f_min: 88.1e6, f_max: 107.9e6, step: 200e3 },
    { name: 'NOAA Weather Radio', mode: 'nfm', f_min: 162.4e6, f_max: 162.55e6, step: 25e3 },
    { name: 'Aircraft', mode: 'am', f_min: 118e6, f_max: 136.975e6, step: 25e3 },
    { name: 'Marine VHF', mode: 'nfm', f_min: 156.05e6, f_max: 162e6, step: 25e3 },
    { name: '2 m amateur', mode: 'nfm', f_min: 144e6, f_max: 148e6, step: 12.5e3 },
    { name: '70 cm amateur', mode: 'nfm', f_min: 440e6, f_max: 450e6, step: 12.5e3 },
    { name: 'FRS and GMRS', mode: 'nfm', f_min: 462.55e6, f_max: 467.725e6, step: 12.5e3 },
  ],
  eu: [
    { name: 'FM radio', mode: 'wfm', f_min: 87.5e6, f_max: 108e6, step: 100e3 },
    { name: 'Aircraft', mode: 'am', f_min: 118e6, f_max: 136.975e6, step: 25e3 },
    { name: 'Marine VHF', mode: 'nfm', f_min: 156.05e6, f_max: 162e6, step: 25e3 },
    { name: '2 m amateur', mode: 'nfm', f_min: 144e6, f_max: 146e6, step: 12.5e3 },
    { name: '70 cm amateur', mode: 'nfm', f_min: 430e6, f_max: 440e6, step: 12.5e3 },
    { name: 'PMR446', mode: 'nfm', f_min: 446.00625e6, f_max: 446.19375e6, step: 12.5e3 },
  ],
};
