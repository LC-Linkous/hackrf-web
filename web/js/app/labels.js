// labels.js — labels on parts of a recording, and recording only while something is sent.
// SPDX-License-Identifier: GPL-2.0-only
import { DEFAULT_PALETTE, PALETTES, buildPixels } from '../plot/palettes.js';
import { fmtHz } from '../sa.js';
import { h } from '../ui/dom.js';
import { settings } from '../ui/settings.js';
import { boxOf, createFall } from '../ui/txfall.js';
import { withDetails } from './experiment.js';
import { loadRecordings } from './recordings.js';
import { $, replaying, state } from './state.js';

// ---------------------------------------------------------------- labels
let fall = null, name = '', box = null, changed = false;
const tall = () => $('labWhole').checked, said = t => { $('labSaid').textContent = t; }, round = (v, n) => +v.toFixed(n);
/** What the box over the waterfall means. */
export function partOf(b, o, whole) { const f = y => o.center + (0.5 - y) * o.sample_rate; return { from: round(b.l * o.seconds, 4), seconds: round((b.r - b.l) * o.seconds, 4), ...(!whole && { f_min: Math.round(f(b.b)), f_max: Math.round(f(b.t)) }) }; }
export async function openLabels(which) {
  const rf = state.rf; name = which; box = { l: 0, r: 1, t: 0, b: 1 }; changed = false; $('labTitle').textContent = `Labels: ${which}`; $('labName').value = $('labNote').value = ''; $('labWhole').checked = false; $('labList').replaceChildren(); said(''); fall.show(null); $('labels').showModal();
  try { const o = await rf.recordOverview(which), { labels } = await rf.recordLabels(which); if (state.rf !== rf || name !== which) return; fall.show(o); show(labels); part(); } catch (e) { if (name === which) said(e.message); }
}
const text = a => `${round(a.from, 3)} s, ${round(a.seconds, 3)} s long${a.f_min == null ? '' : `, ${round(a.f_min / 1e6, 4)} to ${round(a.f_max / 1e6, 4)} MHz`}${a.comment ? ` · ${a.comment}` : ''}`;
function part() { if (!fall.seen) return; const p = partOf(box, fall.seen, tall()); $('labPart').textContent = `This part: ${text({ ...p, f_min: p.f_min ?? null })}${p.f_min ? ` (${fmtHz(p.f_max - p.f_min)} wide)` : ''}`; fall.draw();
  const put = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; }; put('labFrom', p.from); put('labLong', p.seconds); for (const [id, f] of [['labLow', p.f_min], ['labHigh', p.f_max]]) { $(id).disabled = tall(); put(id, f == null ? '' : +(f / 1e6).toFixed(6)); }
}
/** The same by typing. */
function typedPart() {
  const o = fall.seen, v = id => parseFloat($(id).value); if (!o) return; const all = tall(), a = { from: v('labFrom'), seconds: v('labLong'), f_min: all ? null : v('labLow') * 1e6, f_max: all ? null : v('labHigh') * 1e6 };
  if (!(a.from >= 0 && a.seconds > 0 && a.from < o.seconds) || (!all && !(a.f_min < a.f_max))) return; const b = boxOf(a, o); if (b.r > b.l && b.b > b.t) { box = b; part(); }
}
function show(list) {
  fall.mark(list.map(a => boxOf(a, fall.seen)));
  $('labList').replaceChildren(...list.map(a => { const go = h('button.btn.small', { type: 'button', on: { click: () => { box = boxOf(a, fall.seen); $('labWhole').checked = a.f_min == null; part(); } } }, 'Show'), off = h('button.btn.small', { type: 'button', on: { click: () => change({ remove: a.id, label: a.label }) } }, '×'); off.title = 'Remove'; off.setAttribute('aria-label', `Remove ${a.label}`); return h('li', {}, h('div', {}, a.label || 'without a name', h('small', {}, text(a))), h('div', {}, go, ' ', off)); }));
}
async function change(p) { const rf = state.rf, which = name; said(''); try { const { labels } = await rf.recordLabel(which, p); if (state.rf === rf) changed = true; if (state.rf !== rf || name !== which) { if (state.rf === rf) loadRecordings(); return false; } show(labels); return true; } catch (e) { if (name === which) said(e.message); return false; } }

// ---------------------------------------------------------------- the trigger
let at = null, why = '';                        // the bridge's trigger.status while it waits
export function refreshTrigger() {
  const rf = state.rf, can = !!rf?.has('trigger'), iq = state.session.state === 'iq' && !replaying(); $('trigBox').hidden = !can; if (!can) { at = null; return; }
  for (const el of $('trigFields').querySelectorAll('input')) el.disabled = !!at; if (!$('trigFreq').value && iq) $('trigFreq').value = round((state.session.settings.center + state.session.settings.sample_rate / 4) / 1e6, 4);
  $('trigGo').textContent = at ? 'Stop waiting' : 'Wait for a signal'; $('trigGo').disabled = !at && (!iq || !!state.iqRec);
  $('trigText').textContent = !at ? (why || (iq ? '' : 'Start IQ first.')) : at.learning ? 'Measuring the noise…' : `${at.recording ? 'Recording' : 'Waiting'}: ${at.level.toFixed(0)} dBFS now, ${at.noise.toFixed(0)} dBFS is the noise, starts at ${(at.noise + at.above).toFixed(0)}. ${at.recorded} of ${at.count} recorded.${at.lost ? ' This computer is too slow to look at everything: use a lower sample rate.' : ''}`;
}
/** The event from the bridge. */
export function triggerEvent(d) {
  const more = d.recorded !== (at?.recorded ?? 0) || !d.on; at = d.on ? d : null; if (!d.on) why = d.recorded === undefined ? '' : `${d.recorded} recorded; ended because ${{ stopped: 'you stopped it', 'the session ended': 'IQ was stopped', 'it failed': 'something went wrong: see the Console' }[d.why] || d.why}.`; refreshTrigger(); if (more) loadRecordings();
}
export async function loadTrigger() { const rf = state.rf; at = null; why = ''; if (rf?.has('trigger')) try { const d = await rf.triggerStatus(); if (state.rf === rf) at = d.on ? d : null; } catch {} refreshTrigger(); }
async function wait() {
  const rf = state.rf; if (!rf) return; why = '';
  try {
    if (at) { await rf.triggerStop(); return; } const v = id => { const x = parseFloat($(id).value); if (!Number.isFinite(x)) throw new Error(`${$(id).labels[0].textContent}: type a number.`); return x; };
    at = await rf.triggerStart(withDetails({ freq: Math.round(v('trigFreq') * 1e6), width: v('trigWidth') * 1e3, above: v('trigAbove'), before: v('trigBefore'), after: v('trigAfter'), max_seconds: v('trigMost'), count: v('trigCount'), within: v('trigWithin') * 60 }));
  } catch (e) { why = e.message; } refreshTrigger();
}
export function wire() {
  fall = createFall($('labFall'), { get: () => fall.seen && { box: tall() ? { ...box, t: 0, b: 1 } : box, tall: tall() }, set: b => { box = b; part(); }, pixels: () => buildPixels(PALETTES[settings.palette] ? settings.palette : DEFAULT_PALETTE) });
  $('labWhole').addEventListener('change', part); for (const id of ['labFrom', 'labLong', 'labLow', 'labHigh']) { $(id).addEventListener('input', typedPart); $(id).addEventListener('blur', () => setTimeout(part)); } $('labForm').addEventListener('submit', async e => { e.preventDefault(); if (!fall.seen) return; if (await change({ ...partOf(box, fall.seen, tall()), label: $('labName').value, ...($('labNote').value.trim() && { comment: $('labNote').value }) })) $('labName').value = $('labNote').value = ''; });
  $('labels').addEventListener('close', () => { name = ''; if (changed) loadRecordings(); }); $('trigGo').addEventListener('click', wait);
}
