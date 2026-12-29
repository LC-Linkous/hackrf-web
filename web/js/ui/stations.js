// stations.js — frequencies to come back to, and those a scan should pass by. No screen in here.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS } from '../device/models.js';

const KEY = 'hackrf-web.stations', MOST = 500, KINDS = ['wfm', 'nfm', 'am', 'usb', 'lsb'];
const NEAR = { wfm: 60e3, nfm: 4e3, am: 4e3, usb: 900, lsb: 900 };             // Hz: closer than this is the same one

/** One station as it should be, or null: { name, freq, mode, squelch: dBFS or null, skip }. */
export function clean(s) {
  if (!s || typeof s !== 'object' || !(s.freq >= LIMITS.freqMin && s.freq <= LIMITS.freqMax) || !KINDS.includes(s.mode)) return null;
  return { name: typeof s.name === 'string' ? s.name.trim().slice(0, 60) : '', freq: Math.round(s.freq), mode: s.mode, squelch: s.squelch >= -140 && s.squelch <= 0 && s.squelch != null ? s.squelch : null, skip: s.skip === true };
}
export function createStations() {
  let list = []; const sorted = l => l.sort((a, b) => a.freq - b.freq);
  const at = (f, within) => { let best = null, bd = Infinity; for (const s of list) { const d = Math.abs(s.freq - f); if (d < bd && d <= (within ?? NEAR[s.mode])) { best = s; bd = d; } } return best; };
  try { const l = JSON.parse(localStorage.getItem(KEY)); if (Array.isArray(l)) list = sorted(l.map(clean).filter(Boolean).slice(0, MOST)); } catch {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(list)); return true; } catch { return false; } };
  return {
    get list() { return list; }, at,
    /** Adds one, or changes the one that is there. A name is kept unless there is a new one. → the station, or null if there is no room */
    put(given) {
      const s = clean(given); if (!s) return null; const old = at(s.freq);
      if (old) { Object.assign(old, { ...s, name: s.name || old.name }); sorted(list); save(); return old; }
      if (list.length >= MOST) return null; list = sorted([...list, s]); save(); return s;
    },
    change(s, what) { const next = clean({ ...s, ...what }); if (!next || !list.includes(s)) return; Object.assign(s, next); sorted(list); save(); },
    drop(s) { list = list.filter(x => x !== s); save(); },
    /** From a setup: those that are here already stay as they are. */
    merge(more) { for (const g of Array.isArray(more) ? more : []) { const s = clean(g); if (s && !at(s.freq) && list.length < MOST) list.push(s); } list = sorted(list); save(); },
  };
}
