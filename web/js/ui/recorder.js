// recorder.js — timestamped logging of sweeps, with CSV export.
// Sweep mode (and the demo); IQ recordings are written by the bridge as SigMF.
// SPDX-License-Identifier: GPL-2.0-only

const iso = t => new Date(t).toISOString();

// All of it stays in this tab's memory, and an export needs several times as much.
export const MAX_POINTS = 10e6;

export function createRecorder() {
  const rec = { on: false, sweeps: [], points: 0, startedAt: null, onChange: null, onFull: null, get full() { return rec.points >= MAX_POINTS; } };

  rec.start = () => { rec.on = true; rec.startedAt = Date.now(); rec.onChange?.(); };
  rec.stop = () => { rec.on = false; rec.onChange?.(); };
  rec.clear = () => { rec.sweeps = []; rec.points = 0; rec.startedAt = null; rec.onChange?.(); };

  /** Call with every accepted sweep. Stores a copy. */
  rec.addSweep = sw => { if (!rec.on) return;
    const last = rec.sweeps.at(-1), same = last && last.pts === sw.pts && last.start === sw.start && last.stop === sw.stop;
    rec.sweeps.push({ t: sw.t || Date.now(), start: sw.start, stop: sw.stop, pts: sw.pts, method: sw.method, unit: sw.unit, f: same ? last.f : sw.f.slice(), dbm: sw.dbm.slice() });
    rec.points += sw.pts;
    if (rec.full) { rec.stop(); rec.onFull?.(); } else rec.onChange?.();
  };

  /** Rough memory estimate for the status line. */
  rec.bytes = () => rec.points * 4;

  // ---- exports ---------------------------------------------------------------
  /** Long format: one row per (sweep, point). Easy to load in pandas / Excel. */
  rec.sweepsCsv = () => {
    const rows = ['timestamp_iso,sweep_index,sweep_t_ms,mode,freq_hz,level,unit\n'];
    rec.sweeps.forEach((s, k) => { const ts = iso(s.t); let text = ''; for (let i = 0; i < s.pts; i++) text += `${ts},${k},${s.t},${s.method},${s.f[i]},${s.dbm[i].toFixed(2)},${s.unit}\n`; rows.push(text); });
    return new Blob(rows, { type: 'text/csv' });       // one part per sweep: together they can be too long for a string
  };

  /**
   * Waterfall matrix: one row per sweep, one column per frequency, levels in the unit named in the first line.
   * Only sweeps with the same frequency grid as the first are included (the
   * others are counted in the first comment line), so the matrix is rectangular.
   */
  rec.waterfallCsv = () => {
    if (!rec.sweeps.length) return new Blob([''], { type: 'text/csv' });
    const ref = rec.sweeps[0];
    const same = s => s.pts === ref.pts && s.start === ref.start && s.stop === ref.stop;
    const kept = rec.sweeps.filter(same), skipped = rec.sweeps.length - kept.length;
    const rows = [`# hackrf-web waterfall: level ${ref.unit}, ${kept.length} sweeps, ${ref.pts} points, ${ref.start} – ${ref.stop} Hz${skipped ? `; ${skipped} sweep(s) with a different grid omitted` : ''}\n`];
    rows.push('timestamp_iso,sweep_t_ms,' + Array.from(ref.f).join(',') + '\n');
    for (const s of kept) rows.push(`${iso(s.t)},${s.t},${Array.from(s.dbm, v => v.toFixed(2)).join(',')}\n`);
    return new Blob(rows, { type: 'text/csv' });
  };

  /** Everything, as JSON (sweeps as plain arrays). */
  rec.jsonBlob = meta => {
    const head = JSON.stringify({ tool: 'hackrf-web', kind: 'recording', ...meta, startedAt: rec.startedAt && iso(rec.startedAt) });
    const parts = [head.slice(0, -1) + ',"sweeps":['];
    rec.sweeps.forEach((s, k) => parts.push((k ? ',' : '') + JSON.stringify({ ...s, f: Array.from(s.f), dbm: Array.from(s.dbm) })));
    return new Blob([...parts, ']}'], { type: 'application/json' });
  };

  return rec;
}
