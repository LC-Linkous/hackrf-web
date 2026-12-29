// lines.js — a few lines over one axis: the result of a run, or two traces to compare.
// SPDX-License-Identifier: GPL-2.0-only
import { niceStep } from '../sa.js';
import { cssVar, fillTextInside } from './common.js';

/**
 * lines: [{ name, x, y, color (a CSS variable), dash, dots }]. A null in y leaves a gap.
 * xText: a value and the step between labels → its text. yTitle: what goes up.
 */
export function renderLines(ctx, W, H, { lines, xText, yTitle }) {
  const pad = { l: 58, r: 16, t: 26, b: 28 }, pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const s of lines) for (let i = 0; i < s.x.length; i++) if (s.y[i] != null) { x0 = Math.min(x0, s.x[i]); x1 = Math.max(x1, s.x[i]); y0 = Math.min(y0, s.y[i]); y1 = Math.max(y1, s.y[i]); }
  if (!(x0 <= x1)) return;
  if (x0 === x1) { const by = Math.abs(x0) * 0.01 || 1; x0 -= by; x1 += by; }
  const ys = niceStep(Math.max(y1 - y0, 4), Math.max(3, Math.floor(ph / 45))); y0 = Math.floor(y0 / ys) * ys; y1 = Math.ceil(y1 / ys) * ys; if (y0 === y1) y1 += ys;
  const sx = x => pad.l + (x - x0) / (x1 - x0) * pw, sy = y => pad.t + ph - (y - y0) / (y1 - y0) * ph;
  ctx.font = '12px ' + cssVar('--font'); ctx.lineWidth = 1; ctx.strokeStyle = cssVar('--grid'); ctx.fillStyle = cssVar('--ink-2');
  const xs = niceStep(x1 - x0, Math.max(2, Math.floor(pw / 95))); ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let x = Math.ceil(x0 / xs - 1e-9) * xs; x <= x1 + xs * 1e-6; x += xs) { ctx.beginPath(); ctx.moveTo(sx(x), pad.t); ctx.lineTo(sx(x), pad.t + ph); ctx.stroke(); fillTextInside(ctx, xText(x, xs), sx(x), pad.t + ph + 6, W); }
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let y = y0; y <= y1 + 1e-9; y += ys) { ctx.beginPath(); ctx.moveTo(pad.l, sy(y)); ctx.lineTo(pad.l + pw, sy(y)); ctx.stroke(); ctx.fillText(+y.toFixed(2), pad.l - 8, sy(y)); }
  ctx.strokeStyle = cssVar('--axis'); ctx.beginPath(); ctx.moveTo(pad.l, pad.t); ctx.lineTo(pad.l, pad.t + ph); ctx.lineTo(pad.l + pw, pad.t + ph); ctx.stroke();
  ctx.save(); ctx.translate(14, pad.t + ph / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.fillText(yTitle, 0, 0); ctx.restore();
  let at = pad.l;
  for (const s of lines) {
    ctx.strokeStyle = ctx.fillStyle = cssVar(s.color); ctx.lineWidth = s.dots ? 2 : 1.5; ctx.setLineDash(s.dash || []); ctx.beginPath(); let pen = false;
    for (let i = 0; i < s.x.length; i++) { if (s.y[i] == null) { pen = false; continue; } pen ? ctx.lineTo(sx(s.x[i]), sy(s.y[i])) : ctx.moveTo(sx(s.x[i]), sy(s.y[i])); pen = true; }
    ctx.stroke();
    if (lines.length > 1) { ctx.beginPath(); ctx.moveTo(at, 12); ctx.lineTo(at + 18, 12); ctx.stroke(); ctx.fillStyle = cssVar('--ink'); ctx.textAlign = 'left'; ctx.fillText(s.name, at + 24, 12, pw / lines.length - 36); at += Math.min(pw / lines.length, 40 + ctx.measureText(s.name).width); }
    ctx.setLineDash([]); ctx.fillStyle = cssVar(s.color);
    if (s.dots && s.x.length <= 60) for (let i = 0; i < s.x.length; i++) if (s.y[i] != null) { ctx.beginPath(); ctx.arc(sx(s.x[i]), sy(s.y[i]), 3, 0, 7); ctx.fill(); }
  }
}
