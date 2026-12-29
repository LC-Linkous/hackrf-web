// turns.js — the Monitor taking turns with several kinds.
// SPDX-License-Identifier: GPL-2.0-only
import { MONITORS, channelsOf } from '../ui/monitors.js';
import { TIMES, channelOf, cleanList, own as ownRound, readyMade } from '../ui/rounds.js';
import { settings } from '../ui/settings.js';
import { decoderName, fillChannels, monitorFreq, moveMonitor, setMonitorFreq, startMonitor, stopMonitor } from './monitoring.js';
import { recorder } from './parts.js';
import { $, OLD_BRIDGE, replaying, state } from './state.js';
import { fault, refreshSessionUi } from './view.js';

const roundOf = () => { const k = $('roundSel').value; return k === 'own' ? ownRound.get() : readyMade(settings.region)[k]?.[1] || []; };
const turnName = x => { const c = channelOf(x, settings.region); return `${decoderName(x.kind).replace(/ \(.*| advertisements| networks/g, '').replace(/^Key fobs.*/, 'Fobs').replace(/:.*/, '')} ${c === '' ? `${+(x.freq / 1e6).toFixed(4)} MHz` : channelsOf(x.kind, settings.region)[c][0].replace(/ \(.*\)/, '')}`; };
export function fillRounds() { const was = $('roundSel').value; $('roundSel').replaceChildren(new Option('no, just this one', ''), ...Object.entries(readyMade(settings.region)).map(([k, [name]]) => new Option(name, k)), new Option('your own', 'own')); $('roundSel').value = was; drawRound(); }
export function drawRound() {
  const list = roundOf(), mine = $('roundSel').value === 'own';
  $('roundList').hidden = !$('roundSel').value; $('roundList').replaceChildren(...list.map((x, i) => {
    const el = document.createElement('span'), name = document.createElement('span'); el.className = 'turn'; name.textContent = turnName(x); el.append(name);
    if (!mine) { const s = document.createElement('small'); s.textContent = `${x.secs} s`; el.append(s); return el; }
    const secs = document.createElement('select'), off = document.createElement('button'); secs.append(...TIMES.map(t => new Option(t < 60 ? `${t} s` : `${t / 60} min`, t, false, t === x.secs))); secs.ariaLabel = `How long for ${turnName(x)}`; off.type = 'button'; off.textContent = '✕'; off.title = 'Take it out';
    secs.addEventListener('change', () => { list[i].secs = +secs.value; ownRound.put(list); if (state.round) state.round.turns[i].secs = +secs.value; }); off.addEventListener('click', () => { list.splice(i, 1); stopRound(); ownRound.put(list); drawRound(); }); el.append(secs, off); return el;
  }));
  if ($('roundSel').value && !list.length) $('roundList').textContent = 'Nothing yet. Choose something above, then add it.';
  refreshRound();
}
export function refreshRound() {
  const r = state.round, busy = !!r; [...$('roundList').children].forEach((el, i) => el.classList.toggle('on', busy && i === r.i)); $('roundAdd').disabled = busy || $('decodeSel').value === 'bursts' || !!MONITORS[$('decodeSel').value].picture;
  if (!r) return; const left = Math.max(0, Math.ceil((r.until - performance.now()) / 1000)), next = r.turns[(r.i + 1) % r.turns.length];
  $('monitorText').textContent = `${r.moving ? `Going to ${turnName(r.turns[r.i])}…` : `${turnName(r.turns[r.i])}, ${left} s left.`} Then ${turnName(next)}. The Packets tab, above the plots, has all of it in one list.`;
}
function addTurn() {
  try {
    const kind = $('decodeSel').value, list = $('roundSel').value ? roundOf() : ownRound.get(); if (list.length >= 30) throw new Error('Thirty turns are the most.');
    const more = cleanList([{ kind, freq: monitorFreq(), width: MONITORS[kind].width ? +$('loraWidth').value : null, secs: 10 }]); ownRound.put([...list, ...more]); $('roundSel').value = 'own'; drawRound();
  } catch (e) { fault(e.message); }
}
export function stopRound() { if (!state.round) return; clearTimeout(state.round.timer); clearInterval(state.round.clock); state.round = null; refreshSessionUi(); }
export async function startRound() {
  const rf = state.rf, all = roundOf(), turns = all.filter(x => rf?.has(x.kind)); if (!rf || state.busy || state.round) return;
  if (!turns.length) { fault(all.length ? OLD_BRIDGE : 'There is nothing to take turns with yet. Add something first.'); return; }
  if (replaying()) { fault('Taking turns moves the HackRF. A recording has only its own frequencies.'); return; }
  if (state.iqRec || recorder.on) { fault('Taking turns moves the span, which would end the recording. Stop it first.'); return; }
  state.round = { turns: structuredClone(turns), i: 0, until: 0, moving: false }; state.round.clock = setInterval(refreshRound, 500); await takeTurn();
}
/** Go to the turn it is, and come back for the next one. */
async function takeTurn() {
  const r = state.round, rf = state.rf, x = r?.turns[r.i]; if (!r || !rf) return;
  if (state.busy) { r.timer = setTimeout(takeTurn, 300); return; }                  // something else is starting: after that
  const form = state.form; r.moving = true; refreshSessionUi();
  try {
    // The list stands still while the span moves, and Listen, Scan or IQ stay open if one of them is
    if (state.monitor.on) await rf.monitorStop(); if (state.round !== r) return;
    state.monitor = { on: false }; state.form = 'iq'; $('decodeSel').value = x.kind; fillChannels(); $('monChannel').value = channelOf(x, settings.region); setMonitorFreq(x.freq); if (x.width) $('loraWidth').value = x.width;
    await moveMonitor(); await startMonitor(r.begun); r.begun = true;
  } catch (e) { fault(e.message); }
  finally { r.moving = false; if (['sweep', 'rec'].includes(state.tab)) state.form = form; }
  if (state.round !== r) { if (state.monitor.on && !state.round) stopMonitor(); return; }
  if (!state.monitor.on) { stopRound(); return; }                                    // why was said already
  r.until = performance.now() + x.secs * 1000; r.timer = setTimeout(() => { if (state.round === r) { r.i = (r.i + 1) % r.turns.length; takeTurn(); } }, r.turns.length > 1 ? x.secs * 1000 : 2 ** 31 - 1); refreshSessionUi();
}

export function wire() {
  $('roundSel').addEventListener('change', () => { stopRound(); drawRound(); });
  $('roundAdd').addEventListener('click', addTurn);
}
