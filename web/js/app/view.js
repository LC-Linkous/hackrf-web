// view.js — what is on the screen: tabs, buttons, status, faults, theme.
// SPDX-License-Identifier: GPL-2.0-only
import { refreshTrigger } from './labels.js';
import { MONITORS } from '../ui/monitors.js';
import { stretchable } from '../ui/panes.js';
import { applyTheme, flipTheme, onComputerTheme, settings, theme } from '../ui/settings.js';
import { refreshFlow, refreshHealth, refreshPower, refreshTune, showGains } from './cards.js';
import { refreshCloser } from './closer.js';
import { refreshBase } from './hunting.js';
import { refreshListen } from './listening.js';
import { about, con, dock, explorer, panes, recorder, sigList } from './parts.js';
import { buildLegend } from './plots.js';
import { recKind, refreshPlayer, refreshRecBar } from './recordings.js';
import { formKey, setTab, takeSnapshot } from './session.js';
import { listConfigs } from './setups.js';
import { $, OLD_BRIDGE, chart, replaying, state } from './state.js';
import { refreshTransmit } from './transmit.js';
import { refreshRuns, redrawRuns, running } from './runs.js';
import { refreshRound } from './turns.js';

const TABS = [['modeSweep', 'sweep'], ['modeIq', 'iq'], ['tabListen', 'listen'], ['tabMonitor', 'monitor'], ['tabRecord', 'rec']];
const HEIGHT = 'hackrf-web.explorerH', tall = stretchable($('explorer'), () => { try { return +localStorage.getItem(HEIGHT); } catch { return 0; } }, h => { try { localStorage.setItem(HEIGHT, h || ''); } catch {} });
const MAIN = [['plotsTab', 'plots'], ['packetsTab', 'packets'], ['runsTab', 'runs'], ['transmitTab', 'transmit'], ['prefsTab', 'settings']], PAGES = { runs: 'runs', transmit: 'transmit', settings: 'prefs' };      // the tabs that take the place of the plots
/** One of the tabs. The log at the bottom would show the packets twice, so it makes room for them. */
export function lookAt(what) {
  about.show(false); if (what === state.view) return; state.view = what;
  const packets = what === 'packets'; for (const [id, v] of MAIN) $(id).setAttribute('aria-pressed', String(v === what));
  for (const id of ['viewSlot', 'traceTools', 'plotHead', 'panes']) $(id).hidden = packets;
  if (packets && dock.open === 'bursts') { dock.show(null); state.shrunk = true; } else if (what === 'plots' && state.shrunk) { if (!dock.open) dock.show('bursts'); state.shrunk = false; }
  if (what === 'settings') listConfigs(); if (PAGES[what]) $(PAGES[what]).scrollTop = 0;
  explorer.visible = packets; $('plotArea').scrollTop = 0; refreshScreens(); refreshSessionUi();
}
/** Something went wrong: say so under the top bar, and leave it there until something works again. */
/** all: everything known about it, for the console, when that is more than anyone wants up here. */
export function fault(text, all = text) {
  con.err(all); $('faultText').textContent = text.length > 260 ? text.slice(0, 220) + '… (the rest is in the console)' : text; $('fault').hidden = false; refreshStatus();
}
export function clearFault() { $('fault').hidden = true; refreshStatus(); }
export function refreshStatus() {
  const bad = !$('fault').hidden, [text, cls] = state.connecting ? [state.demo ? 'Loading…' : 'Connecting…', ''] : state.connected || ['Not connected', ''];
  $('statusText').textContent = $('statusText').title = text; $('status').className = 'status ' + (bad ? 'err' : cls);
}
/** Which of the three screens: About, get started, or the plots. */
export function refreshScreens() {
  // Before connecting, the start screen takes the place of the plots; the other tabs are there without a board
  const welcome = state.welcome && !state.rf && state.view === 'plots', page = PAGES[state.view];
  $('app').hidden = about.open; $('welcome').hidden = !welcome; for (const id of Object.values(PAGES)) $(id).hidden = id !== page; $('plotArea').hidden = welcome || !!page; $('footer').hidden = !(about.open || welcome);
  // The tabs are at the top of whichever is shown
  const tabs = $('mainTabs'), home = $(welcome ? 'welcome' : page || 'plotArea').querySelector('[data-tabs]');
  if (tabs.parentElement !== home) { const focus = tabs.contains(document.activeElement) && document.activeElement; home.prepend(tabs); if (focus) focus.focus({ preventScroll: true }); }
  $('opening').hidden = !state.connecting || state.demo; $('choices').hidden = !!state.connecting; $('backToTrace').hidden = !state.sweep || !!state.connecting;
  chart.dirty = true;
}
export function setEnabled(on) {
  con.setEnabled(on); $('diagBtn').disabled = !on;
  $('connectBtn').textContent = state.connecting ? 'Cancel' : !on ? 'Connect to bridge' : state.demo ? 'Leave the demo' : 'Disconnect';
  $('connectBtn').classList.toggle('primary', !on && !state.connecting);
  refreshStatus(); refreshScreens(); refreshSessionUi();
}
export function refreshSessionUi() {
  const s = state.session, on = !!state.rf, run = s.state !== 'idle', iqRun = s.state === 'iq', same = s.state === state.form;
  const recording = !!state.iqRec || recorder.on, name = { sweep: 'scan', iq: 'IQ' }, tab = state.tab, mine = state.listening || !!state.scan;
  for (const [id, t] of TABS) $(id).setAttribute('aria-pressed', String(tab === t));
  $('modeSweep').classList.toggle('on', s.state === 'sweep'); $('modeIq').classList.toggle('on', iqRun); $('tabListen').classList.toggle('on', state.audio.on); $('tabMonitor').classList.toggle('on', state.monitor.on); $('tabRecord').classList.toggle('on', recording);
  for (const [id, where] of [['tuneFields', 'sweep iq monitor'], ['sweepFields', 'sweep'], ['iqFields', 'iq monitor'], ['iqMore', 'iq monitor'], ['baseField', 'sweep iq'], ['monitorFields', 'monitor'], ['roundFields', 'monitor'], ['listenFields', 'listen'], ['scanFields', 'listen'], ['soundFields', 'listen'], ['listenText', 'listen'], ['savedText', 'listen'], ['recFields', 'rec']]) $(id).hidden = !where.split(' ').includes(tab);
  // One button for the whole job: it always says what pressing it will do.
  const here = tab === 'rec' ? recording : tab === 'listen' ? mine : tab === 'monitor' ? state.monitor.on || !!state.round : same, can = on && (tab === 'rec' ? recording || !!recKind() && !state.fetching : state.rf.has({ listen: 'audio', monitor: 'monitor' }[tab] || state.form));
  $('runBtn').textContent = !on ? 'Connect first' : state.busy ? (state.busy === 'starting' ? 'Starting…' : 'Stopping…') : s.state === 'tx' ? 'Stop transmitting'
    : tab === 'rec' ? (here ? 'Stop recording' : 'Record') : tab === 'listen' ? (state.scan ? 'Stop scanning' : mine ? 'Stop listening' : 'Listen') : tab === 'monitor' ? (here ? 'Stop monitoring' : 'Start monitoring')
    : same ? `Stop ${name[s.state]}` : run ? `Switch to ${name[state.form]}` : `Start ${name[state.form]}`;
  $('runBtn').classList.toggle('running', on && (here || s.state === 'tx') && !state.busy);
  $('runBtn').disabled = !on || !can || state.busy === 'stopping' || (run && !same && recording && tab !== 'rec') || (tab === 'listen' && state.audio.on && !mine);
  $('runBtn').title = state.busy === 'starting' ? 'Press again to cancel' : tab === 'rec' ? $('recStart').title : run && !same && recording ? 'Stop the recording first.' : on && !can ? (state.demo ? 'Not in the demo.' : OLD_BRIDGE) : '';
  $('applyBtn').hidden = !(on && same && !['listen', 'rec'].includes(tab) && !state.busy && state.applied !== formKey()); $('applyBtn').disabled = recording;
  $('applyBtn').title = recording ? 'Stop the recording first.' : 'Restarts with the new values; takes about a second';
  $('monitorText').textContent = !on || can ? MONITORS[$('decodeSel').value].hint : state.demo ? 'Not in the demo.' : OLD_BRIDGE; refreshRound();
  if (!run) $('runStat').textContent = '';
  refreshHealth(); refreshListen(); refreshTune(); refreshFlow(); refreshBase(); sigList.draw(true);
  $('snapBtn').disabled = !iqRun; $('tuneBtn').disabled = !on || !state.markers.length || recording || s.state === 'tx';
  ['preflightBtn', 'detectBtn'].forEach(id => $(id).disabled = !on || run || !!state.checking); $('diagHint').hidden = !(on && run);
  refreshPower(); showGains(); refreshTransmit(); refreshRuns(); refreshCloser();
  if (running()) { $('runBtn').textContent = 'Stop the run'; $('runBtn').disabled = !!state.busy; $('runBtn').classList.add('running'); $('runBtn').title = ''; $('applyBtn').hidden = true; $('tuneBtn').disabled = $('scanBtn').disabled = true; }
  // A replayed recording has its own frequency, rate and gains.
  const replay = replaying(), only = state.hello?.replay; $('replayNote').hidden = !only; if (only) $('replayNote').textContent = `Replaying ${replay.name}, ${replay.seconds} s, over and over. Its frequency and gains can't be changed.`;
  ['presetSel', 'center', 'sampleRate', 'lna', 'vga', 'amp', 'scanBtn'].forEach(id => $(id).disabled = !!replay);
  showGains(); refreshPlayer();
  const decode = $('decodeSel').value; const m = MONITORS[decode], listed = !!m.channels, own = !listed || $('monChannel').value === '';
  $('chanField').hidden = !listed; $('freqField').hidden = !(m.free && own); $('widthField').hidden = !(m.width && own); $('textField').hidden = !m.text; document.querySelectorAll('[data-bursts]').forEach(x => x.hidden = decode !== 'bursts');
  for (const o of $('decodeSel').options) { o.disabled = on && o.value !== 'bursts' && !state.rf.has(o.value); o.hidden = !!MONITORS[o.value].regions && !MONITORS[o.value].regions.includes(settings.region); }
  $('modeSweep').disabled = on && !state.rf.has('sweep');
  $('dcBox').disabled = on && !state.rf.has('dc'); $('dcBox').title = $('dcBox').disabled ? (state.demo ? 'The demo shows frames as they were made.' : OLD_BRIDGE) : '';
  const peak = !on || state.rf.has('peak'); $('detSel').disabled = $('overlapSel').disabled = !peak; $('avgN').disabled = $('detSel').value === 'peak'; $('detSel').title = peak ? '' : state.demo ? 'Not in the demo.' : OLD_BRIDGE;
  const boards = on ? state.rf.boards : []; $('boardField').hidden = !(on && state.rf.has('select') && boards.length > 1); $('boardSel').disabled = run;
  refreshRecBar(); refreshTrigger();
  const auto = iqRun && settings.autoSnapshot && state.view === 'plots' && panes.panes.some(p => ['iqtime', 'constellation'].includes(p.view));      // only if somebody looks
  if (auto && !state.snapTimer) state.snapTimer = setInterval(() => takeSnapshot(true), 1000);
  if (!auto && state.snapTimer) { clearInterval(state.snapTimer); state.snapTimer = null; }
}
export function showTheme() { applyTheme(); redrawRuns(); const to = theme() === 'dark' ? 'Light' : 'Dark'; $('themeText').textContent = to; $('themeBtn').setAttribute('aria-label', `Switch to ${to.toLowerCase()} mode`); buildLegend(); chart.dirty = true; }
export const openHash = () => { const at = location.hash.slice(1); if (at === 'about') about.show(true); else if (PAGES[at]) lookAt(at); };

export function wire() {
  tall.by($('plotHandle'));
  tall.fit();
  for (const [id, v] of MAIN) $(id).addEventListener('click', () => lookAt(v));
  for (const [id, t] of TABS) $(id).addEventListener('click', () => { setTab(t); $('plotArea').scrollTop = $('plotArea').scrollHeight; });      // its fields may be below the edge
  new ResizeObserver(() => { const d = $('setupForm'); d.style.setProperty('--deck-body', `${Math.max(0, d.offsetHeight - d.firstElementChild.offsetHeight)}px`); }).observe($('setupForm'));
  $('setupSteps').addEventListener('click', () => about.show(true, 'about-setup'));
  $('backBtn').addEventListener('click', () => { state.welcome = false; refreshScreens(); });
  $('copyClone').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('cloneCode').textContent + '\n'); $('copyClone').textContent = 'Copied'; } catch { $('copyClone').textContent = 'Select the text to copy it'; } setTimeout(() => $('copyClone').textContent = 'Copy', 1500); });
  $('faultClose').addEventListener('click', clearFault);
  $('themeBtn').addEventListener('click', () => { flipTheme(); showTheme(); explorer.redraw(); });
  onComputerTheme(() => { showTheme(); explorer.redraw(); });
}
