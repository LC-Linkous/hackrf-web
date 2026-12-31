// connection.js — connecting to the bridge, what it sends, and checking it.
// SPDX-License-Identifier: GPL-2.0-only
import { BridgeLink, isLoopback } from '../device/bridge-link.js';
import { DemoLink } from '../device/demo-link.js';
import { HackRF, frameToSweep } from '../device/hackrf.js';
import { fmtHz } from '../sa.js';
import { download, stamp } from '../ui/export.js';
import { save as saveSettings, settings } from '../ui/settings.js';
import { inDbm } from '../ui/level.js';
import { loadTrigger, triggerEvent } from './labels.js';
import { limitsChanged, loadTransmit, showSent, txBegan, txEnded, txLeft } from './transmit.js';
import { refreshFlow, refreshHealth } from './cards.js';
import { soundFrame, zoomFrame } from './closer.js';
import { lossOf, refreshListen, scanMoved } from './listening.js';
import { renderMarkers } from './markers.js';
import { fillChannels, setMonitorFreq, showPacketTools } from './monitoring.js';
import { bursts, con, db, explorer, picture, player, refreshDock } from './parts.js';
import { acceptSweep, buildLegend, clearTrace } from './plots.js';
import { backToLive, loadRecordings, refreshIqRec, stopFrames } from './recordings.js';
import { runChanged, running } from './runs.js';
import { joinSession, run, setForm, setSelect, updateRbw } from './session.js';
import { $, APP_VERSION, chart, state } from './state.js';
import { stopRound } from './turns.js';
import { clearFault, fault, lookAt, openHash, refreshScreens, refreshSessionUi, refreshStatus, setEnabled } from './view.js';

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
const LINK = 'hackrf-web.link';                 // in this tab's own storage, which goes with the tab
const keepLink = v => { try { if (v) sessionStorage.setItem(LINK, v); else sessionStorage.removeItem(LINK); } catch {} };
/** The link the bridge gave out. It leaves the address bar, which ends up in pictures and bookmarks. reload: it may be from before. */
export function readHash(reload = false) {
  let text = location.hash.replace(/^#/, ''); const given = /(^|&)token=/.test(text); if (!given && reload) try { text = sessionStorage.getItem(LINK) || text; } catch {}
  const h = new URLSearchParams(text); if (given) history.replaceState(null, '', location.pathname + location.search);
  const addr = h.get('bridge');
  if (addr && !isLoopback(addr)) { fault('The link names a bridge that is not on this computer. Ignored.'); return false; }
  if (addr) $('bridgeAddr').value = addr;
  if (h.get('token')) { $('bridgeToken').value = h.get('token'); keepLink(text); }
  return !!h.get('token');
}
export async function connect(demo) {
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
    state.run = null; runChanged(id.status.run || { on: false }); if (!running() && (state.session.state === 'sweep' || state.session.state === 'iq')) joinSession();
    setEnabled(true); buildLegend(); chart.dirty = true; loadRecordings(); loadTransmit(); loadTrigger();
    if (bad) fault(`Preflight: ${probs.join(' ') || id.problem} See Settings, Bridge and diagnostics.`);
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
export async function disconnect(lost) {
  if (!state.rf) return;                                     // still opening: connect() reports it
  const rf = state.rf, wasDemo = state.demo; state.rf = null; $('antPower').checked = false; state.leaving = true; $('connectBtn').disabled = true;
  rf.link.onEvent = rf.link.onFrame = rf.link.onClose = null;
  // Only end what this tab began: another tab may be using the board.
  try { if (!lost && state.mine) await rf.stop(); } catch {}
  rf.link.close(); state.leaving = false; $('connectBtn').disabled = false; state.demo = false; state.hello = null; state.connected = null; state.mine = false; state.health = state.gainTry = null; state.gainNote = '';
  stopRound(); player.stop(); state.scan = null; state.monitor = { on: false }; state.audio = { on: false }; state.listening = state.heard = false; state.hearing = null;
  state.session = { state: 'idle', mode: null, settings: {} }; if (running()) state.run = { ...state.run, on: false, ended: 'this page is not connected any more. If the bridge is still there it goes on: connect again to see' }; runChanged(state.run || { on: false });
  stopFrames(); refreshIqRec({ active: false }); if (state.saved?.kind === 'iq') state.saved = null; txEnded('');
  if (wasDemo) { clearTrace(); state.markers = []; renderMarkers(); }
  state.live = null; loadRecordings(); loadTransmit(); loadTrigger();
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
      if (was === 'tx') txEnded(data.reason);
    } else {
      if (data.state !== was && data.state !== 'tx') clearTrace();
      if (data.state !== 'tx' && !state.busy && !running()) joinSession();     // started from another tab
      if (data.state === 'tx') txBegan(state.session.settings, was !== 'tx');
      clearFault();
    }
    refreshSessionUi(); buildLegend(); chart.dirty = true;
  }
  else if (name === 'log') { (data.level === 'error' || data.level === 'warn' ? con.err : con.dim)(data.text); }
  else if (name === 'health') { state.health = data; if (state.lastIq) state.lastIq.health = data; refreshHealth(); refreshFlow(); }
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
  else if (name === 'bursts' || name === 'packets') { if (data.packets?.some(p => p.picture)) { picture.add(data.packets); for (const p of data.packets) delete p.picture; } const kind = data.decode || 'bursts', fresh = data.packets || data.bursts; db.add(kind, fresh, data); bursts.added(kind, fresh.length); explorer.later(); refreshDock(); }
  else if (name === 'run') runChanged(data);
  else if (name === 'trigger') triggerEvent(data);
  else if (name === 'tx_log') showSent(data);
  else if (name === 'tx_limits') limitsChanged(data);
  else if (name === 'tx' && data.on) txLeft(data);
}
function onFrame(fr) {
  if (settings.rawFrames) con.dim(`frame ${fr.kind} #${fr.seq} ${fr.kind === 'spectrum' ? `${fr.points} pts ${fmtHz(fr.start)}–${fmtHz(fr.stop)}` : `${fr.count} samples`}`);
  if (fr.kind !== 'audio' && fr.kind !== 'zoom') { state.lastHeaders.push({ ...fr, level: undefined, iq: undefined, settings: undefined }); if (state.lastHeaders.length > 20) state.lastHeaders.shift(); }
  if (fr.kind === 'iq') { state.snap = fr; $('snapStat').textContent = `${fr.count} samples @ ${fmtHz(fr.sample_rate)} · ${new Date(fr.t * 1000).toLocaleTimeString()}`; $('iqCsvBtn').disabled = false; chart.dirty = true; return; }
  if (fr.kind === 'zoom') { zoomFrame(fr); return; }
  if (fr.kind === 'audio') { if (state.listening) { soundFrame(fr); player.play(fr); state.loss = lossOf(fr); state.hearing = fr; refreshListen(); refreshFlow(); } return; }
  if (fr.kind !== 'spectrum') return;
  if (fr.mode === 'iq' && !state.settingDc && !state.demo) $('dcBox').checked = !!fr.dc_removed;      // another tab may have changed it
  acceptSweep(inDbm(frameToSweep(fr), settings.dbm && settings.cal));
  const now = performance.now(); state.fpsWin.push([now, fr.seq]); state.fpsWin = state.fpsWin.filter(([t]) => now - t < 2000);
  const [t0, seq0] = state.fpsWin[0], secs = (now - t0) / 1000, rate = n => secs > 0.5 ? (n / secs).toFixed(n / secs < 20 ? 1 : 0) : '…';
  const shown = rate(state.fpsWin.length - 1);
  $('runStat').textContent = fr.mode === 'sweep' ? `${rate(fr.seq - seq0)} scans/s, ${shown} shown/s · ${fr.points} bins of ${fmtHz(fr.bin_width)}` : `${shown} frames/s · ${fr.points} bins · RBW ≈ ${fmtHz(fr.rbw || fr.bin_width)}${fr.share == null ? '' : fr.share > 0.995 ? ' · every sample' : ` · ${Math.round(100 * fr.share)}% of the samples`}`;
}
export async function sendManual(line) {
  if (!state.rf) { con.err('not connected'); return; }
  const m = /^(\S+)\s*(\{.*\})?$/.exec(line.trim()); if (!m) { con.err('usage: method.name {json params}'); return; }
  let params = {}; if (m[2]) { try { params = JSON.parse(m[2]); } catch { con.err('params must be JSON'); return; } }
  try { const r = await state.rf.raw(m[1], params); if (m[1] === 'device.info' && r?.text) con.reply(r.text); } catch (e) { con.err(e.message); }
}
/** The two checks. They show up in the same place, with the time, so that it is clear they ran. */
async function check(button, what, show) {
  if (!state.rf || state.checking) return;
  const text = button.textContent; state.checking = true; button.textContent = 'Checking…'; refreshSessionUi();
  try { show(await what()); refreshBoard(); } catch (e) { fault(e.message); }
  finally { state.checking = false; button.textContent = text; refreshSessionUi(); $('preflightOut').scrollIntoView({ block: 'nearest' }); }
}

export function wire() {
  $('boardSel').addEventListener('change', chooseBoard);
  $('connectBtn').addEventListener('click', () => state.connecting ? state.connecting.close() : state.rf ? disconnect() : connect(false));
  $('demoBtn').addEventListener('click', () => connect(true));
  $('tokenForm').addEventListener('submit', e => { e.preventDefault(); connect(false); });
  $('preflightBtn').addEventListener('click', () => check($('preflightBtn'), () => state.rf.preflight(), p => { state.preflight = p; showPreflight(p); }));
  $('detectBtn').addEventListener('click', () => check($('detectBtn'), () => state.rf.detect(), d => showPreflight({ boards: d.boards, problems: d.problem ? [d.problem] : [], only: 'boards' })));
  $('diagBtn').addEventListener('click', async () => { if (!state.rf) return; let status = null; try { status = await state.rf.status(); } catch (e) { status = { error: e.message }; } download(`hackrf-diag-${stamp()}.json`, new Blob([JSON.stringify({ tool: 'hackrf-web', version: APP_VERSION, when: new Date().toISOString(), userAgent: navigator.userAgent, origin: location.origin, bridge: state.rf.link.info(), hello: state.hello, preflight: state.preflight, status, lastIq: state.lastIq, lastFrames: state.lastHeaders, settings, console: con.text() }, null, 2)], { type: 'application/json' })); });
  window.addEventListener('hashchange', () => { if (readHash()) connect(false); else openHash(); });
}
