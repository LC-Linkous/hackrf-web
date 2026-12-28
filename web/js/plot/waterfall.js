// waterfall.js — rolling level history under the live trace.
// SPDX-License-Identifier: GPL-2.0-only
import { clamp, niceStep, fmtHzTo, nearestIndex, peakColumns } from '../sa.js';
import { drawMarkerGlyph, fillTextInside, cssVar } from './common.js';

export const WATERFALL_ROWS = 200;
export const WATERFALL_COLS = 2048;     // history rows are squeezed to this many, keeping peaks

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

/** history: array of Float32Array rows (newest first). pixels: 256 RGBA colours. range: [floor, ref]. */
export function renderWaterfall(ctx, W, H, sweep, history, markers, hover, pixels, range, unit = 'dBFS') {
  const [y0, y1] = range;
  const pad = { l: 58, r: 16, t: 14, b: 40 }, pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const traceH = Math.round(ph * 0.3), wfTop = pad.t + traceH + 10, wfH = ph - traceH - 10;
  const sx = f => pad.l + (f - sweep.start) / (sweep.stop - sweep.start) * pw;
  const sy = y => pad.t + traceH - (clamp(y, y0, y1) - y0) / (y1 - y0) * traceH;
  ctx.font = '12px ' + cssVar('--font');
  ctx.strokeStyle = cssVar('--axis'); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(pad.l, pad.t); ctx.lineTo(pad.l, pad.t + traceH); ctx.lineTo(pad.l + pw, pad.t + traceH); ctx.stroke();
  ctx.fillStyle = cssVar('--ink-2'); ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  ctx.fillText(String(y1), pad.l - 8, sy(y1)); ctx.fillText(String(y0), pad.l - 8, sy(y0)); ctx.fillText(unit, pad.l - 8, sy((y0 + y1) / 2));
  ctx.strokeStyle = cssVar('--trace'); ctx.lineWidth = 2; ctx.beginPath();
  const line = peakColumns(sweep.dbm, WATERFALL_COLS);
  for (let i = 0; i < line.length; i++) { const x = pad.l + (i + 0.5) / line.length * pw, y = sy(line[i]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
  ctx.stroke();

  const rh = wfH / Math.max(40, Math.min(WATERFALL_ROWS, history.length));
  if (history.length) {
    const cols = Math.max(1, Math.min(Math.max(...history.map(r => r.length)), Math.round(pw * (window.devicePixelRatio || 1))));
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(paintHistory(history, cols, pixels, y0, y1), pad.l, wfTop, pw, history.length * rh);
  }
  ctx.strokeStyle = cssVar('--axis'); ctx.strokeRect(pad.l, wfTop, pw, wfH);
  ctx.fillStyle = cssVar('--ink-2'); ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const fs = niceStep(sweep.stop - sweep.start, Math.max(2, Math.floor(pw / 130)));
  for (let f = Math.ceil(sweep.start / fs) * fs; f <= sweep.stop + 1; f += fs) fillTextInside(ctx, fmtHzTo(f, fs), sx(f), wfTop + wfH + 6, W);
  ctx.save(); ctx.translate(14, wfTop + wfH / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(`${history.length} frames, newest at top`, 0, 0); ctx.restore();
  markers.forEach((mf, k) => { const i = nearestIndex(sweep.f, mf); drawMarkerGlyph(ctx, sx(sweep.f[i]), sy(sweep.dbm[i]), k + 1); });
  return { sx, sy, pad, pw, ph: traceH, fx: x => sweep.start + (x - pad.l) / pw * (sweep.stop - sweep.start), yOf: i => sweep.dbm[i] };
}
