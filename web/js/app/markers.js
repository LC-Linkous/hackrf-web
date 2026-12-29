// markers.js — markers and their table.
// SPDX-License-Identifier: GPL-2.0-only
import { bandPower, bandwidth3dB, findPeaks, fmtHzTo, interpolatePeak, nearestIndex, peakIndex } from '../sa.js';
import { dock, recorder, refreshDock } from './parts.js';
import { $, chart, state } from './state.js';

const MAX_MARKERS = 6;
export function addMarker(f) { if (state.markers.length >= MAX_MARKERS) state.markers.shift(); state.markers.push(f); $('markerStatus').textContent = ''; if (!dock.open) dock.show('markers'); renderMarkers(); chart.dirty = true; }
export function renderMarkers() {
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

export function wire() {
  $('peakBtn').addEventListener('click', () => { if (state.sweep) addMarker(state.sweep.f[peakIndex(state.sweep.dbm)]); });
  $('peaksBtn').addEventListener('click', () => { const sw = state.sweep; if (!sw) return; const idx = findPeaks(sw.dbm, { count: 4, minSep: Math.max(5, Math.round(sw.pts / 50)) });      // apart, or one wide station takes all four
    if (!idx.length) { $('markerStatus').textContent = 'no peaks above the noise'; return; } state.markers = idx.map(i => sw.f[i]); if (!dock.open) dock.show('markers'); renderMarkers(); chart.dirty = true; $('markerStatus').textContent = ''; });
  $('clearMarkersBtn').addEventListener('click', () => { state.markers = []; renderMarkers(); chart.dirty = true; });
  $('markerBody').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; state.markers.splice(+b.dataset.k, 1); renderMarkers(); chart.dirty = true; });
}
