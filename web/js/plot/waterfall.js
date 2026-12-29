// waterfall.js — rolling level history under the live trace.
// SPDX-License-Identifier: GPL-2.0-only
import { clamp, niceStep, fmtHzTo, nearestIndex, peakColumns } from '../sa.js';
import { drawMarkerGlyph, fillTextInside, cssVar } from './common.js';

export const WATERFALL_ROWS = 600;      // at most, whatever time they cover
export const WATERFALL_COLS = 2048;     // history rows are squeezed to this many, keeping peaks

/** Puts a new line on top of the history, or adds it to the top line if that is still being filled. Keeps `secs` seconds. */
export function addRow(history, line, t, secs) {
  const top = history[0], wide = secs * 1000 / WATERFALL_ROWS;
  const slot = Math.floor(t / wide);                              // every line stands for the same time
  if (top && top.slot === slot && top.length === line.length) { for (let i = 0; i < line.length; i++) if (line[i] > top[i]) top[i] = line[i]; top.end = t; }
  else { line.slot = slot; line.t = line.end = t; history.unshift(line); }
  while (history.length > 1 && (t - history.at(-1).t > secs * 1000 || history.length > WATERFALL_ROWS)) history.pop();
}
/** Fewer lines, each the highest of the ones it stands for: a short burst must not vanish. */
export function squeeze(history, most) {
  if (history.length <= most) return history;
  return Array.from({ length: most }, (_, k) => {
    const a = Math.floor(k * history.length / most), b = Math.floor((k + 1) * history.length / most), out = history[a].slice();
    for (let r = a + 1; r < b; r++) for (let i = 0; i < out.length; i++) if (history[r][i] > out[i]) out[i] = history[r][i];
    return out;
  });
}

let scratch = null;
/** Paint the rows one pixel per cell into an off-screen canvas; the caller stretches it. */
function paintHistory(history, cols, pixels, y0, y1) {
  scratch ??= document.createElement('canvas');
  if (scratch.width !== cols || scratch.height !== history.length) { scratch.width = cols; scratch.height = history.length; }
  const c = scratch.getContext('2d'), img = c.createImageData(cols, history.length), out = new Uint32Array(img.data.buffer);
  const k = 255 / (y1 - y0);
  for (let r = 0, o = 0; r < history.length; r++) {
    const row = history[r].length > cols ? peakColumns(history[r], cols) : history[r];
    for (let i = 0; i < cols; i++, o++) { const v = (row[Math.floor(i * row.length / cols)] - y0) * k; out[o] = pixels[v > 255 ? 255 : v > 0 ? Math.round(v) : 0]; }
  }
  c.putImageData(img, 0, 0);
  return scratch;
}

/** history: from addRow. pixels: 256 RGBA colours. range: [floor, ref]. secs: what the height stands for. trace: with a spectrum of its own above it. */
export function renderWaterfall(ctx, W, H, sweep, history, markers, hover, pixels, range, unit = 'dBFS', secs = 60, trace = true) {
  const [y0, y1] = range;
  const pad = { l: 58, r: 16, t: 14, b: 40 }, pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const traceH = trace ? Math.round(Math.min(ph * 0.3, 140)) : 0, wfTop = pad.t + (trace ? traceH + 10 : 0), wfH = Math.max(10, ph - (wfTop - pad.t));
  const sx = f => pad.l + (f - sweep.start) / (sweep.stop - sweep.start) * pw;
  const sy = y => pad.t + traceH - (clamp(y, y0, y1) - y0) / (y1 - y0) * traceH;
  ctx.font = '12px ' + cssVar('--font');
  if (trace) {
  ctx.strokeStyle = cssVar('--axis'); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(pad.l, pad.t); ctx.lineTo(pad.l, pad.t + traceH); ctx.lineTo(pad.l + pw, pad.t + traceH); ctx.stroke();
  ctx.fillStyle = cssVar('--ink-2'); ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  ctx.fillText(String(y1), pad.l - 8, sy(y1)); ctx.fillText(String(y0), pad.l - 8, sy(y0)); ctx.fillText(unit, pad.l - 8, sy((y0 + y1) / 2));
  ctx.strokeStyle = cssVar('--trace'); ctx.lineWidth = 2; ctx.beginPath();
  const line = peakColumns(sweep.dbm, WATERFALL_COLS);
  for (let i = 0; i < line.length; i++) { const x = pad.l + (i + 0.5) / line.length * pw, y = sy(line[i]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
  ctx.stroke();
  }

  if (history.length) {
    const dpr = window.devicePixelRatio || 1, covers = (history[0].end - history.at(-1).t) / 1000, high = Math.max(2, Math.min(1, covers / secs) * wfH);
    const cols = Math.max(1, Math.min(Math.max(...history.map(r => r.length)), Math.round(pw * dpr)));
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(paintHistory(squeeze(history, Math.max(1, Math.round(high * dpr))), cols, pixels, y0, y1), pad.l, wfTop, pw, high);
  }
  ctx.strokeStyle = cssVar('--axis'); ctx.strokeRect(pad.l, wfTop, pw, wfH);
  ctx.fillStyle = cssVar('--ink-2'); ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const fs = niceStep(sweep.stop - sweep.start, Math.max(2, Math.floor(pw / 130)));
  for (let f = Math.ceil(sweep.start / fs) * fs; f <= sweep.stop + 1; f += fs) fillTextInside(ctx, fmtHzTo(f, fs), sx(f), wfTop + wfH + 6, W);
  // how long ago: the newest is at the top
  const ts = [1, 2, 5, 10, 30, 60, 120, 300, 600, 1200].find(s => s / secs * wfH >= 26) || secs; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let t = 0; t <= secs; t += ts) { const y = wfTop + t / secs * wfH; ctx.fillText(t < 60 || ts < 60 && secs < 120 ? `${t} s` : ts < 60 ? `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` : `${t / 60} min`, pad.l - 8, Math.max(wfTop + 5, y)); ctx.beginPath(); ctx.moveTo(pad.l - 4, y); ctx.lineTo(pad.l, y); ctx.stroke(); }
  if (wfH > 60) { ctx.save(); ctx.translate(8, wfTop + wfH / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.fillText('ago', 0, 0); ctx.restore(); }
  const high = i => trace ? sy(sweep.dbm[i]) : wfTop + 26;
  markers.forEach((mf, k) => { const i = nearestIndex(sweep.f, mf), x = sx(sweep.f[i]); if (!trace) { ctx.strokeStyle = cssVar('--marker'); ctx.globalAlpha = 0.5; ctx.beginPath(); ctx.moveTo(x, wfTop); ctx.lineTo(x, wfTop + wfH); ctx.stroke(); ctx.globalAlpha = 1; } drawMarkerGlyph(ctx, x, high(i), k + 1); });
  return { sx, sy: trace ? sy : () => wfTop + 12, pad, pw, ph: traceH, fx: x => sweep.start + (x - pad.l) / pw * (sweep.stop - sweep.start), yOf: i => sweep.dbm[i] };
}
