// baselines.js — the baselines kept in this browser. No screen in here.
// SPDX-License-Identifier: GPL-2.0-only
import { packBaseline, unpackBaseline } from './signals.js';

const KEY = 'hackrf-web.baselines', MOST = 12;
const mhz = f => +(f / 1e6).toFixed(f < 1e9 ? 1 : 0);
/** What it is called in the list: where, how and when. */
export const nameOf = b => `${mhz(b.start)} to ${mhz(b.stop)} MHz, ${b.mode === 'iq' ? 'IQ' : 'scan'}, ${new Date(b.t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`;

export function createBaselines() {
  let list = [];
  const ready = b => { const u = unpackBaseline(b); if (u) u.f = Float64Array.from({ length: u.pts }, (_, i) => u.start + u.binWidth * (i + 0.5)); return u; };
  try { const l = JSON.parse(localStorage.getItem(KEY)); if (Array.isArray(l)) list = l.map(ready).filter(Boolean).slice(0, MOST); } catch {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(list.map(({ f, ...b }) => packBaseline(b)))); return true; } catch { return false; } };
  return {
    get list() { return list; },
    /** The newest is first; the oldest goes when there are too many. → was there room to keep it after a reload? */
    add(b) { list = [ready(packBaseline(b)), ...list].slice(0, MOST); return save(); },
    drop(b) { list = list.filter(x => x !== b); save(); },
  };
}
