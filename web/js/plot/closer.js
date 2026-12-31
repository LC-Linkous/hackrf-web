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

/** Where the points should be, with a mean power of 1; as `ideal` in bridge/…/quality.py. */
export function idealPoints(modulation) {
  const n = { bpsk: 2, qpsk: 4, pi4dqpsk: 4, psk8: 8, qam16: 16, qam64: 64, qam256: 256 }[modulation];
  if (n <= 8) return Array.from({ length: n }, (_, i) => { const a = 2 * Math.PI * i / n + (n === 4 ? Math.PI / 4 : 0); return [Math.cos(a), Math.sin(a)]; });
  const side = Math.sqrt(n), k = Math.sqrt(2 * (n - 1) / 3); return Array.from({ length: n }, (_, i) => [(2 * (i % side) - side + 1) / k, (2 * Math.floor(i / side) - side + 1) / k]);
}
/** The received symbols over where they should be, and the numbers beside it. z: a zoom frame with points_iq. */
export function renderSymbols(ctx, W, H, z, old) {
  const q = z.points_iq, w = z.wavePoints, ideal = idealPoints(q.modulation), reach = 1.25 * Math.max(...ideal.map(p => Math.max(Math.abs(p[0]), Math.abs(p[1])))), wide = W > H + 210, size = Math.max(60, wide ? H - 24 : Math.min(W - 24, H - 118)), ox = wide ? 12 : (W - size) / 2, oy = 12;
  const x = v => ox + (v / reach + 1) / 2 * size, y = v => oy + (1 - v / reach) / 2 * size; ctx.lineWidth = 1; ctx.strokeStyle = cssVar('--grid'); ctx.beginPath(); ctx.moveTo(x(0), oy); ctx.lineTo(x(0), oy + size); ctx.moveTo(ox, y(0)); ctx.lineTo(ox + size, y(0)); ctx.stroke(); ctx.strokeStyle = cssVar('--axis'); ctx.strokeRect(ox, oy, size, size);
  ctx.save(); ctx.beginPath(); ctx.rect(ox, oy, size, size); ctx.clip(); ctx.fillStyle = cssVar('--trace'); ctx.globalAlpha = 0.55; const d = size > 260 ? 2.4 : 1.8; for (let i = 0; i + 1 < w.length; i += 2) ctx.fillRect(x(w[i]) - d / 2, y(w[i + 1]) - d / 2, d, d); ctx.globalAlpha = 1;
  ctx.strokeStyle = cssVar('--ink'); const r = Math.min(6, size / reach / 2 * Math.abs(ideal[1][0] - ideal[0][0] || 1) / 4); for (const [a, b] of ideal) { ctx.beginPath(); ctx.moveTo(x(a) - r, y(b)); ctx.lineTo(x(a) + r, y(b)); ctx.moveTo(x(a), y(b) - r); ctx.lineTo(x(a), y(b) + r); ctx.stroke(); } ctx.restore();
  const pc = v => `${(100 * v).toFixed(v < 0.1 ? 2 : 1)}%`, rows = [['EVM, rms', q.locked ? pc(q.evm) : '–'], ['EVM, peak', q.locked ? pc(q.peak) : '–'], ['MER', q.locked ? `${q.mer.toFixed(1)} dB` : '–'], ['Frequency error', q.locked ? `${q.offset.toFixed(Math.abs(q.offset) < 100 ? 1 : 0)} Hz` : '–'], ['Symbol rate', !q.locked && q.found ? '–' : `${+(q.symbol_rate / 1e3).toFixed(4)} kBd${q.found && wide ? ', found' : ''}`], ['Symbols', `${q.count}${old > 2.5 ? `, ${old < 100 ? Math.round(old) : 'over 99'} s ago` : ''}`]];
  ctx.textBaseline = 'top'; rows.forEach(([a, b], i) => { const cols = wide ? 1 : 2, cw = wide ? Math.min(260, W - size - 40) : (W - 24) / 2, left = wide ? ox + size + 20 : 12 + (i % cols) * cw, top = wide ? oy + 6 + i * 26 : oy + size + 12 + Math.floor(i / cols) * 26, big = i === 0; ctx.textAlign = 'left'; ctx.font = '12px ' + cssVar('--font'); ctx.fillStyle = cssVar('--ink-2'); ctx.fillText(a, left, top + 2); ctx.textAlign = 'right'; ctx.font = `${big ? 'bold 15px' : '13px'} ${cssVar('--font')}`; ctx.fillStyle = cssVar('--ink'); ctx.fillText(b, left + cw - (wide ? 0 : 14), top); });
}
/** The channel, its neighbours, and how strong they are against it. z: a zoom frame with beside. */
export function renderAdjacent(ctx, W, H, z) {
  const n = z.level.length, bw = (z.stop - z.start) / n, k = Math.max(Math.abs(z.start - z.freq), z.stop - z.freq) >= 2e6 ? 1e6 : 1e3, sorted = Float32Array.from(z.level).sort(), top = Math.ceil((sorted[n - 1] + 14) / 10) * 10, low = Math.floor(Math.max(sorted[Math.floor(n * 0.02)], top - 130) / 10) * 10 - 5;
  const g = frame(ctx, W, H, { x0: (z.start - z.freq) / k, x1: (z.stop - z.freq) / k, y0: low, y1: top, xText: v => `${v > 0 ? '+' : ''}${+v.toFixed(3)}`, yText: v => `${v}`, yTitle: 'Level (dBFS)' }), { spacing, beside, main } = z.beside;
  const places = [[0, main, true], ...[-2, -1, 1, 2].map((s, i) => [s, beside[i], false])].filter(p => p[1] !== null), x = f => g.sx(f / k), half = z.width / 2, narrow = x(spacing) - x(0) < 74;
  for (const [s, v, own] of places) { const a = Math.max(g.pad.l, x(s * spacing - half)), b = Math.min(g.pad.l + g.pw, x(s * spacing + half)); ctx.globalAlpha = own ? 0.3 : 0.16; ctx.fillStyle = cssVar(own ? '--accent' : '--ink-3'); ctx.fillRect(a, g.pad.t, b - a, g.ph); ctx.globalAlpha = 1; }
  ctx.strokeStyle = cssVar('--trace'); ctx.lineWidth = 1.3; ctx.beginPath(); for (let i = 0; i < n; i++) { const px = x(z.start + (i + 0.5) * bw - z.freq), py = Math.min(g.pad.t + g.ph, g.sy(z.level[i])); i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); } ctx.stroke();
  ctx.textAlign = 'center'; ctx.textBaseline = 'top'; for (const [s, v, own] of places) { ctx.font = `bold ${narrow ? 11 : 14}px ${cssVar('--font')}`; const text = narrow ? v.toFixed(own ? 1 : 0) : `${v.toFixed(1)} ${own ? 'dBFS' : 'dBc'}`, w = ctx.measureText(text).width, px = Math.min(W - g.pad.r - w / 2 - 4, Math.max(g.pad.l + w / 2 + 4, x(s * spacing))); ctx.fillStyle = cssVar('--screen'); ctx.fillRect(px - w / 2 - 4, g.pad.t + 4, w + 8, 20); ctx.fillStyle = cssVar('--ink'); ctx.fillText(text, px, g.pad.t + 6); }
  ctx.font = '12px ' + cssVar('--font'); ctx.fillStyle = cssVar('--ink-2'); ctx.fillText(`${k === 1e6 ? 'MHz' : 'kHz'} beside ${+(z.freq / 1e6).toFixed(6)} MHz`, g.pad.l + g.pw / 2, H - 17); return g;
}
