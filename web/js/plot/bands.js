// bands.js — names along the top of the spectrum: what usually lives there.
// SPDX-License-Identifier: GPL-2.0-only
import { cssVar } from './common.js';

const LANE = 16, LANES = 3, GAP = 3;

/** The bands for one region ('us' or 'eu') that reach into start..stop. */
export const bandsIn = (bands, region, start, stop) => bands.filter(b => (b.region === 'all' || b.region === region) && b.hi > start && b.lo < stop);
/** The bands at one frequency, the narrowest (so the most telling) first. */
export const bandsAt = (bands, region, f) => bandsIn(bands, region, f, f).sort((a, b) => (a.hi - a.lo) - (b.hi - b.lo));

/**
 * Where each band goes: { band, x, w, lane, text }. A name goes inside its bar, or beside a
 * bar too short for it. Bars that find no room are left out: pointing at the plot names them.
 * widthOf(text) in pixels; sx maps Hz to pixels; the plot runs from left to right.
 */
export function layoutBands(bands, sx, left, right, widthOf) {
  const lanes = Array.from({ length: LANES }, () => []), out = [];
  const free = (x, end) => end > right + 1 ? -1 : lanes.findIndex(l => l.every(([a, b]) => end + GAP <= a || b + GAP <= x));
  // The widest first, so that FM broadcast is not pushed out by a pager channel.
  const items = bands.map(band => { const x = Math.max(left, sx(band.lo)); return { band, x, w: Math.max(3, Math.min(right, sx(band.hi)) - x) }; }).sort((a, b) => b.w - a.w || a.x - b.x);
  for (const { band, x, w } of items) {
    const name = widthOf(band.name) + 8, inside = w >= name;
    let end = x + (inside ? w : w + name), lane = free(x, end), text = inside ? 'in' : 'beside';
    if (lane < 0 && !inside && w >= 6) { end = x + w; lane = free(x, end); text = ''; }       // no room for the name: at least the bar
    if (lane < 0) continue;
    lanes[lane].push([x, end]); out.push({ band, x, w, lane, text });
  }
  return out;
}

/** Draws them, and returns how many pixels of the plot's top they take. */
export function drawBands(ctx, geom, bands) {
  ctx.font = '11px ' + cssVar('--font'); ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  const { left, right, top } = { left: geom.pad.l, right: geom.pad.l + geom.pw, top: geom.pad.t + 2 };
  const items = layoutBands(bands, geom.sx, left, right, t => ctx.measureText(t).width);
  const bar = cssVar('--band'), ink = cssVar('--ink-2'), back = cssVar('--screen');
  for (const { band, x, w, lane, text } of items) {
    const y = top + lane * LANE, h = LANE - 3;
    ctx.fillStyle = bar; ctx.fillRect(x, y, w, h);
    if (!text) continue;
    const tx = text === 'in' ? x + 4 : x + w + 4;
    if (text === 'beside') { ctx.fillStyle = back; ctx.fillRect(x + w, y, ctx.measureText(band.name).width + 6, h); }
    ctx.fillStyle = ink; ctx.fillText(band.name, tx, y + h / 2 + 0.5);
  }
  return items.length ? (Math.max(...items.map(i => i.lane)) + 1) * LANE : 0;
}
