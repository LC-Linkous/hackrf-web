// configs.js — the page's setup as one object: to keep under a name, to save as a file, to load again.
// SPDX-License-Identifier: GPL-2.0-only

import { OWN } from './settings.js';

const KEY = 'hackrf-web.configs', LAST = 'hackrf-web.last', FORMAT = 'hackrf-web-config', MOST = 50;
/**
 * The fields that belong to a setup, in the order they have to be filled in: what to look for
 * decides which channels there are. Left out on purpose: everything that transmits, the RF
 * amplifier, and showing what pagers say. Those are for a person to switch on.
 */
export const FIELDS = ['fMin', 'fMax', 'binWidth', 'center', 'sampleRate', 'fftSize', 'avgN', 'detSel', 'overlapSel', 'windowSel', 'filterSel', 'dcBox', 'lna', 'vga',
  'decodeSel', 'monChannel', 'monFreq', 'loraWidth', 'above', 'gapMs', 'monMin', 'monMax', 'packetView',
  'listenFreq', 'listenMode', 'stereoBox', 'squelch', 'volume', 'scanMin', 'scanMax', 'scanStep', 'stay', 'saveSecs', 'recMax', 'standOut', 'onlyNew', 'hideSaved',
  'runCount', 'runSecs', 'runEvery', 'runWait', 'runSettle', 'stepVary', 'stepFrom', 'stepTo', 'stepBy', 'stepFreq', 'stepWidth', 'stepSecs', 'stepSettle', 'stepWait'];

export function readFields(byId) { return Object.fromEntries(FIELDS.map(id => [id, byId(id)]).filter(([, el]) => el).map(([id, el]) => [id, el.type === 'checkbox' ? el.checked : el.value])); }
/** Puts one value in its field, if that field could have produced it. → did it? */
export function putField(el, v) {
  if (el.type === 'checkbox') { if (typeof v !== 'boolean') return false; el.checked = v; return true; }
  if (typeof v !== 'string' && typeof v !== 'number') return false; v = String(v);
  if (el.options) { if (![...el.options].some(o => o.value === v)) return false; el.value = v; return true; }
  if (v !== '' && !Number.isFinite(+v)) return false;
  if (v !== '' && ((el.min !== '' && +v < +el.min) || (el.max !== '' && +v > +el.max))) return false;
  el.value = v; return true;
}
export const make = (settings, fields, windows, app) => { const rest = Object.fromEntries(Object.entries(settings).filter(([k]) => !OWN.includes(k))); return { format: FORMAT, version: 1, app, saved: new Date().toISOString(), settings: rest, fields, windows }; };
/** A file someone chose → its config, or an error that says what is wrong. */
export function parse(text) {
  let c; try { c = JSON.parse(text); } catch { throw new Error('That file is not JSON.'); }
  if (c?.format !== FORMAT) throw new Error('That file is not a configuration of this page.');
  if (!(c.version <= 1)) throw new Error('That configuration comes from a newer version of this page.');
  const object = x => x && typeof x === 'object' && !Array.isArray(x) ? x : {};
  return { ...c, settings: object(c.settings), fields: object(c.fields), windows: object(c.windows) };
}

const read = (key, other) => { try { return JSON.parse(localStorage.getItem(key)) ?? other; } catch { return other; } };
const write = (key, v) => { try { localStorage.setItem(key, JSON.stringify(v)); return true; } catch { return false; } };
/** The ones kept in this browser: { name: config }. */
export const kept = {
  all: () => { const all = read(KEY, {}); return all && typeof all === 'object' && !Array.isArray(all) ? all : {}; },
  put(name, config) { const all = kept.all(); if (!Object.hasOwn(all, name) && Object.keys(all).length >= MOST) return false; return write(KEY, { ...all, [name]: config }); },
  drop(name) { const { [name]: gone, ...rest } = kept.all(); write(KEY, rest); },
};
export const last = { get: () => read(LAST, null), put: c => write(LAST, c), drop: () => { try { localStorage.removeItem(LAST); } catch {} } };
