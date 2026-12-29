// runform.js — runs without the screen: which steps, how long it takes, what came out, and
// reading the files again to compare two of them.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS } from '../device/models.js';
import { averageInto, fmtHzExact, nearestIndex } from '../sa.js';

const MOST = 200, LAUNCH = 1.2;      // steps in one run; seconds the board takes to start
const FILTERS = [1.75, 2.5, 3.5, 5, 5.5, 6, 7, 8, 9, 10, 12, 14, 15, 20, 24, 28];
const mhz = v => fmtHzExact(v), db = v => `${v} dB`;
/** What can be stepped. unit: of the fields; by: null if the board has only certain ones. start: what the fields begin with. */
export const VARY = {
  freq: { name: 'Frequency', unit: 'MHz', scale: 1e6, start: [88, 108, 1], show: mhz, csv: 'freq_hz' },
  lna: { name: 'LNA gain', unit: 'dB', scale: 1, start: [0, 40, 8], grid: 8, max: 40, show: db, csv: 'lna_db' },
  vga: { name: 'VGA gain', unit: 'dB', scale: 1, start: [0, 62, 4], grid: 2, max: 62, show: db, csv: 'vga_db' },
  sample_rate: { name: 'Sample rate', unit: 'MHz', scale: 1e6, start: [2, 10, null], of: LIMITS.sampleRates.map(r => r / 1e6), show: mhz, csv: 'sample_rate_hz' },
  baseband_bw: { name: 'Analog filter', unit: 'MHz', scale: 1e6, start: [1.75, 10, null], of: FILTERS, show: mhz, csv: 'filter_hz' },
};
/** The values of a run, in the units of the bridge. Throws an error that says what is wrong. */
export function toValues(vary, from, to, by) {
  const v = VARY[vary]; if (![from, to].every(Number.isFinite)) throw new Error('Type where it begins and where it ends.');
  let list; if (v.of) list = v.of.filter(x => x >= Math.min(from, to) && x <= Math.max(from, to)); else {
    if (!(by > 0)) throw new Error('Type how large a step is.');
    if (v.grid && (from % v.grid || to % v.grid || by % v.grid)) throw new Error(`${v.name} goes in steps of ${v.grid} dB.`);
    const n = Math.floor(Math.abs(to - from) / by + 1e-6) + 1; if (n > MOST) throw new Error(`That is ${n} steps. ${MOST} is the most.`);
    list = Array.from({ length: n }, (_, i) => +(Math.min(from, to) + i * by).toFixed(6));
  }
  if (!list.length) throw new Error(`There is no ${v.name.toLowerCase()} in between.`);
  if (from > to) list.reverse();
  if (v.max && list.some(x => x < 0 || x > v.max)) throw new Error(`${v.name} is 0 to ${v.max} dB.`);
  if (vary === 'freq' && list.some(x => x * 1e6 < LIMITS.freqMin || x * 1e6 > LIMITS.freqMax)) throw new Error(`Frequencies are ${mhz(LIMITS.freqMin)} to ${mhz(LIMITS.freqMax)}.`);
  return list.map(x => Math.round(x * v.scale));
}
/** About how many seconds a run takes. */
export const lasts = p => (p.wait || 0) + (p.kind === 'steps' ? p.values.length * (LAUNCH + p.settle + p.seconds) : LAUNCH + p.settle + (p.count - 1) * (p.every || p.seconds) + p.seconds);
export const span = s => s < 90 ? `${Math.max(1, Math.round(s))} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${+(s / 3600).toFixed(1)} h`;

/** Where a run is. now: seconds since 1970. */
export function progress(r, now) {
  const left = Math.max(0, r.until - now), i = Math.min(r.n + 1, r.of), what = r.kind === 'steps' ? 'step' : 'recording';
  if (r.phase === 'waiting') return `${r.n ? `${r.n} of ${r.of} done. ` : ''}The next ${what} begins in ${span(left)}, at ${new Date(r.until * 1000).toLocaleTimeString()}.`;
  return `${{ starting: 'Starting', settling: 'Settling', recording: 'Recording', measuring: 'Measuring' }[r.phase] || r.phase} ${i} of ${r.of}`;
}
/** The end of it in a sentence. */
export function outcome(r) {
  const what = r.kind === 'steps' ? 'steps' : 'recordings', said = r.ended === 'done' ? `Done: ${r.n} ${what}.` : r.ended === 'stopped' ? `Stopped after ${r.n} of ${r.of} ${what}.` : `Ended after ${r.n} of ${r.of} ${what}: ${r.ended}`;
  if (r.kind !== 'steps') return said;
  const good = r.rows.filter(x => x.snr != null && x.clipped < 0.001), best = good.reduce((a, b) => !a || b.snr > a.snr ? b : a, null), v = VARY[r.vary];
  return best && r.rows.length > 1 ? `${said} Clearest at ${v.show(best.value)}: ${best.snr.toFixed(1)} dB above the noise.` : r.rows.length && !good.length ? `${said} ${r.rows.some(x => x.clipped >= 0.001) ? 'It clipped, or nothing stood out of the noise.' : 'Nothing stood out of the noise.'}` : said;
}
/** The same table as the file that the bridge writes. */
export const stepsCsv = r => new Blob([['time_utc', VARY[r.vary].csv, 'level_dbfs', 'noise_dbfs', 'snr_db', 'adc_peak', 'clipped'].join() + '\n', ...r.rows.map(x => [new Date(x.t * 1000).toISOString().replace(/\.\d+/, ''), x.value, x.level, x.noise, x.snr ?? '', x.peak, x.clipped].join() + '\n')], { type: 'text/csv' });

/** A CSV of this page or the bridge → { kind: 'trace' | 'steps', x, y, unit, vary, note }, or null if there is no line in it. */
export function readCurve(text) {
  const lines = text.split(/\r?\n/).filter(l => l && l[0] !== '#'), head = lines[0]?.split(',') || [];
  if (head[0] === 'Frequency_Hz') { const rows = lines.slice(1).map(l => l.split(',').map(Number)).filter(r => r.length === 2 && r.every(Number.isFinite)); return rows.length ? { kind: 'trace', x: rows.map(r => r[0]), y: rows.map(r => r[1]), unit: head[1].replace('Level_', '') } : null; }
  const vary = Object.keys(VARY).find(k => VARY[k].csv === head[1]);
  if (vary && head[2] === 'level_dbfs') { const rows = lines.slice(1).map(l => l.split(',')).filter(r => r.length >= 5 && r[2] !== ''); return rows.length ? { kind: 'steps', vary, x: rows.map(r => +r[1]), y: rows.map(r => +r[2]), snr: rows.map(r => r[4] === '' ? null : +r[4]), unit: 'dBFS' } : null; }
  if (head[0] === 'timestamp_iso' && head[1] === 'sweep_index') {      // many frames: their average
    const frames = new Map(); let unit = ''; for (const l of lines.slice(1)) { const c = l.split(','); if (c.length < 7) continue; unit = c[6]; if (!frames.has(c[1])) frames.set(c[1], { x: [], y: [] }); const f = frames.get(c[1]); f.x.push(+c[4]); f.y.push(+c[5]); }
    const all = [...frames.values()], first = all[0]; if (!first) return null; const same = all.filter(f => f.x.length === first.x.length && f.x[0] === first.x[0]), y = Float32Array.from(first.y); same.slice(1).forEach((f, i) => averageInto(y, f.y, i + 2));
    return { kind: 'trace', x: first.x, y: Array.from(y), unit, note: `the average of ${same.length} frames` };
  }
  return null;
}
/** Can they go over each other? → why not, or ''. */
export const apart = (a, b) => a.kind !== b.kind ? 'One is a trace and the other a run in steps.' : a.vary !== b.vary ? 'They stepped different things.' : a.unit !== b.unit ? `One is in ${a.unit}, the other in ${b.unit}.` : Math.max(a.x[0], b.x[0]) > Math.min(a.x.at(-1), b.x.at(-1)) && a.kind === 'trace' ? 'They have no frequencies in common.' : '';
/** Where both have a point: how much b is above a in the middle, and where it is most different. */
export function changed(a, b) {
  const d = [], far = a.x.length > 1 ? Math.abs(a.x[1] - a.x[0]) : 1, turned = b.x[0] > b.x.at(-1), bx = turned ? [...b.x].reverse() : b.x, by = turned ? [...b.y].reverse() : b.y;
  a.x.forEach((x, i) => { const j = nearestIndex(bx, x); if (Math.abs(bx[j] - x) <= far && a.y[i] != null && by[j] != null) d.push([by[j] - a.y[i], x]); });
  if (!d.length) return null; const mid = d.map(q => q[0]).sort((p, q) => p - q)[d.length >> 1], most = d.reduce((p, q) => Math.abs(q[0] - mid) > Math.abs(p[0] - mid) ? q : p);
  return { mid, most: most[0], at: most[1] };
}
