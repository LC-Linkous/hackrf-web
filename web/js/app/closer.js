// closer.js — the Channel, Sound and Eye views: which channel, asking the bridge for it, drawing it.
// SPDX-License-Identifier: GPL-2.0-only
import { frameToSweep } from '../device/hackrf.js';
import { LIMITS } from '../device/models.js';
import { renderAdjacent, renderEye, renderSound, renderSymbols } from '../plot/closer.js';
import { renderSpectrum } from '../plot/spectrum.js';
import { fmtHzExact } from '../sa.js';
import { levelRange } from '../ui/settings.js';
import { WIDTH, heardAt } from './listening.js';
import { panes } from './parts.js';
import { $, OLD_BRIDGE, chart, replaying, state } from './state.js';

const CLOSE = ['channel', 'eye', 'symbols', 'adjacent'], KEEP = 10;      // views that need the bridge's zoom; seconds of sound kept here
export const isCloser = view => view === 'sound' || CLOSE.includes(view);
/** The bridge looks at one channel in one way for a page. The spectrum comes with any of them. */
const WAYS = { adjacent: 'Adjacent channels', symbols: 'Modulation', eye: 'Eye' }, way = () => Object.keys(WAYS).find(v => shown([v])) || 'channel';
let asked = '', asking = false, live = false, last = null, eye = null, symbols = null, why = '', ring = null, follow = true;
const shown = list => state.view === 'plots' && panes.panes.some(p => list.includes(p.view));

/** What the fields over the plot say. */
function want() {
  const freq = Math.round(parseFloat($('zoomFreq').value) * 1e6), width = +$('zoomWidth').value, rate = parseFloat($('zoomRate').value) * 1e3;
  if (!(freq >= LIMITS.freqMin && freq <= LIMITS.freqMax)) throw new Error('Type the frequency of a channel.');
  const base = { freq, width }, how = way(), symbol_rate = rate > 0 ? rate : null; if (how === 'eye' || how === 'channel') return { ...base, kind: $('zoomKind').value, symbol_rate };
  if (!state.rf?.has('constellation')) throw new Error(OLD_BRIDGE);
  if (how === 'adjacent') { const spacing = parseFloat($('zoomSpacing').value) * 1e3; if (!(spacing >= width)) throw new Error('The channels must be at least as far apart as they are wide.'); return { ...base, spacing }; }
  const rolloff = parseFloat($('zoomRoll').value); if (!(rolloff >= 0.05 && rolloff <= 1)) throw new Error('Roll-off: 0.05 to 1.'); return { ...base, kind: 'iq', symbol_rate, modulation: $('zoomMod').value, rolloff };
}
/** Look at another channel. By hand, it stays there; otherwise it goes along with what is listened to. */
export function lookCloser(freq, width = null, byHand = true) {
  follow = !byHand; $('zoomFreq').value = +(freq / 1e6).toFixed(6);
  if (width) $('zoomWidth').value = String([...$('zoomWidth').options].map(o => +o.value).find(w => w >= width) || $('zoomWidth').lastElementChild.value); refreshCloser();
}
/** Show or hide the fields, and ask the bridge for what the views on screen need. */
export function refreshCloser() {
  const any = shown(CLOSE), s = state.session, a = state.audio; $('zoomBar').hidden = !any && !shown(['sound']); for (const el of document.querySelectorAll('[data-zoom]')) el.hidden = !shown(el.dataset.zoom.split(' '));
  if (follow && a.on && a.freq) { const { lo, hi } = heardAt(a), f = +(((lo + hi) / 2) / 1e6).toFixed(6); if (+$('zoomFreq').value !== f) { $('zoomFreq').value = f; $('zoomWidth').value = String(a.mode === 'wfm' ? 200e3 : WIDTH[a.mode] > 12e3 ? 25e3 : WIDTH[a.mode] > 8e3 ? 12500 : 5000); } }
  if (!$('zoomSpacing').value) $('zoomSpacing').value = +$('zoomWidth').value / 1e3;
  if (!$('zoomFreq').value && s.state === 'iq') $('zoomFreq').value = +((s.settings.center + s.settings.sample_rate / 4) / 1e6).toFixed(4);
  sync(any);
}
async function sync(any) {
  const rf = state.rf, s = state.session; if (asking) return;
  if (!rf || s.state !== 'iq' || !rf.has('zoom')) { asked = ''; last = eye = symbols = null; why = !rf || s.state !== 'iq' ? 'This view needs IQ mode.' : state.demo ? 'Not in the demo.' : OLD_BRIDGE; return; }
  if (!any) { if (asked) { asked = ''; last = eye = symbols = null; rf.zoomStop().catch(() => {}); } return; }
  let p; try { p = want(); } catch (e) { why = e.message; last = null; return; }
  const key = JSON.stringify([p, s.settings.center, s.settings.sample_rate, state.playedFrom]); if (key === asked) return;
  asked = key; live = false; last = eye = symbols = null; why = 'Waiting for the channel…'; asking = true; chart.dirty = true;
  try { live = true; await rf.zoom(p); } catch (e) { live = false; last = eye = symbols = null; why = e.message; rf.zoomStop().catch(() => {}); } finally { asking = false; } refreshCloser();
}
export function zoomFrame(fr) { if (!asked || !live || fr.freq !== Math.round(parseFloat($('zoomFreq').value) * 1e6)) return; last = fr; if (fr.eye) eye = { ...fr, came: performance.now() }; if (fr.points_iq) symbols = { ...fr, came: performance.now() }; if (shown(CLOSE)) chart.dirty = true; }
/** What is heard, kept for the Sound view. */
export function soundFrame(fr) {
  const n = fr.channels || 1; if (!ring || ring.data.length !== n || ring.key !== `${fr.freq}${fr.mode}`) ring = { data: Array.from({ length: n }, () => new Float32Array(KEEP * fr.sample_rate)), at: 0, have: 0, key: `${fr.freq}${fr.mode}`, rate: fr.sample_rate };
  const size = ring.data[0].length; for (let c = 0; c < n; c++) for (let i = 0; i < fr.count; i++) ring.data[c][(ring.at + i) % size] = fr.pcm[n * i + c] / 32768;
  ring.at += fr.count; ring.have = Math.min(size, ring.have + fr.count); if (shown(['sound'])) chart.dirty = true;
}
/** → what is in the way of drawing, or draws and returns ''. */
export function drawCloser(ctx, W, H, view) {
  if (view === 'sound') { if (!ring || !state.audio.on) return state.audio.on && !state.listening ? 'Another page is listening.' : 'This view shows what you hear. Press Listen.'; renderSound(ctx, W, H, ring, ring.rate, +$('soundSecs').value); return ''; }
  if (!asked || !last) return why || 'Waiting for the channel…';
  if (WAYS[view] && view !== way()) return `One of these at a time: ${WAYS[way()]} is open in another window.`;
  if (view === 'adjacent') { if (!last.beside) return why || 'Waiting for the channel…'; renderAdjacent(ctx, W, H, last); return ''; }
  if (view === 'symbols') { if (!symbols) return 'No symbol clock in it yet: nothing is sent, or the width does not fit: it must hold the symbol rate and a third more. Typing the symbol rate can help.'; renderSymbols(ctx, W, H, symbols, (performance.now() - symbols.came) / 1000); return ''; }
  if (view === 'eye') { if (!eye) return `No clock in it yet: nothing is sent, or it is not ${$('zoomKind').value === 'fm' ? 'FSK' : 'on and off keying'}, or the width doesn't fit. Typing the symbol rate can help.`; renderEye(ctx, W, H, eye, (performance.now() - eye.came) / 1000); return ''; }
  const sw = frameToSweep({ ...last, mode: 'iq', unit: 'dBFS' }), a = state.audio; renderSpectrum(ctx, W, H, sw, { max: null, min: null, avg: null }, null, state.markers.filter(f => f >= sw.start && f <= sw.stop), null, levelRange(), 'dBFS', a.on && a.freq ? heardAt(a) : null);
  return '';
}
export const closerAbout = () => {
  const q = symbols?.points_iq, b = last?.beside;
  if (shown(['adjacent'])) return b ? 'In dB against the channel (dBc). This receiver adds noise and mixing products of its own: repeat it with 10 dB less gain, and what is real stays the same.' : '';
  if (shown(['symbols'])) return !q ? '' : q.locked ? '' : q.used < 0.6 * q.points * (1 - Math.exp(-q.count / q.points)) ? `Only ${q.used} of ${q.points} points are used: probably another modulation.` : 'No clear constellation: another modulation or roll-off, or too much noise.';
  return inChannel();
};
const inChannel = () => last && shown(['channel']) ? `${fmtHzExact(last.freq)}: ${last.power?.toFixed(1)} dBFS in the channel, RBW ${last.rbw < 1000 ? `${last.rbw.toFixed(last.rbw < 10 ? 1 : 0)} Hz` : `${(last.rbw / 1e3).toFixed(1)} kHz`}` : '';

export function wire() {
  for (const id of ['zoomFreq', 'zoomWidth', 'zoomKind', 'zoomRate', 'zoomMod', 'zoomRoll', 'zoomSpacing']) $(id).addEventListener('change', () => { if (id === 'zoomFreq') follow = false; if (id === 'zoomWidth' && !($('zoomSpacing').value * 1e3 >= +$('zoomWidth').value)) $('zoomSpacing').value = +$('zoomWidth').value / 1e3; refreshCloser(); chart.dirty = true; });
  $('soundSecs').addEventListener('change', () => { chart.dirty = true; }); $('zoomFollow').addEventListener('click', () => { follow = true; refreshCloser(); });
  setInterval(() => { if ((eye && performance.now() - eye.came > 2000 && shown(['eye'])) || (symbols && performance.now() - symbols.came > 2500 && shown(['symbols']))) chart.dirty = true; const t = closerAbout(); if ($('zoomAbout').textContent !== t) $('zoomAbout').textContent = t; $('zoomFollow').disabled = !state.audio.on || !!replaying() && !state.listening; }, 500);
}
