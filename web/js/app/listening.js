// listening.js — the Listen tab: one channel, scanning, saved stations.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS } from '../device/models.js';
import { bandsAt } from '../plot/bands.js';
import { fmtHzExact } from '../sa.js';
import { RANGES, channelsIn, listWindows, scanWindows } from '../ui/scanplan.js';
import { save as saveSettings, settings } from '../ui/settings.js';
import { withDetails } from './experiment.js';
import { con, dock, player, recorder, refreshDock, sigList, stationList, stations } from './parts.js';
import { run, setForm, setTab } from './session.js';
import { $, OLD_BRIDGE, chart, replaying, say, state } from './state.js';
import { fillRounds } from './turns.js';
import { fault, refreshSessionUi } from './view.js';

/** The part of the sound that went missing in the last seconds. The bridge counts blocks since the start. */
export function lossOf(h) {
  const now = performance.now(), w = state.lossWin; if (w.length && h.lost < w.at(-1)[1]) w.length = 0;
  w.push([now, h.lost]); while (w.length > 1 && now - w[1][0] > 5000) w.shift();
  const secs = (now - w[0][0]) / 1000, blocks = (state.session.settings.sample_rate || 8e6) / 65536;
  return secs < 2 ? 0 : (h.lost - w[0][1]) / (blocks * secs);
}
export const WIDTH = { wfm: 200e3, nfm: 15e3, am: 10e3, usb: 6e3, lsb: 6e3 };      // as in the bridge's listen.py
const sideband = mode => mode === 'usb' || mode === 'lsb';
/** The part of the spectrum that is heard: a sideband lies to one side of its frequency. */
export const heardAt = ({ freq, mode }) => mode === 'usb' ? { lo: freq, hi: freq + 3e3 } : mode === 'lsb' ? { lo: freq - 3e3, hi: freq } : { lo: freq - WIDTH[mode] / 2, hi: freq + WIDTH[mode] / 2 };
/** What the Listen fields say, checked. */
export function listenParams() {
  const freq = Math.round(parseFloat($('listenFreq').value) * 1e6), squelch = +$('squelch').value;
  if (!(freq >= LIMITS.freqMin && freq <= LIMITS.freqMax)) throw new Error(`Listen: the frequency must be ${fmtHzExact(LIMITS.freqMin)} to ${fmtHzExact(LIMITS.freqMax)}.`);
  return { freq, mode: $('listenMode').value, squelch: squelch <= -100 ? null : squelch, deemphasis_us: settings.region === 'us' ? 75 : 50, keep: settings.keepSound, ...($('stereoBox').checked && $('listenMode').value === 'wfm' && state.rf?.has('stereo') && { stereo: true }) };
}
/** Is the whole channel inside what this IQ session receives? */
export function inSpan({ freq, mode }) { const s = state.session; return s.state === 'iq' && Math.abs(freq - s.settings.center) <= (s.settings.sample_rate - WIDTH[mode]) / 2; }
/** Listen to what the fields say. If that needs another centre frequency, IQ mode starts there first. */
export async function listen() {
  const rf = state.rf; if (!rf || state.busy) return;
  state.scan = null;
  try {
    const p = listenParams(); player.volume = $('volume').value / 100; await player.start();
    if (!inSpan(p)) {
      if (state.iqRec || recorder.on) throw new Error('That is outside the span, and moving there would end the recording. Stop it first.');
      if (replaying()) throw new Error('That is outside what the recording holds.');
      // Off to the side, so that the DC spike is not in the channel.
      const to = p.freq - 0.15 * +$('sampleRate').value; $('center').value = +((to < LIMITS.freqMin ? p.freq + 0.15 * +$('sampleRate').value : to) / 1e6).toFixed(4); $('presetSel').value = ''; setForm('iq');
      await run(true);
      if (!inSpan(p)) return;                            // it did not start, and that has been said
    }
    state.audio = await rf.listen(p); state.listening = true;
  } catch (e) { player.stop(); fault(e.message); }
  refreshSessionUi(); chart.dirty = true;
}
export async function stopListening() {
  const rf = state.rf; state.scan = null; if (!rf) return;
  try { if (state.busy === 'starting') await rf.stop(); else await rf.listenStop(); } catch (e) { con.err(e.message); }
  refreshSessionUi();
}
/** What the scan fields say, cut into pieces that fit the sample rate. */
function scanPlan() {
  if (sideband($('listenMode').value) && $('rangeSel').value !== 'saved') throw new Error('Scan: a scan can\'t tune in a single sideband. Choose another kind.');
  if ($('rangeSel').value === 'saved') {
    const list = stations.list.filter(s => !s.skip && !sideband(s.mode)); if (!list.length) throw new Error('Scan: no stations are saved yet that it could stop at.');
    if (state.rf && !state.rf.has('scan_list')) throw new Error(OLD_BRIDGE);
    return { windows: listWindows(list, +$('sampleRate').value), step: null };
  }
  const lo = parseFloat($('scanMin').value) * 1e6, hi = parseFloat($('scanMax').value) * 1e6, step = +$('scanStep').value;
  if (!(lo >= LIMITS.freqMin && hi <= LIMITS.freqMax && lo < hi)) throw new Error('Scan: From must be below To, both 1 MHz to 6 GHz.');
  let windows = scanWindows(lo, hi, step, +$('sampleRate').value); if (windows.some(w => (w.f_max - w.f_min) / step >= 4000)) throw new Error('Scan: too many channels. Choose a larger step or a smaller range.');
  const passBy = stations.list.filter(s => s.skip && s.freq >= lo - step && s.freq <= hi + step).map(s => s.freq);
  if (passBy.length && state.rf?.has('scan_list')) { windows = windows.map(w => ({ ...w, freqs: channelsIn(w, step, passBy) })).filter(w => w.freqs.length); if (!windows.length) throw new Error('Scan: all of these channels are set to be passed by. Change that under Stations.'); }
  return { windows, step };
}
export async function startScan() {
  const rf = state.rf; if (!rf || state.busy) return;
  try {
    if (state.iqRec || recorder.on) throw new Error('Scanning moves the span, which would end the recording. Stop it first.');
    const plan = scanPlan(); player.volume = $('volume').value / 100; await player.start();
    state.scan = { ...plan, i: 0, hopping: false }; await hop();
  } catch (e) { state.scan = null; fault(e.message); refreshSessionUi(); }
}
/** Move the span to the scan's current piece, and let the bridge go through its channels. */
async function hop() {
  const rf = state.rf, scan = state.scan; if (!scan || scan.hopping) return;
  scan.hopping = true;
  try {
    const { center, f_min, f_max, freqs, mode: kind } = scan.windows[scan.i], s = state.session, there = s.state === 'iq' && Math.abs(s.settings.center - center) < 1 && s.settings.sample_rate === +$('sampleRate').value;
    if (!there) {
      $('center').value = center / 1e6; $('presetSel').value = ''; setForm('iq'); await run(true);
      if (state.scan !== scan) return;                               // stopped meanwhile
      if (state.session.state !== 'iq') { state.scan = null; player.stop(); return; }
      await player.start();
    }
    if (kind) { $('listenMode').value = kind; tuningStep(); }
    const { mode, squelch, deemphasis_us, keep, stereo } = listenParams();
    state.audio = await rf.scan({ ...(freqs ? { freqs } : { f_min, f_max, step: scan.step }), stay: +$('stay').value, mode, squelch, deemphasis_us, keep, ...(stereo && { stereo }) }); state.listening = true;
  } catch (e) { if (state.scan === scan) { state.scan = null; player.stop(); fault(e.message); } }
  finally { scan.hopping = false; refreshSessionUi(); chart.dirty = true; }
}
/** An audio event while scanning: show it, and go on to the next piece when this one is done. */
export function scanMoved(d) {
  const scan = state.scan; if (!scan || !d.scan) return;
  if (d.freq) $('listenFreq').value = +(d.freq / 1e6).toFixed(5);
  if (d.scan.passes && scan.windows.length > 1 && !scan.hopping) { scan.i = (scan.i + 1) % scan.windows.length; hop(); }
}
/** Listen to a frequency someone pointed at: on the nearest channel, the way that band is used. */
export function listenAt(f) {
  const kind = bandsAt(state.bands, settings.region, f), fm = kind.some(b => b.name === 'FM broadcast'), ssb = kind.some(b => b.kind === 'amateur') && f < 30e6, step = fm ? 1e5 : ssb ? 500 : 2500;
  return { freq: Math.round(f / step) * step, mode: fm ? 'wfm' : ssb ? (f < 10e6 ? 'lsb' : 'usb') : kind.some(b => b.kind === 'air' || /AM broadcast|CB radio/.test(b.name)) ? 'am' : 'nfm' };
}
export function listenHere(f) { const { freq, mode } = listenAt(f); $('listenFreq').value = +(freq / 1e6).toFixed(4); $('listenMode').value = mode; tuningStep(); setTab('listen'); listen(); }
/** Back to a saved one. */
export function tuneStation(s) { $('listenFreq').value = +(s.freq / 1e6).toFixed(6); $('listenMode').value = s.mode; $('squelch').value = s.squelch ?? -100; tuningStep(); setTab('listen'); listen(); }
/** The saved station whose channel is played now. */
export const playingStation = () => state.listening && state.audio.freq ? stations.at(state.audio.freq) : null;
export function fillStations() {
  const at = stations.at(parseFloat($('listenFreq').value) * 1e6), some = stations.list.some(s => !s.skip); $('stationSel').replaceChildren(new Option(stations.list.length ? '—' : 'none saved', ''), ...stations.list.map((s, i) => s.skip ? null : new Option(`${s.name ? `${s.name}, ` : ''}${fmtHzExact(s.freq)}`, i)).filter(Boolean));
  $('stationSel').value = at && !at.skip ? String(stations.list.indexOf(at)) : ''; const o = $('rangeSel').querySelector('[value=saved]'); if (o) { o.disabled = !some; if (!some && o.selected) { $('rangeSel').value = '0'; chooseRange(false); } }
}
/** Keep a frequency, and let the person type its name. */
export function saveStation(freq, mode, squelch, name = '') {
  const s = stations.put({ name, freq, mode, squelch, skip: false }); if (!s) { fault('That is no frequency to save, or there is no room: 500 are kept.'); return; }
  fillStations(); sigList.draw(true); dock.show('stations'); stationList.nameIt(s);
}
function saveThis() {
  try { const p = listenParams(), st = state.listening && state.hearing?.station || {}; saveStation(p.freq, p.mode, p.squelch, (settings.region === 'us' && st.callsign) || st.name || ''); } catch (e) { fault(e.message); }
}
/** The scan stopped at something nobody wants to hear: never again. */
async function passBy() {
  const f = state.audio.freq, scan = state.scan; if (!f || !scan) return;
  const old = stations.at(f); if (old) stations.change(old, { skip: true }); else if (!stations.put({ name: '', freq: f, mode: $('listenMode').value, squelch: null, skip: true })) return;
  fillStations(); refreshDock();
  try { const plan = scanPlan(); state.scan = { ...plan, i: Math.min(scan.i, plan.windows.length - 1), hopping: false }; await hop(); } catch (e) { fault(e.message); await stopListening(); }
}
const STEPS = { wfm: 0.1, nfm: 0.0125, am: 0.025, usb: 0.0001, lsb: 0.0001 };      // MHz, for the arrows
export function tuningStep() { $('listenFreq').step = STEPS[$('listenMode').value]; }
/** A field changed: if it is playing, go along without a break. */
export async function retune() { refreshListen(); chart.dirty = true; if (state.listening && state.audio.on && !state.scan) await listen(); }
export function refreshListen() {
  const rf = state.rf, can = !!rf?.has('audio'), a = state.audio, h = state.hearing, mine = state.listening && a.on, tx = state.session.state === 'tx';
  const idle = can && !state.busy && !tx && (!a.on || mine), at = a.freq ? `${stations.at(a.freq)?.name ? `${stations.at(a.freq).name}, ` : ''}${+(a.freq / 1e6).toFixed(5)} MHz` : '', w = state.scan?.windows.length || 0;
  $('stereoField').hidden = $('listenMode').value !== 'wfm'; $('stereoBox').disabled = can && !rf.has('stereo'); for (const o of $('listenMode').options) if (sideband(o.value)) o.disabled = can && !rf.has('sideband');
  state.canListen = idle; $('listenMarker').disabled = !state.markers.length || !idle; $('scanBtn').disabled = !idle || !!state.scan || !!replaying();
  $('skipBtn').disabled = !(mine && state.scan && a.freq && rf.has('scan_list')); $('stationSave').disabled = !!state.scan && !a.freq; ['scanMin', 'scanMax', 'scanStep'].forEach(id => $(id).disabled = $('rangeSel').value === 'saved');
  $('nextBtn').disabled = $('stayBtn').disabled = !(mine && state.scan && a.freq);
  let plan = ''; try { const n = new Set(scanPlan().windows.map(w => w.center)).size; if (n > 1) plan = ` The range needs ${n} moves of the span at this sample rate; a higher one needs fewer.`; } catch {}
  say('listenText', !rf ? 'Connect first.' : !can ? (state.demo ? 'The demo has no sound.' : OLD_BRIDGE) : a.on && !mine ? 'Another page is listening.'
    : state.scan ? (mine && a.freq ? `Stopped at ${at}` : `Scanning${w > 1 ? `, part ${state.scan.i + 1} of ${w}` : ''}…`)
    : !mine ? `Plays one channel, or scans a range and stops where something is sent. Right-click the spectrum to listen there.${plan}`
    : !h ? 'Waiting for sound…' : state.health?.arriving < 0.95 ? `Only ${Math.round(100 * state.health.arriving)}% of the signal gets from the HackRF to this computer, so the sound has holes. Choose a lower sample rate, plug the board straight into the computer, or close other programs.` : state.loss > 0.02 ? `${Math.round(100 * state.loss)}% of the sound is missing: this computer is too busy. ${state.session.settings.sample_rate > 8e6 ? 'A sample rate of 8 MHz is easier for it.' : 'Close other programs, or stop the Monitor.'}` : `${h.open ? `Playing${h.stereo ? ' in stereo' : ''}` : 'Silent: below the squelch'} · ${at} · channel ${h.level?.toFixed(0) ?? '—'} dBFS`);
  const st = mine && h?.station || {}, name = [settings.region === 'us' && st.callsign, st.name].filter(Boolean).join(' · ');
  $('station').hidden = state.tab !== 'listen' || !(name || st.text); const rest = st.text ? `${name ? ' — ' : ''}${st.text}` : '';
  if ($('station').textContent !== name + rest) { const more = document.createElement('span'); more.textContent = rest; $('station').replaceChildren(name, more); }
  $('squelchOut').textContent = +$('squelch').value <= -100 ? 'off' : `${$('squelch').value} dBFS`;
  if (mine && h) state.heard = true;
  $('saveAudio').disabled = !can || !state.heard;
}
async function saveAudio() {
  const secs = parseInt($('saveSecs').value, 10); if (!(secs >= 1 && secs <= settings.keepSound)) { $('savedText').textContent = `Choose 1 to ${settings.keepSound} seconds. To go further back, keep more under Settings, Sound and packets.`; return; }
  try { const d = await state.rf.saveAudio(withDetails({ seconds: secs })); $('savedText').textContent = `Saved ${d.seconds} s: ${d.path}`; } catch (e) { $('savedText').textContent = e.message; }
}
export function fillRanges() { $('rangeSel').replaceChildren(new Option('your own', ''), new Option('saved stations', 'saved'), ...RANGES[settings.region].map((r, i) => new Option(r.name, i))); $('rangeSel').value = '0'; chooseRange(false); fillStations(); fillRounds(); }
function chooseRange(kind = true) { const r = RANGES[settings.region][$('rangeSel').value]; if (!r) { refreshListen(); return; } $('scanMin').value = r.f_min / 1e6; $('scanMax').value = r.f_max / 1e6; $('scanStep').value = String(r.step); if (kind) { $('listenMode').value = r.mode; tuningStep(); } refreshListen(); }
/** How far back Save as WAV can go. If it was set to all there is, it still is. */
export function fillKeep() { const el = $('saveSecs'), all = !el.value || el.value === el.max || +el.value > settings.keepSound; el.max = settings.keepSound; if (all) el.value = settings.keepSound; }
export function fillSound() { fillKeep(); $('volume').value = settings.volume; $('squelch').value = settings.squelch; $('stereoBox').checked = settings.stereo; player.volume = settings.volume / 100; $('dcBox').checked = settings.removeDc; }

export function wire() {
  $('stationSel').addEventListener('change', () => { const s = stations.list[$('stationSel').value]; if ($('stationSel').value !== '' && s) { if (state.canListen) tuneStation(s); else { $('listenFreq').value = +(s.freq / 1e6).toFixed(6); $('listenMode').value = s.mode; $('squelch').value = s.squelch ?? -100; tuningStep(); refreshListen(); } } });
  $('stationSave').addEventListener('click', saveThis);
  $('skipBtn').addEventListener('click', passBy);
  $('listenFreq').addEventListener('input', fillStations);
  $('saveAudio').addEventListener('click', saveAudio);
  $('listenMarker').addEventListener('click', () => listenHere(state.markers[0]));
  $('scanBtn').addEventListener('click', startScan);
  $('nextBtn').addEventListener('click', async () => { try { await state.rf.scanNext(); } catch (e) { con.err(e.message); } });
  $('stayBtn').addEventListener('click', () => listen());      // the field already shows where it stopped
  $('rangeSel').addEventListener('change', () => chooseRange());
  ['scanMin', 'scanMax', 'scanStep'].forEach(id => $(id).addEventListener('change', () => { $('rangeSel').value = ''; refreshListen(); }));
  fillRanges();
  fillSound();
  $('volume').addEventListener('input', () => { player.volume = $('volume').value / 100; settings.volume = +$('volume').value; saveSettings(); });
  $('squelch').addEventListener('input', refreshListen);
  $('squelch').addEventListener('change', () => { settings.squelch = +$('squelch').value; saveSettings(); retune(); });
  $('stereoBox').addEventListener('change', () => { settings.stereo = $('stereoBox').checked; saveSettings(); retune(); });
  $('listenMode').addEventListener('change', tuningStep);
  ['listenFreq', 'listenMode'].forEach(id => $(id).addEventListener('change', retune));
}
