// session.js — starting, stopping and changing a scan or an IQ session, from what the fields say.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS, PRESETS } from '../device/models.js';
import { fmtHz, fmtHzExact } from '../sa.js';
import { describeAutoGain } from '../ui/health.js';
import { save as saveSettings, settings } from '../ui/settings.js';
import { showGains } from './cards.js';
import { inSpan, listen, listenParams, startScan, stopListening } from './listening.js';
import { monitorParams, startMonitor, stopMonitor } from './monitoring.js';
import { con, recorder } from './parts.js';
import { backToLive, playedTo, refreshRecBar, startRec, stopRec } from './recordings.js';
import { running, stop as stopRun } from './runs.js';
import { $, state } from './state.js';
import { startRound, stopRound } from './turns.js';
import { fault, refreshSessionUi } from './view.js';

/** The button on the card. */
function act() {
  if (running()) return stopRun();
  if (state.session.state === 'tx') return run();
  if (state.tab === 'rec') return state.iqRec || recorder.on ? stopRec() : startRec();
  if (state.tab === 'listen') return state.scan || state.listening ? stopListening() : listen();
  if (state.tab === 'monitor' && state.round) { stopRound(); return stopMonitor(); }
  if (state.tab === 'monitor' && state.busy !== 'starting') return state.monitor.on ? stopMonitor() : $('roundSel').value ? startRound() : startMonitor();
  return run();
}
function gains() { return { lna: +$('lna').value, vga: +$('vga').value, amp: $('amp').checked, antenna_power: $('antPower').checked }; }
/** The person stopped it before it had begun: not a fault. */
export const cancelled = e => /was stopped as it was starting/.test(e.message);
/** Everything a start would use, checked. */
export function formParams() { return paramsOf(state.form); }
/** The same for one of the two modes. */
export function paramsOf(form) {
  const num = (id, what) => { const v = parseFloat($(id).value) * 1e6; if (!(v >= LIMITS.freqMin && v <= LIMITS.freqMax)) throw new Error(`${what} must be ${fmtHzExact(LIMITS.freqMin)} to ${fmtHzExact(LIMITS.freqMax)}.`); return v; };
  if (form === 'iq') return { center: num('center', 'Centre'), sample_rate: +$('sampleRate').value, fft_size: +$('fftSize').value, avg: +$('avgN').value, detector: $('detSel').value, overlap: +$('overlapSel').value, dc: $('dcBox').checked, window: $('windowSel').value, baseband_bw: +$('filterSel').value || null, ...gains() };
  const f_min = num('fMin', 'Start'), f_max = num('fMax', 'Stop'); if (!(f_min < f_max)) throw new Error('Start must be below Stop.');
  return { f_min, f_max, bin_width: $('binWidth').value ? +$('binWidth').value : null, ...gains() };
}
const FORM = { sweep: ['fMin', 'fMax', 'binWidth', 'lna', 'vga'], iq: ['center', 'sampleRate', 'fftSize', 'avgN', 'detSel', 'overlapSel', 'windowSel', 'filterSel', 'lna', 'vga'] };
/** ppm: the clock correction it runs with. */
export const formKey = (ppm = settings.ppm) => [state.form, ...FORM[state.form].map(id => { const v = $(id).value; return Number.isNaN(+v) ? v : +v; }), $('amp').checked, $('antPower').checked, ppm].join();
/** Which mode is needed now. The tab follows, unless it already uses that mode. */
export function setForm(mode) { state.form = mode; if (state.tab !== 'rec' && (state.tab === 'sweep') !== (mode === 'sweep')) state.tab = mode; refreshSessionUi(); }
export function setTab(tab) { state.tab = tab; if (tab !== 'rec') state.form = tab === 'sweep' ? 'sweep' : 'iq'; refreshSessionUi(); }
/** Start, stop, or switch mode. restart: stop and start again with what the form says now. */
export async function run(restart, auto_gain = false, play = null, watchOn = true) {
  const rf = state.rf; if (!rf) return;
  if (state.session.state === 'tx') { rf.txStop().catch(e => fault(e.message)); return; }
  // Restarted while a recording plays: go on with it, from where it is. The one of --replay
  // needs no name: the bridge plays it anyway, and it may be in another folder.
  if (restart && !play && state.form === 'iq' && state.session.state === 'iq' && state.session.settings.replay && state.session.settings.replay.name !== state.hello?.replay?.name) play = { file: state.session.settings.replay.name, from: playedTo() };
  if (state.busy) { if (state.busy === 'starting') rf.stop().catch(() => {}); return; }      // pressed again: never mind
  const was = restart && state.session.state === 'iq', again = was && state.listening && !state.scan, watch = watchOn && was && state.monitor.on && !state.scan;
  try {
    if (state.session.state === state.form && !restart) { state.busy = 'stopping'; refreshSessionUi(); await rf.stop(); return; }
    const p = formParams(), key = formKey();            // now: the form may change while this waits
    // (and a typing mistake must not stop what is running)
    state.busy = 'starting'; refreshSessionUi();
    if (state.session.state !== 'idle') await rf.stop();
    state.applied = key; state.gainNote = '';
    const { settings: got } = await (p.center ? rf.startIq({ ...p, ppm: settings.ppm, auto_gain, ...play }) : rf.startSweep({ ...p, ppm: settings.ppm }));
    if (got?.replay) joinSession();
    if (got?.auto_gain) {
      state.gainNote = describeAutoGain(got.auto_gain, got.amp);
      // Only if the person hasn't moved them meanwhile; if they did, Apply changes is there.
      if (formKey() === key) { $('lna').value = got.lna; $('vga').value = got.vga; showGains(); state.applied = formKey(); }
      con.dim(state.gainNote);
    }
    state.mine = state.session.state !== 'idle';       // the session event came first, and it may already be over
  } catch (e) { if (cancelled(e) || state.rf !== rf) con.dim(e.message); else fault(e.message); } finally { state.busy = false; state.gainTry = null; refreshSessionUi(); }
  if (state.rf !== rf) return;                          // disconnected meanwhile
  if (state.live && state.session.state === 'idle') backToLive();      // it could not be played
  // The sound stopped with the old session. Go on, if the channel is still there.
  try { if (again && inSpan(listenParams())) await listen(); if (watch && state.session.state === 'iq') state.monitor = await rf.monitor(monitorParams()); } catch {}
}
export function setSelect(id, v) { const el = $(id); if (![...el.options].some(o => o.value === String(v))) el.add(new Option(id === 'sampleRate' ? `${v / 1e6} MHz` : fmtHz(v), v)); el.value = String(v); }
async function switchDc() {
  const rf = state.rf, on = $('dcBox').checked; settings.removeDc = on; saveSettings();
  if (!rf || state.session.state !== 'iq') return;
  state.settingDc = true;
  try { await rf.setDc(on); } catch (e) { con.err(e.message); } finally { state.settingDc = false; }
}
/** A session that this page didn't start: show its settings, so the form tells the truth. */
export function joinSession() {
  const { state: mode, settings: g } = state.session; setForm(mode);
  const set = (id, v) => { if (v == null) return; if ($(id).tagName === 'SELECT') setSelect(id, v); else $(id).value = String(v); };
  if (mode === 'iq') { set('center', g.center / 1e6); set('sampleRate', g.sample_rate); set('fftSize', g.fft_size); set('avgN', g.avg); $('detSel').value = g.detector || 'average'; $('overlapSel').value = g.overlap || 0; $('windowSel').value = g.window || 'hann'; $('filterSel').value = g.filter || ''; }
  else { set('fMin', g.f_min / 1e6); set('fMax', g.f_max / 1e6); set('binWidth', g.bin_width); }
  set('lna', g.lna); set('vga', g.vga); $('amp').checked = !!g.amp; $('antPower').checked = !!g.antenna_power; $('presetSel').value = '';
  showGains(); updateRbw(); state.applied = formKey(g.replay ? undefined : g.ppm ?? 0);
}
export async function takeSnapshot(auto) {
  const rf = state.rf; if (!rf || state.session.state !== 'iq' || (auto && state.busy)) return;
  try { await rf.snapshot(settings.snapshotCount, auto); } catch (e) { if (!auto) con.err(e.message); }
}
export async function tuneTo(f) {
  const rf = state.rf; if (!rf || f == null || state.busy) return;
  $('center').value = (f / 1e6).toPrecision(8).replace(/\.?0+$/, '');
  $('presetSel').value = ''; setTab('iq'); await run(true);
}
const NOISE = { hann: 1.5, hamming: 1.36, blackman: 1.73, rect: 1 };       // bins, as in the bridge's pipeline.py
export function updateRbw() { const sr = +$('sampleRate').value, n = +$('fftSize').value, w = $('windowSel').value; $('rbwHint').textContent = `${sr > 10e6 ? 'Above 10 Msps many computers lose samples. ' : ''}RBW ≈ ${fmtHz(sr / n * NOISE[w])} (${$('windowSel').selectedOptions[0].text}) · span ${fmtHz(sr)} · ${fmtHz(sr / n)} per bin`; refreshRecBar(); }

export function wire() {
  $('presetSel').innerHTML = '<option value="">—</option>' + [...new Set(PRESETS.map(p => p.group))].map(g => `<optgroup label="${g}">${PRESETS.filter(p => p.group === g).map(p => `<option value="${p.key}">${p.name}</option>`).join('')}</optgroup>`).join('');
  $('presetSel').value = 'fm';      // what the fields start with
  $('presetSel').addEventListener('change', () => { const p = PRESETS.find(x => x.key === $('presetSel').value); if (!p) return; $('fMin').value = p.f_min / 1e6; $('fMax').value = p.f_max / 1e6; $('center').value = p.center / 1e6; $('sampleRate').value = String(p.sample_rate); $('binWidth').value = String(p.bin_width || 100e3); updateRbw(); refreshSessionUi(); });
  $('sampleRate').innerHTML = [['Recommended', r => r >= LIMITS.srWarnBelow && r <= 10e6], ['More at once, for fast computers', r => r > 10e6], ['Less work, but weaker filters', r => r < LIMITS.srWarnBelow]].map(([g, fits]) => `<optgroup label="${g}">${LIMITS.sampleRates.filter(fits).map(r => `<option value="${r}"${r === 8e6 ? ' selected' : ''}>${r / 1e6} MHz</option>`).join('')}</optgroup>`).join('');
  $('fftSize').innerHTML = LIMITS.fftSizes.map(n => `<option value="${n}"${n === 2048 ? ' selected' : ''}>${n}</option>`).join('');
  ['sampleRate', 'fftSize', 'windowSel', 'recMax'].forEach(id => $(id).addEventListener('change', updateRbw));
  updateRbw();
  $('setupForm').addEventListener('input', e => { if (['fMin', 'fMax', 'center'].includes(e.target.id)) $('presetSel').value = ''; refreshSessionUi(); });
  $('setupForm').addEventListener('submit', e => {            // the button, or Enter in a field
    e.preventDefault(); const at = document.activeElement, typed = at?.matches('input[type=number]');
    if (typed && at.closest('#scanFields')) { if (!$('scanBtn').disabled) startScan(); return; }
    if ($('runBtn').disabled) return;
    if (!typed || !$('runBtn').classList.contains('running')) act(); else if (!$('applyBtn').hidden && !$('applyBtn').disabled) run(true);
  });
  $('applyBtn').addEventListener('click', () => run(true));
  $('autoGainBtn').addEventListener('click', () => run(true, true));
  $('dcBox').addEventListener('change', switchDc);
  $('snapBtn').addEventListener('click', () => takeSnapshot(false));
  $('tuneBtn').addEventListener('click', () => tuneTo(state.markers[0]));
}
