// main.js — application state and wiring. Everything else is a module.
// SPDX-License-Identifier: GPL-2.0-only
import { HackRF, frameToSweep } from './device/hackrf.js';
import { BridgeLink, isLoopback } from './device/bridge-link.js';
import { DemoLink } from './device/demo-link.js';
import { LIMITS, PRESETS, snapGain } from './device/models.js';
import { fmtHz, fmtHzTo, fmtHzExact, nearestIndex, peakIndex, findPeaks, holdMax, holdMin, averageInto, noiseFloor, interpolatePeak, bandwidth3dB, bandPower, peakColumns } from './sa.js';
import { renderSpectrum } from './plot/spectrum.js';
import { renderWaterfall, WATERFALL_ROWS, WATERFALL_COLS } from './plot/waterfall.js';
import { renderIqTime, renderConstellation } from './plot/iq.js';
import { buildLut, buildPixels, cssGradient } from './plot/palettes.js';
import { cssVar } from './plot/common.js';
import { settings, applyTheme, initSettingsPanel, save as saveSettings, levelRange } from './ui/settings.js';
import { initConsole } from './ui/console.js';
import { initSidebar } from './ui/sidebar.js';
import { createPanes } from './ui/panes.js';
import { download, stamp, csvBlob, canvasPng } from './ui/export.js';
import { createRecorder } from './ui/recorder.js';
import { sigmfArchive } from './ui/sigmf.js';
import { initAbout } from './ui/about.js';

const APP_VERSION = '0.3.0.dev0';       // the same as bridge/pyproject.toml
const $ = id => document.getElementById(id);

// ---------------------------------------------------------------- state
const state = {
  rf: null, demo: false, connecting: null,
  connected: null,       // [text, class] of the status bar while nothing is wrong
  iqRec: null,           // the bridge's record.status while it is recording
  saved: null,           // what Download gives: { kind: 'iq' | 'frames', text, done }
  fetching: '',          // progress of a download
  mine: false,           // the running session was started from this tab
  sweep: null, held: null, history: [], markers: [],
  layers: { max: null, min: null, avg: null }, maxOn: false, minOn: false, avgOn: false, avgN: 0,
  session: { state: 'idle', mode: null, settings: {} }, busy: false,
  snap: null, snapTimer: null, lastHeaders: [], preflight: null, hello: null,
  frames: 0, lastFrameT: 0, fpsWin: [],
  lut: buildLut(settings.palette), pixels: buildPixels(settings.palette),
};
const chart = { dirty: true, hover: null, geoms: [] };

applyTheme();
const sidebar = initSidebar($('sidebar'));
const con = initConsole({ log: $('log'), form: $('sendForm'), input: $('sendInput'), handle: $('conHandle'), drawer: $('console'), clearBtn: $('conClear'), copyBtn: $('conCopy'), dlBtn: $('conDl'), dlMode: $('conDlMode') }, sendManual);
const recorder = createRecorder();
const about = initAbout($('about'), $('aboutLink'), [$('plotArea'), $('markersPanel')], { version: APP_VERSION, onToggle() { chart.dirty = true; } });
const VIEWS = { spectrum: 'Spectrum', waterfall: 'Waterfall', iqtime: 'IQ time', constellation: 'Constellation' };
const panes = createPanes($('panes'), VIEWS, () => { wirePanes(); buildLegend(); chart.dirty = true; });

// ---------------------------------------------------------------- status / enable
/** Something went wrong: say so in the status bar, and leave it there until something works again. */
function fault(text) { con.err(text); setStatus(text, 'err'); }
function clearFault() { if (state.connected) setStatus(...state.connected); }
function setStatus(text, cls) { $('statusText').textContent = text; $('status').className = 'status ' + (cls || ''); }
function setEnabled(on) {
  ['preflightBtn', 'detectBtn', 'sweepBtn', 'iqBtn', 'diagBtn'].forEach(id => $(id).disabled = !on);
  con.setEnabled(on);
  const opening = !!state.connecting;
  $('demoBtn').disabled = opening || (on && !state.demo);
  $('demoBtn').classList.toggle('demo-active', on && state.demo); $('demoBtn').setAttribute('aria-pressed', String(on && state.demo));
  $('demoBtn').textContent = on && state.demo ? 'Demo mode (click to leave)' : 'Try without hardware';
  $('connectBtn').textContent = opening ? 'Cancel' : on ? 'Disconnect' : 'Connect to bridge';
  $('sessBadge').hidden = !on;
  refreshSessionUi();
}
function refreshSessionUi() {
  const s = state.session, on = !!state.rf, run = s.state !== 'idle';
  $('sessBadge').textContent = run ? `${s.state}${s.mode === 'iq' && s.settings.center ? ' · ' + fmtHzExact(s.settings.center) : s.mode === 'sweep' && s.settings.f_min != null ? ` · ${fmtHzExact(s.settings.f_min)} – ${fmtHzExact(s.settings.f_max)}` : ''}` : 'idle';
  $('sessBadge').className = 'badge ' + (s.state === 'tx' ? 'warn' : run ? 'ok' : '');
  const sweepRun = s.state === 'sweep', iqRun = s.state === 'iq';
  $('sweepBtn').textContent = sweepRun ? 'Stop sweep' : 'Start sweep'; $('sweepBtn').classList.toggle('running', sweepRun); $('sweepBtn').setAttribute('aria-pressed', String(sweepRun)); $('sweepBtn').disabled = !on || (run && !sweepRun);
  $('iqBtn').textContent = iqRun ? 'Stop IQ' : 'Start IQ'; $('iqBtn').classList.toggle('running', iqRun); $('iqBtn').setAttribute('aria-pressed', String(iqRun)); $('iqBtn').disabled = !on || (run && !iqRun);
  $('snapBtn').disabled = !iqRun; $('tuneBtn').disabled = !on || !state.markers.length;
  ['preflightBtn', 'detectBtn'].forEach(id => $(id).disabled = !on || run);
  const txOk = on && state.rf.txOn, txCan = on && state.rf.canTx; $('txEnable').disabled = !txCan; $('txEnable').checked = txOk; const onAir = s.state === 'tx'; $('txBtn').disabled = !txOk || (run && !onAir); $('txBtn').textContent = onAir ? 'Stop transmitting' : 'Transmit tone…'; $('txBtn').classList.toggle('running', onAir);
  $('txBadge').hidden = s.state !== 'tx';
  $('txEnable').title = !on || txCan ? '' : state.demo ? 'The demo cannot transmit.' : state.hello?.tx_unlock === undefined ? 'This bridge is older than the page: git pull, then uv sync in bridge/.' : 'This bridge was started with --no-tx, or runs on macOS.';
  refreshRecBar();
  $('gainsUsed').textContent = run && s.settings.lna != null ? `In use: LNA ${s.settings.lna} dB, VGA ${s.settings.vga} dB, amp ${s.settings.amp ? 'on' : 'off'}` : '';
  const auto = iqRun && settings.autoSnapshot;
  if (auto && !state.snapTimer) state.snapTimer = setInterval(() => takeSnapshot(true), 1000);
  if (!auto && state.snapTimer) { clearInterval(state.snapTimer); state.snapTimer = null; }
}

// ---------------------------------------------------------------- connect
function readHash() {
  const h = new URLSearchParams(location.hash.replace(/^#/, ''));
  const addr = h.get('bridge');
  if (addr && !isLoopback(addr)) { fault('The link names a bridge that is not on this computer. Ignored.'); return false; }
  if (addr) $('bridgeAddr').value = addr;
  if (h.get('token')) { $('bridgeToken').value = h.get('token'); $('bridgeHint').textContent = 'Token read from the URL the bridge opened. It is not stored; reload the page from the bridge if it changes.'; }
  return !!h.get('token');
}
async function connect(demo) {
  if (state.rf || state.connecting) return;
  const addr = $('bridgeAddr').value.trim() || '127.0.0.1:8765', token = $('bridgeToken').value.trim();
  if (!demo && !isLoopback(addr)) { fault('The bridge runs on this computer: use 127.0.0.1 and its port.'); return; }
  if (!demo && !token) { setStatus('Paste the bridge token (printed by hackrf-web) or open the page from the bridge', 'err'); sidebar.open('bridge'); $('bridgeToken').focus(); return; }
  const link = state.connecting = demo ? new DemoLink() : new BridgeLink();
  link.onTx = t => con.tx(t); link.onRx = t => con.rx(t);
  link.onEvent = onEvent; link.onFrame = onFrame;
  link.onClose = () => disconnect('The connection to the bridge was lost. Is it still running?');
  const rf = new HackRF(link);
  setEnabled(false);
  setStatus(demo ? 'Loading recorded frames…' : `Connecting to ${addr}… If the browser asks to reach devices on your network, choose Allow.`, '');
  try {
    state.hello = await link.open(addr, token);
    if (demo) con.dim('demo: no bridge — replaying recorded frames (a real HackRF One FM recording for IQ mode, simulated sweeps)');
    else { con.dim(`bridge ${state.hello.version}${state.hello.fake ? ' (simulated board)' : ''} · transmit ${state.hello.allow_tx ? 'ENABLED' : state.hello.tx_unlock ? 'locked' : 'not available'}`); if (state.hello.page_version_expected && !APP_VERSION.startsWith(state.hello.page_version_expected)) con.err(`bridge expects page ${state.hello.page_version_expected}.x, this page is ${APP_VERSION} — run git pull and uv sync in bridge/, or use the bridge's own copy at http://${addr}/`); }
    const id = await rf.identify();
    state.rf = rf; state.demo = demo; state.connecting = null;
    if (state.session.state === 'idle') state.session = { state: id.status.state, mode: id.status.mode, settings: id.status.settings || {} };   // unless an event was newer
    refreshIqRec(id.status.recording || { active: false });
    if (id.preflight) { state.preflight = id.preflight; showPreflight(id.preflight); }
    else if (id.problem) con.err(`preflight: ${id.problem}`);
    else con.dim(`the bridge already has a ${id.status.state} session running, so this page joined it; preflight runs when it is idle`);
    const probs = id.preflight?.problems || [], bad = probs.length || id.problem;
    state.connected = [`${demo ? 'Demo' : state.hello.fake ? 'Bridge (simulated board)' : 'Connected'} · ${rf.label}${probs.length ? ` · ${probs.length} preflight problem${probs.length > 1 ? 's' : ''}` : id.problem ? ' · preflight failed' : ''}`, bad ? 'err' : demo ? 'demo' : 'ok'];
    clearFault();
    if (!demo) { settings.bridgeAddr = addr; saveSettings(); }
    setEnabled(true); buildLegend(); chart.dirty = true;
  } catch (e) {
    state.connecting = null; state.hello = null;
    link.close();
    setEnabled(false);
    fault('Connection failed: ' + e.message);
    if (!demo) sidebar.open('bridge');
  }
}
/** lost: why, if it was not the person's choice. */
async function disconnect(lost) {
  if (!state.rf) return;                                     // still opening: connect() reports it
  const rf = state.rf; state.rf = null;
  rf.link.onEvent = rf.link.onFrame = rf.link.onClose = null;
  // Only end what this tab began: another tab may be using the board.
  try { if (!lost && state.mine) await rf.stop(); } catch {}
  rf.link.close(); state.demo = false; state.hello = null; state.connected = null; state.mine = false;
  state.session = { state: 'idle', mode: null, settings: {} };
  stopFrames(); refreshIqRec({ active: false }); if (state.saved?.kind === 'iq') state.saved = null; $('txStatus').textContent = lost && $('txStatus').textContent ? 'connection lost: the bridge stops a tone when its page goes' : '';
  setEnabled(false); buildLegend(); chart.dirty = true;
  if (lost) fault(lost); else setStatus('Not connected', '');
}
function showPreflight(p) {
  const out = $('preflightOut'), ok = ['✓', 'ok'], bad = ['✗', 'bad'];
  out.replaceChildren(); out.hidden = false;
  // textContent throughout: names and paths come from outside this page
  const line = (mark, text) => {
    if (mark) { const m = document.createElement('span'); m.className = mark[1]; m.textContent = mark[0] + ' '; out.append(m); }
    const t = document.createElement('span'); t.textContent = text + '\n'; out.append(t);
  };
  for (const [k, v] of Object.entries(p.tools || {})) line(v ? ok : ['hackrf_info', 'hackrf_transfer', 'hackrf_sweep'].includes(k) ? bad : ['·', 'dim'], `${k} ${!v ? '— not found' + (/_(info|transfer|sweep)$/.test(k) ? '' : ' (not needed)') : /^\(/.test(v) ? v : '— ' + v}`);
  for (const b of p.boards || []) line(ok, `${b.name || 'board'} · serial ${b.serial || '?'} · fw ${b.firmware || b.firmware_version || '?'}`);
  if (!p.boards?.length) line(bad, 'no board detected');
  line(null, `tools ${p.tool_version || '?'} · disk free ${p.disk_free_bytes ? (p.disk_free_bytes / 1e9).toFixed(1) + ' GB' : '?'} · recordings → ${p.bridge?.record_dir || '?'}`);
  for (const x of p.problems || []) line(['!', 'bad'], x);
  if (!p.problems?.length) line(ok, 'no problems');
}

// ---------------------------------------------------------------- events / frames
function onEvent(name, data) {
  if (name === 'session') {
    const was = state.session.state;
    state.session = { state: data.state, mode: data.mode, settings: data.settings || {} };
    if (data.state === 'idle') {
      state.mine = false; stopFrames();
      if (data.reason) con.dim(`session idle (${data.reason})`);
      if (was === 'tx') $('txStatus').textContent = data.reason && data.reason !== 'stopped' ? `Transmit failed: ${data.reason}` : 'transmit ended';
    } else {
      if (data.state !== was && data.state !== 'tx') clearTrace();
      clearFault();
    }
    refreshSessionUi(); buildLegend(); chart.dirty = true;
  }
  else if (name === 'log') { (data.level === 'error' || data.level === 'warn' ? con.err : con.dim)(data.text); }
  else if (name === 'record') { refreshIqRec(data); }
  else if (name === 'device') { fault(`${data.status === 'lost' ? 'Lost the board' : 'The board stopped responding'}: ${data.stderr || 'no reason given'}`); }
  else if (name === 'tx' && data.on) { $('txStatus').textContent = `ON AIR — ${fmtHzExact(data.freq)} · ${data.seconds_left} s left`; }
}
function onFrame(fr) {
  if (settings.rawFrames) con.dim(`frame ${fr.kind} #${fr.seq} ${fr.kind === 'spectrum' ? `${fr.points} pts ${fmtHz(fr.start)}–${fmtHz(fr.stop)}` : `${fr.count} samples`}`);
  state.lastHeaders.push({ ...fr, level: undefined, iq: undefined, settings: undefined }); if (state.lastHeaders.length > 20) state.lastHeaders.shift();
  if (fr.kind === 'iq') { state.snap = fr; $('snapStat').textContent = `${fr.count} samples @ ${fmtHz(fr.sample_rate)} · ${new Date(fr.t * 1000).toLocaleTimeString()}`; $('iqCsvBtn').disabled = false; chart.dirty = true; return; }
  if (fr.kind !== 'spectrum') return;
  acceptSweep(frameToSweep(fr));
  state.frames++; const now = performance.now(); state.fpsWin.push(now); state.fpsWin = state.fpsWin.filter(t => now - t < 2000);
  const fps = (state.fpsWin.length / 2).toFixed(1);
  if (fr.mode === 'sweep') { $('sweepStat').textContent = `#${fr.seq} · ${fps} fps · ${fr.points} bins${fr.dropped ? ` · ${fr.dropped} not sent` : ''}`; $('sweepRange').textContent = `${fmtHzExact(fr.start)} – ${fmtHzExact(fr.stop)} · bin ${fmtHz(fr.bin_width)}`; }
  else $('iqStat').textContent = `#${fr.seq} · ${fps} fps · ${fr.points}-pt FFT · RBW ≈ ${fmtHz(fr.rbw || fr.bin_width)}${fr.dropped ? ` · ${fr.dropped} blocks not shown` : ''}`;
}

// ---------------------------------------------------------------- sweep / iq sessions
function gains() { return { lna: +$('lna').value, vga: +$('vga').value, amp: $('amp').checked }; }
async function toggleSweep() {
  const rf = state.rf; if (!rf || state.busy) return; state.busy = true;
  try {
    if (state.session.state === 'sweep') { await rf.stop(); return; }
    const f_min = parseFloat($('fMin').value) * 1e6, f_max = parseFloat($('fMax').value) * 1e6; if (!(f_min < f_max)) throw new Error('start must be below stop');
    await rf.startSweep({ f_min, f_max, bin_width: $('binWidth').value ? +$('binWidth').value : null, ...gains() });
    state.mine = state.session.state !== 'idle';       // the session event came first, and it may already be over
  } catch (e) { fault(e.message); } finally { state.busy = false; }
}
async function toggleIq() {
  const rf = state.rf; if (!rf || state.busy) return; state.busy = true;
  try {
    if (state.session.state === 'iq') { await rf.stop(); return; }
    await rf.startIq({ center: parseFloat($('center').value) * 1e6, sample_rate: +$('sampleRate').value, fft_size: +$('fftSize').value, avg: +$('avgN').value, ...gains() });
    state.mine = state.session.state !== 'idle';       // the session event came first, and it may already be over
  } catch (e) { fault(e.message); } finally { state.busy = false; }
}
async function takeSnapshot(auto) {
  const rf = state.rf; if (!rf || state.session.state !== 'iq' || (auto && state.busy)) return;
  try { await rf.snapshot(settings.snapshotCount, auto); } catch (e) { if (!auto) con.err(e.message); }
}
const mb = n => n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : (n / 1e6).toFixed(1) + ' MB';
/** What Record would record now: raw IQ on the bridge, or the frames shown on this page. */
function recKind() { const s = state.session.state; return !state.rf || !(s === 'iq' || s === 'sweep') ? null : s === 'iq' && !state.demo ? 'iq' : 'frames'; }
function refreshRecBar() {
  const kind = recKind(), on = !!state.iqRec || recorder.on, n = recorder.sweeps.length, r = state.iqRec, saved = state.saved;
  const iq = state.session.settings, rate = iq?.sample_rate || 0, secs = +$('recMax').value || 0;
  $('recStart').disabled = !kind || on || !!state.fetching; $('recStop').disabled = !on; $('recDownload').disabled = !saved || on || !!state.fetching;
  $('recDownload').textContent = (saved?.kind || kind) === 'iq' ? 'Download .sigmf' : (saved?.kind || kind) ? 'Download .csv' : 'Download';
  $('recLimit').hidden = kind !== 'iq'; $('recMax').disabled = on;
  $('recStatus').className = 'recstatus' + (on ? ' on' : '');
  $('recStatus').textContent = state.fetching || (r ? `recording · ${Math.floor(r.seconds)} of ${r.max_seconds} s · ${mb(r.bytes)}`
    : recorder.on ? `recording · ${n} frames`
    : saved ? saved.text
    : kind === 'iq' ? `Ready to record raw IQ: ${mb(2 * rate * secs)} for ${secs} s`
    : kind ? 'Ready to record the spectrum frames'
    : state.rf ? 'Start a sweep or an IQ session, then record.' : 'Connect, or try without hardware, then record.');
}
function refreshIqRec(d) {
  const was = state.iqRec; state.iqRec = d.active ? d : null;
  if (d.path) { $('recPath').textContent = d.path; $('recBytes').textContent = `${mb(d.bytes)} · ${d.seconds.toFixed(1)} s`; }
  if (!d.active && was && d.path) { state.saved = { kind: 'iq', text: `recorded ${d.seconds.toFixed(1)} s · ${mb(d.bytes)} · ${d.path}` }; con.dim(`recording saved: ${d.path}`); }
  refreshRecBar();
}
const unsavedFrames = () => recorder.sweeps.length > 0 && (recorder.on || (state.saved?.kind === 'frames' && !state.saved.done));
async function startRec() {
  const rf = state.rf, kind = recKind(); if (!kind) return;
  if (kind === 'frames' && unsavedFrames() && !confirm('Discard the frames recorded before? They have not been downloaded.')) return;
  if (kind === 'frames') { state.saved = null; recorder.clear(); recorder.start(); con.dim('recording spectrum frames on this page'); return; }
  try { await rf.recordStart(+$('recMax').value); state.saved = null; refreshRecBar(); } catch (e) { fault(e.message); }
}
function stopFrames() {
  if (!recorder.on) return;
  recorder.stop(); framesSaved();
}
function framesSaved() { const n = recorder.sweeps.length; state.saved = n ? { kind: 'frames', text: `${n} frames ready to download` } : null; refreshRecBar(); }
async function stopRec() {
  stopFrames();
  if (state.iqRec) try { await state.rf.recordStop(); } catch (e) { fault(e.message); }
}
// A browser holds a download in memory or its own temporary files until it is complete.
const MAX_DOWNLOAD = 2e9;
async function downloadRec() {
  const saved = state.saved, rf = state.rf; if (!saved) return;
  if (saved.kind === 'frames') { download(`hackrf-frames-${stamp()}.csv`, recorder.sweepsCsv()); saved.done = true; return; }
  try {
    state.fetching = 'reading the recording…'; refreshRecBar();
    const { name, bytes, meta, path } = await rf.recordMeta();
    if (bytes > MAX_DOWNLOAD) { saved.text = `${mb(bytes)} is too large to download through the browser. The file is here: ${path}`; return; }
    const parts = await rf.recordData(bytes, x => { state.fetching = `reading the recording… ${Math.round(100 * x)}%`; refreshRecBar(); });
    download(`${name}.sigmf`, sigmfArchive(name, meta, parts, bytes)); saved.done = true;
  } catch (e) { con.err(`download: ${e.message}`); saved.text = `Download failed: ${e.message}. The file is still here: ${$('recPath').textContent}`; }
  finally { state.fetching = ''; refreshRecBar(); }
}
async function enableTx() {
  const rf = state.rf, on = $('txEnable').checked; if (!rf) return;
  try { await rf.txEnable(on); } catch (e) { fault(e.message); }
  refreshSessionUi();
}
async function transmitTone() {
  const rf = state.rf; if (!rf || !rf.txOn) return;
  if (state.session.state === 'tx') { try { await rf.txStop(); } catch (e) { con.err(e.message); $('txStatus').textContent = e.message; } return; }
  const freq = parseFloat($('txFreq').value) * 1e6, duration = parseFloat($('txDur').value), most = state.hello?.tx_max_seconds || 30, txvga = +$('txvga').value, amplitude = +$('txAmpl').value, amp = $('txAmp').checked;
  if (!(freq >= LIMITS.freqMin && freq <= LIMITS.freqMax)) { $('txStatus').textContent = `Set a frequency from ${fmtHzExact(LIMITS.freqMin)} to ${fmtHzExact(LIMITS.freqMax)}.`; return; }
  if (!(duration > 0 && duration <= most)) { $('txStatus').textContent = `Set a duration of at most ${most} s.`; return; }
  if (!confirm(`Transmit a test tone?\n\n${fmtHzExact(freq)} for at most ${duration} s\nTX VGA ${txvga} dB, DAC amplitude ${amplitude}/127, amplifier ${amp ? 'ON (+14 dB)' : 'off'}\n\nMake sure the antenna port is connected to a dummy load or an antenna you are allowed to use on this frequency. The page cannot check either.`)) return;
  try { $('txStatus').textContent = 'starting…'; await rf.txTone({ freq, duration, txvga, amplitude, amp }); state.mine = state.session.state !== 'idle'; }
  catch (e) { fault(e.message); $('txStatus').textContent = `Transmit failed: ${e.message}`; }
}

// ---------------------------------------------------------------- trace handling (same as tinysa-web)
function sameGrid(a, b) { return a && b && a.pts === b.pts && a.start === b.start && a.stop === b.stop; }
function resetLayers() { state.layers = { max: null, min: null, avg: null }; state.avgN = 0; }
function clearTrace() { state.sweepShown = false; state.sweep = null; state.history = []; resetLayers(); state.snap = null; chart.dirty = true; }
function acceptSweep(sw) {
  if (!sameGrid(state.sweep, sw)) { resetLayers(); state.history = []; $('levelHead').textContent = `Level ${sw.unit}`; state.markers = state.markers.filter(f => f >= sw.start && f <= sw.stop); }
  state.sweep = sw; recorder.addSweep(sw);
  const L = state.layers;
  if (state.maxOn) L.max = L.max ? holdMax(L.max, sw.dbm) : sw.dbm.slice();
  if (state.minOn) L.min = L.min ? holdMin(L.min, sw.dbm) : sw.dbm.slice();
  if (state.avgOn) { state.avgN = Math.min(state.avgN + 1, settings.avgCount); L.avg = L.avg ? averageInto(L.avg, sw.dbm, state.avgN) : sw.dbm.slice(); }
  state.history.unshift(peakColumns(sw.dbm, WATERFALL_COLS)); if (state.history.length > WATERFALL_ROWS) state.history.pop();
  ['csvBtn', 'pngBtn', 'clearBtn', 'peakBtn', 'peaksBtn', 'clearMarkersBtn'].forEach(id => $(id).disabled = false);
  if (!state.sweepShown) { state.sweepShown = true; buildLegend(); }
  chart.dirty = true; renderMarkers();
}

// ---------------------------------------------------------------- panes
function renderPane(pane) {
  const canvas = pane.canvas, dpr = window.devicePixelRatio || 1, W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return null;
  if (canvas.width !== W * dpr || canvas.height !== H * dpr) { canvas.width = W * dpr; canvas.height = H * dpr; }
  const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const v = pane.view, sw = state.sweep;
  if (v === 'iqtime') { renderIqTime(ctx, W, H, state.snap, Math.min(2048, state.snap?.count || 2048)); return null; }
  if (v === 'constellation') { renderConstellation(ctx, W, H, state.snap, state.lut); return null; }
  if (!sw) { ctx.font = '13px ' + cssVar('--font'); ctx.fillStyle = cssVar('--ink-3'); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(state.rf ? 'Start a sweep or an IQ session.' : 'Connect to the bridge, or try the demo.', W / 2, H / 2); return null; }
  let g;
  if (v === 'waterfall') g = renderWaterfall(ctx, W, H, sw, state.history, state.markers, chart.hover, state.pixels, levelRange(), sw.unit);
  else { g = renderSpectrum(ctx, W, H, sw, state.layers, state.held, state.markers, chart.hover, null, levelRange(), sw.unit); drawExtras(ctx, g, sw); }
  if (!isLive(sw)) drawStopped(ctx, H, g, sw);
  return g;
}
const isLive = sw => !!state.rf && state.session.state === sw.mode;
/** An old trace must not pass for the current one. */
function drawStopped(ctx, H, g, sw) {
  const text = `NOT LIVE · last frame ${new Date(sw.t).toLocaleTimeString()}`;
  ctx.font = 'bold 12px ' + cssVar('--font'); ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + 16; ctx.fillStyle = cssVar('--warn'); const y = H - g.pad.b - 26; ctx.fillRect(g.pad.l + 6, y, w, 20);
  ctx.fillStyle = '#1a1a1a'; ctx.fillText(text, g.pad.l + 14, y + 10.5);
}
function drawExtras(ctx, g, sw) {
  const nf = sw.median ??= noiseFloor(sw.dbm), y = g.sy(nf);
  ctx.strokeStyle = cssVar('--ink-3'); ctx.setLineDash([2, 4]); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(g.pad.l, y); ctx.lineTo(g.pad.l + g.pw, y); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = cssVar('--ink-3'); ctx.font = '11px ' + cssVar('--font'); ctx.textAlign = 'right'; ctx.textBaseline = 'bottom'; ctx.fillText(`median ${nf.toFixed(1)} ${sw.unit}`, g.pad.l + g.pw - 4, y - 2);
  if (sw.mode === 'iq' && !sw.dcRemoved) { const x = g.sx(sw.settings.center); ctx.fillStyle = cssVar('--ink-3'); ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillText('DC', x, g.pad.t + 2); }
}
function renderAll() { chart.geoms = panes.panes.map(renderPane); }
function tick() { if (chart.dirty) { chart.dirty = false; renderAll(); } requestAnimationFrame(tick); }
const resizer = new ResizeObserver(() => chart.dirty = true);
function pointAt(pane, e) { const sw = state.sweep, g = chart.geoms[pane.i]; if (!sw || !g) return null; const r = pane.canvas.getBoundingClientRect(), mx = e.clientX - r.left; if (mx < g.pad.l || mx > g.pad.l + g.pw) return null; return nearestIndex(sw.f, g.fx(mx)); }
function wirePanes() {
  for (const pane of panes.panes) {
    if (pane.wired) continue; pane.wired = true; resizer.observe(pane.canvas);
    pane.canvas.addEventListener('pointermove', e => {
      if (!['spectrum', 'waterfall'].includes(pane.view)) return;
      const i = pointAt(pane, e); if (i !== chart.hover) { chart.hover = i; chart.dirty = true; }
      if (i == null) { pane.tip.style.display = 'none'; return; }
      const sw = state.sweep, g = chart.geoms[pane.i], L = state.layers;
      pane.tip.style.display = 'block'; pane.tip.style.left = g.sx(sw.f[i]) + 'px'; pane.tip.style.top = g.sy(sw.dbm[i]) + 'px';
      pane.tip.textContent = `${fmtHzTo(sw.f[i], sw.binWidth)}  ${sw.dbm[i].toFixed(1)} ${sw.unit}` + (L.max ? `  max ${L.max[i].toFixed(1)}` : '') + (L.min ? `  min ${L.min[i].toFixed(1)}` : '') + (L.avg ? `  avg ${L.avg[i].toFixed(1)}` : '');
    });
    pane.canvas.addEventListener('pointerleave', () => { chart.hover = null; chart.dirty = true; pane.tip.style.display = 'none'; });
    pane.canvas.addEventListener('click', e => { if (!['spectrum', 'waterfall'].includes(pane.view)) return; const i = pointAt(pane, e); if (i == null) return; addMarker(state.sweep.f[i]); });
  }
  document.querySelectorAll('button[data-layout]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.layout === panes.layout)));
}
function toggleLayer(which) {
  const key = which + 'On'; state[key] = !state[key]; $(which + 'Btn').setAttribute('aria-pressed', String(state[key]));
  if (!state[key]) { state.layers[which] = null; if (which === 'avg') state.avgN = 0; }
  else if (state.sweep) { state.layers[which] = state.sweep.dbm.slice(); if (which === 'avg') state.avgN = 1; }
  buildLegend(); renderMarkers(); chart.dirty = true;
}

// ---------------------------------------------------------------- markers
function addMarker(f) { if (state.markers.length >= settings.maxMarkers) state.markers.shift(); state.markers.push(f); renderMarkers(); chart.dirty = true; }
function renderMarkers() {
  const body = $('markerBody'), sw = state.sweep; $('tuneBtn').disabled = !state.rf || !state.markers.length;
  const n = sw ? state.markers.length : 0;
  // Rows are kept and refilled: a button replaced twelve times a second can't be clicked.
  while (body.rows.length > n) body.deleteRow(-1);
  while (body.rows.length < n) {
    const tr = body.insertRow(), k = body.rows.length - 1; for (let i = 0; i < 8; i++) tr.insertCell();
    const b = document.createElement('button'); b.type = 'button'; b.title = 'Remove marker'; b.dataset.k = k; b.textContent = '×'; tr.cells[7].append(b); tr.cells[0].textContent = k + 1;
  }
  if (!sw) { $('markerEmpty').hidden = false; return; }
  const ref = n ? nearestIndex(sw.f, state.markers[0]) : null, bin = sw.binWidth;
  state.markers.forEach((mf, k) => {
    const i = nearestIndex(sw.f, mf), L = state.layers;
    const isPk = i > 0 && i < sw.pts - 1 && sw.dbm[i] >= sw.dbm[i - 1] && sw.dbm[i] >= sw.dbm[i + 1];
    const pk = isPk ? interpolatePeak(sw.f, sw.dbm, i) : { f: sw.f[i], dbm: sw.dbm[i] }, bw = isPk ? bandwidth3dB(sw.f, sw.dbm, i) : null;
    const dl = k === 0 ? '—' : (sw.dbm[i] - sw.dbm[ref]).toFixed(1), df = k === 0 ? '—' : (sw.f[i] >= sw.f[ref] ? '+' : '−') + fmtHzTo(Math.abs(sw.f[i] - sw.f[ref]), bin);
    [fmtHzTo(pk.f, bin / 10) + (isPk ? '*' : ''), pk.dbm.toFixed(1), L.max ? L.max[i].toFixed(1) : '—', bw == null ? '—' : fmtHzTo(bw, bin / 10), dl, df]
      .forEach((t, c) => { body.rows[k].cells[c + 1].textContent = t; });
  });
  $('markerEmpty').hidden = state.markers.length > 0;
  if (state.markers.length >= 2) { const a = nearestIndex(sw.f, state.markers[0]), b = nearestIndex(sw.f, state.markers[1]), lo = Math.min(a, b), hi = Math.max(a, b); $('bandPower').textContent = `Band power M1–M2: ${bandPower(sw.dbm, lo, hi, sw.enbw).toFixed(1)} ${sw.unit} over ${fmtHzTo(sw.f[hi] - sw.f[lo], sw.binWidth)} (${hi - lo + 1} bins summed). * = interpolated peak.`; }
  else $('bandPower').textContent = state.markers.length ? '* = peak frequency by parabolic interpolation between bins.' : '';
}
function buildLegend() {
  const v = panes.panes.some(p => p.view === 'spectrum') ? 'spectrum' : panes.panes[0].view; let items = [['--trace', !state.sweep ? 'trace' : isLive(state.sweep) ? `live (${state.sweep.mode})` : `last ${state.sweep.mode} frame, not live`]];
  if (v === 'waterfall') { const [a, b] = levelRange(); items.push([cssGradient(settings.palette), `${a} → ${b} ${state.sweep?.unit || 'dB'}`]); }
  else { if (state.layers.max) items.push(['--maxhold', 'max hold']); if (state.layers.min) items.push(['--minhold', 'min hold']); if (state.layers.avg) items.push(['--avg', `average (${settings.avgCount})`]); if (state.held) items.push(['--held', 'held trace']); }
  if (panes.panes.some(p => p.view === 'iqtime')) items.push(['--trace', 'I'], ['--minhold', 'Q']);
  $('legend').replaceChildren(...items.map(([c, l]) => { const s = document.createElement('span'), i = document.createElement('i'); i.style.background = c.startsWith('--') ? cssVar(c) : c; s.append(i, l); return s; }));
}
async function tuneToMarker() {
  const rf = state.rf; if (!rf || !state.markers.length || state.busy) return;
  $('center').value = (state.markers[0] / 1e6).toPrecision(8).replace(/\.?0+$/, '');
  sidebar.open('iq');
  if (state.session.state !== 'idle') { state.busy = true; try { await rf.stop(); } catch {} finally { state.busy = false; } }
  await toggleIq();
}

// ---------------------------------------------------------------- manual console
async function sendManual(line) {
  if (!state.rf) { con.err('not connected'); return; }
  const m = /^(\S+)\s*(\{.*\})?$/.exec(line.trim()); if (!m) { con.err('usage: method.name {json params}'); return; }
  let params = {}; if (m[2]) { try { params = JSON.parse(m[2]); } catch { con.err('params must be JSON'); return; } }
  try { const r = await state.rf.raw(m[1], params); if (m[1] === 'device.info' && r?.text) con.reply(r.text); } catch (e) { con.err(e.message); }
}

// ---------------------------------------------------------------- recording (sweep frames, on the page)
function refreshRec() {
  const n = recorder.sweeps.length;
  $('recSweeps').textContent = n; $('recSize').textContent = (recorder.bytes() / 1024).toFixed(0) + ' kB';
  refreshRecBar();
  $('recWfBtn').disabled = $('recSweepsBtn').disabled = $('recJsonBtn').disabled = $('recClearBtn').disabled = !n;
}
recorder.onChange = refreshRec;
const FULL = 'This page holds as many recorded frames as it can. Recording stopped; download them.';
recorder.onFull = () => { framesSaved(); fault(FULL); };

// ---------------------------------------------------------------- wiring
$('presetSel').innerHTML = '<option value="">—</option>' + PRESETS.map(p => `<option value="${p.key}">${p.name}</option>`).join('');
$('presetSel').addEventListener('change', () => { const p = PRESETS.find(x => x.key === $('presetSel').value); if (!p) return; $('fMin').value = p.f_min / 1e6; $('fMax').value = p.f_max / 1e6; $('center').value = p.center / 1e6; $('sampleRate').value = String(p.sample_rate); updateRbw(); });
$('sampleRate').innerHTML = LIMITS.sampleRates.map(r => `<option value="${r}"${r === 8e6 ? ' selected' : ''}>${fmtHz(r)}${r < LIMITS.srWarnBelow ? ' (library warns)' : ''}</option>`).join('');
$('fftSize').innerHTML = LIMITS.fftSizes.map(n => `<option value="${n}"${n === 2048 ? ' selected' : ''}>${n}</option>`).join('');
function updateRbw() { const sr = +$('sampleRate').value, n = +$('fftSize').value; $('rbwHint').textContent = `${sr > 10e6 ? 'Above 10 Msps many computers lose samples. ' : ''}RBW ≈ ${fmtHz(sr / n * 1.5)} (Hann) · span ${fmtHz(sr)} · ${fmtHz(sr / n)} per bin`; refreshRecBar(); }
['sampleRate', 'fftSize', 'recMax'].forEach(id => $(id).addEventListener('change', updateRbw)); updateRbw();
$('lna').addEventListener('input', () => $('lnaOut').textContent = snapGain('lna', +$('lna').value)); $('vga').addEventListener('input', () => $('vgaOut').textContent = snapGain('vga', +$('vga').value));
$('txvga').addEventListener('input', () => $('txvgaOut').textContent = $('txvga').value); $('txAmpl').addEventListener('input', () => $('txAmplOut').textContent = $('txAmpl').value);
$('connectBtn').addEventListener('click', () => state.connecting ? state.connecting.close() : state.rf ? disconnect() : connect(false));
$('demoBtn').addEventListener('click', () => state.rf ? disconnect() : connect(true));
$('preflightBtn').addEventListener('click', async () => { if (!state.rf) return; try { state.preflight = await state.rf.preflight(); showPreflight(state.preflight); } catch (e) { con.err(e.message); } });
$('detectBtn').addEventListener('click', async () => { if (!state.rf) return; try { const d = await state.rf.detect(); con.reply(JSON.stringify(d, null, 1)); } catch (e) { con.err(e.message); } });
$('sweepBtn').addEventListener('click', toggleSweep); $('iqBtn').addEventListener('click', toggleIq); $('snapBtn').addEventListener('click', () => takeSnapshot(false));
$('recStart').addEventListener('click', startRec); $('recStop').addEventListener('click', stopRec); $('recDownload').addEventListener('click', downloadRec); $('txEnable').addEventListener('change', enableTx); $('txBtn').addEventListener('click', transmitTone);
document.querySelectorAll('button[data-layout]').forEach(b => b.addEventListener('click', () => panes.setLayout(+b.dataset.layout)));
['max', 'min', 'avg'].forEach(w => $(w + 'Btn').addEventListener('click', () => toggleLayer(w)));
$('holdBtn').addEventListener('click', () => { if (state.held) state.held = null; else if (state.sweep) state.held = { ...state.sweep, f: state.sweep.f.slice(), dbm: state.sweep.dbm.slice() }; $('holdBtn').setAttribute('aria-pressed', String(!!state.held)); buildLegend(); chart.dirty = true; });
$('clearBtn').addEventListener('click', () => { clearTrace(); state.held = null; state.markers = []; $('holdBtn').setAttribute('aria-pressed', 'false'); renderMarkers(); buildLegend(); ['csvBtn', 'pngBtn', 'clearBtn', 'peakBtn', 'peaksBtn', 'clearMarkersBtn'].forEach(id => $(id).disabled = true); });
$('peakBtn').addEventListener('click', () => { if (state.sweep) addMarker(state.sweep.f[peakIndex(state.sweep.dbm)]); });
$('peaksBtn').addEventListener('click', () => { const sw = state.sweep; if (!sw) return; const idx = findPeaks(sw.dbm, { count: 4 }); if (!idx.length) { $('markerStatus').textContent = 'no peaks above the noise'; return; } state.markers = idx.map(i => sw.f[i]); renderMarkers(); chart.dirty = true; $('markerStatus').textContent = `${idx.length} peak(s) marked`; });
$('tuneBtn').addEventListener('click', tuneToMarker);
$('clearMarkersBtn').addEventListener('click', () => { state.markers = []; renderMarkers(); chart.dirty = true; });
$('markerBody').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; state.markers.splice(+b.dataset.k, 1); renderMarkers(); chart.dirty = true; });
$('csvBtn').addEventListener('click', () => download(`hackrf-${state.sweep.mode}-${stamp()}.csv`, csvBlob(state.sweep)));
$('pngBtn').addEventListener('click', () => { const p = panes.panes[0]; canvasPng(p.canvas, `hackrf-${p.view}-${stamp()}.png`); });
$('iqCsvBtn').addEventListener('click', () => { const s = state.snap; if (!s) return; const rows = [`# hackrf-web IQ snapshot: center_hz=${s.center} sample_rate=${s.sample_rate} count=${s.count} int8`, 'i,q']; for (let i = 0; i < s.count; i++) rows.push(`${s.iq[2 * i]},${s.iq[2 * i + 1]}`); download(`hackrf-iq-${stamp()}.csv`, new Blob([rows.join('\n') + '\n'], { type: 'text/csv' })); });
$('diagBtn').addEventListener('click', async () => { if (!state.rf) return; let status = null; try { status = await state.rf.status(); } catch (e) { status = { error: e.message }; } download(`hackrf-diag-${stamp()}.json`, new Blob([JSON.stringify({ tool: 'hackrf-web', version: APP_VERSION, when: new Date().toISOString(), userAgent: navigator.userAgent, origin: location.origin, bridge: state.rf.link.info(), hello: state.hello, preflight: state.preflight, status, lastFrames: state.lastHeaders, settings }, null, 2)], { type: 'application/json' })); });
$('recWfBtn').addEventListener('click', () => download(`hackrf-waterfall-${stamp()}.csv`, recorder.waterfallCsv()));
$('recSweepsBtn').addEventListener('click', () => download(`hackrf-frames-${stamp()}.csv`, recorder.sweepsCsv()));
$('recJsonBtn').addEventListener('click', () => download(`hackrf-recording-${stamp()}.json`, recorder.jsonBlob({ version: APP_VERSION, hello: state.hello, settings: state.session.settings })));
$('recClearBtn').addEventListener('click', () => { if (confirm('Discard the recorded frames?')) { recorder.clear(); if (state.saved?.kind === 'frames') state.saved = null; refreshRec(); } });
initSettingsPanel($('settingsForm'), key => { if (key === 'palette') { state.lut = buildLut(settings.palette); state.pixels = buildPixels(settings.palette); } if (key === 'autoSnapshot') refreshSessionUi(); buildLegend(); chart.dirty = true; });
window.addEventListener('beforeunload', e => { if (unsavedFrames()) { e.preventDefault(); e.returnValue = ''; } });
window.addEventListener('hashchange', () => { if (readHash()) connect(false); });

$('appVersion').textContent = 'v' + APP_VERSION;
$('bridgeAddr').value = settings.bridgeAddr;
wirePanes(); renderMarkers(); buildLegend(); refreshRec(); setEnabled(false); tick();
if (readHash()) connect(false);
