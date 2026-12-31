// recordings.js — recording, playing a recording, and every export of what is on screen.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHz, fmtHzExact } from '../sa.js';
import { canvasPng, csvBlob, download, stamp } from '../ui/export.js';
import { describeHealth } from '../ui/health.js';
import { sigmfArchive } from '../ui/sigmf.js';
import { openLabels } from './labels.js';
import { fillTxFiles, transmitThis } from './transmit.js';
import { detailsNow, detailsOf, save, withDetails } from './experiment.js';
import { con, panes, recorder } from './parts.js';
import { renderAll } from './plots.js';
import { running } from './runs.js';
import { run, setSelect, setTab, updateRbw } from './session.js';
import { $, APP_VERSION, OLD_BRIDGE, replaying, state } from './state.js';
import { fault, lookAt, refreshSessionUi } from './view.js';

const mb = n => n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : (n / 1e6).toFixed(1) + ' MB';
/** What Record would record now: raw IQ on the bridge, or the frames shown on this page. */
export function recKind() { const s = state.session.state; return !state.rf || !(s === 'iq' || s === 'sweep') ? null : s === 'iq' && state.rf.has('record') && !state.demo && !replaying() ? 'iq' : 'frames'; }
export function refreshRecBar() {
  const kind = recKind(), on = !!state.iqRec || recorder.on, n = recorder.sweeps.length, r = state.iqRec, saved = state.saved;
  const iq = state.session.settings, rate = iq?.sample_rate || 0, secs = +$('recMax').value || 0;
  $('recStart').disabled = !kind || on || running() || !!state.fetching; $('recStop').disabled = !on; $('recDownload').disabled = !saved || on || !!state.fetching;
  $('recDownload').textContent = (saved?.kind || kind) === 'iq' ? 'Download .sigmf' : (saved?.kind || kind) ? 'Download .csv' : 'Download';
  $('recLimit').hidden = kind !== 'iq'; $('recMax').disabled = on;
  $('recStatus').className = 'recstatus' + (on ? ' on' : ''); $('recBar').classList.toggle('on', on);
  $('recDownload').title = saved?.path ? `The file is also here: ${saved.path}` : '';
  $('recStart').title = kind || on ? '' : 'Start a scan or IQ first.';
  $('recStatus').textContent = $('recStatus').title = state.fetching || (r ? `${Math.floor(r.seconds)} of ${r.max_seconds} s · ${mb(r.bytes)}`
    : recorder.on ? `${n} frames`
    : saved ? saved.text + (saved.done ? ' · downloaded' : '')
    : kind === 'iq' ? `${mb(2 * rate * secs)} for ${secs} s` : '');
  $('applyBtn').disabled = on;
}
export function refreshIqRec(d) {
  const was = state.iqRec; state.iqRec = d.active ? d : null;
  if (d.path) { $('recPath').textContent = d.path; $('recBytes').textContent = `${mb(d.bytes)} · ${d.seconds.toFixed(1)} s`; }
  if (!d.active && was && d.path) { state.saved = { kind: 'iq', text: `${d.seconds.toFixed(1)} s · ${mb(d.bytes)}`, path: d.path }; con.dim(`recording saved: ${d.path}`); }
  refreshRecBar(); if (!!was !== d.active) refreshSessionUi();
  if (was && !d.active) loadRecordings();
}
export async function loadRecordings() {
  const rf = state.rf, ok = !!rf?.has('play'); $('recRefresh').disabled = !ok; if (!rf) { $('recList').replaceChildren(); $('recListNote').textContent = 'Connect to see them.'; return; }
  if (!ok) { $('recListNote').textContent = state.demo ? 'The demo has none.' : OLD_BRIDGE; return; }
  try {
    const { folder, recordings, others = [] } = await rf.recordings(); fillTxFiles(recordings, others); fillImports(others);
    $('recListNote').textContent = recordings.length ? `In ${folder}. Playing one needs no board: every tab but Scan works on it.` : `None yet in ${folder}. Press Record while IQ runs.`;
    $('recList').replaceChildren(...recordings.map(r => {
      const li = document.createElement('li'), text = document.createElement('div'), name = document.createElement('b'), what = document.createElement('span'), b = document.createElement('button');
      name.textContent = name.title = r.name; what.textContent = r.problem || `${fmtHzExact(r.center)} · ${fmtHz(r.sample_rate)} · ${r.seconds} s · ${mb(r.bytes)}`;
      b.type = 'button'; b.className = 'btn small'; b.textContent = 'Play'; b.disabled = !!r.problem; b.addEventListener('click', () => playRecording(r.name));
      if (r.title) { name.textContent = r.title; what.textContent = `${r.name} · ${what.textContent}`; }
      const how = document.createElement('button'); how.type = 'button'; how.className = 'btn small'; how.textContent = 'Settings'; how.title = 'What it was made with'; how.hidden = !r.details; how.addEventListener('click', () => detailsOf(r.name));
      const send = document.createElement('button'); send.type = 'button'; send.className = 'btn small'; send.textContent = 'Transmit this'; send.title = 'Opens the Transmit tab with it. Nothing is sent yet'; send.disabled = !!r.problem; send.hidden = !rf.canTx || !rf.has('tx_identify'); send.addEventListener('click', () => transmitThis(r.name));
      const lab = document.createElement('button'); lab.type = 'button'; lab.className = 'btn small'; lab.textContent = r.labels ? `Labels (${r.labels})` : 'Labels'; lab.title = 'Name parts of it'; lab.disabled = !!r.problem; lab.hidden = !rf.has('labels'); lab.addEventListener('click', () => openLabels(r.name));
      text.append(name, what); li.append(text, how, lab, send, b); return li;
    }));
  } catch (e) { $('recListNote').textContent = e.message; }
}
const FORMATS = [['', 'as its name says'], ['cu8', '8 bit unsigned (RTL-SDR)'], ['cs8', '8 bit signed (HackRF)'], ['cs16', '16 bit signed'], ['cf32', '32 bit float (GNU Radio)'], ['wav', 'WAV with I and Q']];
function fillImports(others) {
  const el = $('impFile'), had = el.value; $('impBox').hidden = !state.rf?.has('import'); el.replaceChildren(new Option(others.length ? 'choose one' : 'none in the folder', ''), ...others.map(o => new Option(`${o.name} · ${mb(o.bytes)}`, o.name))); el.value = others.some(o => o.name === had) ? had : ''; $('impGo').disabled = !el.value;
}
async function bringIn() {
  const rf = state.rf, rate = parseFloat($('impRate').value) * 1e6, center = parseFloat($('impFreq').value) * 1e6; if (!rf || !$('impFile').value) return; if (!(center >= 1e6)) { $('impNote').textContent = 'Enter the frequency it was recorded at.'; return; }
  $('impGo').disabled = true; $('impNote').textContent = 'Reading it…';
  try { const { name } = await rf.recordImport({ name: $('impFile').value, center, ...(rate > 0 && { sample_rate: rate }), ...($('impFormat').value && { format: $('impFormat').value }) }); $('impNote').textContent = `Done: ${name}`; await loadRecordings(); } catch (e) { $('impNote').textContent = e.message; } $('impGo').disabled = !$('impFile').value;
}
async function playRecording(file, from = 0) {
  if (!state.rf || state.busy) return;
  if (state.iqRec || recorder.on) { fault('Stop the recording first.'); return; }
  state.scan = null; state.live ??= { center: $('center').value, rate: $('sampleRate').value, preset: $('presetSel').value };
  if (state.tab === 'sweep') setTab('iq'); else state.form = 'iq';
  await run(true, false, { file, from });
}
/** The fields as they were before the recording took them over. */
export function backToLive() { const l = state.live; state.live = null; $('center').value = l.center; setSelect('sampleRate', l.rate); $('presetSel').value = l.preset; updateRbw(); refreshSessionUi(); }
/** Where in the recording we are, in seconds. The bridge plays at the recording's own speed. */
export function playedTo() { const r = state.session.settings.replay; return r ? ((r.from || 0) + (performance.now() - state.playedFrom) / 1000) % r.seconds : 0; }
export function refreshPlayer() {
  const r = state.session.state === 'iq' && !state.hello?.replay ? state.session.settings.replay : null; $('player').hidden = !r; if (!r) return;
  $('playName').textContent = $('playName').title = r.name; $('playLength').textContent = `${r.seconds.toFixed(1)} s`; $('playPos').max = r.seconds;
  if (!state.seeking) { const at = playedTo(); $('playPos').value = at; $('playAt').textContent = `${at.toFixed(1)} s`; }
}
const unsavedFrames = () => recorder.sweeps.length > 0 && (recorder.on || (state.saved?.kind === 'frames' && !state.saved.done));
export async function startRec() {
  const rf = state.rf, kind = recKind(); if (!kind) return;
  if (kind === 'frames' && unsavedFrames() && !confirm('Discard the frames recorded before? They have not been downloaded.')) return;
  if (kind === 'frames') { state.saved = null; recorder.clear(); recorder.start(); con.dim('recording spectrum frames on this page'); refreshSessionUi(); return; }
  const h = state.health && describeHealth(state.health);
  if (h && h.level !== 'ok') con.err(`recording, but: ${h.title.toLowerCase()}. ${h.text}`);
  try { await rf.recordStart(withDetails({ max_seconds: +$('recMax').value })); state.saved = null; refreshRecBar(); } catch (e) { fault(e.message); }
}
export function stopFrames() {
  if (!recorder.on) return;
  recorder.stop(); framesSaved(); refreshSessionUi();
}
function framesSaved() { const n = recorder.sweeps.length; state.saved = n ? { kind: 'frames', text: `${n} frames recorded` } : null; refreshRecBar(); }
export async function stopRec() {
  stopFrames();
  if (state.iqRec) try { await state.rf.recordStop(); } catch (e) { fault(e.message); }
}
// A browser holds a download in memory or its own temporary files until it is complete.
const MAX_DOWNLOAD = 2e9;
async function downloadRec() {
  const saved = state.saved, rf = state.rf; if (!saved) return;
  if (saved.kind === 'frames') { save(`hackrf-frames-${stamp()}.csv`, recorder.sweepsCsv()); saved.done = true; refreshRecBar(); return; }
  try {
    state.fetching = 'reading the recording…'; refreshRecBar();
    const { name, bytes, meta, path } = await rf.recordMeta();
    if (bytes > MAX_DOWNLOAD) { fault(`${mb(bytes)} is too large to download through the browser. The file is here: ${path}`); return; }
    const parts = await rf.recordData(bytes, x => { state.fetching = `reading the recording… ${Math.round(100 * x)}%`; refreshRecBar(); });
    download(`${name}.sigmf`, sigmfArchive(name, meta, parts, bytes)); saved.done = true;
  } catch (e) { fault(`Download failed: ${e.message}. The file is still here: ${$('recPath').textContent}`); }
  finally { state.fetching = ''; refreshRecBar(); }
}
export function refreshRec() {
  const n = recorder.sweeps.length;
  $('recSweeps').textContent = n; $('recSize').textContent = (recorder.bytes() / 1024).toFixed(0) + ' kB';
  refreshRecBar();
  $('recWfBtn').disabled = $('recSweepsBtn').disabled = $('recJsonBtn').disabled = $('recClearBtn').disabled = !n;
}
const FULL = 'This page holds as many recorded frames as it can. Recording stopped; download them.';

export function wire() {
  setInterval(() => { if (!$('player').hidden) refreshPlayer(); }, 200);
  recorder.onChange = refreshRec;
  recorder.onFull = () => { framesSaved(); fault(FULL); };
  $('recStart').addEventListener('click', startRec);
  $('recStop').addEventListener('click', stopRec);
  $('recDownload').addEventListener('click', downloadRec);
  $('impFormat').replaceChildren(...FORMATS.map(([v, t]) => new Option(t, v))); $('impFile').addEventListener('change', () => { $('impGo').disabled = !$('impFile').value; $('impNote').textContent = ''; }); $('impGo').addEventListener('click', bringIn);
  $('recRefresh').addEventListener('click', loadRecordings);
  $('playStop').addEventListener('click', () => state.rf?.stop().catch(e => con.err(e.message)));
  $('playPos').addEventListener('input', () => { state.seeking = true; $('playAt').textContent = `${(+$('playPos').value).toFixed(1)} s`; });
  $('playPos').addEventListener('change', async () => { const r = state.session.settings.replay; state.seeking = false; if (r) await playRecording(r.name, Math.min(+$('playPos').value, r.seconds - 0.01)); });
  $('csvBtn').addEventListener('click', () => save(`hackrf-${state.sweep.mode}-${stamp()}.csv`, csvBlob(state.sweep)));
  $('pngBtn').addEventListener('click', () => { lookAt('plots'); renderAll(); canvasPng(panes.panes.map(p => p.canvas)).then(b => save(`hackrf-${stamp()}.png`, b)); });
  $('iqCsvBtn').addEventListener('click', () => { const s = state.snap; if (!s) return; const rows = [`# hackrf-web IQ snapshot: center_hz=${s.center} sample_rate=${s.sample_rate} count=${s.count} int8`, 'i,q']; for (let i = 0; i < s.count; i++) rows.push(`${s.iq[2 * i]},${s.iq[2 * i + 1]}`); save(`hackrf-iq-${stamp()}.csv`, new Blob([rows.join('\n') + '\n'], { type: 'text/csv' })); });
  $('recWfBtn').addEventListener('click', () => save(`hackrf-waterfall-${stamp()}.csv`, recorder.waterfallCsv()));
  $('recSweepsBtn').addEventListener('click', () => save(`hackrf-frames-${stamp()}.csv`, recorder.sweepsCsv()));
  $('recJsonBtn').addEventListener('click', () => download(`hackrf-recording-${stamp()}.json`, recorder.jsonBlob({ version: APP_VERSION, hello: state.hello, settings: state.session.settings, details: detailsNow() })));
  $('recClearBtn').addEventListener('click', () => { if (confirm('Discard the recorded frames?')) { recorder.clear(); if (state.saved?.kind === 'frames') state.saved = null; refreshRec(); } });
  window.addEventListener('beforeunload', e => { if (unsavedFrames()) { e.preventDefault(); e.returnValue = ''; } });
}
