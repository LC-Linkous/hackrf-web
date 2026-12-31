// hunting.js — signals that stand out, and baselines to compare with.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS } from '../device/models.js';
import { bandsAt } from '../plot/bands.js';
import { nameOf as baseName } from '../ui/baselines.js';
import { stamp } from '../ui/export.js';
import { showMenu } from '../ui/menu.js';
import { channelsOf, decodersAt } from '../ui/monitors.js';
import { settings } from '../ui/settings.js';
import { createTaking, isNew, mismatch, signalsCsv } from '../ui/signals.js';
import { save } from './experiment.js';
import { showGains } from './cards.js';
import { WIDTH, listenAt, listenHere, saveStation } from './listening.js';
import { decodeHere, decoderName } from './monitoring.js';
import { baselines, dock, recorder, refreshDock, sigList, signals, stationList, stations } from './parts.js';
import { buildLegend, isLive } from './plots.js';
import { run, setSelect, setTab, tuneTo, updateRbw } from './session.js';
import { $, chart, replaying, say, state } from './state.js';

const TAKE = 10, TAKE_FRAMES = 5;      // seconds, and at least that many frames
let lookedAt = 0;
/** Every frame comes by here. Five a second are enough to look at. */
export function lookForSignals(sw) {
  const t = state.taking;
  if (t && !t.add(sw)) stopTaking('The scan changed, so there is no baseline. Take it again.');
  else if (t && sw.t - t.since >= TAKE * 1000 && t.base.frames >= TAKE_FRAMES) { const kept = baselines.add(t.base); state.taking = null; useBaseline(baselines.list[0]); state.baseNote = kept ? '' : 'This browser has no room to keep it after a reload.'; }
  if (t) refreshBase();
  const now = performance.now(); if (now - lookedAt < 200) return; lookedAt = now;
  const was = signals.list.length; signals.feed(sw, +$('standOut').value, state.base); sigList.at(sw.t / 1000);
  if (signals.list.length !== was) refreshDock(); if (dock.open === 'signals') sigList.draw(); if (state.base) refreshBase();
}
export function stopTaking(why) { state.taking = null; state.baseNote = why; refreshBase(); }
function takeBaseline() {
  if (state.taking) { stopTaking(''); return; }
  const sw = state.sweep; if (!sw || !isLive(sw)) return;
  state.taking = createTaking(sw, Date.now()); state.taking.since = sw.t; state.baseNote = ''; refreshBase();
}
/** b: one of baselines.list, or null. What was new against another one no longer is. */
function useBaseline(b) { state.base = b; state.baseNote = ''; for (const s of signals.list) s.over = null; fillBaselines(); refreshBase(); sigList.draw(true); buildLegend(); chart.dirty = true; }
function fillBaselines() { $('baseSel').replaceChildren(new Option('nothing', ''), ...baselines.list.map((b, i) => new Option(baseName(b), i))); const i = baselines.list.indexOf(state.base); $('baseSel').value = i < 0 ? '' : String(i); }
export function refreshBase() {
  const b = state.base, sw = state.sweep, live = !!sw && isLive(sw), t = state.taking, why = b && live ? mismatch(b, sw) : '';
  $('baseBtn').disabled = !live; say('baseBtn', t ? 'Cancel' : 'Take a baseline'); $('baseDrop').hidden = !b || !!t; $('baseUse').hidden = !b || !!t || (live && !why) || !!replaying(); $('baseSel').disabled = !!t;
  const fresh = b ? signals.list.filter(isNew).length : 0;
  say('baseText', t ? `Remembering what is usual: ${Math.max(1, Math.ceil(TAKE - (sw.t - t.since) / 1000))} s…` : state.baseNote || (!b ? 'A baseline remembers what is usual here. Compare with it later, and what is new stands out.' : !live ? 'Compared as soon as it runs with the same settings.' : why ? `Not compared. ${why}.` : fresh ? `${fresh} signal${fresh === 1 ? ' is' : 's are'} not in it: see Signals below.` : 'Nothing new so far.'));
}
/** Set the fields as they were for the baseline, and go. The amplifier is for a person to switch. */
async function runLikeBaseline() {
  const b = state.base; if (!b || state.busy) return; const g = b.gains;
  setTab(b.mode); $('presetSel').value = '';
  if (b.mode === 'iq') { $('center').value = +((b.start + b.stop) / 2e6).toFixed(5); setSelect('sampleRate', Math.round(b.stop - b.start)); if (b.fft) setSelect('fftSize', b.fft); if (b.avg) setSelect('avgN', b.avg); updateRbw(); }
  else { $('fMin').value = Math.round(b.start / 1e6); $('fMax').value = Math.round(b.stop / 1e6); if (b.asked) setSelect('binWidth', b.asked); else $('binWidth').value = ''; }
  if (g.lna != null) $('lna').value = g.lna; if (g.vga != null) $('vga').value = g.vga; showGains();
  if (!!g.antenna_power !== $('antPower').checked) { state.baseNote = `It was taken with antenna power ${g.antenna_power ? 'on' : 'off'}. Switch it yourself, if that is safe for what is connected.`; refreshBase(); }
  if (g.amp != null && $('amp').checked !== g.amp) { state.baseNote = `It was taken with the RF amplifier ${g.amp ? 'on' : 'off'}. Switch it yourself, if that is safe for what is connected.`; refreshBase(); }
  if (state.rf) await run(true);
}
/** The buttons beside a signal. */
export function signalActions(s) {
  const rf = state.rf, off = !rf || !!state.busy || state.session.state === 'tx' || !!state.iqRec || recorder.on, kinds = decodersAt(s.f, settings.region).filter(d => rf?.has(d.kind));
  return [
    { text: 'Listen', disabled: off || !rf.has('audio') || (state.audio.on && !state.listening), run: () => listenHere(s.f) },
    { text: 'IQ', title: 'Centre IQ mode beside it', disabled: off || !!replaying(), run: () => tuneTo(Math.max(LIMITS.freqMin, s.f - Math.min(1e6, 0.15 * +$('sampleRate').value))) },
    { text: 'Decode ▾', title: kinds.length ? '' : 'Nothing this page decodes is usual there', disabled: off || !kinds.length || !rf.has('monitor'), run: e => { const r = e.currentTarget.getBoundingClientRect(); showMenu(r.left, r.bottom + 4, kinds.map(d => ({ text: `${decoderName(d.kind)}${d.channel === '' ? '' : `, ${channelsOf(d.kind, settings.region)[d.channel][0]}`}`, run: () => decodeHere(d) }))); } },
    { text: 'Save', title: 'Keep it under Stations', run: () => { const have = stations.at(s.f); if (have) { dock.show('stations'); stationList.nameIt(have); return; } const { freq, mode } = listenAt(s.f); saveStation(s.width > 1.2 * WIDTH[mode] || Math.abs(freq - s.f) < 3e3 ? freq : Math.round(s.f / 500) * 500, mode, null); } },
    { text: '✕', title: 'Take it off the list. It comes back if it is still there', run: () => { signals.drop(s.id); state.pointed = null; refreshDock(); sigList.draw(true); chart.dirty = true; } },
  ];
}

export function wire() {
  $('baseBtn').addEventListener('click', takeBaseline);
  $('baseUse').addEventListener('click', runLikeBaseline);
  $('baseSel').addEventListener('change', () => useBaseline(baselines.list[$('baseSel').value] || null));
  $('baseDrop').addEventListener('click', () => { if (!state.base || !confirm(`Delete the baseline “${baseName(state.base)}”?`)) return; baselines.drop(state.base); useBaseline(null); });
  fillBaselines();
  $('standOut').addEventListener('change', () => sigList.draw(true));
  $('signalsClear').addEventListener('click', () => { signals.clear(); state.pointed = null; refreshDock(); refreshBase(); sigList.draw(true); chart.dirty = true; });
  $('signalsCsv').addEventListener('click', () => save(`hackrf-signals-${stamp()}.csv`, new Blob([signalsCsv(sigList.rows().map(s => ({ s, band: bandsAt(state.bands, settings.region, s.f)[0]?.name || '' })), settings.csvSafe)], { type: 'text/csv' })));
}
