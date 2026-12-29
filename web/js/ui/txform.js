// txform.js — what can be sent: which fields each signal has, and what a page says about it.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHz, fmtHzExact } from '../sa.js';

/** Fields: [name of the parameter, label, type, value, min, max, step or choices, factor to Hz or seconds]. */
export const SIGNALS = {
  tone: { name: 'Steady tone', hint: 'One carrier, made by the HackRF tools themselves.', fields: [] },
  two_tone: { name: 'Two tones', hint: 'Shows whether an amplifier is linear: look for more lines beside the two.', fields: [['spacing', 'Apart (kHz)', 'number', 10, 0.01, 16000, 'any', 1e3]] },
  chirp: { name: 'Sweep (chirp)', hint: 'Goes up through the whole width, over and over. Shows what a filter or cable lets through.', fields: [['width', 'Width (kHz)', 'number', 100, 0.1, 16000, 'any', 1e3], ['period', 'Each takes (ms)', 'number', 10, 0.1, 2000, 'any', 1e-3]] },
  noise: { name: 'Noise', hint: 'The same level all over the width. It is the same noise each time.', fields: [['width', 'Width (kHz)', 'number', 100, 1, 16000, 'any', 1e3]] },
  fm: { name: 'FM with a tone', hint: 'Handhelds use 2.5 or 5 kHz of deviation, broadcast FM 75 kHz.', fields: [['tone', 'Tone (Hz)', 'number', 1000, 10, 100000, 'any', 1], ['deviation', 'Deviation (kHz)', 'number', 5, 0.01, 7000, 'any', 1e3]] },
  am: { name: 'AM with a tone', hint: 'Depth 0.5 means that the tone changes the carrier by half.', fields: [['tone', 'Tone (Hz)', 'number', 1000, 10, 100000, 'any', 1], ['depth', 'Depth (0 to 1)', 'number', 0.5, 0.01, 1, 'any', 1]] },
  digital: { name: 'Digital, known bits', hint: 'prbs9 and prbs15 are the usual test patterns, so a receiver can count its errors. Or type bits like 1011, or bytes like 0xA53C.', fields: [['modulation', 'Modulation', 'select', 'gfsk', null, null, [['ook', 'OOK (on and off)'], ['fsk', '2-FSK'], ['gfsk', 'GFSK'], ['msk', 'MSK'], ['bpsk', 'BPSK'], ['qpsk', 'QPSK'], ['qam16', '16-QAM']]], ['symbol_rate', 'Symbols (thousand/s)', 'number', 10, 0.1, 5000, 'any', 1e3], ['deviation', 'Deviation (kHz)', 'number', 5, 0.01, 5000, 'any', 1e3], ['pattern', 'Pattern', 'text', 'prbs9']] },
  morse: { name: 'Morse', hint: 'On and off, with soft edges. Hams use it to say who is sending.', fields: [['text', 'Text', 'text', 'TEST'], ['wpm', 'Words a minute', 'number', 15, 5, 40, 1, 1]] },
  file: { name: 'A recording', hint: 'From the recordings folder: yours, or any .iq file with its .sigmf-meta. Taking out the centre keeps the receiver\'s own spike from being sent.', fields: [['from', 'From (s)', 'number', 0, 0, 100000, 'any', 1], ['seconds', 'For (s)', 'number', 5, 0.01, 600, 'any', 1]] },
};
const clean = v => Number(v.toPrecision(12));
/** The parameters of tx.prepare, from the fields' values as typed. Throws an error that names the field. */
export function toParams(kind, values, common) {
  const out = {};
  for (const [name, label, type, , min, max, , unit] of SIGNALS[kind].fields) {
    if (type !== 'number') { out[name] = String(values[name] ?? '').trim(); if (!out[name]) throw new Error(`${label} is empty.`); continue; }
    if (name === 'deviation' && kind === 'digital' && !['fsk', 'gfsk'].includes(values.modulation)) continue;
    const v = parseFloat(values[name]); if (!(v >= min && v <= max)) throw new Error(`${label}: ${min} to ${max}.`); out[name] = clean(v * unit);
  }
  const how = { once: common.once, ...(!common.once && common.pause > 0 && { pause: common.pause }) };
  if (kind === 'file') { if (!common.file) throw new Error('Choose a recording first.'); return { file: common.file, ...out, remove_dc: common.remove_dc, ...(common.scale && { amplitude: common.amplitude }), ...how }; }
  return { signal: { kind, ...out, sample_rate: common.sample_rate, ...(common.offset && { offset: common.offset }) }, amplitude: common.amplitude, ...how };
}
const secs = s => s >= 1 ? `${+s.toFixed(1)} s` : `${+(s * 1000).toFixed(1)} ms`;
/** What tx.prepare made, in words. */
export function describe(d, freq) {
  const at = freq ? ` It goes from ${fmtHzExact(Math.round(freq + d.from))} to ${fmtHzExact(Math.round(freq + d.to))}.` : '', m = d.made;
  const real = { symbol_rate: v => `${+(v / 1e3).toFixed(3)} thousand symbols/s`, spacing: v => `${fmtHz(v)} apart` }, said = Object.entries(real).filter(([k]) => m[k]).map(([k, f]) => f(m[k]));
  return `${fmtHz(d.occupied)} wide (99% of the power).${at} ${d.once ? `Sent once, ${secs(d.seconds)}` : `${secs(d.seconds)} long${d.pause ? `, then ${secs(d.pause)} of silence` : ''}, over and over`}. ${said.length ? said.join(', ') + '. ' : ''}Highest value ${d.peak} of 127, ${d.mean_dbfs} dBFS on average.${d.clipped > 0.001 ? ` ${(100 * d.clipped).toFixed(1)}% is at the limit, so it was cut off when it was recorded or is too strong.` : ''}`;
}
/** '902-928, 433.05-434.79' ↔ [[lo, hi], …] in Hz. */
export const rangesText = list => list.map(([a, b]) => `${+(a / 1e6).toFixed(6)}-${+(b / 1e6).toFixed(6)}`).join(', ');
export function parseRanges(text) {
  return text.split(',').map(x => x.trim()).filter(Boolean).map(x => { const m = /^(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)(?:\s*MHz)?$/i.exec(x); if (!m || !(+m[1] >= 1 && +m[1] < +m[2] && +m[2] <= 6000)) throw new Error(`“${x}” is not a range in MHz like 902-928.`); return [Math.round(m[1] * 1e6), Math.round(m[2] * 1e6)]; });
}
/** Why the limits don't allow this, or ''. The bridge checks again; this is to say it sooner. */
export function forbidden(l, lo, hi) {
  if (!l) return ''; const p = (l.protected || []).find(([a, b]) => lo < b && hi > a); if (p) return `${rangesText([p])} MHz is in use for ${p[2]}.`;
  for (const set of [l.bridge, l]) if (set?.ranges?.length && !set.ranges.some(([a, b]) => a <= lo && hi <= b)) return `Your limits allow only ${rangesText(set.ranges)} MHz.`; return '';
}
