// signals.js — which signals stand out in the frames, and what is not as usual. No screen in here.
// SPDX-License-Identifier: GPL-2.0-only
import { averageInto, bandPower } from '../sa.js';
import { cell } from './packets.js';

const BLOCK = 128, FRAMES = 3, SKIRT = 20, RISE = 8, MOST = 500, MARGIN = 8, AGAIN = 4;

/**
 * The noise under every bin: the median of the bins around it. Where one signal fills all of
 * those, the quietest quarter of the whole frame says how low the noise can be.
 */
export function floorOf(level) {
  const n = level.length, all = Float32Array.from(level).sort(), cap = all[n >> 2] + 9, blocks = Math.max(1, Math.round(n / BLOCK)), mids = [];
  for (let b = 0; b < blocks; b++) { const part = level.slice(Math.floor(b * n / blocks), Math.floor((b + 1) * n / blocks)).sort(); mids.push(Math.min(cap, part[part.length >> 1])); }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = Math.max(0, Math.min(blocks - 1, (i + 0.5) / n * blocks - 0.5)), a = Math.floor(x), z = Math.min(blocks - 1, a + 1); out[i] = mids[a] + (mids[z] - mids[a]) * (x - a); }
  return out;
}

/**
 * The signals in one frame, strongest first: [{ lo, hi, peak }] as bin numbers. A signal reaches as
 * far as it is within 20 dB of its peak and 6 dB under the limit; pauses of up to `join` bins belong to it.
 */
export function findSignals(level, floor, above, join = 2) {
  const n = level.length, taken = new Uint8Array(n), order = [], out = [];
  for (let i = 0; i < n; i++) if (level[i] >= floor[i] + above) order.push(i);
  order.sort((a, b) => level[b] - level[a]);
  for (const peak of order) {
    if (taken[peak]) continue;
    const edge = step => {
      let last = peak; for (let i = peak + step, gap = 0; i >= 0 && i < n && !taken[i]; i += step) { if (level[i] >= Math.max(floor[i] + above - 6, level[peak] - SKIRT)) { last = i; gap = 0; } else if (++gap > join) break; }
      // The rest of its slope is no signal of its own, until it goes up again
      let low = level[last]; for (let i = last + step; i >= 0 && i < n && !taken[i] && level[i] >= floor[i] + above - 6 && level[i] < low + RISE; i += step) { low = Math.min(low, level[i]); taken[i] = 1; }
      return last;
    };
    const lo = edge(-1), hi = edge(1); taken.fill(1, lo, hi + 1); out.push({ lo, hi, peak });
  }
  return out;
}

const G = ['lna', 'vga', 'amp'], same = (a, b) => (a ?? null) === (b ?? null);
/** Why a frame can't be compared with a baseline, or ''. */
export function mismatch(base, sw) {
  if (base.mode !== sw.mode) return `It is from ${base.mode === 'iq' ? 'IQ mode' : 'a scan'}`;
  if (base.unit && base.unit !== sw.unit) return `Its levels are in ${base.unit}`;
  if (Math.abs(base.binWidth / sw.binWidth - 1) > 0.01) return 'Its bin width is different';
  const s = sw.settings || {}; if (!G.every(k => same(base.gains[k], s[k])) || !!base.gains.antenna_power !== !!s.antenna_power) return 'Its gains are different';
  if (base.mode === 'iq' && !same(base.avg, s.avg)) return 'Its averaging is different';
  return base.stop <= sw.start || base.start >= sw.stop ? 'It is from another part of the spectrum' : '';
}
/** What is usual, bin by bin: the highest level while it was taken. */
export function createTaking(sw, now) {
  const s = sw.settings || {}, base = { mode: sw.mode, unit: sw.unit, start: sw.start, stop: sw.stop, pts: sw.pts, binWidth: sw.binWidth, gains: { ...Object.fromEntries(G.map(k => [k, s[k] ?? null])), ...(s.antenna_power && { antenna_power: true }) }, avg: s.avg ?? null, fft: s.fft_size ?? null, asked: s.bin_width ?? null, t: now, frames: 0, level: Float32Array.from(sw.dbm) };
  return { base, add(next) { if (next.pts !== base.pts || next.start !== base.start || next.stop !== base.stop || mismatch(base, next)) return false; for (let i = 0; i < base.pts; i++) if (next.dbm[i] > base.level[i]) base.level[i] = next.dbm[i]; base.frames++; return true; } };
}
/** How far a frame is above the baseline, for each bin; NaN where the baseline has nothing. Neighbours count: a carrier drifts. */
export function excess(base, sw, level = sw.dbm) {
  const out = new Float32Array(sw.pts), shift = (sw.start - base.start) / base.binWidth;
  for (let i = 0; i < sw.pts; i++) { const k = Math.round(i + shift); if (k < 0 || k >= base.pts) { out[i] = NaN; continue; } out[i] = level[i] - Math.max(base.level[k], base.level[Math.max(0, k - 1)], base.level[Math.min(base.pts - 1, k + 1)]); }
  return out;
}
/** A baseline as text, for the browser's storage: half a dB fine. */
export function packBaseline(b) { let s = ''; for (const v of b.level) s += String.fromCharCode(Math.max(0, Math.min(511, Math.round((v + 200) * 2))) + 32); return { ...b, level: s }; }
export function unpackBaseline(b) {
  if (!b || typeof b.level !== 'string' || b.level.length !== b.pts || ![b.start, b.stop, b.binWidth, b.t].every(Number.isFinite) || !['iq', 'sweep'].includes(b.mode) || typeof b.gains !== 'object' || !b.gains) return null;
  return { ...b, level: Float32Array.from(b.level, c => (c.charCodeAt(0) - 32) / 2 - 200) };
}

/**
 * The list. feed(frame, above, baseline) → true if it was looked at. Signals at the same place are one entry:
 * { id, f, width, level, best, unit, first, last, hits, looks, over }. looks: frames that covered it since it was
 * found, so hits / looks is how often it is on. over: dB above the baseline; null if there is nothing to compare with.
 */
export function createSignals() {
  let list = [], smooth = null, grid = '', next = 1, trial = [];
  const api = {
    get list() { return list; },
    clear() { list = []; trial = []; smooth = null; },
    drop(id) { list = list.filter(s => s.id !== id); },
    feed(sw, above, base = null) {
      const g = `${sw.mode} ${sw.start} ${sw.stop} ${sw.pts}`; if (g !== grid) { grid = g; smooth = null; trial = []; }
      const t = sw.t / 1000, level = smooth = smooth ? averageInto(smooth, sw.dbm, FRAMES) : Float32Array.from(sw.dbm);
      const floor = floorOf(level), bin = sw.binWidth, dc = sw.mode === 'iq' && !sw.dcRemoved ? (sw.settings.center - sw.start) / bin - 0.5 : -9;
      const over = base && !mismatch(base, sw) ? excess(base, sw) : null, found = findSignals(level, floor, above, Math.max(2, Math.round(12e3 / bin))), now = [];
      for (const { lo, hi, peak } of found) {
        if (peak >= dc - 2 && peak <= dc + 2 && hi - lo <= 6) continue;
        let on = -Infinity, high = null, sum = 0, at = 0; for (let i = lo; i <= hi; i++) { if (sw.dbm[i] - floor[i] > on) on = sw.dbm[i] - floor[i]; if (over && over[i] > (high ?? -Infinity)) high = over[i]; const w = 10 ** ((level[i] - level[peak]) / 10); sum += w; at += w * sw.f[i]; }
        if (on < above) continue;                       // still in the average, but not there now
        now.push({ f: at / sum, width: (hi - lo + 1) * bin, level: bandPower(level, lo, hi, sw.enbw), over: high });
      }
      for (const s of list) if (s.f > sw.start && s.f < sw.stop) s.looks++;
      const hit = new Set(), before = trial; trial = trial.filter(d => t - d.t < AGAIN);
      for (const d of now) {
        const near = l => { let b = null, bd = Infinity; for (const s of l) { const away = Math.abs(s.f - d.f); if (away < bd && away <= Math.max(1.5 * bin, 1.5 * (s.bin || 0), Math.max(s.width, d.width) / 2)) { b = s; bd = away; } } return b; };
        const s = near(list);
        if (!s) { if (near(before)) { if (list.length < MOST) list.push({ id: next++, ...d, best: d.level, unit: sw.unit, bin, first: t, last: t, hits: 2, looks: 2 }); } else trial.push({ ...d, t }); continue; }    // twice, or it was only noise
        if (hit.has(s)) { if (d.over != null) s.over = Math.max(s.over ?? -Infinity, d.over); continue; } hit.add(s);
        if (s.unit !== sw.unit) { s.unit = sw.unit; s.best = -Infinity; }
        const a = bin <= s.bin ? 0.2 : 0; if (bin < s.bin * 0.7) { s.f = d.f; s.width = d.width; s.bin = bin; } else { s.f += a * (d.f - s.f); s.width += a * (d.width - s.width); }      // the finer look knows better
        s.level = d.level; s.best = Math.max(s.best, d.level); s.last = t; s.hits++; s.over = d.over ?? s.over;
      }
      return true;
    },
  };
  return api;
}
/** Is it something the baseline didn't have? */
export const isNew = s => s.over != null && s.over >= MARGIN;
export function signalsCsv(rows, safe = true) {
  const iso = t => new Date(t * 1000).toISOString();
  return ['freq_hz,width_hz,level,best,unit,on_percent,first_utc,last_utc,above_baseline_db,probably', ...rows.map(({ s, band }) => [Math.round(s.f), Math.round(s.width), s.level.toFixed(1), s.best.toFixed(1), s.unit, Math.round(100 * s.hits / s.looks), iso(s.first), iso(s.last), s.over == null ? '' : s.over.toFixed(1), cell(band, safe)].join())].join('\n') + '\n';
}
