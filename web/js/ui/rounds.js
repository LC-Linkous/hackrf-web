// rounds.js — taking turns: several things for the Monitor to look for, one after the other. No screen in here.
// SPDX-License-Identifier: GPL-2.0-only
import { MONITORS, channelsOf, usualFreq } from './monitors.js';

const KEY = 'hackrf-web.round', MOST = 30;
export const TIMES = [5, 10, 20, 30, 60, 120, 300];
const clean = x => x && Object.hasOwn(MONITORS, x.kind) && !MONITORS[x.kind].picture && x.kind !== 'bursts' && x.freq >= 1e6 && x.freq <= 6e9 ? { kind: x.kind, freq: Math.round(x.freq), width: [125e3, 250e3, 500e3].includes(x.width) ? x.width : null, secs: TIMES.includes(x.secs) ? x.secs : 10 } : null;
export const cleanList = l => (Array.isArray(l) ? l : []).map(clean).filter(Boolean).slice(0, MOST);
/** The channel of a turn, as a number in its list, or '' for a frequency of its own. */
export function channelOf(x, region) { const i = channelsOf(x.kind, region).findIndex(c => Math.abs(c[1] - x.freq) < 1e3 && (!c[2] || !x.width || c[2] === x.width)); return i < 0 ? '' : String(i); }

/** Ready-made ones for a region: { key: [name, turns] }. */
export function readyMade(region) {
  const on = (kind, i, secs) => { const c = channelsOf(kind, region)[i]; return clean({ kind, freq: c?.[1] ?? usualFreq(kind, region), width: c?.[2], secs }); };
  return {
    nearby: ['everything nearby', [on('ble', 0, 10), on('wifi', 0, 10), on('wifi', 5, 10), on('wifi', 10, 10), on('zigbee', 4, 10), on('fobs', 0, 20), on('fobs', 1, 20), on('lora', 0, 20)]],
    wifi: ['Wi-Fi 1, 6 and 11', [on('wifi', 0, 10), on('wifi', 5, 10), on('wifi', 10, 10)]],
    ble: ['Bluetooth, all three channels', [on('ble', 0, 10), on('ble', 1, 10), on('ble', 2, 10)]],
    air: ['aircraft', [on('adsb', 0, 60), on('acars', 0, 60)]],
  };
}
export const own = { get() { try { return cleanList(JSON.parse(localStorage.getItem(KEY))); } catch { return []; } }, put(l) { try { localStorage.setItem(KEY, JSON.stringify(l)); } catch {} } };
