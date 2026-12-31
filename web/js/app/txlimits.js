// txlimits.js — the limits for transmitting: bands to tick on a ruler, the level and the time.
// SPDX-License-Identifier: GPL-2.0-only
import { logPlace } from '../sa.js';
import { h } from '../ui/dom.js';
import { settings } from '../ui/settings.js';
import { rangesText } from '../ui/txform.js';
import { $, state } from './state.js';

const LO = 1e6, HI = 6e9;
let limits = null, rows = [], onSaved = () => {};           // rows: { lo, hi, name, note, on, own }
const same = (a, b) => Math.abs(a.lo - b[0]) < 1 && Math.abs(a.hi - b[1]) < 1;
const usual = () => state.bands.filter(b => /( amateur|[MG]Hz devices)$/.test(b.name) && (b.region === 'all' || b.region === settings.region)).map(b => ({ lo: b.lo, hi: b.hi, name: b.name, note: b.kind === 'amateur' ? 'Amateur licence' : 'Low-power devices, with limits on level and time' }));

export function openLimits(l, saved) {
  if (!l) return; limits = l; onSaved = saved;
  const presets = usual(); rows = presets.map(p => ({ ...p, on: l.ranges.some(r => same(p, r)) }));
  for (const [lo, hi] of l.ranges) if (!presets.some(p => same(p, [lo, hi]))) rows.push({ lo, hi, name: 'Own range', note: '', on: true, own: true });
  $('limAll').checked = !l.ranges.length; $('limSome').checked = !!l.ranges.length; $('limGain').value = l.max_txvga; $('limAmp').checked = l.amp; $('limSecs').value = l.max_seconds; $('limSaid').textContent = l.problem || '';
  const b = l.bridge; $('limSecs').max = b.max_seconds; $('limSecs').value = Math.min(l.max_seconds, b.max_seconds); $('limNote').textContent = [b.ranges.length && `${rangesText(b.ranges)} MHz`, b.max_txvga < 47 && `${b.max_txvga} dB`, !b.amp && 'no amplifier', `${b.max_seconds} s`].filter(Boolean).join(', ').replace(/^/, 'The bridge was started with at most: ') + '. No page can go beyond that: bridge/.env or its options set it.';
  $('limFrom').value = $('limTo').value = ''; draw(); $('limits').showModal();
}
function draw() {
  const some = $('limSome').checked; $('limRows').hidden = !some; $('limGainOut').textContent = `${$('limGain').value} of 47 dB`;
  const list = $('limRows').querySelector('ul'), at = [...list.querySelectorAll('input')].indexOf(document.activeElement);
  list.replaceChildren(...rows.map(r => h('li', {}, h('label', {}, h('input', { type: 'checkbox', checked: r.on, on: { change: e => { r.on = e.target.checked; draw(); } } }), h('span', {}, h('b', {}, r.name), r.note && h('small', {}, r.note)), h('span.mhz', {}, `${rangesText([[r.lo, r.hi]]).replace('-', ' to ')} MHz`)))));
  if (at >= 0) list.querySelectorAll('input')[at]?.focus();
  const bar = (cls, lo, hi, title) => h(`i.${cls}`, { title, style: `left: ${100 * logPlace(Math.max(LO, lo), LO, HI)}%; width: max(3px, ${100 * (logPlace(Math.min(HI, hi), LO, HI) - logPlace(Math.max(LO, lo), LO, HI))}%)` });
  $('limRuler').replaceChildren(...(some ? rows.filter(r => r.on).map(r => bar('on', r.lo, r.hi, r.name)) : [bar('on', LO, HI, '')]), ...limits.protected.map(([a, b, what]) => bar('never', a, b, what)));
  $('limTicks').replaceChildren(...[[1e6, '1 MHz'], [1e7, '10'], [1e8, '100'], [1e9, '1 GHz'], [6e9, '6']].map(([f, t]) => h('span', { style: `left: ${100 * logPlace(f, LO, HI)}%` }, t)));
}
function add() {
  const lo = Math.round(parseFloat($('limFrom').value) * 1e6), hi = Math.round(parseFloat($('limTo').value) * 1e6);
  if (!(lo >= LO && lo < hi && hi <= HI)) { $('limSaid').textContent = 'A range goes from a lower to a higher frequency, 1 to 6000 MHz.'; return; }
  const old = rows.find(r => same(r, [lo, hi])); if (old) old.on = true; else rows.push({ lo, hi, name: 'Own range', note: '', on: true, own: true }); $('limFrom').value = $('limTo').value = ''; $('limSaid').textContent = ''; draw();
}
async function save() {
  const some = $('limSome').checked, ranges = some ? rows.filter(r => r.on).map(r => [r.lo, r.hi]) : [];
  // For the bridge an empty list means anywhere, which is not what nothing ticked should mean.
  if (some && !ranges.length) { $('limSaid').textContent = 'No band is selected.'; return; }
  if (!$('limSecs').checkValidity()) { $('limSaid').textContent = `Longest transmission: 0.1 to ${$('limSecs').max} s.`; return; }
  try { onSaved(await state.rf.txLimits({ ranges, max_txvga: Math.round(+$('limGain').value), amp: $('limAmp').checked, max_seconds: +$('limSecs').value })); $('limits').close(); } catch (e) { $('limSaid').textContent = e.message; }
}
export function wire() {
  for (const id of ['limAll', 'limSome', 'limGain']) $(id).addEventListener('input', draw);
  $('limAdd').addEventListener('click', add); $('limSave').addEventListener('click', save);
  for (const id of ['limFrom', 'limTo']) $(id).addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
}
