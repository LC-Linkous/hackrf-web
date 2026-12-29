// waterfall.js — rolling level history under the live trace.
// SPDX-License-Identifier: GPL-2.0-only
import { clamp, niceStep, fmtHzTo, nearestIndex, peakColumns } from '../sa.js';
import { drawMarkerGlyph, fillTextInside, cssVar } from './common.js';

export const WATERFALL_ROWS = 600;      // at most, whatever time they cover
export const WATERFALL_COLS = 2048;     // history rows are squeezed to this many, keeping peaks

/** Puts a new line on top of the history, or adds it to the top line if that is still being filled. Keeps `secs` seconds. */
export function addRow(history, line, t, secs) {
  const top = history[0], wide = secs * 1000 / WATERFALL_ROWS;
  if (history.secs !== secs) { history.secs = secs; for (const r of history) r.slot = Math.floor(r.t / wide); }
  const slot = Math.floor(t / wide);                              // every line stands for the same time
  if (top && top.slot === slot && top.length === line.length) { for (let i = 0; i < line.length; i++) if (line[i] > top[i]) top[i] = line[i]; top.end = t; }
  else { line.slot = slot; line.t = line.end = t; history.unshift(line); }
  while (history.length > 1 && (t - history.at(-1).t > secs * 1000 || history.length > WATERFALL_ROWS)) history.pop();
}
/**
 * Which lines of the history make up each line on screen, when there is room for `most`: several
 * share one, and the highest counts, so that a short burst doesn't vanish. By the clock, so that
 * they stay together while new ones come. → [{ from, to }], as places in the history, newest first.
 */
export function shareLines(history, most) {
  const by = Math.ceil(history.length / most), out = []; let last = null;
  history.forEach((row, i) => { const key = Math.floor(row.slot / by); if (key !== last) { out.push({ from: i, to: i + 1 }); last = key; } else out.at(-1).to = i + 1; });
  return out;
}

const painted = new WeakMap();                              // canvas → what its waterfall has already
const RING = WATERFALL_ROWS + 1;
/**
 * The history as a picture, one pixel for a cell, as a ring: the newest line is at `top`, the older ones below
 * it, and on from the first line after the last. Only lines that are new or still being filled are painted.
 */
function paint(canvas, history, cols, most, pixels, y0, y1, secs) {
  const by = Math.ceil(history.length / most), key = [cols, by, y0, y1, secs].join(); let p = painted.get(canvas);
  if (!p || p.key !== key || p.history !== history || p.pixels !== pixels || (p.lines.length && p.lines[0].t > history[0].t)) {
    const ring = p?.ring || document.createElement('canvas'); if (ring.width !== cols || ring.height !== RING) { ring.width = cols; ring.height = RING; }
    painted.set(canvas, p = { key, history, pixels, ring, top: 0, lines: [] });
  }
  const c = p.ring.getContext('2d'), img = c.createImageData(cols, 1), out = new Uint32Array(img.data.buffer), k = 255 / (y1 - y0);
  const fresh = []; for (const l of shareLines(history, most)) { const slot = Math.floor(history[l.from].slot / by); if (p.lines.length && slot < p.lines[0].slot) break; fresh.push({ ...l, slot }); if (p.lines.length && slot === p.lines[0].slot) break; }
  for (const l of fresh.reverse()) {
    if (l.slot !== p.lines[0]?.slot) { p.top = (p.top + RING - 1) % RING; p.lines.unshift({ slot: l.slot, t: 0 }); } p.lines[0].t = history[l.from].t;
    let row = history[l.from]; if (l.to - l.from > 1) { row = row.slice(); for (let r = l.from + 1; r < l.to; r++) for (let i = 0; i < row.length; i++) if (history[r][i] > row[i]) row[i] = history[r][i]; }
    if (row.length > cols) row = peakColumns(row, cols);
    for (let i = 0; i < cols; i++) { const v = (row[Math.floor(i * row.length / cols)] - y0) * k; out[i] = pixels[v > 255 ? 255 : v > 0 ? Math.round(v) : 0]; }
    c.putImageData(img, 0, p.top);
  }
  while (p.lines.length > 1 && (p.lines.at(-1).t < history.at(-1).t || p.lines.length > RING - 1)) p.lines.pop();
  return p;
}

/** history: from addRow. pixels: 256 RGBA colours. range: [floor, ref]. secs: what the height stands for. trace: with a spectrum of its own above it. */
export function renderWaterfall(ctx, W, H, sweep, history, markers, pixels, range, unit = 'dBFS', secs = 60, trace = true) {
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
    const { ring, top, lines } = paint(ctx.canvas, history, cols, Math.max(1, Math.round(high * dpr)), pixels, y0, y1, secs), n = lines.length, first = Math.min(n, RING - top);
    ctx.drawImage(ring, 0, top, cols, first, pad.l, wfTop, pw, high * first / n); if (n > first) ctx.drawImage(ring, 0, 0, cols, n - first, pad.l, wfTop + high * first / n, pw, high * (n - first) / n);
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
  return { sx, sy: trace ? sy : () => wfTop + 12, pad, pw, ph: traceH, fx: x => sweep.start + (x - pad.l) / pw * (sweep.stop - sweep.start) };
}
