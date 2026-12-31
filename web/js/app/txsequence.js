// txsequence.js — the Sequence card: several signals that go out one after another.
// SPDX-License-Identifier: GPL-2.0-only
import { h } from '../ui/dom.js';
import { describe, stepsOf } from '../ui/txform.js';
import { canAdd, canSend, forSequence, formBack, sendPlan } from './transmit.js';
import { $, state } from './state.js';

let list = [], busy = false, now = 0;           // now: the number of the one on air
let step = 0;                                   // where the signal went that was just moved
let editing = null, fresh = [];                 // the signal that is back in the fields; the ones just added or changed
const MOST = 99;                                // and the identification makes a hundred
const say = t => { $('seqStatus').textContent = t; }, said = t => { $('seqSaid').textContent = t; };
const morse = () => $('seqCall').value.trim();
/** The identification goes out where the last signal did, at its level. */
function items() { const last = list.at(-1), call = morse(); return [...list, ...(call && last ? [{ prepare: { signal: { kind: 'morse', text: call, wpm: 20 }, amplitude: last.prepare.amplitude ?? 64, once: true }, freq: last.freq, txvga: last.txvga, amp: last.amp, seconds: null, long: 0 }] : [])]; }

let wasAir = false;
export function refreshSequence() {
  if (wasAir !== (state.session.state === 'tx')) { wasAir = !wasAir; draw(); return; }          // its rows are locked while anything is on air
  const on = !state.rf || state.rf.has('tx_sequence'), air = state.session.state === 'tx', times = +$('seqTimes').value || 1, sum = times * list.reduce((s, it) => s + it.long, 0), many = times * list.length; $('seqForm').hidden = $('seqAddBox').hidden = $('seqAdd').hidden = !on; $('seqMore').hidden = !list.length; $('seqHint').hidden = !!list.length;
  for (const el of [...$('seqMore').querySelectorAll('button, input'), ...$('seqAddBox').querySelectorAll('button, input, select')]) el.disabled = air || busy; $('seqAdd').disabled = $('seqStepAdd').disabled = air || busy || !canAdd(); $('seqGo').disabled = !canSend() || busy || !list.length; $('seqGo').textContent = busy ? 'Preparing…' : 'Transmit the sequence';
  $('seqAdd').textContent = editing ? `Update signal ${list.indexOf(editing) + 1}` : '+ Add to sequence'; $('seqLeave').hidden = !editing; $('seqStepBox').hidden = !!editing;
  const gap = parseFloat($('seqGap').value) || 0; $('seqHowNow').textContent = `${times === 1 ? 'Once' : `${times} times`}, ${gap ? `${gap} s of extra pause` : 'no extra pause'}, ${morse() ? `Morse ID ${morse()}` : 'no Morse ID'}`;
  const most = state.hello?.tx_max_seconds; $('seqTotal').textContent = list.length ? `${many} ${many === 1 ? 'signal' : 'signals'}, ${+sum.toFixed(1)} s on air${morse() ? ', and the identification' : ''}.${most && sum > most ? ` The limits allow ${most} s for all of it.` : ''}` : '';
}
function draw() {
  const move = (i, by) => { const [it] = list.splice(i, 1); list.splice(i + by, 0, it); step = by; draw(); }, button = (label, text, run, off) => { const b = h('button.btn.small', { type: 'button', title: label, on: { click: run } }, text); b.setAttribute('aria-label', label); b.disabled = off; return b; };
  const many = items().length, was = document.activeElement?.closest?.('#seqList li'), at = was && [...$('seqList').children].indexOf(was), which = was && [...was.querySelectorAll('button')].indexOf(document.activeElement); $('seqList').replaceChildren(...list.map((it, i) => {
    const d = describe(it), open = h('button.open', { type: 'button', title: 'Change it in Set up', on: { click: () => edit(it) } }, d.name, h('small', {}, [d.more, `${d.at} MHz`, d.level, it.seconds === null ? 'once' : `${it.seconds} s`].filter(Boolean).join(' · '))), cls = [now && (now - 1) % many === i && 'now', it === editing && 'edit', fresh.includes(it) && 'fresh'].filter(Boolean).join(' ');
    return h('li', { className: cls }, h('span.no', {}, `${i + 1}`), open, h('div.acts', {}, button('Move up', '↑', () => move(i, -1), i === 0), button('Move down', '↓', () => move(i, 1), i === list.length - 1), button('Remove', '×', () => { list.splice(i, 1); if (it === editing) leave(); draw(); }, false)));
  })); fresh = []; refreshSequence(); if (state.session.state === 'tx' || busy) for (const b of $('seqList').querySelectorAll('button')) b.disabled = true;
  // The list is new, but whoever uses the keyboard is still at the same button of the same signal
  if (was) { const row = $('seqList').children[Math.min(at + step, list.length - 1)], b = row?.querySelectorAll('button')[which]; (b && !b.disabled ? b : row?.querySelector('button') || $('seqAdd')).focus({ preventScroll: true }); } step = 0;
}
/** Back into the fields with it. The button there then changes it instead of adding another. */
async function edit(it) { if (state.session.state === 'tx' || busy) return; editing = it; said(''); draw(); $('txForm').scrollIntoView({ block: 'nearest' }); await formBack(it.form); }
function leave() { editing = null; said(''); }
/** place: [number, of how many] while a sequence is on air, or null. */
export function sequenceAt(place) { const n = place ? place[0] : 0; if (n === now) return; now = n; draw(); }
function add(more) { if (list.length + more.length > MOST) throw new Error(`A sequence can have ${MOST} signals.`); list.push(...more); fresh = more; say(''); draw(); said(more.length === 1 ? `Added as signal ${list.length}.` : `Added ${more.length}, as signals ${list.length - more.length + 1} to ${list.length}.`); }
function addOrUpdate() {
  const it = forSequence(); if (!editing) return add([it]); const i = list.indexOf(editing); list[i] = it; fresh = [it]; editing = null; say(''); draw(); said(`Signal ${i + 1} is changed.`);
}
const attempt = run => () => { try { run(); } catch (e) { said(e.message); } };
function addSteps() {
  const it = forSequence(), what = $('seqWhat').value, values = stepsOf(...['seqFrom', 'seqTo', 'seqBy'].map(id => parseFloat($(id).value)), MOST), whole = (v, lo, hi, name) => { if (!Number.isInteger(v) || v < lo || v > hi) throw new Error(`${name}: whole numbers from ${lo} to ${hi}.`); return v; };
  const now = (change, ids = {}, typed = {}) => ({ ...it, ...change, form: { ...it.form, ids: { ...it.form.ids, ...ids }, typed: { ...it.form.typed, ...typed } } });      // its fields go along, to be changed later
  add(values.map(v => {
    if (what === 'freq') {
      if (!(v >= 1 && v <= 6000)) throw new Error('Frequency: 1 to 6000 MHz.'); if (it.form.kind === 'ble') throw new Error('Its channel sets the frequency.'); const w = it.prepare.signal?.kind === 'chirp' ? it.prepare.signal.width / 2e6 : 0;
      return now({ freq: Math.round(v * 1e6) }, { txFreq: String(v) }, w ? { start: String(+(v - w).toFixed(6)), stop: String(+(v + w).toFixed(6)) } : {});
    }
    if (what === 'txvga') return now({ txvga: whole(v, 0, 47, 'TX VGA') }, { txvga: String(v) });
    if (what === 'amplitude') return now({ prepare: { ...it.prepare, amplitude: whole(v, 1, 127, 'DAC amplitude') } }, { txAmpl: String(v), txScale: true });
    if (!(v >= -30 && v <= 60)) throw new Error('Signal to noise: -30 to 60.'); if (it.form.kind === 'tone') throw new Error('Nothing can be added to the plain carrier.'); return now({ prepare: { ...it.prepare, impair: { ...it.prepare.impair, snr: v } } }, { 'imp-snr': String(v) });
  }));
}
async function send() {
  const rf = state.rf; if (!canSend() || busy || !list.length) return; busy = true; say(''); said(''); draw();
  try {
    const made = await rf.txSequence({ items: items().map(({ prepare, freq, txvga, amp, seconds }) => ({ prepare, freq, txvga, amp, ...(seconds !== null && { seconds }) })), times: Math.round(+$('seqTimes').value) || 1, gap: parseFloat($('seqGap').value) || 0 });
    if (state.rf === rf) await sendPlan(made.id);
  } catch (e) { say(e.message); } finally { busy = false; draw(); }
}
export function wire() {
  $('seqForm').addEventListener('submit', e => e.preventDefault()); $('seqMore').addEventListener('input', refreshSequence);
  $('seqAdd').addEventListener('click', attempt(addOrUpdate)); $('seqStepAdd').addEventListener('click', attempt(addSteps)); $('seqLeave').addEventListener('click', () => { leave(); draw(); }); $('seqClear').addEventListener('click', () => { list = []; leave(); say(''); draw(); }); $('seqGo').addEventListener('click', send);
}
