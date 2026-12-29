// level.js — from the bridge's dBFS to dBm at the antenna port, once a known signal has said
// how the two belong together. Good to a few dB, near the frequency it was done at.
// SPDX-License-Identifier: GPL-2.0-only

/** The board's gain while this frame was made, in dB; null if that isn't known. */
export const gainOf = s => s?.lna == null || s.vga == null ? null : s.lna + s.vga + (s.amp ? 14 : 0);
/** cal: from calibrate(), or null. The frame as it is, or a copy in dBm. */
export function inDbm(sw, cal) {
  const gain = gainOf(sw.settings); if (!cal || sw.mode !== 'iq' || gain == null) return sw;
  const add = cal.k - gain; return { ...sw, dbm: sw.dbm.map(v => v + add), unit: 'dBm', added: add };
}
/** sw: a frame with a signal at bin i that is known to be `dbm` strong. */
export function calibrate(sw, i, dbm, now) {
  const gain = gainOf(sw.settings); if (sw.mode !== 'iq' || gain == null) return null;
  let top = -Infinity; for (let k = Math.max(0, i - 3); k <= Math.min(sw.pts - 1, i + 3); k++) top = Math.max(top, sw.dbm[k]);
  return { k: dbm - (top - (sw.added || 0)) + gain, freq: Math.round(sw.f[i]), dbm, t: now };
}
