// plots.js — traces and frames, and drawing them.
// SPDX-License-Identifier: GPL-2.0-only
import { bandsAt, bandsIn, drawBands } from '../plot/bands.js';
import { cssVar } from '../plot/common.js';
import { renderConstellation, renderIqTime } from '../plot/iq.js';
import { cssGradient } from '../plot/palettes.js';
import { renderSpectrum } from '../plot/spectrum.js';
import { WATERFALL_COLS, addRow, renderWaterfall } from '../plot/waterfall.js';
import { averageInto, fmtHzTo, holdMax, holdMin, nearestIndex, noiseFloor, peakColumns } from '../sa.js';
import { showMenu } from '../ui/menu.js';
import { MONITORS } from '../ui/monitors.js';
import { levelRange, save as saveSettings, settings, theme } from '../ui/settings.js';
import { isNew, mismatch } from '../ui/signals.js';
import { lookForSignals, stopTaking } from './hunting.js';
import { drawCloser, isCloser, lookCloser } from './closer.js';
import { heardAt, listenAt, listenHere } from './listening.js';
import { addMarker, renderMarkers } from './markers.js';
import { moveMonitor, setMonitorFreq, startMonitor } from './monitoring.js';
import { con, dock, panes, recorder, signals } from './parts.js';
import { tuneTo } from './session.js';
import { $, chart, replaying, state } from './state.js';

function sameGrid(a, b) { return a && b && a.pts === b.pts && a.start === b.start && a.stop === b.stop && a.unit === b.unit; }
function resetLayers() { state.layers = { max: null, min: null, avg: null }; state.avgN = 0; }
export function clearTrace() { if (state.taking) stopTaking('It was stopped, so there is no baseline.'); state.fpsWin = []; state.sweepShown = false; state.sweep = null; state.history = []; resetLayers(); state.snap = null; chart.dirty = true; }
export function acceptSweep(sw) {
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
  if (isCloser(v)) { const t = drawCloser(ctx, W, H, v); if (t) { ctx.font = '13px ' + cssVar('--font'); ctx.fillStyle = cssVar('--ink-2'); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; const words = t.split(' ').reduce((l, w) => { if (ctx.measureText(`${l.at(-1)} ${w}`).width > W - 40) l.push(w); else l[l.length - 1] = `${l.at(-1)} ${w}`.trim(); return l; }, ['']); words.forEach((x, i) => ctx.fillText(x, W / 2, H / 2 + 18 * (i - (words.length - 1) / 2))); } return null; }
  if (!sw) { ctx.font = '13px ' + cssVar('--font'); ctx.fillStyle = cssVar('--ink-3'); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(state.session.state === 'idle' ? 'Press Start in the card below.' : 'Waiting for the first frame…', W / 2, H / 2); return null; }
  let g;
  if (v === 'waterfall') g = renderWaterfall(ctx, W, H, sw, state.history, state.markers, state.pixels, levelRange(), sw.unit, settings.waterfallSecs, panes.layout !== 'sw');
  else { g = renderSpectrum(ctx, W, H, sw, state.layers, state.held, state.markers, state.base && !mismatch(state.base, sw) ? { f: state.base.f, dbm: state.base.level } : null, levelRange(), sw.unit, listenChannel()); drawExtras(ctx, g, sw); drawSignals(ctx, g, sw); }
  if (!isLive(sw)) drawStopped(ctx, H, g, sw);
  return g;
}
function listenChannel() { const a = state.audio; return a.on && a.freq ? heardAt(a) : null; }
export const isLive = sw => !!state.rf && state.session.state === sw.mode;
/** An old trace must not pass for the current one. */
function drawStopped(ctx, H, g, sw) {
  const text = `NOT LIVE · last frame ${new Date(sw.t).toLocaleTimeString()}`;
  ctx.font = 'bold 12px ' + cssVar('--font'); ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + 16; ctx.fillStyle = cssVar('--warn-fill'); const y = H - g.pad.b - 26; ctx.fillRect(g.pad.l + 6, y, w, 20);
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
export function renderAll() { chart.geoms = panes.panes.map(renderPane); }
export function tick() { chart.waiting = false; renderAll(); placeHover(); }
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
export function wirePanes() {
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
        { text: 'Look at this channel closely', disabled: off || state.session.state !== 'iq' || !rf.has('zoom'), run: () => { if (!panes.panes.some(p => ['channel', 'eye', 'symbols', 'adjacent'].includes(p.view))) panes.show('channel'); lookCloser(f); } },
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
export function buildLegend() {
  const v = panes.panes.some(p => p.view === 'spectrum') ? 'spectrum' : panes.panes[0].view; let items = [['--trace', !state.sweep ? 'trace' : isLive(state.sweep) ? `live (${state.sweep.mode === 'sweep' ? 'scan' : 'IQ'})` : `last ${state.sweep.mode === 'sweep' ? 'scan' : 'IQ'} frame, not live`]];
  if (v === 'waterfall') { const [a, b] = levelRange(); items.push([cssGradient(settings.palette), `${a} → ${b} ${state.sweep?.unit || 'dB'}`]); }
  else { if (state.layers.max) items.push(['--maxhold', 'max hold']); if (state.layers.min) items.push(['--minhold', 'min hold']); if (state.layers.avg) items.push(['--avg', `average (${settings.avgCount})`]); if (state.held) items.push(['--held', 'held trace']); if (state.base) items.push(['--overlay', 'baseline']); }
  if (panes.panes.some(p => p.view === 'iqtime')) items.push(['--trace', 'I'], ['--minhold', 'Q']);
  $('wfScale').hidden = !panes.panes.some(p => p.view === 'waterfall');
  $('legend').replaceChildren(...items.map(([c, l]) => { const s = document.createElement('span'), i = document.createElement('i'); i.style.background = c.startsWith('--') ? cssVar(c) : c; s.append(i, l); return s; }));
}

export function wire() {
  chart.draw = tick;
  $('bandsBtn').setAttribute('aria-pressed', String(settings.bands));
  $('bandsBtn').addEventListener('click', () => { settings.bands = !settings.bands; saveSettings(); $('bandsBtn').setAttribute('aria-pressed', String(settings.bands)); chart.dirty = true; });
  fetch('bands.json').then(r => r.json()).then(d => { state.bands = d.bands; chart.dirty = true; }).catch(() => con.err('bands.json could not be read, so no bands are shown'));
  document.querySelectorAll('button[data-layout]').forEach(b => b.addEventListener('click', () => panes.setLayout(b.dataset.layout === 'sw' ? 'sw' : +b.dataset.layout)));
  ['max', 'min', 'avg'].forEach(w => $(w + 'Btn').addEventListener('click', () => toggleLayer(w)));
  $('holdBtn').addEventListener('click', () => { if (state.held) state.held = null; else if (state.sweep) state.held = { ...state.sweep, f: state.sweep.f.slice(), dbm: state.sweep.dbm.slice() }; $('holdBtn').setAttribute('aria-pressed', String(!!state.held)); buildLegend(); chart.dirty = true; });
  $('clearBtn').addEventListener('click', () => { clearTrace(); state.held = null; state.markers = []; $('holdBtn').setAttribute('aria-pressed', 'false'); renderMarkers(); buildLegend(); ['csvBtn', 'pngBtn', 'clearBtn', 'peakBtn', 'peaksBtn'].forEach(id => $(id).disabled = true); });
}
