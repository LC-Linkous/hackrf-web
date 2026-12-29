// main.js — application state and wiring. Everything else is a module.
// SPDX-License-Identifier: GPL-2.0-only
import { HackRF, frameToSweep } from './device/hackrf.js';
import { BridgeLink, isLoopback } from './device/bridge-link.js';
import { DemoLink } from './device/demo-link.js';
import { LIMITS, PRESETS, snapGain } from './device/models.js';
import { fmtHz, fmtHzTo, fmtHzExact, nearestIndex, peakIndex, findPeaks, holdMax, holdMin, averageInto, noiseFloor, interpolatePeak, bandwidth3dB, bandPower, peakColumns } from './sa.js';
import { renderSpectrum } from './plot/spectrum.js';
import { renderWaterfall, addRow, WATERFALL_COLS } from './plot/waterfall.js';
import { drawBands, bandsAt, bandsIn } from './plot/bands.js';
import { renderIqTime, renderConstellation } from './plot/iq.js';
import { buildLut, buildPixels, cssGradient } from './plot/palettes.js';
import { cssVar } from './plot/common.js';
import { settings, applyTheme, theme, flipTheme, onComputerTheme, initSettingsPanel, fillOptions, adopt, resetSettings, TOPS, FLOORS, WATERFALLS, save as saveSettings, levelRange } from './ui/settings.js';
import * as configs from './ui/configs.js';
import { also, only } from './ui/packetfilter.js';
import { initConsole } from './ui/console.js';
import { initSidebar } from './ui/sidebar.js';
import { initDock } from './ui/dock.js';
import { createPanes, stretchable } from './ui/panes.js';
import { download, stamp, csvBlob, canvasPng } from './ui/export.js';
import { createRecorder } from './ui/recorder.js';
import { describeAutoGain, describeHealth } from './ui/health.js';
import { sigmfArchive } from './ui/sigmf.js';
import { showMenu } from './ui/menu.js';
import { createPackets, toPcap } from './ui/packets.js';
import { createDb } from './ui/packetdb.js';
import { createExplorer } from './ui/explorer.js';
import { createSignals, createTaking, mismatch, isNew, signalsCsv } from './ui/signals.js';
import { createBaselines, nameOf as baseName } from './ui/baselines.js';
import { createSigList } from './ui/siglist.js';
import { createStations } from './ui/stations.js';
import { createStationList } from './ui/stationlist.js';
import { readyMade, cleanList, channelOf, own as ownRound, TIMES } from './ui/rounds.js';
import { createFilters, createNames } from './ui/labels.js';
import { createPicture } from './ui/picture.js';
import { MONITORS, channelsOf, mustMove, usualFreq, decodersAt } from './ui/monitors.js';
import { RANGES, scanWindows, listWindows, channelsIn } from './ui/scanplan.js';
import { createPlayer } from './ui/player.js';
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
  tab: 'sweep',          // the card's tab: 'sweep', 'iq', 'listen' or 'monitor'
  form: 'sweep',         // the mode that tab needs, running or not
  applied: null,         // formKey() when the running session started
  welcome: true,         // the get-started screen instead of the plots
  conErrors: 0,
  health: null,          // the bridge's last word on the signal level
  gainTry: null,         // while it looks for a good gain
  gainNote: '',          // what that came to
  audio: { on: false },  // the bridge's audio.status
  lossWin: [], loss: 0,  // blocks of sound that were lost lately
  hearing: null,         // the last piece of sound, if this page is the one listening
  listening: false,      // this page asked for the sound
  lastIq: null,          // settings, health and auto gain of the last IQ session, for the report
  live: null,            // the fields before a recording took them over
  playedFrom: 0,         // performance.now() when it began to play
  seeking: false,
  scan: null,            // scanning for something to hear: { windows, i, hopping }
  monitor: { on: false },
  base: null, taking: null, baseNote: '',      // the baseline in use, the one being taken, and why there is none
  round: null,           // taking turns: { turns, i, until, moving }
  pointed: null,         // the signal under the pointer in the list
  canListen: false,
  heard: false,          // there is sound to save
  settingDc: false,      // a DC switch is on its way to the bridge
  bands: [],
  sweep: null, held: null, history: [], markers: [],
  layers: { max: null, min: null, avg: null }, maxOn: false, minOn: false, avgOn: false, avgN: 0,
  session: { state: 'idle', mode: null, settings: {} }, busy: false,
  snap: null, snapTimer: null, lastHeaders: [], preflight: null, hello: null,
  fpsWin: [],
  lut: buildLut(settings.palette), pixels: buildPixels(settings.palette),
};
const chart = {
  hover: null, geoms: [], waiting: false,
  /** Set it when a plot has to be drawn again. However often that is, it happens once before the screen is updated. */
  set dirty(on) { if (on && !this.waiting) { this.waiting = true; requestAnimationFrame(tick); } },
};
/** Text that is told many times a second and changes seldom. */
const say = (id, text) => { const el = $(id); text = String(text); if (el.textContent !== text) el.textContent = text; };

applyTheme();
const sidebar = initSidebar($('sidebar'));
const con = initConsole({ log: $('log'), form: $('sendForm'), input: $('sendInput'), clearBtn: $('conClear'), copyBtn: $('conCopy'), dlBtn: $('conDl'), dlMode: $('conDlMode') }, sendManual,
  () => { if (dock.open !== 'console') { state.conErrors++; refreshDock(); } });
const bursts = createPackets({ table: $('burstsTable'), scroller: $('burstsPanel'), note: $('burstsNote') }, f => bandsAt(state.bands, settings.region, f)[0]?.name || '', f => addMarker(f), packetMenu);
const picture = createPicture({ canvas: $('pictureCanvas'), passSel: $('picturePass'), viewSel: $('pictureView'), turn: $('pictureTurn'), note: $('pictureNote'), save: $('pictureSave') });
const names = createNames(), db = createDb(names.get), explorer = createExplorer($('explorer'), db, { download, stamp, menuFor, toPcap, filters: createFilters(), names,
  onName(kind, who, name) { db.label(kind, who, name); bursts.label(kind, who, name); },
  logs: { async list() { if (!state.rf || state.demo) throw new Error('Log files are listed while the bridge is connected'); try { return (await state.rf.logs()).logs; } catch (e) { throw new Error(/unknown method/.test(e.message) ? OLD_BRIDGE : e.message); } }, read: (name, at, n) => { if (!state.rf) throw new Error('the bridge is not connected'); return state.rf.logRead(name, at, n); } } });
const stations = createStations(), stationList = createStationList({ table: $('stationsTable'), note: $('stationsNote') }, stations, { listen: s => tuneStation(s), canListen: () => state.canListen, onChange: () => { fillStations(); refreshDock(); sigList.draw(true); } });
const signals = createSignals(), baselines = createBaselines();
const sigList = createSigList({ table: $('signalsTable'), note: $('signalsNote'), only: $('onlyNew'), hide: $('hideSaved') }, signals, { savedAt: s => stations.at(s.f, Math.max(4e3, Math.min(s.width, 2e5) / 2 + s.bin / 2)), bandOf: f => bandsAt(state.bands, settings.region, f)[0]?.name || '', actions: signalActions, onPoint: s => { state.pointed = s; chart.dirty = true; }, comparing: () => !!state.base });
const dock = initDock($('dock'), $('dockHandle'), tab => { if (tab === 'console') { state.conErrors = 0; con.focus(); } if (tab === 'signals') sigList.draw(true); if (tab === 'bursts') bursts.refresh(); if (tab === 'stations') stationList.draw(playingStation()); refreshDock(); });
function refreshDock() { $('conErrors').hidden = !state.conErrors; for (const [id, n] of [['conErrors', state.conErrors], ['markerCount', state.markers.length], ['burstCount', bursts.count], ['signalCount', signals.list.length], ['stationCount', stations.list.length], ['packetsCount', db.total]]) say(id, n ? n.toLocaleString('en-US') : ''); }
const recorder = createRecorder(), player = createPlayer();
const about = initAbout($('about'), $('aboutLink'), { version: APP_VERSION, onToggle: () => refreshScreens(), onDemo: async () => { if (state.demo) return; if (state.rf) await disconnect(); await connect(true); } });
const OLD_BRIDGE = 'This bridge is older than the page: git pull, then uv sync in bridge/.';
/** The recording that is being played in place of the board, if one is: { name, seconds, … }. */
const replaying = () => state.hello?.replay || (state.session.state === 'iq' && state.session.settings.replay) || null;
const TABS = [['modeSweep', 'sweep'], ['modeIq', 'iq'], ['tabListen', 'listen'], ['tabMonitor', 'monitor']];
const VIEWS = { spectrum: 'Spectrum', waterfall: 'Waterfall', iqtime: 'IQ time', constellation: 'Constellation' };
const panes = createPanes($('panes'), $('plotHandle'), $('viewSlot'), VIEWS, () => { wirePanes(); buildLegend(); refreshSessionUi(); chart.dirty = true; });

// ---------------------------------------------------------------- Plots, Packets or Settings
const HEIGHT = 'hackrf-web.explorerH', tall = stretchable($('explorer'), () => { try { return +localStorage.getItem(HEIGHT); } catch { return 0; } }, h => { try { localStorage.setItem(HEIGHT, h || ''); } catch {} });
tall.by($('plotHandle')); tall.fit();
let shrunk = false;                                       // the log at the bottom was closed to make room
let view = 'plots';
/** One of the tabs. The log at the bottom would show the packets twice, so it makes room for them. */
function lookAt(what) {
  about.show(false); if (what === view) return; view = what;
  const packets = what === 'packets'; for (const [id, v] of [['plotsTab', 'plots'], ['packetsTab', 'packets'], ['prefsTab', 'settings']]) $(id).setAttribute('aria-pressed', String(v === what));
  for (const id of ['viewSlot', 'traceTools', 'plotHead', 'panes']) $(id).hidden = packets;
  if (packets && dock.open === 'bursts') { dock.show(null); shrunk = true; } else if (what === 'plots' && shrunk) { if (!dock.open) dock.show('bursts'); shrunk = false; }
  if (what === 'settings') { listConfigs(); $('prefs').scrollTop = 0; }
  explorer.visible = packets; $('plotArea').scrollTop = 0; refreshScreens(); refreshSessionUi();
}
$('plotsTab').addEventListener('click', () => lookAt('plots')); $('packetsTab').addEventListener('click', () => lookAt('packets')); $('prefsTab').addEventListener('click', () => lookAt('settings'));

// ---------------------------------------------------------------- status / enable
/** Something went wrong: say so under the top bar, and leave it there until something works again. */
/** all: everything known about it, for the console, when that is more than anyone wants up here. */
function fault(text, all = text) {
  con.err(all); $('faultText').textContent = text.length > 260 ? text.slice(0, 220) + '… (the rest is in the console)' : text; $('fault').hidden = false; refreshStatus();
}
function clearFault() { $('fault').hidden = true; refreshStatus(); }
function refreshStatus() {
  const bad = !$('fault').hidden, [text, cls] = state.connecting ? [state.demo ? 'Loading…' : 'Connecting…', ''] : state.connected || ['Not connected', ''];
  $('statusText').textContent = $('statusText').title = text; $('status').className = 'status ' + (bad ? 'err' : cls);
}
/** Which of the three screens: About, get started, or the plots. */
function refreshScreens() {
  // Before connecting, the start screen takes the place of the plots; the other two tabs work without a board
  const welcome = state.welcome && !state.rf && view === 'plots', settingsTab = view === 'settings';
  $('app').hidden = about.open; $('welcome').hidden = !welcome; $('prefs').hidden = !settingsTab; $('plotArea').hidden = welcome || settingsTab; $('footer').hidden = !(about.open || welcome);
  // The tabs are at the top of whichever is shown
  const tabs = $('mainTabs'), home = $(welcome ? 'welcome' : settingsTab ? 'prefs' : 'plotArea').querySelector('[data-tabs]');
  if (tabs.parentElement !== home) { const focus = tabs.contains(document.activeElement) && document.activeElement; home.prepend(tabs); if (focus) focus.focus({ preventScroll: true }); }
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
  const recording = !!state.iqRec || recorder.on, name = { sweep: 'scan', iq: 'IQ' }, tab = state.tab, mine = state.listening || !!state.scan;
  for (const [id, t] of TABS) $(id).setAttribute('aria-pressed', String(tab === t));
  $('modeSweep').classList.toggle('on', s.state === 'sweep'); $('modeIq').classList.toggle('on', iqRun); $('tabListen').classList.toggle('on', state.audio.on); $('tabMonitor').classList.toggle('on', state.monitor.on);
  for (const [id, where] of [['bandField', 'sweep iq monitor'], ['sweepFields', 'sweep'], ['iqFields', 'iq monitor'], ['iqMore', 'iq monitor'], ['baseField', 'sweep iq'], ['monitorFields', 'monitor'], ['roundFields', 'monitor'], ['listenFields', 'listen'], ['scanFields', 'listen'], ['saveFields', 'listen'], ['listenText', 'listen'], ['savedText', 'listen']]) $(id).hidden = !where.split(' ').includes(tab);
  // One button for the whole job: it always says what pressing it will do.
  const here = tab === 'listen' ? mine : tab === 'monitor' ? state.monitor.on || !!state.round : same, can = on && state.rf.has({ listen: 'audio', monitor: 'monitor' }[tab] || state.form);
  $('runBtn').textContent = !on ? 'Connect first' : state.busy ? (state.busy === 'starting' ? 'Starting…' : 'Stopping…') : s.state === 'tx' ? 'Stop transmitting'
    : tab === 'listen' ? (state.scan ? 'Stop scanning' : mine ? 'Stop listening' : 'Listen') : tab === 'monitor' ? (here ? 'Stop monitoring' : 'Start monitoring')
    : same ? `Stop ${name[s.state]}` : run ? `Switch to ${name[state.form]}` : `Start ${name[state.form]}`;
  $('runBtn').classList.toggle('running', on && (here || s.state === 'tx') && !state.busy);
  $('runBtn').disabled = !on || !can || state.busy === 'stopping' || (run && !same && recording) || (tab === 'listen' && state.audio.on && !mine);
  $('runBtn').title = state.busy === 'starting' ? 'Press again to cancel' : run && !same && recording ? 'Stop the recording first.' : on && !can ? (state.demo ? 'Not in the demo.' : OLD_BRIDGE) : '';
  $('applyBtn').hidden = !(on && same && tab !== 'listen' && !state.busy && state.applied !== formKey()); $('applyBtn').disabled = recording;
  $('applyBtn').title = recording ? 'Stop the recording first.' : 'Restarts with the new values; takes about a second';
  $('monitorText').textContent = !on || can ? MONITORS[$('decodeSel').value].hint : state.demo ? 'Not in the demo.' : OLD_BRIDGE; refreshRound();
  if (!run) $('runStat').textContent = '';
  refreshHealth(); refreshListen(); refreshBase(); sigList.draw(true);
  $('snapBtn').disabled = !iqRun; $('tuneBtn').disabled = !on || !state.markers.length || recording || s.state === 'tx';
  ['preflightBtn', 'detectBtn'].forEach(id => $(id).disabled = !on || run || !!state.checking); $('diagHint').hidden = !(on && run);
  const txOk = on && state.rf.txOn, txCan = on && state.rf.canTx; $('txEnable').disabled = !txCan; $('txEnable').checked = txOk; const onAir = s.state === 'tx'; $('txBtn').disabled = !txOk || (run && !onAir); $('txBtn').textContent = onAir ? 'Stop transmitting' : 'Transmit tone…'; $('txBtn').classList.toggle('running', onAir);
  $('txBadge').hidden = !onAir; $('txState').textContent = onAir ? 'on air' : txOk ? 'enabled' : on && !txCan ? 'not available' : 'locked';
  $('txEnable').title = !on || txCan ? '' : state.demo ? 'The demo cannot transmit.' : state.hello?.tx_unlock === undefined ? OLD_BRIDGE : 'This bridge was started with --no-tx, or runs on macOS.';
  // A replayed recording has its own frequency, rate and gains.
  const replay = replaying(), only = state.hello?.replay; $('replayNote').hidden = !only; if (only) $('replayNote').textContent = `Replaying ${replay.name}, ${replay.seconds} s, over and over. Its frequency and gains can't be changed.`;
  ['presetSel', 'center', 'sampleRate', 'lna', 'vga', 'amp', 'scanBtn'].forEach(id => $(id).disabled = !!replay);
  showGains(); refreshPlayer();
  const decode = $('decodeSel').value; const m = MONITORS[decode], listed = !!m.channels, own = !listed || $('monChannel').value === '';
  $('chanField').hidden = !listed; $('freqField').hidden = !(m.free && own); $('widthField').hidden = !(m.width && own); $('textField').hidden = !m.text; document.querySelectorAll('[data-bursts]').forEach(x => x.hidden = decode !== 'bursts');
  for (const o of $('decodeSel').options) { o.disabled = on && o.value !== 'bursts' && !state.rf.has(o.value); o.hidden = !!MONITORS[o.value].regions && !MONITORS[o.value].regions.includes(settings.region); }
  $('modeSweep').disabled = on && !state.rf.has('sweep');
  $('dcBox').disabled = on && !state.rf.has('dc'); $('dcBox').title = $('dcBox').disabled ? (state.demo ? 'The demo shows frames as they were made.' : OLD_BRIDGE) : '';
  const boards = on ? state.rf.boards : []; $('boardField').hidden = !(on && state.rf.has('select') && boards.length > 1); $('boardSel').disabled = run;
  refreshRecBar();
  const auto = iqRun && settings.autoSnapshot && view === 'plots' && panes.panes.some(p => ['iqtime', 'constellation'].includes(p.view));      // only if somebody looks
  if (auto && !state.snapTimer) state.snapTimer = setInterval(() => takeSnapshot(true), 1000);
  if (!auto && state.snapTimer) { clearInterval(state.snapTimer); state.snapTimer = null; }
}

/** The level panel under the gains. IQ mode only: hackrf_sweep doesn't say how full the converter is. */
function refreshHealth() {
  const rf = state.rf, iq = state.session.state === 'iq', h = iq ? state.health : null, busy = state.busy === 'starting';
  $('health').hidden = state.form !== 'iq';
  const d = h ? describeHealth(h) : { level: '', title: 'Signal level', text: iq ? (rf?.has('health') ? 'Measuring…' : OLD_BRIDGE) : 'Shown here while IQ runs.' };
  $('health').dataset.level = d.level; $('healthTitle').textContent = state.gainTry ? 'Finding gain…' : d.title;
  $('healthText').textContent = state.gainTry ? `Try ${state.gainTry.try}: LNA ${state.gainTry.lna}, VGA ${state.gainTry.vga}. The board restarts for each one, so this can take half a minute.` : d.text;
  const part = h ? Math.min(1, (h.adc_counts || 0) / 128) : 0; $('healthMeter').firstElementChild.style.width = `${Math.round(100 * part)}%`; $('healthMeter').setAttribute('aria-label', h ? `Peak level ${Math.round(100 * part)}% of full scale` : 'Peak level not measured');
  $('autoGainText').textContent = state.gainNote; $('autoGainText').hidden = !state.gainNote || !!state.gainTry;
  const can = rf?.has('auto_gain') && !replaying(), recording = !!state.iqRec || recorder.on;
  $('autoGainBtn').disabled = !can || busy || state.busy === 'stopping' || recording || state.session.state === 'tx';
  $('autoGainBtn').title = !rf ? '' : !can ? (state.demo || replaying() ? 'A recording\'s gain can\'t be changed.' : OLD_BRIDGE) : recording ? 'Stop the recording first.' : 'Tries LNA and VGA settings and keeps the best. It never touches the RF amplifier.';
}
/** The part of the sound that went missing in the last seconds. The bridge counts blocks since the start. */
function lossOf(h) {
  const now = performance.now(), w = state.lossWin; if (w.length && h.lost < w.at(-1)[1]) w.length = 0;
  w.push([now, h.lost]); while (w.length > 1 && now - w[1][0] > 5000) w.shift();
  const secs = (now - w[0][0]) / 1000, blocks = (state.session.settings.sample_rate || 8e6) / 65536;
  return secs < 2 ? 0 : (h.lost - w[0][1]) / (blocks * secs);
}
const WIDTH = { wfm: 200e3, nfm: 15e3, am: 10e3 };       // as in the bridge's listen.py
/** What the Listen fields say, checked. */
function listenParams() {
  const freq = Math.round(parseFloat($('listenFreq').value) * 1e6), squelch = +$('squelch').value;
  if (!(freq >= LIMITS.freqMin && freq <= LIMITS.freqMax)) throw new Error(`Listen: the frequency must be ${fmtHzExact(LIMITS.freqMin)} to ${fmtHzExact(LIMITS.freqMax)}.`);
  return { freq, mode: $('listenMode').value, squelch: squelch <= -100 ? null : squelch, deemphasis_us: settings.region === 'us' ? 75 : 50 };
}
/** Is the whole channel inside what this IQ session receives? */
function inSpan({ freq, mode }) { const s = state.session; return s.state === 'iq' && Math.abs(freq - s.settings.center) <= (s.settings.sample_rate - WIDTH[mode]) / 2; }
/** Listen to what the fields say. If that needs another centre frequency, IQ mode starts there first. */
async function listen() {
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
async function stopListening() {
  const rf = state.rf; state.scan = null; if (!rf) return;
  try { if (state.busy === 'starting') await rf.stop(); else await rf.listenStop(); } catch (e) { con.err(e.message); }
  refreshSessionUi();
}
/** What the scan fields say, cut into pieces that fit the sample rate. */
function scanPlan() {
  if ($('rangeSel').value === 'saved') {
    const list = stations.list.filter(s => !s.skip); if (!list.length) throw new Error('Scan: no stations are saved yet.');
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
async function startScan() {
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
    const { mode, squelch, deemphasis_us } = listenParams();
    state.audio = await rf.scan({ ...(freqs ? { freqs } : { f_min, f_max, step: scan.step }), stay: +$('stay').value, mode, squelch, deemphasis_us }); state.listening = true;
  } catch (e) { if (state.scan === scan) { state.scan = null; player.stop(); fault(e.message); } }
  finally { scan.hopping = false; refreshSessionUi(); chart.dirty = true; }
}
/** An audio event while scanning: show it, and go on to the next piece when this one is done. */
function scanMoved(d) {
  const scan = state.scan; if (!scan || !d.scan) return;
  if (d.freq) $('listenFreq').value = +(d.freq / 1e6).toFixed(5);
  if (d.scan.passes && scan.windows.length > 1 && !scan.hopping) { scan.i = (scan.i + 1) % scan.windows.length; hop(); }
}
/** Listen to a frequency someone pointed at: on the nearest channel, the way that band is used. */
function listenAt(f) {
  const kind = bandsAt(state.bands, settings.region, f), fm = kind.some(b => b.name === 'FM broadcast'), step = fm ? 1e5 : 2500;
  return { freq: Math.round(f / step) * step, mode: fm ? 'wfm' : kind.some(b => b.kind === 'air' || /AM broadcast|CB radio/.test(b.name)) ? 'am' : 'nfm' };
}
function listenHere(f) { const { freq, mode } = listenAt(f); $('listenFreq').value = +(freq / 1e6).toFixed(4); $('listenMode').value = mode; tuningStep(); setTab('listen'); listen(); }
/** Back to a saved one. */
function tuneStation(s) { $('listenFreq').value = +(s.freq / 1e6).toFixed(6); $('listenMode').value = s.mode; $('squelch').value = s.squelch ?? -100; tuningStep(); setTab('listen'); listen(); }
/** The saved station whose channel is played now. */
const playingStation = () => state.listening && state.audio.freq ? stations.at(state.audio.freq) : null;
function fillStations() {
  const at = stations.at(parseFloat($('listenFreq').value) * 1e6), some = stations.list.some(s => !s.skip); $('stationSel').replaceChildren(new Option(stations.list.length ? '—' : 'none saved', ''), ...stations.list.map((s, i) => s.skip ? null : new Option(`${s.name ? `${s.name}, ` : ''}${fmtHzExact(s.freq)}`, i)).filter(Boolean));
  $('stationSel').value = at && !at.skip ? String(stations.list.indexOf(at)) : ''; const o = $('rangeSel').querySelector('[value=saved]'); if (o) { o.disabled = !some; if (!some && o.selected) { $('rangeSel').value = '0'; chooseRange(false); } }
}
/** Keep a frequency, and let the person type its name. */
function saveStation(freq, mode, squelch, name = '') {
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
const STEPS = { wfm: 0.1, nfm: 0.0125, am: 0.025 };                  // MHz, for the arrows
function tuningStep() { $('listenFreq').step = STEPS[$('listenMode').value]; }

// ---------------------------------------------------------------- signals that stand out, and what is usual
const TAKE = 10, TAKE_FRAMES = 5;                          // seconds, and at least that many frames
let lookedAt = 0;
/** Every frame comes by here. Five a second are enough to look at. */
function lookForSignals(sw) {
  const t = state.taking;
  if (t && !t.add(sw)) stopTaking('The scan changed, so there is no baseline. Take it again.');
  else if (t && sw.t - t.since >= TAKE * 1000 && t.base.frames >= TAKE_FRAMES) { const kept = baselines.add(t.base); state.taking = null; useBaseline(baselines.list[0]); state.baseNote = kept ? '' : 'This browser has no room to keep it after a reload.'; }
  if (t) refreshBase();
  const now = performance.now(); if (now - lookedAt < 200) return; lookedAt = now;
  const was = signals.list.length; signals.feed(sw, +$('standOut').value, state.base); sigList.at(sw.t / 1000);
  if (signals.list.length !== was) refreshDock(); if (dock.open === 'signals') sigList.draw(); if (state.base) refreshBase();
}
function stopTaking(why) { state.taking = null; state.baseNote = why; refreshBase(); }
function takeBaseline() {
  if (state.taking) { stopTaking(''); return; }
  const sw = state.sweep; if (!sw || !isLive(sw)) return;
  state.taking = createTaking(sw, Date.now()); state.taking.since = sw.t; state.baseNote = ''; refreshBase();
}
/** b: one of baselines.list, or null. What was new against another one no longer is. */
function useBaseline(b) { state.base = b; state.baseNote = ''; for (const s of signals.list) s.over = null; fillBaselines(); refreshBase(); sigList.draw(true); buildLegend(); chart.dirty = true; }
function fillBaselines() { $('baseSel').replaceChildren(new Option('nothing', ''), ...baselines.list.map((b, i) => new Option(baseName(b), i))); const i = baselines.list.indexOf(state.base); $('baseSel').value = i < 0 ? '' : String(i); }
function refreshBase() {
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
  if (g.amp != null && $('amp').checked !== g.amp) { state.baseNote = `It was taken with the RF amplifier ${g.amp ? 'on' : 'off'}. Switch it yourself, if that is safe for what is connected.`; refreshBase(); }
  if (state.rf) await run(true);
}
/** The buttons beside a signal. */
function signalActions(s) {
  const rf = state.rf, off = !rf || !!state.busy || state.session.state === 'tx' || !!state.iqRec || recorder.on, kinds = decodersAt(s.f, settings.region).filter(d => rf?.has(d.kind));
  return [
    { text: 'Listen', disabled: off || !rf.has('audio') || (state.audio.on && !state.listening), run: () => listenHere(s.f) },
    { text: 'IQ', title: 'Centre IQ mode beside it', disabled: off || !!replaying(), run: () => tuneTo(Math.max(LIMITS.freqMin, s.f - Math.min(1e6, 0.15 * +$('sampleRate').value))) },
    { text: 'Decode ▾', title: kinds.length ? '' : 'Nothing this page decodes is usual there', disabled: off || !kinds.length || !rf.has('monitor'), run: e => { const r = e.currentTarget.getBoundingClientRect(); showMenu(r.left, r.bottom + 4, kinds.map(d => ({ text: `${decoderName(d.kind)}${d.channel === '' ? '' : `, ${channelsOf(d.kind, settings.region)[d.channel][0]}`}`, run: () => decodeHere(d) }))); } },
    { text: 'Save', title: 'Keep it under Stations', run: () => { const have = stations.at(s.f); if (have) { dock.show('stations'); stationList.nameIt(have); return; } const { freq, mode } = listenAt(s.f); saveStation(s.width > 1.2 * WIDTH[mode] || Math.abs(freq - s.f) < 3e3 ? freq : Math.round(s.f / 500) * 500, mode, null); } },
    { text: '✕', title: 'Take it off the list. It comes back if it is still there', run: () => { signals.drop(s.id); state.pointed = null; refreshDock(); sigList.draw(true); chart.dirty = true; } },
  ];
}
const decoderName = kind => { const t = $('decodeSel').querySelector(`[value=${kind}]`).textContent; return t[0].toUpperCase() + t.slice(1); };
/** Decode one kind at one place: d as from decodersAt(). */
async function decodeHere({ kind, channel, freq }) {
  stopRound(); $('roundSel').value = ''; drawRound(); setTab('monitor'); $('decodeSel').value = kind; fillChannels(); $('monChannel').value = channel; setMonitorFreq(freq); const c = channelsOf(kind, settings.region)[channel]; if (c?.[2]) $('loraWidth').value = c[2];
  const on = state.monitor.on; await moveMonitor(); if (!on) await startMonitor();
}

// ---------------------------------------------------------------- monitor
function fillChannels() { const kind = $('decodeSel').value, chans = channelsOf(kind, settings.region); $('monChannel').replaceChildren(...chans.map(([name], i) => new Option(name, i)), ...(MONITORS[kind].free && chans.length ? [new Option('another frequency', '')] : [])); }
/** Another thing to look for: go to where it is, and show its list. */
async function chooseDecode() {
  stopRound();
  const kind = $('decodeSel').value, chans = channelsOf(kind, settings.region);
  fillChannels();
  setMonitorFreq(usualFreq(kind, settings.region)); if (chans[0]?.[2]) $('loraWidth').value = chans[0][2];
  bursts.show(kind); showPacketTools(); refreshDock(); await moveMonitor();
}
function setMonitorFreq(f) { if (f) $('monFreq').value = +(f / 1e6).toFixed(5); }
const monitorFreq = () => { const f = Math.round(parseFloat($('monFreq').value) * 1e6); if (!(f >= LIMITS.freqMin && f <= LIMITS.freqMax)) throw new Error('Monitor: type a frequency from 1 MHz to 6 GHz.'); return f; };
/** Tune beside the frequency to decode, unless it is in the span already or a recording plays. */
async function moveMonitor() {
  const m = MONITORS[$('decodeSel').value];
  try {
    if (m.rate && !replaying()) {
      const f = monitorFreq(), c = parseFloat($('center').value) * 1e6, rate = +$('sampleRate').value;
      if (mustMove($('decodeSel').value, f, c, rate)) { $('center').value = +((f + m.aside) / 1e6).toFixed(5); setSelect('sampleRate', m.rate); $('presetSel').value = ''; updateRbw(); }
    }
    refreshSessionUi(); if (state.monitor.on) await startMonitor();
  } catch (e) { fault(e.message); }
}
function showPacketTools() { const k = bursts.kind; $('packetTools').hidden = k === 'bursts'; $('packetsPcap').hidden = !['ble', 'wifi'].includes(k); $('pictureTab').hidden = !MONITORS[k].picture && !picture.lines; if ($('pictureTab').hidden && dock.open === 'picture') dock.show('bursts'); }
function monitorParams() { const above = +$('above').value, gap_ms = +$('gapMs').value; if (!(above >= 6 && above <= 60)) throw new Error('Monitor: 6 to 60 dB above the noise.'); if (!(gap_ms >= 0.5 && gap_ms <= 500)) throw new Error('Monitor: join pauses of 0.5 to 500 ms.'); const decode = $('decodeSel').value; return { decode, above, gap_ms, log: settings.packetLog, ...(state.round && state.rf?.has('resume') && { resume: true }), ...(decode === 'bursts' && monitorRange()), ...(MONITORS[decode].rate && { freq: monitorFreq() }), ...(MONITORS[decode].width && { width: +$('loraWidth').value }), ...(MONITORS[decode].text && { text: $('pagerText').checked }) }; }
/** Where to look for bursts: {} for the whole span. */
function monitorRange() {
  const [lo, hi] = ['monMin', 'monMax'].map(id => $(id).value.trim() === '' ? null : Math.round(parseFloat($(id).value) * 1e6));
  for (const f of [lo, hi]) if (f != null && !(f >= LIMITS.freqMin && f <= LIMITS.freqMax)) throw new Error('Monitor: From and To must be 1 MHz to 6 GHz.');
  if (lo != null && hi != null && lo >= hi) throw new Error('Monitor: From must be below To.');
  return { ...(lo != null && { f_min: lo }), ...(hi != null && { f_max: hi }) };
}
/** Bring the range into the span, with the lowest sample rate that holds it. */
function coverRange() {
  const { f_min, f_max } = monitorRange(); if (replaying() || f_min == null || f_max == null) return;
  const c = parseFloat($('center').value) * 1e6, rate = +$('sampleRate').value;
  if (Math.abs(f_min - c) <= 0.45 * rate && Math.abs(f_max - c) <= 0.45 * rate) return;
  const wide = f_max - f_min, fits = LIMITS.sampleRates.find(r => r >= 8e6 && r * 0.9 >= wide);
  if (!fits) throw new Error('Monitor: the HackRF receives 20 MHz at a time, 18 of them well. Choose a range of 18 MHz or less, or use Scan for more.');
  $('center').value = +((f_min + f_max) / 2e6).toFixed(5); setSelect('sampleRate', Math.max(fits, rate * 0.9 >= wide ? rate : 0)); $('presetSel').value = ''; updateRbw();
}
/** quiet: leave the panel at the bottom as it is. */
async function startMonitor(quiet = false) {
  const rf = state.rf; if (!rf || state.busy) return;
  try {
    if ($('decodeSel').value === 'bursts') coverRange();
    const p = monitorParams();
    if (state.session.state !== 'iq' || (state.applied !== formKey() && !state.iqRec)) await run(true, false, null, false);
    if (state.session.state !== 'iq') return;
    state.monitor = await rf.monitor(p); bursts.show(p.decode); showPacketTools(); refreshDock(); if (quiet) ; else if (MONITORS[p.decode].picture) dock.show('picture'); else if (explorer.visible) shrunk = true; else dock.show('bursts');
  } catch (e) { fault(e.message); }
  refreshSessionUi();
}
/** What a right click on a value offers: filter on it, as in Wireshark. use(filter) takes the new one. */
function menuFor(p, field, now, use) {
  const short = v => { v = String(v); return v.length > 40 ? v.slice(0, 40) + '…' : v; };
  const choices = field === 'facts' ? Object.entries(p.facts || {}) : field === 'freq' ? [['freq', +(p.freq / 1e6).toFixed(3)]] : field === 'width' ? [['width', Math.round(p.width / 1e3)]] : ['level', 'above', 'best', 'time', 'first', 'seconds'].includes(field) ? [] : field === 'name' && p.label ? [[field, p.label]] : p[field] ? [[field, p[field]]] : p.facts?.[field] != null ? [[field, p.facts[field]]] : [];
  const limit = field === 'best' ? 'level' : field, at = Math.floor(p[limit]), steps = ['level', 'above'].includes(limit) ? [`${limit} >= ${at}`, `${limit} < ${at}`] : [];
  const items = [...steps.map(f => ({ text: `Only ${f}`, run: () => use(also(now, f)) })), ...choices.slice(0, 12).flatMap(([k, v]) => [{ text: `Only ${k}: ${short(v)}`, run: () => use(also(now, only(k, v))) }, ...(choices.length > 1 ? [] : [{ text: `Hide ${k}: ${short(v)}`, run: () => use(also(now, only(k, v, true))) }])])];
  if (choices.length === 1) items.push({ text: 'Copy', run: () => navigator.clipboard?.writeText(String(choices[0][1])).catch(() => {}) });
  if (now.trim()) items.push({ text: 'Remove the filter', run: () => use('') });
  return items;
}
function packetMenu(e, p, field) { const items = menuFor(p, field, $('packetFilter').value, f => { $('packetFilter').value = f; filterPackets(); }); if (items.length) { e.preventDefault(); showMenu(e.clientX, e.clientY, items); } }
// ---------------------------------------------------------------- taking turns
const roundOf = () => { const k = $('roundSel').value; return k === 'own' ? ownRound.get() : readyMade(settings.region)[k]?.[1] || []; };
const turnName = x => { const c = channelOf(x, settings.region); return `${decoderName(x.kind).replace(/ \(.*| advertisements| networks/g, '').replace(/^Key fobs.*/, 'Fobs').replace(/:.*/, '')} ${c === '' ? `${+(x.freq / 1e6).toFixed(4)} MHz` : channelsOf(x.kind, settings.region)[c][0].replace(/ \(.*\)/, '')}`; };
function fillRounds() { const was = $('roundSel').value; $('roundSel').replaceChildren(new Option('no, just this one', ''), ...Object.entries(readyMade(settings.region)).map(([k, [name]]) => new Option(name, k)), new Option('your own', 'own')); $('roundSel').value = was; drawRound(); }
function drawRound() {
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
function refreshRound() {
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
function stopRound() { if (!state.round) return; clearTimeout(state.round.timer); clearInterval(state.round.clock); state.round = null; refreshSessionUi(); }
async function startRound() {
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
  finally { r.moving = false; if (state.tab === 'sweep') state.form = form; }
  if (state.round !== r) { if (state.monitor.on && !state.round) stopMonitor(); return; }
  if (!state.monitor.on) { stopRound(); return; }                                    // why was said already
  r.until = performance.now() + x.secs * 1000; r.timer = setTimeout(() => { if (state.round === r) { r.i = (r.i + 1) % r.turns.length; takeTurn(); } }, r.turns.length > 1 ? x.secs * 1000 : 2 ** 31 - 1); refreshSessionUi();
}
async function stopMonitor() { try { await state.rf?.monitorStop(); } catch (e) { con.err(e.message); } }
/** The button on the card. */
function act() {
  if (state.session.state === 'tx') return run();
  if (state.tab === 'listen') return state.scan || state.listening ? stopListening() : listen();
  if (state.tab === 'monitor' && state.round) { stopRound(); return stopMonitor(); }
  if (state.tab === 'monitor' && state.busy !== 'starting') return state.monitor.on ? stopMonitor() : $('roundSel').value ? startRound() : startMonitor();
  return run();
}
/** A field changed: if it is playing, go along without a break. */
async function retune() { refreshListen(); chart.dirty = true; if (state.listening && state.audio.on && !state.scan) await listen(); }
function refreshListen() {
  const rf = state.rf, can = !!rf?.has('audio'), a = state.audio, h = state.hearing, mine = state.listening && a.on, tx = state.session.state === 'tx';
  const idle = can && !state.busy && !tx && (!a.on || mine), at = a.freq ? `${stations.at(a.freq)?.name ? `${stations.at(a.freq).name}, ` : ''}${+(a.freq / 1e6).toFixed(5)} MHz` : '', w = state.scan?.windows.length || 0;
  state.canListen = idle; $('listenMarker').disabled = !state.markers.length || !idle; $('scanBtn').disabled = !idle || !!state.scan || !!replaying();
  $('skipBtn').disabled = !(mine && state.scan && a.freq && rf.has('scan_list')); $('stationSave').disabled = !!state.scan && !a.freq; ['scanMin', 'scanMax', 'scanStep'].forEach(id => $(id).disabled = $('rangeSel').value === 'saved');
  $('nextBtn').disabled = $('stayBtn').disabled = !(mine && state.scan && a.freq);
  let plan = ''; try { const n = new Set(scanPlan().windows.map(w => w.center)).size; if (n > 1) plan = ` The range needs ${n} moves of the span at this sample rate; a higher one needs fewer.`; } catch {}
  say('listenText', !rf ? 'Connect first.' : !can ? (state.demo ? 'The demo has no sound.' : OLD_BRIDGE) : a.on && !mine ? 'Another page is listening.'
    : state.scan ? (mine && a.freq ? `Stopped at ${at}` : `Scanning${w > 1 ? `, part ${state.scan.i + 1} of ${w}` : ''}…`)
    : !mine ? `Plays one channel, or scans a range and stops where something is sent. Right-click the spectrum to listen there.${plan}`
    : !h ? 'Waiting for sound…' : state.health?.arriving < 0.95 ? `Only ${Math.round(100 * state.health.arriving)}% of the signal gets from the HackRF to this computer, so the sound has holes. Choose a lower sample rate, plug the board straight into the computer, or close other programs.` : state.loss > 0.02 ? `${Math.round(100 * state.loss)}% of the sound is missing: this computer is too busy. ${state.session.settings.sample_rate > 8e6 ? 'A sample rate of 8 MHz is easier for it.' : 'Close other programs, or stop the Monitor.'}` : `${h.open ? 'Playing' : 'Silent: below the squelch'} · ${at} · channel ${h.level?.toFixed(0) ?? '—'} dBFS`);
  const st = mine && h?.station || {}, name = [settings.region === 'us' && st.callsign, st.name].filter(Boolean).join(' · ');
  $('station').hidden = state.tab !== 'listen' || !(name || st.text); const rest = st.text ? `${name ? ' — ' : ''}${st.text}` : '';
  if ($('station').textContent !== name + rest) { const more = document.createElement('span'); more.textContent = rest; $('station').replaceChildren(name, more); }
  $('squelchOut').textContent = +$('squelch').value <= -100 ? 'off' : `${$('squelch').value} dBFS`;
  if (mine && h) state.heard = true;
  $('saveAudio').disabled = !can || !state.heard;
}
async function saveAudio() {
  const secs = parseInt($('saveSecs').value, 10); if (!(secs >= 1 && secs <= 300)) { $('savedText').textContent = 'Choose 1 to 300 seconds.'; return; }
  try { const d = await state.rf.saveAudio(secs); $('savedText').textContent = `Saved ${d.seconds} s: ${d.path}`; } catch (e) { $('savedText').textContent = e.message; }
}
/** Fill the picker, and say which board the top bar means. */
function refreshBoard() {
  const rf = state.rf; if (!rf) return;
  $('boardSel').replaceChildren(...rf.boards.map((b, i) => new Option(`${b.name || 'HackRF'} · ${(b.serial || '').slice(-8)}`, b.serial, false, b === rf.board)));
  if (state.connected) state.connected[0] = connectedText(rf);
  refreshStatus();
}
const connectedText = rf => state.hello.replay ? `Replay · ${state.hello.replay.name}` : `${state.demo ? 'Demo · ' : state.hello.fake ? 'Simulated board · ' : ''}${rf.label}`;
async function chooseBoard() {
  const rf = state.rf; if (!rf) return;
  try { await rf.select($('boardSel').value); } catch (e) { fault(e.message); refreshBoard(); }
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
  if (state.rf || state.connecting || state.leaving) return;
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
    state.connected = [connectedText(rf), demo || state.hello.replay ? 'demo' : 'ok']; refreshBoard();
    state.welcome = false; if (!rf.has('sweep')) setForm('iq');
    if (state.hello.replay) { $('center').value = state.hello.replay.center / 1e6; setSelect('sampleRate', state.hello.replay.sample_rate); $('presetSel').value = ''; updateRbw(); }
    state.health = id.status.health || null; state.audio = id.status.audio || { on: false }; state.monitor = id.status.monitor || { on: false };
    if (state.session.state === 'iq') state.playedFrom = performance.now() - 1000 * (Date.now() / 1000 - (id.status.since || 0));
    if (state.session.state === 'iq') state.lastIq = { settings: state.session.settings, health: state.health };
    if (!demo) { settings.bridgeAddr = addr; saveSettings(); }
    if (state.session.state === 'sweep' || state.session.state === 'iq') joinSession();
    setEnabled(true); buildLegend(); chart.dirty = true; loadRecordings();
    if (bad) fault(`Preflight: ${probs.join(' ') || id.problem} See Bridge and diagnostics.`);
    if (demo || (state.hello.replay && state.session.state === 'idle')) { setForm('iq'); await run(); }       // something to look at straight away
  } catch (e) {
    state.connecting = null; state.hello = null; state.demo = false; state.welcome = true;
    link.close();
    setEnabled(false);
    if (e.message !== 'cancelled') fault('Connection failed: ' + e.message);
  }
}
function askForToken() { lookAt('plots'); state.welcome = true; refreshScreens(); $('bridgeToken').focus(); }
/** lost: why, if it was not the person's choice. */
async function disconnect(lost) {
  if (!state.rf) return;                                     // still opening: connect() reports it
  const rf = state.rf, wasDemo = state.demo; state.rf = null; state.leaving = true; $('connectBtn').disabled = true;
  rf.link.onEvent = rf.link.onFrame = rf.link.onClose = null;
  // Only end what this tab began: another tab may be using the board.
  try { if (!lost && state.mine) await rf.stop(); } catch {}
  rf.link.close(); state.leaving = false; $('connectBtn').disabled = false; state.demo = false; state.hello = null; state.connected = null; state.mine = false; state.health = state.gainTry = null; state.gainNote = '';
  stopRound(); player.stop(); state.scan = null; state.monitor = { on: false }; state.audio = { on: false }; state.listening = state.heard = false; state.hearing = null;
  state.session = { state: 'idle', mode: null, settings: {} };
  stopFrames(); refreshIqRec({ active: false }); if (state.saved?.kind === 'iq') state.saved = null; $('txStatus').textContent = lost && $('txStatus').textContent ? 'connection lost: the bridge stops a tone when its page goes' : '';
  if (wasDemo) { clearTrace(); state.markers = []; renderMarkers(); }
  state.live = null; loadRecordings();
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
  line(null, `${p.only ? 'Looked for boards' : 'Checked'} at ${new Date().toLocaleTimeString()}`);
  for (const [k, v] of Object.entries(p.tools || {})) line(v ? ok : ['hackrf_info', 'hackrf_transfer', 'hackrf_sweep'].includes(k) ? bad : ['·', 'dim'], `${k} ${!v ? '— not found' + (/_(info|transfer|sweep)$/.test(k) ? '' : ' (not needed)') : /^\(/.test(v) ? v : '— ' + v}`);
  for (const b of p.boards || []) line(ok, `${b.name || 'board'} · serial ${b.serial || '?'} · fw ${b.firmware || b.firmware_version || '?'}`);
  if (!p.boards?.length) line(bad, 'no board detected');
  if (!p.only) line(null, `tools ${p.tool_version || '?'} · disk free ${p.disk_free_bytes ? (p.disk_free_bytes / 1e9).toFixed(1) + ' GB' : '?'} · recordings → ${p.bridge?.record_dir || '?'}`);
  for (const x of p.problems || []) line(['!', 'bad'], x);
  if (!p.problems?.length) line(ok, 'no problems');
}

// ---------------------------------------------------------------- events / frames
function onEvent(name, data) {
  if (name === 'session') {
    const was = state.session.state;
    state.session = { state: data.state, mode: data.mode, settings: data.settings || {} };
    if (data.state === 'iq') state.playedFrom = performance.now();
    if (data.state === 'iq') state.lastIq = { settings: data.settings, health: null };
    state.health = null; if (data.state !== 'iq' && !state.round?.moving) stopRound();
    if (data.state === 'idle') {
      state.mine = false; stopFrames();
      if (data.reason) con.dim(`session idle (${data.reason})`);
      if (state.live && !state.busy) backToLive();
      if (was === 'tx') $('txStatus').textContent = data.reason && data.reason !== 'stopped' ? `Transmit failed: ${data.reason}` : 'transmit ended';
    } else {
      if (data.state !== was && data.state !== 'tx') clearTrace();
      if (data.state !== 'tx' && !state.busy) joinSession();     // started from another tab
      clearFault();
    }
    refreshSessionUi(); buildLegend(); chart.dirty = true;
  }
  else if (name === 'log') { (data.level === 'error' || data.level === 'warn' ? con.err : con.dim)(data.text); }
  else if (name === 'health') { state.health = data; if (state.lastIq) state.lastIq.health = data; refreshHealth(); }
  else if (name === 'gain') { state.gainTry = data; refreshHealth(); }
  else if (name === 'board') { if (state.rf?.preflightReport?.bridge) state.rf.preflightReport.bridge.selected = data.serial; refreshBoard(); }
  else if (name === 'record') { refreshIqRec(data); }
  else if (name === 'device') { fault(data.status === 'lost' ? 'Lost the board. Check its USB cable, then press Start.' : 'The board stopped sending. Unplug it, plug it in again and press Start.', `${data.status}: ${data.stderr || 'no reason given'}`); }
  else if (name === 'audio') {
    state.audio = data; state.hearing = null; state.lossWin = []; state.loss = 0;
    if (!data.on) { state.listening = false; if (!state.scan?.hopping) { player.stop(); state.scan = null; } }
    scanMoved(data); refreshSessionUi(); chart.dirty = true;
  }
  else if (name === 'monitor') { state.monitor = data; if (!data.on && state.round && !state.round.moving) stopRound(); if (data.on && !state.round && data.decode && data.decode !== $('decodeSel').value) { $('decodeSel').value = data.decode; fillChannels(); if (data.freq) setMonitorFreq(data.freq); bursts.show(data.decode); showPacketTools(); } refreshSessionUi(); }
  else if (name === 'bursts' || name === 'packets') { if (data.packets?.some(p => p.picture)) { picture.add(data.packets); for (const p of data.packets) delete p.picture; } for (const p of data.packets || []) p.label = names.get(data.decode, p.who); bursts.add(data); db.add(data.decode || 'bursts', data.packets || data.bursts); explorer.later(); refreshDock(); }
  else if (name === 'tx' && data.on) { $('txStatus').textContent = `ON AIR — ${fmtHzExact(data.freq)} · ${data.seconds_left} s left`; }
}
function onFrame(fr) {
  if (settings.rawFrames) con.dim(`frame ${fr.kind} #${fr.seq} ${fr.kind === 'spectrum' ? `${fr.points} pts ${fmtHz(fr.start)}–${fmtHz(fr.stop)}` : `${fr.count} samples`}`);
  if (fr.kind !== 'audio') { state.lastHeaders.push({ ...fr, level: undefined, iq: undefined, settings: undefined }); if (state.lastHeaders.length > 20) state.lastHeaders.shift(); }
  if (fr.kind === 'iq') { state.snap = fr; $('snapStat').textContent = `${fr.count} samples @ ${fmtHz(fr.sample_rate)} · ${new Date(fr.t * 1000).toLocaleTimeString()}`; $('iqCsvBtn').disabled = false; chart.dirty = true; return; }
  if (fr.kind === 'audio') { if (state.listening) { player.play(fr); state.loss = lossOf(fr); state.hearing = fr; refreshListen(); } return; }
  if (fr.kind !== 'spectrum') return;
  if (fr.mode === 'iq' && !state.settingDc && !state.demo) $('dcBox').checked = !!fr.dc_removed;      // another tab may have changed it
  acceptSweep(frameToSweep(fr));
  const now = performance.now(); state.fpsWin.push([now, fr.seq]); state.fpsWin = state.fpsWin.filter(([t]) => now - t < 2000);
  const [t0, seq0] = state.fpsWin[0], secs = (now - t0) / 1000, rate = n => secs > 0.5 ? (n / secs).toFixed(n / secs < 20 ? 1 : 0) : '…';
  const shown = rate(state.fpsWin.length - 1);
  $('runStat').textContent = fr.mode === 'sweep' ? `${rate(fr.seq - seq0)} scans/s, ${shown} shown/s · ${fr.points} bins of ${fmtHz(fr.bin_width)}` : `${shown} frames/s · ${fr.points} bins · RBW ≈ ${fmtHz(fr.rbw || fr.bin_width)}`;
}

// ---------------------------------------------------------------- sweep / iq sessions
function gains() { return { lna: +$('lna').value, vga: +$('vga').value, amp: $('amp').checked }; }
/** The person stopped it before it had begun: not a fault. */
const cancelled = e => /was stopped as it was starting/.test(e.message);
/** Everything a start would use, checked. */
function formParams() {
  const num = (id, what) => { const v = parseFloat($(id).value) * 1e6; if (!(v >= LIMITS.freqMin && v <= LIMITS.freqMax)) throw new Error(`${what} must be ${fmtHzExact(LIMITS.freqMin)} to ${fmtHzExact(LIMITS.freqMax)}.`); return v; };
  if (state.form === 'iq') return { center: num('center', 'Centre'), sample_rate: +$('sampleRate').value, fft_size: +$('fftSize').value, avg: +$('avgN').value, dc: $('dcBox').checked, ...gains() };
  const f_min = num('fMin', 'Start'), f_max = num('fMax', 'Stop'); if (!(f_min < f_max)) throw new Error('Start must be below Stop.');
  return { f_min, f_max, bin_width: $('binWidth').value ? +$('binWidth').value : null, ...gains() };
}
const FORM = { sweep: ['fMin', 'fMax', 'binWidth', 'lna', 'vga'], iq: ['center', 'sampleRate', 'fftSize', 'avgN', 'lna', 'vga'] };
const formKey = () => [state.form, ...FORM[state.form].map(id => +$(id).value), $('amp').checked].join();
/** Which mode is needed now. The tab follows, unless it already uses that mode. */
function setForm(mode) { state.form = mode; if ((state.tab === 'sweep') !== (mode === 'sweep')) state.tab = mode; refreshSessionUi(); }
function setTab(tab) { state.tab = tab; state.form = tab === 'sweep' ? 'sweep' : 'iq'; refreshSessionUi(); }
/** Start, stop, or switch mode. restart: stop and start again with what the form says now. */
async function run(restart, auto_gain = false, play = null, watchOn = true) {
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
    const { settings: got } = await (p.center ? rf.startIq({ ...p, auto_gain, ...play }) : rf.startSweep(p));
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
function setSelect(id, v) { const el = $(id); if (![...el.options].some(o => o.value === String(v))) el.add(new Option(id === 'sampleRate' ? `${v / 1e6} MHz` : fmtHz(v), v)); el.value = String(v); }
async function switchDc() {
  const rf = state.rf, on = $('dcBox').checked; settings.removeDc = on; saveSettings();
  if (!rf || state.session.state !== 'iq') return;
  state.settingDc = true;
  try { await rf.setDc(on); } catch (e) { con.err(e.message); } finally { state.settingDc = false; }
}
/** A session that this page didn't start: show its settings, so the form tells the truth. */
function joinSession() {
  const { state: mode, settings: g } = state.session; setForm(mode);
  const set = (id, v) => { if (v == null) return; if ($(id).tagName === 'SELECT') setSelect(id, v); else $(id).value = String(v); };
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
function recKind() { const s = state.session.state; return !state.rf || !(s === 'iq' || s === 'sweep') ? null : s === 'iq' && state.rf.has('record') && !state.demo && !replaying() ? 'iq' : 'frames'; }
function refreshRecBar() {
  const kind = recKind(), on = !!state.iqRec || recorder.on, n = recorder.sweeps.length, r = state.iqRec, saved = state.saved;
  const iq = state.session.settings, rate = iq?.sample_rate || 0, secs = +$('recMax').value || 0;
  $('recStart').disabled = !kind || on || !!state.fetching; $('recStop').disabled = !on; $('recDownload').disabled = !saved || on || !!state.fetching;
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
function refreshIqRec(d) {
  const was = state.iqRec; state.iqRec = d.active ? d : null;
  if (d.path) { $('recPath').textContent = d.path; $('recBytes').textContent = `${mb(d.bytes)} · ${d.seconds.toFixed(1)} s`; }
  if (!d.active && was && d.path) { state.saved = { kind: 'iq', text: `${d.seconds.toFixed(1)} s · ${mb(d.bytes)}`, path: d.path }; con.dim(`recording saved: ${d.path}`); }
  refreshRecBar(); if (!!was !== d.active) refreshSessionUi();
  if (was && !d.active) loadRecordings();
}
// ---------------------------------------------------------------- recordings, and playing one
async function loadRecordings() {
  const rf = state.rf, ok = !!rf?.has('play'); $('recRefresh').disabled = !ok; if (!rf) { $('recList').replaceChildren(); $('recListNote').textContent = 'Connect to see them.'; return; }
  if (!ok) { $('recListNote').textContent = state.demo ? 'The demo has none.' : OLD_BRIDGE; return; }
  try {
    const { folder, recordings } = await rf.recordings();
    $('recListNote').textContent = recordings.length ? `In ${folder}. Playing one needs no board: every tab but Scan works on it.` : `None yet in ${folder}. Press Record while IQ runs.`;
    $('recList').replaceChildren(...recordings.map(r => {
      const li = document.createElement('li'), text = document.createElement('div'), name = document.createElement('b'), what = document.createElement('span'), b = document.createElement('button');
      name.textContent = name.title = r.name; what.textContent = r.problem || `${fmtHzExact(r.center)} · ${fmtHz(r.sample_rate)} · ${r.seconds} s · ${mb(r.bytes)}`;
      b.type = 'button'; b.className = 'btn small'; b.textContent = 'Play'; b.disabled = !!r.problem; b.addEventListener('click', () => playRecording(r.name));
      text.append(name, what); li.append(text, b); return li;
    }));
  } catch (e) { $('recListNote').textContent = e.message; }
}
async function playRecording(file, from = 0) {
  if (!state.rf || state.busy) return;
  if (state.iqRec || recorder.on) { fault('Stop the recording first.'); return; }
  state.scan = null; state.live ??= { center: $('center').value, rate: $('sampleRate').value, preset: $('presetSel').value };
  if (state.tab === 'sweep') setTab('iq');
  await run(true, false, { file, from });
}
/** The fields as they were before the recording took them over. */
function backToLive() { const l = state.live; state.live = null; $('center').value = l.center; setSelect('sampleRate', l.rate); $('presetSel').value = l.preset; updateRbw(); refreshSessionUi(); }
/** Where in the recording we are, in seconds. The bridge plays at the recording's own speed. */
function playedTo() { const r = state.session.settings.replay; return r ? ((r.from || 0) + (performance.now() - state.playedFrom) / 1000) % r.seconds : 0; }
function refreshPlayer() {
  const r = state.session.state === 'iq' && !state.hello?.replay ? state.session.settings.replay : null; $('player').hidden = !r; if (!r) return;
  $('playName').textContent = $('playName').title = r.name; $('playLength').textContent = `${r.seconds.toFixed(1)} s`; $('playPos').max = r.seconds;
  if (!state.seeking) { const at = playedTo(); $('playPos').value = at; $('playAt').textContent = `${at.toFixed(1)} s`; }
}
setInterval(() => { if (!$('player').hidden) refreshPlayer(); }, 200);
const unsavedFrames = () => recorder.sweeps.length > 0 && (recorder.on || (state.saved?.kind === 'frames' && !state.saved.done));
async function startRec() {
  const rf = state.rf, kind = recKind(); if (!kind) return;
  if (kind === 'frames' && unsavedFrames() && !confirm('Discard the frames recorded before? They have not been downloaded.')) return;
  if (kind === 'frames') { state.saved = null; recorder.clear(); recorder.start(); con.dim('recording spectrum frames on this page'); refreshSessionUi(); return; }
  const h = state.health && describeHealth(state.health);
  if (h && h.level !== 'ok') con.err(`recording, but: ${h.title.toLowerCase()}. ${h.text}`);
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
function clearTrace() { if (state.taking) stopTaking('It was stopped, so there is no baseline.'); state.fpsWin = []; state.sweepShown = false; state.sweep = null; state.history = []; resetLayers(); state.snap = null; chart.dirty = true; }
function acceptSweep(sw) {
  if (!sameGrid(state.sweep, sw)) { resetLayers(); state.history = []; $('levelHead').textContent = `Level ${sw.unit}`; state.markers = state.markers.filter(f => f >= sw.start && f <= sw.stop); }
  state.sweep = sw; recorder.addSweep(sw); lookForSignals(sw);
  const L = state.layers;
  if (state.maxOn) L.max = L.max ? holdMax(L.max, sw.dbm) : sw.dbm.slice();
  if (state.minOn) L.min = L.min ? holdMin(L.min, sw.dbm) : sw.dbm.slice();
  if (state.avgOn) { state.avgN = Math.min(state.avgN + 1, settings.avgCount); L.avg = L.avg ? averageInto(L.avg, sw.dbm, state.avgN) : sw.dbm.slice(); }
  addRow(state.history, Float32Array.from(peakColumns(sw.dbm, WATERFALL_COLS)), sw.t, settings.waterfallSecs);
  ['csvBtn', 'pngBtn', 'clearBtn', 'peakBtn', 'peaksBtn'].forEach(id => $(id).disabled = false);
  if (!state.sweepShown) { state.sweepShown = true; buildLegend(); }
  chart.dirty = true; renderMarkers();
}

// ---------------------------------------------------------------- panes
function renderPane(pane) {
  const canvas = pane.canvas, dpr = window.devicePixelRatio || 1, W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return null;
  const wide = Math.round(W * dpr), high = Math.round(H * dpr), same = canvas.width === wide && canvas.height === high; if (!same) { canvas.width = wide; canvas.height = high; }
  // A snapshot comes once a second at most, the frames twelve times
  const still = ['iqtime', 'constellation'].includes(pane.view) && state.snap ? [pane.view, theme(), settings.traces, settings.palette, settings.zoomIq].join() : ''; if (still && same && pane.still === still && pane.snap === state.snap) return null; pane.still = still; pane.snap = state.snap;
  const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const v = pane.view, sw = state.sweep;
  if ((v === 'iqtime' || v === 'constellation') && !state.snap) { ctx.font = '13px ' + cssVar('--font'); ctx.fillStyle = cssVar('--ink-2'); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(state.session.state === 'iq' ? 'Waiting for a snapshot…' : 'This view needs IQ mode.', W / 2, H / 2); return null; }
  if (v === 'iqtime') { renderIqTime(ctx, W, H, state.snap, Math.min(2048, state.snap?.count || 2048)); return null; }
  if (v === 'constellation') { renderConstellation(ctx, W, H, state.snap, state.lut, settings.zoomIq); return null; }
  if (!sw) { ctx.font = '13px ' + cssVar('--font'); ctx.fillStyle = cssVar('--ink-3'); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(state.session.state === 'idle' ? 'Press Start in the card below.' : 'Waiting for the first frame…', W / 2, H / 2); return null; }
  let g;
  if (v === 'waterfall') g = renderWaterfall(ctx, W, H, sw, state.history, state.markers, state.pixels, levelRange(), sw.unit, settings.waterfallSecs, panes.layout !== 'sw');
  else { g = renderSpectrum(ctx, W, H, sw, state.layers, state.held, state.markers, state.base && !mismatch(state.base, sw) ? { f: state.base.f, dbm: state.base.level } : null, levelRange(), sw.unit, listenChannel()); drawExtras(ctx, g, sw); drawSignals(ctx, g, sw); }
  if (!isLive(sw)) drawStopped(ctx, H, g, sw);
  return g;
}
function listenChannel() { const a = state.audio; return a.on ? { lo: a.freq - WIDTH[a.mode] / 2, hi: a.freq + WIDTH[a.mode] / 2 } : null; }
const isLive = sw => !!state.rf && state.session.state === sw.mode;
/** An old trace must not pass for the current one. */
function drawStopped(ctx, H, g, sw) {
  const text = `NOT LIVE · last frame ${new Date(sw.t).toLocaleTimeString()}`;
  ctx.font = 'bold 12px ' + cssVar('--font'); ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + 16; ctx.fillStyle = cssVar('--warn'); const y = H - g.pad.b - 26; ctx.fillRect(g.pad.l + 6, y, w, 20);
  ctx.fillStyle = '#1a1a1a'; ctx.fillText(text, g.pad.l + 14, y + 10.5);
}
function drawExtras(ctx, g, sw) {
  const shown = settings.bands ? bandsIn(state.bands, settings.region, sw.start, sw.stop) : [], under = shown.length ? drawBands(ctx, g, shown) : 0;
  const nf = sw.median ??= noiseFloor(sw.dbm), y = g.sy(nf);
  ctx.strokeStyle = cssVar('--ink-3'); ctx.setLineDash([2, 4]); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(g.pad.l, y); ctx.lineTo(g.pad.l + g.pw, y); ctx.stroke(); ctx.setLineDash([]);
  const text = `median ${nf.toFixed(1)} ${sw.unit}`; ctx.font = '11px ' + cssVar('--font'); ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
  const w = ctx.measureText(text).width, ty = Math.min(g.pad.t + g.ph - 4, y + 34);        // under the noise, on its own background
  ctx.fillStyle = cssVar('--screen'); ctx.fillRect(g.pad.l + g.pw - w - 8, ty - 14, w + 8, 16); ctx.fillStyle = cssVar('--ink-2'); ctx.fillText(text, g.pad.l + g.pw - 4, ty);
  if (sw.mode === 'iq' && !sw.dcRemoved) { const x = g.sx(sw.settings.center); ctx.fillStyle = cssVar('--ink-3'); ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillText('DC', x, g.pad.t + 2 + under); }
}
/** What is new, and the signal pointed at in the list. */
function drawSignals(ctx, g, sw) {
  const box = (s, color, alpha) => { const a = Math.max(g.pad.l, g.sx(s.f - s.width / 2) - 2), b = Math.min(g.pad.l + g.pw, g.sx(s.f + s.width / 2) + 2); if (b <= a) return null; ctx.globalAlpha = alpha; ctx.fillStyle = cssVar(color); ctx.fillRect(a, g.pad.t, Math.max(3, b - a), g.ph); ctx.globalAlpha = 1; return (a + b) / 2; };
  if (state.base) for (const s of signals.list) if (isNew(s) && sw.t / 1000 - s.last < 5) { const x = box(s, '--err', 0.16); if (x != null) { ctx.fillStyle = cssVar('--err'); ctx.font = 'bold 11px ' + cssVar('--font'); ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.fillText('new', x, g.pad.t + g.ph - 4); } }
  if (state.pointed && dock.open === 'signals') box(state.pointed, '--accent', 0.3);
}
function renderAll() { chart.geoms = panes.panes.map(renderPane); }
function tick() { chart.waiting = false; renderAll(); placeHover(); }
const resizer = new ResizeObserver(() => chart.dirty = true);
function pointAt(pane, e) { const sw = state.sweep, g = chart.geoms[pane.i]; if (!sw || !g) return null; const r = pane.canvas.getBoundingClientRect(), mx = e.clientX - r.left; if (mx < g.pad.l || mx > g.pad.l + g.pw) return null; return nearestIndex(sw.f, g.fx(mx)); }
/** The line under the pointer, and what is there. They lie over the plots: moving the mouse draws nothing again. */
function placeHover() {
  const sw = state.sweep, i = chart.hover, L = state.layers;
  for (const pane of panes.panes) {
    const g = chart.geoms[pane.i], on = i != null && sw && g && i < sw.pts, mine = on && pane === chart.pane; pane.cross.hidden = !on; if (!mine) pane.tip.style.display = 'none'; if (!on) continue;
    const x = g.sx(sw.f[i]); pane.cross.style.left = `${x}px`; pane.cross.style.top = `${g.pad.t}px`; pane.cross.style.bottom = `${g.pad.b}px`; if (!mine) continue;
    pane.tip.style.display = 'block'; pane.tip.style.left = x + 'px'; pane.tip.style.top = g.sy(sw.dbm[i]) + 'px'; pane.tip.classList.toggle('left', x > g.pad.l + g.pw * 0.6);
    const text = `${fmtHzTo(sw.f[i], sw.binWidth)}  ${sw.dbm[i].toFixed(1)} ${sw.unit}` + (L.max ? `  max ${L.max[i].toFixed(1)}` : '') + (L.min ? `  min ${L.min[i].toFixed(1)}` : '') + (L.avg ? `  avg ${L.avg[i].toFixed(1)}` : '');
    const at = settings.bands && pane.view === 'spectrum' ? bandsAt(state.bands, settings.region, sw.f[i]) : [], band = at.length ? `${at.map(b => b.name).join(' · ')}\n${at[0].note}` : '';
    if (pane.told !== text + band) { pane.told = text + band; pane.tip.textContent = text; if (band) { const t = document.createElement('span'); t.className = 'band'; t.textContent = band; pane.tip.append(t); } }
  }
}
function wirePanes() {
  for (const pane of panes.panes) {
    if (pane.wired) continue; pane.wired = true; resizer.observe(pane.canvas);
    pane.canvas.addEventListener('pointermove', e => {
      if (!['spectrum', 'waterfall'].includes(pane.view)) return;
      const i = pointAt(pane, e); if (i === chart.hover && chart.pane === pane) return; chart.hover = i; chart.pane = pane; placeHover();
    });
    pane.canvas.addEventListener('pointerleave', () => { chart.hover = null; placeHover(); });
    pane.canvas.addEventListener('contextmenu', e => {
      if (!['spectrum', 'waterfall'].includes(pane.view)) return;
      const i = pointAt(pane, e); if (i == null) return;
      e.preventDefault(); const f = state.sweep.f[i], { freq, mode } = listenAt(f), kind = $('listenMode').querySelector(`[value=${mode}]`).textContent, rf = state.rf, off = !rf || !!state.busy || state.session.state === 'tx';
      showMenu(e.clientX, e.clientY, [
        { text: `Listen here: ${+(freq / 1e6).toFixed(4)} MHz, ${kind}`, disabled: off || !rf.has('audio') || (state.audio.on && !state.listening), run: () => listenHere(f) },
        ...(state.tab === 'monitor' && MONITORS[$('decodeSel').value].free ? [{ text: `Decode here: ${+(f / 1e6).toFixed(3)} MHz`, disabled: off, run: () => { $('monChannel').value = ''; setMonitorFreq(Math.round(f / 1e3) * 1e3); moveMonitor().then(() => { if (!state.monitor.on) startMonitor(); }); } }] : []),
        { text: 'Centre IQ here', disabled: off || !!state.iqRec || recorder.on || !!replaying(), run: () => tuneTo(f) },
        { text: 'Place a marker here', run: () => addMarker(f) },
      ]);
    });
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
const MAX_MARKERS = 6;
function addMarker(f) { if (state.markers.length >= MAX_MARKERS) state.markers.shift(); state.markers.push(f); $('markerStatus').textContent = ''; if (!dock.open) dock.show('markers'); renderMarkers(); chart.dirty = true; }
function renderMarkers() {
  const body = $('markerBody'), sw = state.sweep; $('tuneBtn').disabled = !state.rf || !state.markers.length || !!state.iqRec || recorder.on; $('listenMarker').disabled = !state.markers.length || !state.canListen; 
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
      .forEach((t, c) => { const el = body.rows[k].cells[c + 1]; if (el.textContent !== t) el.textContent = t; });
  });
  if (state.markers.length >= 2) { const a = nearestIndex(sw.f, state.markers[0]), b = nearestIndex(sw.f, state.markers[1]), lo = Math.min(a, b), hi = Math.max(a, b); $('bandPower').textContent = `Band power M1–M2: ${bandPower(sw.dbm, lo, hi, sw.enbw).toFixed(1)} ${sw.unit} over ${fmtHzTo(sw.f[hi] - sw.f[lo], sw.binWidth)} (${hi - lo + 1} bins summed). * = interpolated peak.`; }
  else $('bandPower').textContent = state.markers.length ? '* = peak frequency by parabolic interpolation between bins.' : '';
}
function buildLegend() {
  const v = panes.panes.some(p => p.view === 'spectrum') ? 'spectrum' : panes.panes[0].view; let items = [['--trace', !state.sweep ? 'trace' : isLive(state.sweep) ? `live (${state.sweep.mode === 'sweep' ? 'scan' : 'IQ'})` : `last ${state.sweep.mode === 'sweep' ? 'scan' : 'IQ'} frame, not live`]];
  if (v === 'waterfall') { const [a, b] = levelRange(); items.push([cssGradient(settings.palette), `${a} → ${b} ${state.sweep?.unit || 'dB'}`]); }
  else { if (state.layers.max) items.push(['--maxhold', 'max hold']); if (state.layers.min) items.push(['--minhold', 'min hold']); if (state.layers.avg) items.push(['--avg', `average (${settings.avgCount})`]); if (state.held) items.push(['--held', 'held trace']); if (state.base) items.push(['--overlay', 'baseline']); }
  if (panes.panes.some(p => p.view === 'iqtime')) items.push(['--trace', 'I'], ['--minhold', 'Q']);
  $('wfScale').hidden = !panes.panes.some(p => p.view === 'waterfall');
  $('legend').replaceChildren(...items.map(([c, l]) => { const s = document.createElement('span'), i = document.createElement('i'); i.style.background = c.startsWith('--') ? cssVar(c) : c; s.append(i, l); return s; }));
}
async function tuneTo(f) {
  const rf = state.rf; if (!rf || f == null || state.busy) return;
  $('center').value = (f / 1e6).toPrecision(8).replace(/\.?0+$/, '');
  $('presetSel').value = ''; setTab('iq'); await run(true);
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
$('presetSel').innerHTML = '<option value="">—</option>' + [...new Set(PRESETS.map(p => p.group))].map(g => `<optgroup label="${g}">${PRESETS.filter(p => p.group === g).map(p => `<option value="${p.key}">${p.name}</option>`).join('')}</optgroup>`).join('');
$('presetSel').value = 'fm';                                  // what the fields start with
$('presetSel').addEventListener('change', () => { const p = PRESETS.find(x => x.key === $('presetSel').value); if (!p) return; $('fMin').value = p.f_min / 1e6; $('fMax').value = p.f_max / 1e6; $('center').value = p.center / 1e6; $('sampleRate').value = String(p.sample_rate); $('binWidth').value = String(p.bin_width || 100e3); updateRbw(); refreshSessionUi(); });
$('sampleRate').innerHTML = [['Recommended', r => r >= LIMITS.srWarnBelow && r <= 10e6], ['More at once, for fast computers', r => r > 10e6], ['Less work, but weaker filters', r => r < LIMITS.srWarnBelow]].map(([g, fits]) => `<optgroup label="${g}">${LIMITS.sampleRates.filter(fits).map(r => `<option value="${r}"${r === 8e6 ? ' selected' : ''}>${r / 1e6} MHz</option>`).join('')}</optgroup>`).join('');
$('fftSize').innerHTML = LIMITS.fftSizes.map(n => `<option value="${n}"${n === 2048 ? ' selected' : ''}>${n}</option>`).join('');
function updateRbw() { const sr = +$('sampleRate').value, n = +$('fftSize').value; $('rbwHint').textContent = `${sr > 10e6 ? 'Above 10 Msps many computers lose samples. ' : ''}RBW ≈ ${fmtHz(sr / n * 1.5)} (Hann) · span ${fmtHz(sr)} · ${fmtHz(sr / n)} per bin`; refreshRecBar(); }
['sampleRate', 'fftSize', 'recMax'].forEach(id => $(id).addEventListener('change', updateRbw)); updateRbw();
function showGains() { const unknown = !!replaying(); $('lnaOut').textContent = unknown ? '—' : snapGain('lna', +$('lna').value); $('vgaOut').textContent = unknown ? '—' : snapGain('vga', +$('vga').value); }
$('gainForm').addEventListener('input', () => { showGains(); refreshSessionUi(); }); $('gainForm').addEventListener('submit', e => { e.preventDefault(); if (!$('applyBtn').hidden && !$('applyBtn').disabled) run(true); });
$('setupForm').addEventListener('input', e => { if (['fMin', 'fMax', 'center'].includes(e.target.id)) $('presetSel').value = ''; refreshSessionUi(); });
$('setupForm').addEventListener('submit', e => {            // the button, or Enter in a field
  e.preventDefault(); const at = document.activeElement, typed = at?.matches('input[type=number]');
  if (typed && at.closest('#scanFields')) { if (!$('scanBtn').disabled) startScan(); return; }
  if ($('runBtn').disabled) return;
  if (!typed || !$('runBtn').classList.contains('running')) act(); else if (!$('applyBtn').hidden && !$('applyBtn').disabled) run(true);
});
$('applyBtn').addEventListener('click', () => run(true)); $('autoGainBtn').addEventListener('click', () => run(true, true));
$('baseBtn').addEventListener('click', takeBaseline); $('baseUse').addEventListener('click', runLikeBaseline); $('baseSel').addEventListener('change', () => useBaseline(baselines.list[$('baseSel').value] || null));
$('baseDrop').addEventListener('click', () => { if (!state.base || !confirm(`Delete the baseline “${baseName(state.base)}”?`)) return; baselines.drop(state.base); useBaseline(null); }); fillBaselines();
$('stationSel').addEventListener('change', () => { const s = stations.list[$('stationSel').value]; if ($('stationSel').value !== '' && s) { if (state.canListen) tuneStation(s); else { $('listenFreq').value = +(s.freq / 1e6).toFixed(6); $('listenMode').value = s.mode; $('squelch').value = s.squelch ?? -100; tuningStep(); refreshListen(); } } });
$('stationSave').addEventListener('click', saveThis); $('skipBtn').addEventListener('click', passBy); $('listenFreq').addEventListener('input', fillStations);
$('roundSel').addEventListener('change', () => { stopRound(); drawRound(); }); $('roundAdd').addEventListener('click', addTurn); $('monChannel').addEventListener('change', stopRound); $('monFreq').addEventListener('change', stopRound);
$('standOut').addEventListener('change', () => sigList.draw(true)); $('signalsClear').addEventListener('click', () => { signals.clear(); state.pointed = null; refreshDock(); refreshBase(); sigList.draw(true); chart.dirty = true; });
$('signalsCsv').addEventListener('click', () => download(`hackrf-signals-${stamp()}.csv`, new Blob([signalsCsv(sigList.rows().map(s => ({ s, band: bandsAt(state.bands, settings.region, s.f)[0]?.name || '' })))], { type: 'text/csv' })));
$('dcBox').addEventListener('change', switchDc); $('boardSel').addEventListener('change', chooseBoard);
$('bandsBtn').setAttribute('aria-pressed', String(settings.bands)); $('bandsBtn').addEventListener('click', () => { settings.bands = !settings.bands; saveSettings(); $('bandsBtn').setAttribute('aria-pressed', String(settings.bands)); chart.dirty = true; });
fetch('bands.json').then(r => r.json()).then(d => { state.bands = d.bands; chart.dirty = true; }).catch(() => con.err('bands.json could not be read, so no bands are shown'));
for (const [id, t] of TABS) $(id).addEventListener('click', () => { setTab(t); $('plotArea').scrollTop = $('plotArea').scrollHeight; });       // its fields may be below the edge
new ResizeObserver(() => { const d = $('setupForm'); d.style.setProperty('--deck-body', `${Math.max(0, d.offsetHeight - d.firstElementChild.offsetHeight)}px`); }).observe($('setupForm'));
$('txvga').addEventListener('input', () => $('txvgaOut').textContent = $('txvga').value); $('txAmpl').addEventListener('input', () => $('txAmplOut').textContent = $('txAmpl').value);
$('connectBtn').addEventListener('click', () => state.connecting ? state.connecting.close() : state.rf ? disconnect() : connect(false));
$('demoBtn').addEventListener('click', () => connect(true)); $('tokenForm').addEventListener('submit', e => { e.preventDefault(); connect(false); });
$('setupSteps').addEventListener('click', () => about.show(true, 'about-setup')); $('backBtn').addEventListener('click', () => { state.welcome = false; refreshScreens(); });
$('copyClone').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('cloneCode').textContent + '\n'); $('copyClone').textContent = 'Copied'; } catch { $('copyClone').textContent = 'Select the text to copy it'; } setTimeout(() => $('copyClone').textContent = 'Copy', 1500); });
$('faultClose').addEventListener('click', clearFault);
function showTheme() { applyTheme(); const to = theme() === 'dark' ? 'Light' : 'Dark'; $('themeText').textContent = to; $('themeBtn').setAttribute('aria-label', `Switch to ${to.toLowerCase()} mode`); buildLegend(); chart.dirty = true; }
$('themeBtn').addEventListener('click', () => { flipTheme(); showTheme(); explorer.redraw(); }); onComputerTheme(() => { showTheme(); explorer.redraw(); });
/** The two checks. They show up in the same place, with the time, so that it is clear they ran. */
async function check(button, what, show) {
  if (!state.rf || state.checking) return;
  const text = button.textContent; state.checking = true; button.textContent = 'Checking…'; refreshSessionUi();
  try { show(await what()); refreshBoard(); } catch (e) { fault(e.message); }
  finally { state.checking = false; button.textContent = text; refreshSessionUi(); $('preflightOut').scrollIntoView({ block: 'nearest' }); }
}
$('preflightBtn').addEventListener('click', () => check($('preflightBtn'), () => state.rf.preflight(), p => { state.preflight = p; showPreflight(p); }));
$('detectBtn').addEventListener('click', () => check($('detectBtn'), () => state.rf.detect(), d => showPreflight({ boards: d.boards, problems: d.problem ? [d.problem] : [], only: 'boards' })));
$('snapBtn').addEventListener('click', () => takeSnapshot(false));
$('recStart').addEventListener('click', startRec); $('recStop').addEventListener('click', stopRec); $('recDownload').addEventListener('click', downloadRec); $('txEnable').addEventListener('change', enableTx); $('txBtn').addEventListener('click', transmitTone);
document.querySelectorAll('button[data-layout]').forEach(b => b.addEventListener('click', () => panes.setLayout(b.dataset.layout === 'sw' ? 'sw' : +b.dataset.layout)));
['max', 'min', 'avg'].forEach(w => $(w + 'Btn').addEventListener('click', () => toggleLayer(w)));
$('holdBtn').addEventListener('click', () => { if (state.held) state.held = null; else if (state.sweep) state.held = { ...state.sweep, f: state.sweep.f.slice(), dbm: state.sweep.dbm.slice() }; $('holdBtn').setAttribute('aria-pressed', String(!!state.held)); buildLegend(); chart.dirty = true; });
$('clearBtn').addEventListener('click', () => { clearTrace(); state.held = null; state.markers = []; $('holdBtn').setAttribute('aria-pressed', 'false'); renderMarkers(); buildLegend(); ['csvBtn', 'pngBtn', 'clearBtn', 'peakBtn', 'peaksBtn'].forEach(id => $(id).disabled = true); });
$('peakBtn').addEventListener('click', () => { if (state.sweep) addMarker(state.sweep.f[peakIndex(state.sweep.dbm)]); });
$('peaksBtn').addEventListener('click', () => { const sw = state.sweep; if (!sw) return; const idx = findPeaks(sw.dbm, { count: 4, minSep: Math.max(5, Math.round(sw.pts / 50)) });      // apart, or one wide station takes all four
  if (!idx.length) { $('markerStatus').textContent = 'no peaks above the noise'; return; } state.markers = idx.map(i => sw.f[i]); if (!dock.open) dock.show('markers'); renderMarkers(); chart.dirty = true; $('markerStatus').textContent = ''; });
$('tuneBtn').addEventListener('click', () => tuneTo(state.markers[0]));
$('saveAudio').addEventListener('click', saveAudio); $('listenMarker').addEventListener('click', () => listenHere(state.markers[0]));
$('scanBtn').addEventListener('click', startScan); $('nextBtn').addEventListener('click', async () => { try { await state.rf.scanNext(); } catch (e) { con.err(e.message); } });
$('stayBtn').addEventListener('click', () => listen());                 // the field already shows where it stopped
function fillRanges() { $('rangeSel').replaceChildren(new Option('your own', ''), new Option('saved stations', 'saved'), ...RANGES[settings.region].map((r, i) => new Option(r.name, i))); $('rangeSel').value = '0'; chooseRange(false); fillStations(); fillRounds(); }
function chooseRange(kind = true) { const r = RANGES[settings.region][$('rangeSel').value]; if (!r) { refreshListen(); return; } $('scanMin').value = r.f_min / 1e6; $('scanMax').value = r.f_max / 1e6; $('scanStep').value = String(r.step); if (kind) { $('listenMode').value = r.mode; tuningStep(); } refreshListen(); }
$('rangeSel').addEventListener('change', () => chooseRange()); ['scanMin', 'scanMax', 'scanStep'].forEach(id => $(id).addEventListener('change', () => { $('rangeSel').value = ''; refreshListen(); })); fillRanges();
['above', 'gapMs', 'monMin', 'monMax'].forEach(id => $(id).addEventListener('change', () => { if (state.monitor.on) startMonitor(); }));
$('burstsClear').addEventListener('click', () => { bursts.clear(); refreshDock(); }); $('burstsCsv').addEventListener('click', () => download(`hackrf-${bursts.kind}-${stamp()}.csv`, bursts.csv())); $('packetsPcap').addEventListener('click', () => download(`hackrf-${bursts.kind}-${stamp()}.pcap`, bursts.pcap()));
$('packetFilter').addEventListener('input', filterPackets); $('packetFilter').addEventListener('focus', suggestFilters); $('packetView').addEventListener('change', () => { bursts.view = $('packetView').value; suggestFilters(); });
function filterPackets() { const box = $('packetFilter'), wrong = bursts.setFilter(box.value); box.classList.toggle('bad', !!wrong); box.classList.toggle('good', !wrong && !!box.value.trim()); $('filterNote').textContent = wrong; $('filterNote').hidden = !wrong; }
function suggestFilters() { $('filterHelp').replaceChildren(...bursts.fields().map(f => new Option('', `${f} ${['level', 'seen', 'freq', 'width', 'length', 'above'].includes(f) ? '>' : ['name', 'says'].includes(f) ? 'contains' : '=='} `))); }
$('decodeSel').addEventListener('change', chooseDecode); $('monFreq').addEventListener('change', moveMonitor); $('pagerText').addEventListener('change', moveMonitor); $('pictureSave').addEventListener('click', async () => download(`meteor-${stamp()}.png`, await picture.png())); $('loraWidth').addEventListener('change', moveMonitor);
$('monChannel').addEventListener('change', () => { const c = channelsOf($('decodeSel').value, settings.region)[$('monChannel').value]; if ($('monChannel').value !== '' && c) { setMonitorFreq(c[1]); if (c[2]) $('loraWidth').value = c[2]; } moveMonitor(); }); bursts.show('bursts');
$('recRefresh').addEventListener('click', loadRecordings); $('playStop').addEventListener('click', () => state.rf?.stop().catch(e => con.err(e.message)));
$('playPos').addEventListener('input', () => { state.seeking = true; $('playAt').textContent = `${(+$('playPos').value).toFixed(1)} s`; });
$('playPos').addEventListener('change', async () => { const r = state.session.settings.replay; state.seeking = false; if (r) await playRecording(r.name, Math.min(+$('playPos').value, r.seconds - 0.01)); });
function fillSound() { $('volume').value = settings.volume; $('squelch').value = settings.squelch; player.volume = settings.volume / 100; $('dcBox').checked = settings.removeDc; }
fillSound();
$('volume').addEventListener('input', () => { player.volume = $('volume').value / 100; settings.volume = +$('volume').value; saveSettings(); });
$('squelch').addEventListener('input', refreshListen); $('squelch').addEventListener('change', () => { settings.squelch = +$('squelch').value; saveSettings(); retune(); });
$('listenMode').addEventListener('change', tuningStep); ['listenFreq', 'listenMode'].forEach(id => $(id).addEventListener('change', retune));
$('clearMarkersBtn').addEventListener('click', () => { state.markers = []; renderMarkers(); chart.dirty = true; });
$('markerBody').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; state.markers.splice(+b.dataset.k, 1); renderMarkers(); chart.dirty = true; });
$('csvBtn').addEventListener('click', () => download(`hackrf-${state.sweep.mode}-${stamp()}.csv`, csvBlob(state.sweep)));
$('pngBtn').addEventListener('click', () => { lookAt('plots'); renderAll(); canvasPng(panes.panes.map(p => p.canvas), `hackrf-${stamp()}.png`); });
$('iqCsvBtn').addEventListener('click', () => { const s = state.snap; if (!s) return; const rows = [`# hackrf-web IQ snapshot: center_hz=${s.center} sample_rate=${s.sample_rate} count=${s.count} int8`, 'i,q']; for (let i = 0; i < s.count; i++) rows.push(`${s.iq[2 * i]},${s.iq[2 * i + 1]}`); download(`hackrf-iq-${stamp()}.csv`, new Blob([rows.join('\n') + '\n'], { type: 'text/csv' })); });
$('diagBtn').addEventListener('click', async () => { if (!state.rf) return; let status = null; try { status = await state.rf.status(); } catch (e) { status = { error: e.message }; } download(`hackrf-diag-${stamp()}.json`, new Blob([JSON.stringify({ tool: 'hackrf-web', version: APP_VERSION, when: new Date().toISOString(), userAgent: navigator.userAgent, origin: location.origin, bridge: state.rf.link.info(), hello: state.hello, preflight: state.preflight, status, lastIq: state.lastIq, lastFrames: state.lastHeaders, settings, console: con.text() }, null, 2)], { type: 'application/json' })); });
$('recWfBtn').addEventListener('click', () => download(`hackrf-waterfall-${stamp()}.csv`, recorder.waterfallCsv()));
$('recSweepsBtn').addEventListener('click', () => download(`hackrf-frames-${stamp()}.csv`, recorder.sweepsCsv()));
$('recJsonBtn').addEventListener('click', () => download(`hackrf-recording-${stamp()}.json`, recorder.jsonBlob({ version: APP_VERSION, hello: state.hello, settings: state.session.settings })));
$('recClearBtn').addEventListener('click', () => { if (confirm('Discard the recorded frames?')) { recorder.clear(); if (state.saved?.kind === 'frames') state.saved = null; refreshRec(); } });
function settingChanged(key) {
  if (key === 'palette') { state.lut = buildLut(settings.palette); state.pixels = buildPixels(settings.palette); }
  if (key === 'look') showTheme();
  if (key === 'autoSnapshot') refreshSessionUi();
  if (key === 'region') { fillRanges(); retune(); if (MONITORS[$('decodeSel').value].rate) chooseDecode(); }
  if (key === 'keepPackets') { bursts.keep = settings.keepPackets; db.keep = settings.keepPackets; explorer.later(); }
  if (key === 'packetLog' && state.monitor.on) startMonitor();
  if (key === 'remember' && !settings.remember) configs.last.drop();
  $('bandsBtn').setAttribute('aria-pressed', String(settings.bands)); $('topSel').value = settings.refDbm; $('floorSel').value = settings.floorDbm; $('wfSel').value = settings.waterfallSecs;
  buildLegend(); chart.dirty = true; explorer.redraw();
}
const refreshPrefs = initSettingsPanel($('settingsForm'), settingChanged);
fillOptions($('topSel'), TOPS); fillOptions($('floorSel'), FLOORS); fillOptions($('wfSel'), WATERFALLS);
for (const [id, key] of [['topSel', 'refDbm'], ['floorSel', 'floorDbm'], ['wfSel', 'waterfallSecs']]) $(id).addEventListener('change', () => { settings[key] = +$(id).value; saveSettings(); refreshPrefs(); settingChanged(key); });
bursts.keep = settings.keepPackets; db.keep = settings.keepPackets; settingChanged('');

// ---------------------------------------------------------------- saved setups
const configNow = () => configs.make(settings, configs.readFields($), { ...panes.state(), packets: explorer.state(), stations: stations.list, round: { which: $('roundSel').value, own: ownRound.get() } }, APP_VERSION);
/** Everything a setup says, as far as it makes sense here. What runs goes on; Apply changes appears. */
function useConfig(c) {
  adopt(c.settings); refreshPrefs(); state.lut = buildLut(settings.palette); state.pixels = buildPixels(settings.palette); fillRanges();
  const odd = []; let looked = false;
  for (const id of configs.FIELDS) {
    if (!Object.hasOwn(c.fields, id) || (replaying() && ['center', 'sampleRate'].includes(id))) continue;
    if (id === 'sampleRate' && c.fields[id] >= LIMITS.srMin && c.fields[id] <= LIMITS.srMax) setSelect(id, c.fields[id]);
    if (!configs.putField($(id), c.fields[id])) odd.push(id);
    if (id === 'decodeSel') { looked = true; fillChannels(); }
  }
  $('presetSel').value = ''; $('rangeSel').value = ''; tuningStep(); $('volume').dispatchEvent(new Event('input')); settings.squelch = +$('squelch').value; saveSettings();
  bursts.view = $('packetView').value; if (looked) { bursts.show($('decodeSel').value); showPacketTools(); filterPackets(); } panes.restore(c.windows); explorer.restore(c.windows.packets);
  stopRound(); stations.merge(c.windows.stations); if (Array.isArray(c.windows.round?.own)) ownRound.put(cleanList(c.windows.round.own)); fillRounds(); $('roundSel').value = c.windows.round?.which ?? ''; if ($('roundSel').selectedIndex < 0) $('roundSel').value = ''; drawRound(); fillStations(); refreshDock();
  showTheme(); settingChanged('keepPackets'); settingChanged(''); updateRbw(); refreshSessionUi(); refreshDock(); if (state.monitor.on) startMonitor(); else retune();
  return odd;
}
function listConfigs() {
  const names = Object.keys(configs.kept.all()).sort((a, b) => a.localeCompare(b));
  $('cfgList').replaceChildren(...names.map(name => {
    const li = document.createElement('li'), b = document.createElement('b'), button = (text, run) => { const x = document.createElement('button'); x.type = 'button'; x.className = 'btn small'; x.textContent = text; x.addEventListener('click', run); return x; };
    b.textContent = b.title = name;
    const get = () => configs.parse(JSON.stringify(configs.kept.all()[name] ?? null));
    li.append(b, button('Use', () => { try { useConfig(get()); $('cfgNote').textContent = `Using “${name}”.`; } catch (e) { $('cfgNote').textContent = e.message; } }), button('Export', () => exportConfig(configs.kept.all()[name], name)), button('Delete', () => { if (confirm(`Delete the setup “${name}”?`)) { configs.kept.drop(name); listConfigs(); } }));
    return li;
  }));
}
function exportConfig(c, name = '') { download(`hackrf-web-${name ? name.replace(/[^\w.-]+/g, '-') : 'config'}-${stamp()}.json`, new Blob([JSON.stringify(c, null, 2)], { type: 'application/json' })); }
$('cfgSave').addEventListener('click', () => {
  const name = $('cfgName').value.trim(); if (!name) { $('cfgNote').textContent = 'Give it a name first.'; $('cfgName').focus(); return; }
  if (Object.hasOwn(configs.kept.all(), name) && !confirm(`Replace the setup “${name}”?`)) return;
  $('cfgNote').textContent = configs.kept.put(name, configNow()) ? `Saved “${name}”.` : 'This browser has no room for another one. Delete one, or export it.'; $('cfgName').value = ''; listConfigs();
});
$('cfgName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('cfgSave').click(); } });
$('cfgExport').addEventListener('click', () => exportConfig(configNow())); $('cfgImport').addEventListener('click', () => $('cfgFile').click());
$('cfgFile').addEventListener('change', async () => {
  const f = $('cfgFile').files[0]; $('cfgFile').value = ''; if (!f) return;
  try { if (f.size > 1e6) throw new Error('That file is too large for a configuration.'); const odd = useConfig(configs.parse(await f.text())); $('cfgNote').textContent = `Using ${f.name}.${odd.length ? ` Left out, because it does not fit here: ${odd.join(', ')}.` : ''} Save it under a name to keep it.`; }
  catch (e) { $('cfgNote').textContent = e.message; }
});
$('cfgReset').addEventListener('click', () => { if (!confirm('Put every setting back to what it was at first? Saved setups stay.')) return; resetSettings(); refreshPrefs(); state.lut = buildLut(settings.palette); state.pixels = buildPixels(settings.palette); fillRanges(); settingChanged('keepPackets'); fillSound(); panes.restore({ layout: 1, heights: {} }); showTheme(); settingChanged(''); refreshSessionUi(); $('cfgNote').textContent = 'Back to the defaults.'; });
addEventListener('pagehide', () => { if (settings.remember) configs.last.put(configNow()); });
window.addEventListener('beforeunload', e => { if (unsavedFrames()) { e.preventDefault(); e.returnValue = ''; } });
window.addEventListener('hashchange', () => { if (readHash()) connect(false); else if (location.hash === '#about') about.show(true); else if (location.hash === '#settings') lookAt('settings'); });

$('appVersion').textContent = 'v' + APP_VERSION;
$('bridgeAddr').value = isLoopback(location.host) ? location.host : settings.bridgeAddr;    // a bridge serves its own page
if (settings.remember && configs.last.get()) try { useConfig(configs.parse(JSON.stringify(configs.last.get()))); } catch {}
wirePanes(); renderMarkers(); showTheme(); refreshRec(); setEnabled(false); tick();
if (readHash()) connect(false); else if (location.hash === '#about') about.show(true); else if (location.hash === '#settings') lookAt('settings');
