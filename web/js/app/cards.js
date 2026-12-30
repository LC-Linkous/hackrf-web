// cards.js — the cards that are always in view: frequency, gain, signal level, reception.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS, snapGain } from '../device/models.js';
import { fmtHzExact } from '../sa.js';
import { describeHealth } from '../ui/health.js';
import { settings } from '../ui/settings.js';
import { fillStations, listen } from './listening.js';
import { decoderName } from './monitoring.js';
import { recorder, stations } from './parts.js';
import { running } from './runs.js';
import { run, setForm, updateRbw } from './session.js';
import { $, OLD_BRIDGE, replaying, say, state } from './state.js';
import { fault, refreshSessionUi } from './view.js';

/** The level panel under the gains. IQ mode only: hackrf_sweep doesn't say how full the converter is. */
export function refreshHealth() {
  const rf = state.rf, iq = state.session.state === 'iq', h = iq ? state.health : null, busy = state.busy === 'starting';
  const d = h ? describeHealth(h) : { level: '', title: '', text: iq ? (rf?.has('health') ? 'Measuring…' : OLD_BRIDGE) : 'Shown here while IQ runs.' };
  $('health').dataset.level = d.level; $('healthTitle').textContent = state.gainTry ? 'Finding gain…' : d.title;
  $('healthText').textContent = state.gainTry ? `Try ${state.gainTry.try}: LNA ${state.gainTry.lna}, VGA ${state.gainTry.vga}. The board restarts for each one, so this can take half a minute.` : d.text;
  const part = h ? Math.min(1, (h.adc_counts || 0) / 128) : 0; $('healthMeter').firstElementChild.style.width = `${Math.round(100 * part)}%`; $('healthMeter').setAttribute('aria-label', h ? `Peak level ${Math.round(100 * part)}% of full scale` : 'Peak level not measured');
  $('autoGainText').textContent = state.gainNote; $('autoGainText').hidden = !state.gainNote || !!state.gainTry;
  const can = rf?.has('auto_gain') && !replaying(), recording = !!state.iqRec || recorder.on;
  $('autoGainBtn').disabled = !can || running() || busy || state.busy === 'stopping' || recording || state.session.state === 'tx';
  $('autoGainBtn').title = !rf ? '' : !can ? (state.demo || replaying() ? 'A recording\'s gain can\'t be changed.' : OLD_BRIDGE) : recording ? 'Stop the recording first.' : 'Tries LNA and VGA settings and keeps the best. It never touches the RF amplifier.';
}
const short = f => f >= 1e6 ? `${+(f / 1e6).toFixed(3)} MHz` : `${+(f / 1e3).toFixed(2)} kHz`;
const STEP = { wfm: () => settings.region === 'us' ? 200e3 : 100e3, nfm: () => 12.5e3, am: () => 25e3, usb: () => 100, lsb: () => 100 };      // one channel
/** What the Frequency card moves: the channel that plays, or else the centre of the span. { f, step, what } */
function tuned() {
  const s = state.session, set = s.settings, num = id => parseFloat($(id).value) * 1e6;
  if (state.listening && !state.scan && state.audio.freq) { const at = stations.at(state.audio.freq)?.name; return { f: state.audio.freq, step: STEP[state.audio.mode](), what: `Listening${at ? ` to ${at}` : ''}` }; }
  if (state.audio.on && state.scan) return { f: state.audio.freq || num('listenFreq'), fixed: true, what: 'Going through a range' };
  if (s.state === 'tx') return { f: set.freq || num('txFreq'), fixed: true, what: 'Transmitting' };
  if (s.state === 'iq' || (s.state === 'idle' && state.form === 'iq')) { const on = s.state === 'iq', rate = on ? set.sample_rate : +$('sampleRate').value; return { f: on ? set.center : num('center'), step: rate / 4, what: `Centre of the ${short(rate)} that IQ receives` }; }
  const lo = s.state === 'sweep' ? set.f_min : num('fMin'), hi = s.state === 'sweep' ? set.f_max : num('fMax'); return { f: (lo + hi) / 2, step: Math.max(1e6, Math.round((hi - lo) / 2e6) * 1e6), lo, hi, what: `Middle of ${+(lo / 1e6).toFixed(3)} to ${+(hi / 1e6).toFixed(3)} MHz` };
}
export function refreshTune() {
  const t = tuned(), ok = Number.isFinite(t.f), off = !state.rf || state.demo || !!state.busy || t.fixed || running() || !!replaying() && !state.listening || ((!!state.iqRec || recorder.on) && !state.listening) || !!state.round;
  if (document.activeElement !== $('tuneFreq')) $('tuneFreq').value = ok ? +(t.f / 1e6).toFixed(5) : '';
  for (const id of ['tuneFreq', 'tuneDown', 'tuneUp']) $(id).disabled = off; say('tuneState', ok ? `${+(t.f / 1e6).toFixed(4)} MHz` : ''); say('tuneWhat', t.what);
  const step = +$('tuneStep').value || t.step; for (const [id, way] of [['tuneDown', 'Down'], ['tuneUp', 'Up']]) $(id).title = step ? `${way} ${short(step)}` : ''; $('tuneStep').options[0].text = t.step ? `auto: ${short(t.step)}` : 'auto';
}
function moveBy(way) { const t = tuned(); moveTo(t.f + way * (+$('tuneStep').value || t.step)); }
/** Go there: the channel without a break, the span with a restart. */
async function moveTo(f) {
  const t = tuned(); if (!state.rf || state.busy || t.fixed) return;
  if (!(f >= LIMITS.freqMin && f <= LIMITS.freqMax)) { fault(`The frequency must be ${fmtHzExact(LIMITS.freqMin)} to ${fmtHzExact(LIMITS.freqMax)}.`); return; }
  if (state.listening) { $('listenFreq').value = +(f / 1e6).toFixed(5); fillStations(); await listen(); return; }
  $('presetSel').value = '';
  if (t.lo != null) { const wide = Math.round((t.hi - t.lo) / 1e6), lo = Math.min(LIMITS.freqMax / 1e6 - wide, Math.max(1, Math.round(f / 1e6 - wide / 2))); $('fMin').value = lo; $('fMax').value = lo + wide; }
  else { $('center').value = +(f / 1e6).toFixed(5); updateRbw(); }
  if (state.session.state === 'sweep' || state.session.state === 'iq') { if (state.form !== state.session.state) setForm(state.session.state); await run(true); } else refreshSessionUi();
}
/** Is everything getting through? From the board, to the ear, into the list. */
export function refreshFlow() {
  const s = state.session, iq = s.state === 'iq', a = iq ? state.health?.arriving : null, m = state.monitor, h = state.hearing, sound = !state.audio.on ? 'off' : !state.listening ? 'on another page' : !h ? 'waiting' : state.loss > 0.02 ? `${Math.round(100 * state.loss)}% missing` : 'all of it';
  const short = a != null && a < 0.95, bad = short || state.loss > 0.02 && state.listening;
  say('flowRun', running() ? `run, ${Math.min(state.run.n + 1, state.run.of)} of ${state.run.of}` : { idle: 'nothing', sweep: 'Scan', iq: replaying() ? 'a recording' : 'IQ', tx: 'transmitting' }[s.state] || s.state);
  say('flowIn', a == null ? (iq && !state.demo ? 'measuring' : '—') : `${Math.min(100, Math.round(100 * a))}%`); say('flowSound', sound);
  say('flowMonitor', !m.on ? 'off' : m.decode && m.decode !== 'bursts' ? decoderName(m.decode).replace(/[:(].*/, '').trim() : 'bursts');
  say('flowState', s.state === 'idle' ? '' : bad ? 'losing data' : iq && a != null ? 'complete' : ''); $('flowCard').dataset.level = bad ? 'warn' : iq && a != null ? 'ok' : '';
}
export function showGains() { const unknown = !!replaying(); $('lnaOut').textContent = unknown ? '—' : snapGain('lna', +$('lna').value); $('vgaOut').textContent = unknown ? '—' : snapGain('vga', +$('vga').value); $('gainState').textContent = unknown ? '' : `LNA ${$('lnaOut').textContent}, VGA ${$('vgaOut').textContent}${$('amp').checked ? ', amp on' : ''}${$('antPower').checked ? ', power on' : ''}`; }
/** Asked each time it is ticked: DC can damage what is connected. */
let agreed = false;
function askPower() {
  if ($('antPower').checked && !confirm('Put 3.3 V DC on the antenna connector while receiving?\n\nOnly do this for an antenna or amplifier that needs it, at most 50 mA. Some antennas are a short circuit for DC, and other equipment can be damaged.')) $('antPower').checked = false;
  agreed = $('antPower').checked;
}
/** The power's box and the badge. Without a bridge that can switch it, it is off. */
export function refreshPower() {
  const can = !!state.rf?.has('antenna_power') && !replaying(), s = state.session; if (!can) agreed = false;
  if (!can || (s.state === 'idle' && !agreed && !state.busy)) $('antPower').checked = false;      // also if another page had switched it on
  $('antPower').disabled = !can || running(); $('antPower').parentElement.title = can ? 'Puts up to 50 mA of DC on the antenna connector while it receives' : !state.rf ? 'Connect to a bridge first.' : state.demo ? 'Not in the demo.' : replaying() ? 'This needs a board.' : OLD_BRIDGE;
  $('powerBadge').hidden = !(s.state !== 'idle' && s.settings?.antenna_power);
}

export function wire() {
  $('antPower').checked = false; $('antPower').addEventListener('input', askPower);
  $('powerBadge').addEventListener('click', () => { $('antPower').checked = agreed = false; showGains(); state.rf?.stop().catch(e => fault(e.message)); });
  $('gainForm').addEventListener('input', () => { showGains(); refreshSessionUi(); });
  $('gainForm').addEventListener('submit', e => { e.preventDefault(); if (!$('applyBtn').hidden && !$('applyBtn').disabled) run(true); });
  $('tuneForm').addEventListener('submit', e => { e.preventDefault(); moveTo(parseFloat($('tuneFreq').value) * 1e6); $('tuneFreq').blur(); });
  $('tuneFreq').addEventListener('blur', refreshTune);
  $('tuneDown').addEventListener('click', () => moveBy(-1));
  $('tuneUp').addEventListener('click', () => moveBy(1));
  $('tuneStep').addEventListener('change', refreshTune);
}
