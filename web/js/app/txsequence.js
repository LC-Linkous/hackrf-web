// txsequence.js — the Sequence card: several signals that go out one after another.
// SPDX-License-Identifier: GPL-2.0-only
import { h } from '../ui/dom.js';
import { stepsOf } from '../ui/txform.js';
import { canSend, forSequence, sendPlan } from './transmit.js';
import { $, state } from './state.js';

let list = [], busy = false, now = 0;           // now: the number of the one on air
const MOST = 99;                                // and the identification makes a hundred
const say = t => { $('seqStatus').textContent = t; }, tidy = x => +x.toFixed(6);
const about = it => `${tidy(it.freq / 1e6)} MHz, VGA ${it.txvga} dB${it.amp ? ' and amplifier' : ''}, ${it.seconds === null ? 'once' : `${it.seconds} s`}${it.note ? `, ${it.note}` : ''}`;
const morse = () => $('seqCall').value.trim();
/** The identification goes out where the last signal did, at its level. */
function items() { const last = list.at(-1), call = morse(); return [...list, ...(call && last ? [{ name: 'Morse', prepare: { signal: { kind: 'morse', text: call, wpm: 20 }, amplitude: last.prepare.amplitude ?? 64, once: true }, freq: last.freq, txvga: last.txvga, amp: last.amp, seconds: null, long: 0 }] : [])]; }

export function refreshSequence() {
  const on = !state.rf || state.rf.has('tx_sequence'), air = state.session.state === 'tx', times = +$('seqTimes').value || 1, sum = times * list.reduce((s, it) => s + it.long, 0); $('seqForm').hidden = !on; $('seqMore').hidden = !list.length;
  for (const el of $('seqForm').querySelectorAll('button, input, select')) el.disabled = air || busy; $('seqGo').disabled = !canSend() || busy || !list.length; $('seqGo').textContent = busy ? 'Preparing…' : 'Transmit the sequence';
  const most = state.hello?.tx_max_seconds; $('seqTotal').textContent = list.length ? `${times * list.length} ${times * list.length === 1 ? 'signal' : 'signals'}, ${+sum.toFixed(1)} s on air${morse() ? ', and the identification' : ''}.${most && sum > most ? ` The limits allow ${most} s for all of it.` : ''}` : '';
}
function draw() {
  const move = (i, by) => { const [it] = list.splice(i, 1); list.splice(i + by, 0, it); draw(); }, button = (label, text, run, off) => { const b = h('button.btn.small', { type: 'button', title: label, on: { click: run } }, text); b.setAttribute('aria-label', label); b.disabled = off; return b; };
  const many = items().length; $('seqList').replaceChildren(...list.map((it, i) => h('li', { className: now && (now - 1) % many === i ? 'now' : '' }, h('span', {}, `${i + 1}.`), h('div', {}, it.name, h('small', {}, about(it))),
    h('div', {}, button('Move up', '↑', () => move(i, -1), i === 0), button('Move down', '↓', () => move(i, 1), i === list.length - 1), button('Remove', '×', () => { list.splice(i, 1); draw(); }, false))))); refreshSequence();
  if (now) for (const b of $('seqList').querySelectorAll('button')) b.disabled = true;
}
/** place: [number, of how many] while a sequence is on air, or null. */
export function sequenceAt(place) { const n = place ? place[0] : 0; if (n === now) return; now = n; draw(); }
function add(more) { if (list.length + more.length > MOST) throw new Error(`A sequence can have ${MOST} signals.`); list.push(...more); say(''); draw(); }
const attempt = run => () => { try { run(); } catch (e) { say(e.message); } };
function addSteps() {
  const it = forSequence(), what = $('seqWhat').value, values = stepsOf(...['seqFrom', 'seqTo', 'seqBy'].map(id => parseFloat($(id).value)), MOST), whole = (v, lo, hi, name) => { if (!Number.isInteger(v) || v < lo || v > hi) throw new Error(`${name}: whole numbers from ${lo} to ${hi}.`); return v; };
  add(values.map(v => {
    if (what === 'freq') { if (!(v >= 1 && v <= 6000)) throw new Error('Frequency: 1 to 6000 MHz.'); return { ...it, freq: Math.round(v * 1e6) }; } if (what === 'txvga') return { ...it, txvga: whole(v, 0, 47, 'TX VGA') };
    if (what === 'amplitude') return { ...it, prepare: { ...it.prepare, amplitude: whole(v, 1, 127, 'DAC amplitude') }, note: `DAC ${v}` };
    if (!(v >= -30 && v <= 60)) throw new Error('Signal to noise: -30 to 60.'); return { ...it, prepare: { ...it.prepare, impair: { ...it.prepare.impair, snr: v } }, note: `S/N ${v} dB` };
  }));
}
async function send() {
  const rf = state.rf; if (!canSend() || busy || !list.length) return; busy = true; say(''); refreshSequence();
  try {
    const made = await rf.txSequence({ items: items().map(({ prepare, freq, txvga, amp, seconds }) => ({ prepare, freq, txvga, amp, ...(seconds !== null && { seconds }) })), times: Math.round(+$('seqTimes').value) || 1, gap: parseFloat($('seqGap').value) || 0 });
    if (state.rf === rf) await sendPlan(made.id);
  } catch (e) { say(e.message); } finally { busy = false; refreshSequence(); }
}
export function wire() {
  $('seqForm').addEventListener('submit', e => e.preventDefault()); $('seqMore').addEventListener('input', refreshSequence);
  $('seqAdd').addEventListener('click', attempt(() => add([forSequence()]))); $('seqStepAdd').addEventListener('click', attempt(addSteps)); $('seqClear').addEventListener('click', () => { list = []; say(''); draw(); }); $('seqGo').addEventListener('click', send);
}
