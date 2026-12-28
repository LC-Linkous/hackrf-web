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
import { settings, applyTheme, theme, flipTheme, onComputerTheme, initSettingsPanel, save as saveSettings, levelRange } from './ui/settings.js';
import { initConsole } from './ui/console.js';
import { initSidebar } from './ui/sidebar.js';
import { initDock } from './ui/dock.js';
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
  form: 'sweep',         // the mode chosen on the left, running or not
  applied: null,         // formKey() when the running session started
  welcome: true,         // the get-started screen instead of the plots
  conErrors: 0,
  sweep: null, held: null, history: [], markers: [],
  layers: { max: null, min: null, avg: null }, maxOn: false, minOn: false, avgOn: false, avgN: 0,
  session: { state: 'idle', mode: null, settings: {} }, busy: false,
  snap: null, snapTimer: null, lastHeaders: [], preflight: null, hello: null,
  fpsWin: [],
  lut: buildLut(settings.palette), pixels: buildPixels(settings.palette),
};
const chart = { dirty: true, hover: null, geoms: [] };

applyTheme();
const sidebar = initSidebar($('sidebar'));
const con = initConsole({ log: $('log'), form: $('sendForm'), input: $('sendInput'), clearBtn: $('conClear'), copyBtn: $('conCopy'), dlBtn: $('conDl'), dlMode: $('conDlMode') }, sendManual,
  () => { if (dock.open !== 'console') { state.conErrors++; refreshDock(); } });
const dock = initDock($('dock'), $('dockHandle'), tab => { if (tab === 'console') { state.conErrors = 0; con.focus(); } refreshDock(); });
function refreshDock() { $('conErrors').hidden = !state.conErrors; $('conErrors').textContent = state.conErrors; $('markerCount').textContent = state.markers.length || ''; }
const recorder = createRecorder();
const about = initAbout($('about'), $('aboutLink'), { version: APP_VERSION, onToggle: () => refreshScreens(), onDemo: async () => { if (state.demo) return; if (state.rf) await disconnect(); await connect(true); } });
const VIEWS = { spectrum: 'Spectrum', waterfall: 'Waterfall', iqtime: 'IQ time', constellation: 'Constellation' };
const panes = createPanes($('panes'), $('viewSlot'), VIEWS, () => { wirePanes(); buildLegend(); chart.dirty = true; });

// ---------------------------------------------------------------- status / enable
/** Something went wrong: say so under the top bar, and leave it there until something works again. */
function fault(text) { con.err(text); $('faultText').textContent = text; $('fault').hidden = false; refreshStatus(); }
function clearFault() { $('fault').hidden = true; refreshStatus(); }
function refreshStatus() {
  const bad = !$('fault').hidden, [text, cls] = state.connecting ? [state.demo ? 'Loading…' : 'Connecting…', ''] : state.connected || ['Not connected', ''];
  $('statusText').textContent = $('statusText').title = text; $('status').className = 'status ' + (bad ? 'err' : cls);
}
/** Which of the three screens: About, get started, or the plots. */
function refreshScreens() {
  const welcome = state.welcome && !state.rf;
  $('app').hidden = about.open; $('welcome').hidden = !welcome; $('plotArea').hidden = welcome; $('footer').hidden = !(about.open || welcome);
  $('opening').hidden = !state.connecting || state.demo; $('choices').hidden = !!state.connecting; $('backToTrace').hidden = !state.sweep || !!state.connecting;
  chart.dirty = true;
}
function setEnabled(on) {
  con.setEnabled(on); $('diagBtn').disabled = !on;
  $('connectBtn').textContent = state.connecting ? 'Cancel' : !on ? 'Connect to bridge' : state.demo ? 'Leave the demo' : 'Disconnect';
  $('connectBtn').classList.toggle('primary', !on && !state.connecting);
  refreshStatus(); refreshScreens(); refreshSessionUi();
}
function refreshSessionUi() {
  const s = state.session, on = !!state.rf, run = s.state !== 'idle', iqRun = s.state === 'iq', same = s.state === state.form;
  const recording = !!state.iqRec || recorder.on, name = { sweep: 'sweep', iq: 'IQ' };
  for (const [id, mode] of [['modeSweep', 'sweep'], ['modeIq', 'iq']]) $(id).setAttribute('aria-pressed', String(state.form === mode));
  $('sweepFields').hidden = state.form !== 'sweep'; $('iqFields').hidden = state.form !== 'iq';
  // One button for the whole job: it always says what pressing it will do.
  $('runBtn').textContent = !on ? 'Connect first' : state.busy ? (state.busy === 'starting' ? 'Starting…' : 'Stopping…') : s.state === 'tx' ? 'Stop transmitting' : same ? `Stop ${name[s.state]}` : run ? `Switch to ${name[state.form]}` : `Start ${name[state.form]}`;
  $('runBtn').classList.toggle('running', on && (same || s.state === 'tx') && !state.busy); $('runBtn').disabled = !on || state.busy === 'stopping' || (run && !same && recording);
  $('runBtn').title = state.busy === 'starting' ? 'Press again to cancel' : run && !same && recording ? 'Stop the recording first.' : '';
  $('applyBtn').hidden = !(on && same && !state.busy && state.applied !== formKey()); $('applyBtn').disabled = recording;
  $('applyBtn').title = recording ? 'Stop the recording first.' : 'Restarts with the new values; takes about a second';
  if (!run) $('runStat').textContent = '';
  $('snapBtn').disabled = !iqRun; $('tuneBtn').disabled = !on || !state.markers.length || recording || s.state === 'tx';
  ['preflightBtn', 'detectBtn'].forEach(id => $(id).disabled = !on || run);
  const txOk = on && state.rf.txOn, txCan = on && state.rf.canTx; $('txEnable').disabled = !txCan; $('txEnable').checked = txOk; const onAir = s.state === 'tx'; $('txBtn').disabled = !txOk || (run && !onAir); $('txBtn').textContent = onAir ? 'Stop transmitting' : 'Transmit tone…'; $('txBtn').classList.toggle('running', onAir);
  $('txBadge').hidden = !onAir; $('txState').textContent = onAir ? 'on air' : txOk ? 'enabled' : on && !txCan ? 'not available' : 'locked';
  $('txEnable').title = !on || txCan ? '' : state.demo ? 'The demo cannot transmit.' : state.hello?.tx_unlock === undefined ? 'This bridge is older than the page: git pull, then uv sync in bridge/.' : 'This bridge was started with --no-tx, or runs on macOS.';
  refreshRecBar();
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
  if (h.get('token')) $('bridgeToken').value = h.get('token');
  return !!h.get('token');
}
async function connect(demo) {
  if (state.rf || state.connecting) return;
  const addr = $('bridgeAddr').value.trim() || '127.0.0.1:8765', token = $('bridgeToken').value.trim();
  if (!demo && !isLoopback(addr)) { fault('The bridge runs on this computer: use 127.0.0.1 and its port.'); return; }
  if (!demo && !token) { askForToken(); return; }
  state.demo = demo; clearFault();
  const link = state.connecting = demo ? new DemoLink() : new BridgeLink();
  link.onTx = t => con.tx(t); link.onRx = t => con.rx(t);
  link.onEvent = onEvent; link.onFrame = onFrame;
  link.onClose = () => disconnect('The connection to the bridge was lost. Is it still running?');
  const rf = new HackRF(link);
  setEnabled(false);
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
    state.connected = [`${demo ? 'Demo · ' : state.hello.fake ? 'Simulated board · ' : ''}${rf.label}`, demo ? 'demo' : 'ok'];
    state.welcome = false;
    if (!demo) { settings.bridgeAddr = addr; saveSettings(); }
    if (state.session.state === 'sweep' || state.session.state === 'iq') joinSession();
    setEnabled(true); buildLegend(); chart.dirty = true;
    if (bad) fault(`Preflight: ${probs.join(' ') || id.problem} See Bridge and diagnostics.`);
    if (demo) { setForm('iq'); await run(); }       // something to look at straight away
  } catch (e) {
    state.connecting = null; state.hello = null; state.demo = false; state.welcome = true;
    link.close();
    setEnabled(false);
    if (e.message !== 'cancelled') fault('Connection failed: ' + e.message);
  }
}
function askForToken() { about.show(false); state.welcome = true; refreshScreens(); $('bridgeToken').focus(); }
/** lost: why, if it was not the person's choice. */
async function disconnect(lost) {
  if (!state.rf) return;                                     // still opening: connect() reports it
  const rf = state.rf, wasDemo = state.demo; state.rf = null;
  rf.link.onEvent = rf.link.onFrame = rf.link.onClose = null;
  // Only end what this tab began: another tab may be using the board.
  try { if (!lost && state.mine) await rf.stop(); } catch {}
  rf.link.close(); state.demo = false; state.hello = null; state.connected = null; state.mine = false;
  state.session = { state: 'idle', mode: null, settings: {} };
  stopFrames(); refreshIqRec({ active: false }); if (state.saved?.kind === 'iq') state.saved = null; $('txStatus').textContent = lost && $('txStatus').textContent ? 'connection lost: the bridge stops a tone when its page goes' : '';
  if (wasDemo) { clearTrace(); state.markers = []; renderMarkers(); }
  state.welcome = !state.sweep;                              // keep the last trace: it may not be exported yet
  setEnabled(false); buildLegend(); chart.dirty = true;
  if (lost) fault(lost); else clearFault();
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
      if (data.state !== 'tx' && !state.busy) joinSession();     // started from another tab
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
  const now = performance.now(); state.fpsWin.push([now, fr.seq]); state.fpsWin = state.fpsWin.filter(([t]) => now - t < 2000);
  const [t0, seq0] = state.fpsWin[0], secs = (now - t0) / 1000, rate = n => secs > 0.5 ? (n / secs).toFixed(n / secs < 20 ? 1 : 0) : '…';
  const shown = rate(state.fpsWin.length - 1);
  $('runStat').textContent = fr.mode === 'sweep' ? `${rate(fr.seq - seq0)} sweeps/s, ${shown} shown/s · ${fr.points} bins of ${fmtHz(fr.bin_width)}` : `${shown} frames/s · ${fr.points} bins · RBW ≈ ${fmtHz(fr.rbw || fr.bin_width)}`;
}

// ---------------------------------------------------------------- sweep / iq sessions
function gains() { return { lna: +$('lna').value, vga: +$('vga').value, amp: $('amp').checked }; }
/** The person stopped it before it had begun: not a fault. */
const cancelled = e => /was stopped as it was starting/.test(e.message);
/** Everything a start would use, checked. */
function formParams() {
  const num = (id, what) => { const v = parseFloat($(id).value) * 1e6; if (!(v >= LIMITS.freqMin && v <= LIMITS.freqMax)) throw new Error(`${what} must be ${fmtHzExact(LIMITS.freqMin)} to ${fmtHzExact(LIMITS.freqMax)}.`); return v; };
  if (state.form === 'iq') return { center: num('center', 'Centre'), sample_rate: +$('sampleRate').value, fft_size: +$('fftSize').value, avg: +$('avgN').value, ...gains() };
  const f_min = num('fMin', 'Start'), f_max = num('fMax', 'Stop'); if (!(f_min < f_max)) throw new Error('Start must be below Stop.');
  return { f_min, f_max, bin_width: $('binWidth').value ? +$('binWidth').value : null, ...gains() };
}
const FORM = { sweep: ['fMin', 'fMax', 'binWidth', 'lna', 'vga'], iq: ['center', 'sampleRate', 'fftSize', 'avgN', 'lna', 'vga'] };
const formKey = () => [state.form, ...FORM[state.form].map(id => +$(id).value), $('amp').checked].join();
function setForm(mode) { state.form = mode; refreshSessionUi(); }
/** Start, stop, or switch mode. restart: stop and start again with what the form says now. */
async function run(restart) {
  const rf = state.rf; if (!rf) return;
  if (state.session.state === 'tx') { rf.txStop().catch(e => fault(e.message)); return; }
  if (state.busy) { if (state.busy === 'starting') rf.stop().catch(() => {}); return; }      // pressed again: never mind
  try {
    if (state.session.state === state.form && !restart) { state.busy = 'stopping'; refreshSessionUi(); await rf.stop(); return; }
    const p = formParams(), key = formKey();            // now: the form may change while this waits
    // (and a typing mistake must not stop what is running)
    state.busy = 'starting'; refreshSessionUi();
    if (state.session.state !== 'idle') await rf.stop();
    state.applied = key;
    await (p.center ? rf.startIq(p) : rf.startSweep(p));
    state.mine = state.session.state !== 'idle';       // the session event came first, and it may already be over
  } catch (e) { if (cancelled(e)) con.dim(e.message); else fault(e.message); } finally { state.busy = false; refreshSessionUi(); }
}
/** A session that this page didn't start: show its settings, so the form tells the truth. */
function joinSession() {
  const { state: mode, settings: g } = state.session; state.form = mode;
  const set = (id, v) => { if (v == null) return; const el = $(id); if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === String(v))) el.add(new Option(fmtHz(v), v)); el.value = String(v); };
  if (mode === 'iq') { set('center', g.center / 1e6); set('sampleRate', g.sample_rate); set('fftSize', g.fft_size); set('avgN', g.avg); }
  else { set('fMin', g.f_min / 1e6); set('fMax', g.f_max / 1e6); set('binWidth', g.bin_width); }
  set('lna', g.lna); set('vga', g.vga); $('amp').checked = !!g.amp; $('presetSel').value = '';
  showGains(); updateRbw(); state.applied = formKey();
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
  $('recStatus').className = 'recstatus' + (on ? ' on' : ''); $('recBar').classList.toggle('on', on);
  $('recDownload').title = saved?.path ? `The file is also here: ${saved.path}` : '';
  $('recStart').title = kind || on ? '' : 'Start a sweep or IQ first.';
  $('recStatus').textContent = $('recStatus').title = state.fetching || (r ? `${Math.floor(r.seconds)} of ${r.max_seconds} s · ${mb(r.bytes)}`
    : recorder.on ? `${n} frames`
    : saved ? saved.text + (saved.done ? ' · downloaded' : '')
    : kind === 'iq' ? `${mb(2 * rate * secs)} for ${secs} s` : '');
  $('applyBtn').disabled = on;
}
function refreshIqRec(d) {
  const was = state.iqRec; state.iqRec = d.active ? d : null;
  if (d.path) { $('recPath').textContent = d.path; $('recBytes').textContent = `${mb(d.bytes)} · ${d.seconds.toFixed(1)} s`; }
  if (!d.active && was && d.path) { state.saved = { kind: 'iq', text: `${d.seconds.toFixed(1)} s · ${mb(d.bytes)}`, path: d.path }; con.dim(`recording saved: ${d.path}`); }
  refreshRecBar(); if (!!was !== d.active) refreshSessionUi();
}
const unsavedFrames = () => recorder.sweeps.length > 0 && (recorder.on || (state.saved?.kind === 'frames' && !state.saved.done));
async function startRec() {
  const rf = state.rf, kind = recKind(); if (!kind) return;
  if (kind === 'frames' && unsavedFrames() && !confirm('Discard the frames recorded before? They have not been downloaded.')) return;
  if (kind === 'frames') { state.saved = null; recorder.clear(); recorder.start(); con.dim('recording spectrum frames on this page'); refreshSessionUi(); return; }
  try { await rf.recordStart(+$('recMax').value); state.saved = null; refreshRecBar(); } catch (e) { fault(e.message); }
}
function stopFrames() {
  if (!recorder.on) return;
  recorder.stop(); framesSaved(); refreshSessionUi();
}
function framesSaved() { const n = recorder.sweeps.length; state.saved = n ? { kind: 'frames', text: `${n} frames recorded` } : null; refreshRecBar(); }
async function stopRec() {
  stopFrames();
  if (state.iqRec) try { await state.rf.recordStop(); } catch (e) { fault(e.message); }
}
// A browser holds a download in memory or its own temporary files until it is complete.
const MAX_DOWNLOAD = 2e9;
async function downloadRec() {
  const saved = state.saved, rf = state.rf; if (!saved) return;
  if (saved.kind === 'frames') { download(`hackrf-frames-${stamp()}.csv`, recorder.sweepsCsv()); saved.done = true; refreshRecBar(); return; }
  try {
    state.fetching = 'reading the recording…'; refreshRecBar();
    const { name, bytes, meta, path } = await rf.recordMeta();
    if (bytes > MAX_DOWNLOAD) { fault(`${mb(bytes)} is too large to download through the browser. The file is here: ${path}`); return; }
    const parts = await rf.recordData(bytes, x => { state.fetching = `reading the recording… ${Math.round(100 * x)}%`; refreshRecBar(); });
    download(`${name}.sigmf`, sigmfArchive(name, meta, parts, bytes)); saved.done = true;
  } catch (e) { fault(`Download failed: ${e.message}. The file is still here: ${$('recPath').textContent}`); }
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
  catch (e) { if (cancelled(e)) $('txStatus').textContent = 'transmit ended'; else { fault(e.message); $('txStatus').textContent = `Transmit failed: ${e.message}`; } }
}

// ---------------------------------------------------------------- trace handling (same as tinysa-web)
function sameGrid(a, b) { return a && b && a.pts === b.pts && a.start === b.start && a.stop === b.stop; }
function resetLayers() { state.layers = { max: null, min: null, avg: null }; state.avgN = 0; }
function clearTrace() { state.fpsWin = []; state.sweepShown = false; state.sweep = null; state.history = []; resetLayers(); state.snap = null; chart.dirty = true; }
function acceptSweep(sw) {
  if (!sameGrid(state.sweep, sw)) { resetLayers(); state.history = []; $('levelHead').textContent = `Level ${sw.unit}`; state.markers = state.markers.filter(f => f >= sw.start && f <= sw.stop); }
  state.sweep = sw; recorder.addSweep(sw);
  const L = state.layers;
  if (state.maxOn) L.max = L.max ? holdMax(L.max, sw.dbm) : sw.dbm.slice();
  if (state.minOn) L.min = L.min ? holdMin(L.min, sw.dbm) : sw.dbm.slice();
  if (state.avgOn) { state.avgN = Math.min(state.avgN + 1, settings.avgCount); L.avg = L.avg ? averageInto(L.avg, sw.dbm, state.avgN) : sw.dbm.slice(); }
  state.history.unshift(peakColumns(sw.dbm, WATERFALL_COLS)); if (state.history.length > WATERFALL_ROWS) state.history.pop();
  ['csvBtn', 'pngBtn', 'clearBtn', 'peakBtn', 'peaksBtn'].forEach(id => $(id).disabled = false);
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
  if ((v === 'iqtime' || v === 'constellation') && !state.snap) { ctx.font = '13px ' + cssVar('--font'); ctx.fillStyle = cssVar('--ink-2'); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(state.session.state === 'iq' ? 'Waiting for a snapshot…' : 'This view needs IQ mode.', W / 2, H / 2); return null; }
  if (v === 'iqtime') { renderIqTime(ctx, W, H, state.snap, Math.min(2048, state.snap?.count || 2048)); return null; }
  if (v === 'constellation') { renderConstellation(ctx, W, H, state.snap, state.lut); return null; }
  if (!sw) { ctx.font = '13px ' + cssVar('--font'); ctx.fillStyle = cssVar('--ink-3'); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(state.session.state === 'idle' ? 'Press Start on the left.' : 'Waiting for the first frame…', W / 2, H / 2); return null; }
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
  const text = `median ${nf.toFixed(1)} ${sw.unit}`; ctx.font = '11px ' + cssVar('--font'); ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
  const w = ctx.measureText(text).width, ty = Math.min(g.pad.t + g.ph - 4, y + 34);        // under the noise, on its own background
  ctx.fillStyle = cssVar('--screen'); ctx.fillRect(g.pad.l + g.pw - w - 8, ty - 14, w + 8, 16); ctx.fillStyle = cssVar('--ink-2'); ctx.fillText(text, g.pad.l + g.pw - 4, ty);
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
      pane.tip.style.display = 'block'; pane.tip.style.left = g.sx(sw.f[i]) + 'px'; pane.tip.style.top = g.sy(sw.dbm[i]) + 'px'; pane.tip.classList.toggle('left', g.sx(sw.f[i]) > g.pad.l + g.pw * 0.6);
      pane.tip.textContent = `${fmtHzTo(sw.f[i], sw.binWidth)}  ${sw.dbm[i].toFixed(1)} ${sw.unit}` + (L.max ? `  max ${L.max[i].toFixed(1)}` : '') + (L.min ? `  min ${L.min[i].toFixed(1)}` : '') + (L.avg ? `  avg ${L.avg[i].toFixed(1)}` : '');
    });
    pane.canvas.addEventListener('pointerleave', () => { chart.hover = null; chart.dirty = true; pane.tip.style.display = 'none'; });
    pane.canvas.addEventListener('click', e => { if (!['spectrum', 'waterfall'].includes(pane.view)) return; const i = pointAt(pane, e); if (i == null) return; addMarker(state.sweep.f[i]); });
  }
  document.querySelectorAll('button[data-layout]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.layout === String(panes.layout))));
}
function toggleLayer(which) {
  const key = which + 'On'; state[key] = !state[key]; $(which + 'Btn').setAttribute('aria-pressed', String(state[key]));
  if (!state[key]) { state.layers[which] = null; if (which === 'avg') state.avgN = 0; }
  else if (state.sweep) { state.layers[which] = state.sweep.dbm.slice(); if (which === 'avg') state.avgN = 1; }
  buildLegend(); renderMarkers(); chart.dirty = true;
}

// ---------------------------------------------------------------- markers
function addMarker(f) { if (state.markers.length >= settings.maxMarkers) state.markers.shift(); state.markers.push(f); $('markerStatus').textContent = ''; if (!dock.open) dock.show('markers'); renderMarkers(); chart.dirty = true; }
function renderMarkers() {
  const body = $('markerBody'), sw = state.sweep; $('tuneBtn').disabled = !state.rf || !state.markers.length || !!state.iqRec || recorder.on;
  const n = sw ? state.markers.length : 0;
  // Rows are kept and refilled: a button replaced twelve times a second can't be clicked.
  while (body.rows.length > n) body.deleteRow(-1);
  while (body.rows.length < n) {
    const tr = body.insertRow(), k = body.rows.length - 1; for (let i = 0; i < 8; i++) tr.insertCell();
    const b = document.createElement('button'); b.type = 'button'; b.title = 'Remove marker'; b.dataset.k = k; b.textContent = '×'; tr.cells[7].append(b); tr.cells[0].textContent = k + 1;
  }
  refreshDock(); $('clearMarkersBtn').disabled = !state.markers.length; $('markerTable').hidden = !n; $('markerEmpty').hidden = n > 0;
  if (!sw) { $('bandPower').textContent = ''; return; }
  const ref = n ? nearestIndex(sw.f, state.markers[0]) : null, bin = sw.binWidth;
  state.markers.forEach((mf, k) => {
    const i = nearestIndex(sw.f, mf), L = state.layers;
    const isPk = i > 0 && i < sw.pts - 1 && sw.dbm[i] >= sw.dbm[i - 1] && sw.dbm[i] >= sw.dbm[i + 1];
    const pk = isPk ? interpolatePeak(sw.f, sw.dbm, i) : { f: sw.f[i], dbm: sw.dbm[i] }, bw = isPk ? bandwidth3dB(sw.f, sw.dbm, i) : null;
    const dl = k === 0 ? '—' : (sw.dbm[i] - sw.dbm[ref]).toFixed(1), df = k === 0 ? '—' : (sw.f[i] >= sw.f[ref] ? '+' : '−') + fmtHzTo(Math.abs(sw.f[i] - sw.f[ref]), bin);
    [fmtHzTo(pk.f, bin / 10) + (isPk ? '*' : ''), pk.dbm.toFixed(1), L.max ? L.max[i].toFixed(1) : '—', bw == null ? '—' : fmtHzTo(bw, bin / 10), dl, df]
      .forEach((t, c) => { body.rows[k].cells[c + 1].textContent = t; });
  });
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
  $('presetSel').value = ''; setForm('iq'); await run(true);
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
$('presetSel').value = 'fm';                                  // what the fields start with
$('presetSel').addEventListener('change', () => { const p = PRESETS.find(x => x.key === $('presetSel').value); if (!p) return; $('fMin').value = p.f_min / 1e6; $('fMax').value = p.f_max / 1e6; $('center').value = p.center / 1e6; $('sampleRate').value = String(p.sample_rate); updateRbw(); refreshSessionUi(); });
$('sampleRate').innerHTML = LIMITS.sampleRates.map(r => `<option value="${r}"${r === 8e6 ? ' selected' : ''}>${fmtHz(r)}${r < LIMITS.srWarnBelow ? ' (library warns)' : ''}</option>`).join('');
$('fftSize').innerHTML = LIMITS.fftSizes.map(n => `<option value="${n}"${n === 2048 ? ' selected' : ''}>${n}</option>`).join('');
function updateRbw() { const sr = +$('sampleRate').value, n = +$('fftSize').value; $('rbwHint').textContent = `${sr > 10e6 ? 'Above 10 Msps many computers lose samples. ' : ''}RBW ≈ ${fmtHz(sr / n * 1.5)} (Hann) · span ${fmtHz(sr)} · ${fmtHz(sr / n)} per bin`; refreshRecBar(); }
['sampleRate', 'fftSize', 'recMax'].forEach(id => $(id).addEventListener('change', updateRbw)); updateRbw();
function showGains() { $('lnaOut').textContent = snapGain('lna', +$('lna').value); $('vgaOut').textContent = snapGain('vga', +$('vga').value); }
$('setupForm').addEventListener('input', e => { showGains(); if (['fMin', 'fMax', 'center'].includes(e.target.id)) $('presetSel').value = ''; refreshSessionUi(); });
$('setupForm').addEventListener('submit', e => {            // the button, or Enter in a field
  e.preventDefault(); const typed = document.activeElement?.matches('input[type=number]');
  if (!$('runBtn').disabled) { if (!typed || state.session.state !== state.form) run(); else if (!$('applyBtn').hidden && !$('applyBtn').disabled) run(true); }
});
$('applyBtn').addEventListener('click', () => run(true));
$('modeSweep').addEventListener('click', () => setForm('sweep')); $('modeIq').addEventListener('click', () => setForm('iq'));
$('txvga').addEventListener('input', () => $('txvgaOut').textContent = $('txvga').value); $('txAmpl').addEventListener('input', () => $('txAmplOut').textContent = $('txAmpl').value);
$('connectBtn').addEventListener('click', () => state.connecting ? state.connecting.close() : state.rf ? disconnect() : connect(false));
$('demoBtn').addEventListener('click', () => connect(true)); $('tokenForm').addEventListener('submit', e => { e.preventDefault(); connect(false); });
$('setupSteps').addEventListener('click', () => about.show(true, 'about-setup')); $('backBtn').addEventListener('click', () => { state.welcome = false; refreshScreens(); });
$('copyClone').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('cloneCode').textContent + '\n'); $('copyClone').textContent = 'Copied'; } catch { $('copyClone').textContent = 'Select the text to copy it'; } setTimeout(() => $('copyClone').textContent = 'Copy', 1500); });
$('faultClose').addEventListener('click', clearFault);
function showTheme() { applyTheme(); const to = theme() === 'dark' ? 'Light' : 'Dark'; $('themeText').textContent = to; $('themeBtn').setAttribute('aria-label', `Switch to ${to.toLowerCase()} mode`); buildLegend(); chart.dirty = true; }
$('themeBtn').addEventListener('click', () => { flipTheme(); showTheme(); }); onComputerTheme(showTheme);
$('preflightBtn').addEventListener('click', async () => { if (!state.rf) return; try { state.preflight = await state.rf.preflight(); showPreflight(state.preflight); } catch (e) { con.err(e.message); } });
$('detectBtn').addEventListener('click', async () => { if (!state.rf) return; try { const d = await state.rf.detect(); con.reply(JSON.stringify(d, null, 1)); } catch (e) { con.err(e.message); } });
$('snapBtn').addEventListener('click', () => takeSnapshot(false));
$('recStart').addEventListener('click', startRec); $('recStop').addEventListener('click', stopRec); $('recDownload').addEventListener('click', downloadRec); $('txEnable').addEventListener('change', enableTx); $('txBtn').addEventListener('click', transmitTone);
document.querySelectorAll('button[data-layout]').forEach(b => b.addEventListener('click', () => panes.setLayout(b.dataset.layout === 'sw' ? 'sw' : +b.dataset.layout)));
['max', 'min', 'avg'].forEach(w => $(w + 'Btn').addEventListener('click', () => toggleLayer(w)));
$('holdBtn').addEventListener('click', () => { if (state.held) state.held = null; else if (state.sweep) state.held = { ...state.sweep, f: state.sweep.f.slice(), dbm: state.sweep.dbm.slice() }; $('holdBtn').setAttribute('aria-pressed', String(!!state.held)); buildLegend(); chart.dirty = true; });
$('clearBtn').addEventListener('click', () => { clearTrace(); state.held = null; state.markers = []; $('holdBtn').setAttribute('aria-pressed', 'false'); renderMarkers(); buildLegend(); ['csvBtn', 'pngBtn', 'clearBtn', 'peakBtn', 'peaksBtn'].forEach(id => $(id).disabled = true); });
$('peakBtn').addEventListener('click', () => { if (state.sweep) addMarker(state.sweep.f[peakIndex(state.sweep.dbm)]); });
$('peaksBtn').addEventListener('click', () => { const sw = state.sweep; if (!sw) return; const idx = findPeaks(sw.dbm, { count: 4, minSep: Math.max(5, Math.round(sw.pts / 50)) });      // apart, or one wide station takes all four
  if (!idx.length) { $('markerStatus').textContent = 'no peaks above the noise'; return; } state.markers = idx.map(i => sw.f[i]); if (!dock.open) dock.show('markers'); renderMarkers(); chart.dirty = true; $('markerStatus').textContent = ''; });
$('tuneBtn').addEventListener('click', tuneToMarker);
$('clearMarkersBtn').addEventListener('click', () => { state.markers = []; renderMarkers(); chart.dirty = true; });
$('markerBody').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; state.markers.splice(+b.dataset.k, 1); renderMarkers(); chart.dirty = true; });
$('csvBtn').addEventListener('click', () => download(`hackrf-${state.sweep.mode}-${stamp()}.csv`, csvBlob(state.sweep)));
$('pngBtn').addEventListener('click', () => { renderAll(); canvasPng(panes.panes.map(p => p.canvas), `hackrf-${stamp()}.png`); });
$('iqCsvBtn').addEventListener('click', () => { const s = state.snap; if (!s) return; const rows = [`# hackrf-web IQ snapshot: center_hz=${s.center} sample_rate=${s.sample_rate} count=${s.count} int8`, 'i,q']; for (let i = 0; i < s.count; i++) rows.push(`${s.iq[2 * i]},${s.iq[2 * i + 1]}`); download(`hackrf-iq-${stamp()}.csv`, new Blob([rows.join('\n') + '\n'], { type: 'text/csv' })); });
$('diagBtn').addEventListener('click', async () => { if (!state.rf) return; let status = null; try { status = await state.rf.status(); } catch (e) { status = { error: e.message }; } download(`hackrf-diag-${stamp()}.json`, new Blob([JSON.stringify({ tool: 'hackrf-web', version: APP_VERSION, when: new Date().toISOString(), userAgent: navigator.userAgent, origin: location.origin, bridge: state.rf.link.info(), hello: state.hello, preflight: state.preflight, status, lastFrames: state.lastHeaders, settings }, null, 2)], { type: 'application/json' })); });
$('recWfBtn').addEventListener('click', () => download(`hackrf-waterfall-${stamp()}.csv`, recorder.waterfallCsv()));
$('recSweepsBtn').addEventListener('click', () => download(`hackrf-frames-${stamp()}.csv`, recorder.sweepsCsv()));
$('recJsonBtn').addEventListener('click', () => download(`hackrf-recording-${stamp()}.json`, recorder.jsonBlob({ version: APP_VERSION, hello: state.hello, settings: state.session.settings })));
$('recClearBtn').addEventListener('click', () => { if (confirm('Discard the recorded frames?')) { recorder.clear(); if (state.saved?.kind === 'frames') state.saved = null; refreshRec(); } });
initSettingsPanel($('settingsForm'), key => { if (key === 'palette') { state.lut = buildLut(settings.palette); state.pixels = buildPixels(settings.palette); } if (key === 'autoSnapshot') refreshSessionUi(); buildLegend(); chart.dirty = true; });
window.addEventListener('beforeunload', e => { if (unsavedFrames()) { e.preventDefault(); e.returnValue = ''; } });
window.addEventListener('hashchange', () => { if (readHash()) connect(false); else if (location.hash === '#about') about.show(true); });

$('appVersion').textContent = 'v' + APP_VERSION;
$('bridgeAddr').value = isLoopback(location.host) ? location.host : settings.bridgeAddr;    // a bridge serves its own page
wirePanes(); renderMarkers(); showTheme(); refreshRec(); setEnabled(false); tick();
if (readHash()) connect(false); else if (location.hash === '#about') about.show(true);
