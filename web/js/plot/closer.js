// closer.js — one channel from close by: the sound of it over time, and the eye diagram of its bits.
// SPDX-License-Identifier: GPL-2.0-only
import { niceStep } from '../sa.js';
import { cssVar, fillTextInside } from './common.js';

function frame(ctx, W, H, { x0, x1, y0, y1, xText, yText, yTitle, columns }) {
  const pad = { l: 58, r: 16, t: 14, b: 40 }, pw = W - pad.l - pad.r, ph = H - pad.t - pad.b, sx = x => pad.l + (x - x0) / (x1 - x0) * pw, sy = y => pad.t + ph - (y - y0) / (y1 - y0) * ph;
  ctx.font = '12px ' + cssVar('--font'); ctx.lineWidth = 1; ctx.strokeStyle = cssVar('--grid'); ctx.fillStyle = cssVar('--ink-2');
  const xs = columns || niceStep(x1 - x0, Math.max(2, Math.floor(pw / 95))), ys = niceStep(y1 - y0, Math.max(3, Math.floor(ph / 45)));
  ctx.textAlign = 'center'; ctx.textBaseline = 'top'; for (let x = Math.ceil(x0 / xs - 1e-9) * xs; x <= x1 + xs * 1e-6; x += xs) { ctx.beginPath(); ctx.moveTo(sx(x), pad.t); ctx.lineTo(sx(x), pad.t + ph); ctx.stroke(); const t = xText(x); if (t) fillTextInside(ctx, t, sx(x), pad.t + ph + 6, W); }
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; for (let y = Math.ceil(y0 / ys - 1e-9) * ys; y <= y1 + ys * 1e-6; y += ys) { ctx.beginPath(); ctx.moveTo(pad.l, sy(y)); ctx.lineTo(pad.l + pw, sy(y)); ctx.stroke(); ctx.fillText(yText(y), pad.l - 8, sy(y)); }
  ctx.strokeStyle = cssVar('--axis'); ctx.beginPath(); ctx.moveTo(pad.l, pad.t); ctx.lineTo(pad.l, pad.t + ph); ctx.lineTo(pad.l + pw, pad.t + ph); ctx.stroke();
  ctx.save(); ctx.translate(14, pad.t + ph / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.fillText(yTitle, 0, 0); ctx.restore(); return { sx, sy, pad, pw, ph };
}
/** A corner of the plot with words, on its own background. */
function note(ctx, g, W, text) { ctx.font = '12px ' + cssVar('--font'); ctx.textAlign = 'right'; ctx.textBaseline = 'top'; const w = ctx.measureText(text).width; ctx.fillStyle = cssVar('--screen'); ctx.fillRect(W - g.pad.r - w - 10, g.pad.t + 2, w + 8, 17); ctx.fillStyle = cssVar('--ink'); ctx.fillText(text, W - g.pad.r - 6, g.pad.t + 4); }

/**
 * The newest sound. ring: { data: one Float32Array a channel, at, have }, rate in Hz, seconds to show.
 * Short pieces stand still: they begin where the wave goes up through zero.
 */
export function renderSound(ctx, W, H, ring, rate, seconds) {
  const n = Math.min(ring.have, Math.round(seconds * rate)), size = ring.data[0].length, spare = seconds <= 0.1 ? Math.min(ring.have - n, Math.round(0.02 * rate)) : 0; let end = ring.at;
  const v = (c, i) => ring.data[c][(i % size + size) % size];
  if (spare > 1) for (let k = 0; k < spare; k++) { const a = ring.at - n - k; if (v(0, a - 1) < 0 && v(0, a) >= 0) { end = ring.at - k; break; } }
  let top = 0.05; const from = end - n; for (let c = 0; c < ring.data.length; c++) for (let i = from; i < end; i++) { const a = Math.abs(v(c, i)); if (a > top) top = a; } top = Math.min(1, Math.ceil(top * 10) / 10);
  const long = seconds >= 1, g = frame(ctx, W, H, { x0: long ? -seconds : 0, x1: long ? 0 : seconds, y0: -top, y1: top, xText: x => long ? `${+x.toFixed(2)} s` : `${+(x * 1e3).toFixed(1)} ms`, yText: y => +y.toFixed(2), yTitle: 'Sound' });
  const two = ring.data.length > 1; ctx.lineWidth = 1.3;
  for (let c = ring.data.length - 1; c >= 0; c--) {
    ctx.strokeStyle = cssVar(c ? '--minhold' : '--trace'); ctx.beginPath(); const x = i => g.pad.l + (i + Math.round(seconds * rate) - n) / Math.max(1, Math.round(seconds * rate)) * g.pw;
    if (n > 2 * g.pw) for (let i = 0, px = -1, lo = 0, hi = 0, was = null; i < n; i++) { const p = Math.floor(x(i)), y = v(c, from + i); if (p !== px) { if (px >= 0) { ctx.moveTo(px, g.sy(hi)); ctx.lineTo(px, g.sy(lo) + 1); } px = p; lo = Math.min(y, was ?? y); hi = Math.max(y, was ?? y); } else { if (y < lo) lo = y; if (y > hi) hi = y; } was = y; }
    else for (let i = 0; i < n; i++) { const y = g.sy(v(c, from + i)); i ? ctx.lineTo(x(i), y) : ctx.moveTo(x(i), y); }
    ctx.stroke();
  }
  if (two) note(ctx, g, W, 'left in front, right behind'); return g;
}

/** Two symbols wide, every pair of symbols over the last. z: a zoom frame with an eye. old: seconds since it came. */
export function renderEye(ctx, W, H, z, old) {
  const e = z.eye, w = z.wavePoints, sorted = Float32Array.from(w).sort(), lo = sorted[Math.floor(0.01 * w.length)], hi = sorted[Math.ceil(0.99 * w.length) - 1], room = (hi - lo) * 0.25 || 1, fm = z.wave === 'fm', big = fm && Math.max(Math.abs(lo), Math.abs(hi)) >= 2e3;
  const g = frame(ctx, W, H, { x0: 0, x1: 2, y0: lo - room, y1: hi + room, columns: 0.5, xText: x => x % 1 ? '' : `${x}`, yText: y => big ? +(y / 1e3).toFixed(1) : fm ? Math.round(y) : +y.toFixed(3), yTitle: fm ? `Frequency (${big ? 'kHz' : 'Hz'})` : 'Strength' });
  ctx.save(); ctx.beginPath(); ctx.rect(g.pad.l, g.pad.t, g.pw, g.ph); ctx.clip(); ctx.strokeStyle = cssVar('--trace'); ctx.lineWidth = 1.2; ctx.globalAlpha = Math.min(0.6, Math.max(0.1, 14 / e.symbols)); let last = null;
  for (let i = 0; i < w.length; i++) { const t = i / e.per_symbol + e.first, turn = Math.floor(t / 2), x = g.sx(t - 2 * turn), y = g.sy(w[i]); if (turn !== last) { if (last !== null) { ctx.lineTo(g.sx(t - 2 * last), y); ctx.stroke(); } ctx.beginPath(); if (last === null) ctx.moveTo(x, y); else { ctx.moveTo(g.sx(t - 1 / e.per_symbol - 2 * turn), g.sy(w[i - 1])); ctx.lineTo(x, y); } last = turn; } else ctx.lineTo(x, y); }
  ctx.stroke(); ctx.restore(); ctx.fillStyle = cssVar('--ink-2'); ctx.font = '12px ' + cssVar('--font'); ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillText('symbols', g.pad.l + g.pw / 2, H - 17);
  note(ctx, g, W, `${+(e.symbol_rate / 1e3).toFixed(e.symbol_rate < 1e4 ? 4 : 3)} thousand symbols/s${e.found ? ', found' : ''} · ${e.symbols} of them${old > 2 ? ` · ${old < 100 ? Math.round(old) : 'over 99'} s ago` : ''}`); return g;
}
