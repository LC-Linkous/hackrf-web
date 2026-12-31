// txform.js — what can be sent: the fields of each signal, what it is good for, and what the numbers mean.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHz, ratioDb } from '../sa.js';

const N = 'number', MODS = [['ook', 'OOK (on and off)'], ['fsk', '2-FSK'], ['gfsk', 'GFSK'], ['msk', 'MSK'], ['bpsk', 'BPSK'], ['qpsk', 'QPSK'], ['qam16', '16-QAM']];
const SYMBOLS = ['symbol_rate', 'Symbol rate (kBd)', N, 10, 0.1, 5000, 1e3], DEVIATION = ['deviation', 'Deviation (kHz)', N, 5, 0.01, 7000, 1e3], PATTERN = ['pattern', 'Pattern', 'text', 'prbs9'];
const TONE = ['tone', 'Tone (Hz)', N, 1000, 10, 100000, 1], DEPTH = ['depth', 'Depth (0 to 1)', N, 0.5, 0.01, 1, 1], WIDTH = ['width', 'Width (kHz)', N, 100, 1, 16000, 1e3];
/** Fields: [name of the parameter, label, type, value, min, max, factor to Hz or seconds], or for a select its choices after the value. */
export const SIGNALS = {
  tone: { name: 'Carrier', use: 'An unmodulated carrier. Shows frequency offset, level and the loss of a cable or attenuator.', fields: [] },
  fm: { name: 'Narrow FM', use: 'FM with a steady tone, for a receiver\'s audio, squelch and deviation. Handhelds use 2.5 or 5 kHz of deviation, broadcast FM 75 kHz.', fields: [TONE, ['deviation', 'Deviation (kHz)', N, 2.5, 0.01, 7000, 1e3]] },
  am: { name: 'AM', use: 'AM with a steady tone, for a receiver\'s audio and gain control.', fields: [TONE, DEPTH] },
  digital: { name: 'GFSK, PRBS9', use: 'A known bit sequence, for bit error rates. PRBS9 and PRBS15 are the usual test patterns; bits like 1011 or bytes like 0xA53C work, too.', fields: [SYMBOLS, DEVIATION, PATTERN] },
  chirp: { name: 'Sweep', use: 'A carrier that moves linearly from start to stop and repeats. Shows the frequency response of a filter, cable, amplifier or antenna between transmitter and receiver.', fields: [['start', 'Start (MHz)', N, 430, 1, 6000, 1e6], ['stop', 'Stop (MHz)', N, 440, 1, 6000, 1e6], ['period', 'Sweep time (ms)', N, 10, 0.1, 2000, 1e-3]] },
  two_tone: { name: 'Two tones', use: 'Two carriers of equal level. An amplifier that is not linear adds more lines beside them.', fields: [['spacing', 'Apart (kHz)', N, 10, 0.01, 16000, 1e3]] },
  morse: { name: 'Morse', use: 'A keyed carrier with soft edges, for station identification and CW receivers.', fields: [['text', 'Text', 'text', 'TEST'], ['wpm', 'Words a minute', N, 15, 5, 40, 1]] },
  file: { name: 'Recording', use: 'A file from the recordings folder, or a part of it. It carries everything that was in the span, including other people\'s transmissions.', fields: [['from', 'From (s)', N, 0, 0, 100000, 1], ['seconds', 'Length (s)', N, 5, 0.01, 600, 1]] },
  custom: { name: 'Custom', use: 'Any modulation the bridge can make, with all its parameters.', fields: [['modulation', 'Modulation', 'select', 'qpsk', [...MODS, ['noise', 'Noise'], ['fm', 'FM with a tone'], ['am', 'AM with a tone']]], SYMBOLS, DEVIATION, PATTERN, WIDTH, TONE, DEPTH] },
};
/** Which fields count with what is chosen. */
export function fieldsOf(kind, modulation) {
  const all = SIGNALS[kind].fields; if (kind !== 'custom') return all;
  const use = modulation === 'noise' ? ['width'] : modulation === 'fm' ? ['tone', 'deviation'] : modulation === 'am' ? ['tone', 'depth'] : ['symbol_rate', 'pattern', ...(['fsk', 'gfsk'].includes(modulation) ? ['deviation'] : [])];
  return all.filter(([name]) => name === 'modulation' || use.includes(name));
}
const RATES = [2e6, 4e6, 8e6, 10e6, 20e6], USABLE = 0.8;           // the part of the sample rate that a signal may fill
export const WIDEST = USABLE * RATES.at(-1);
const clean = v => Number(v.toPrecision(12));
/** Roughly how wide it is, to choose a sample rate; and the lowest rate that its symbols need. */
function needs(kind, v) {
  if (kind === 'chirp' || kind === 'noise') return [v.width, 0]; if (kind === 'two_tone') return [v.spacing, 0];
  if (kind === 'fm') return [2 * (v.deviation + v.tone), v.deviation / 0.35]; if (kind === 'digital') return [2 * (v.deviation || 0) + 2 * v.symbol_rate, 4 * v.symbol_rate];
  return [2 * (v.tone || 0), 0];
}
/**
 * What the fields ask for: { freq, params }. params is what tx.prepare takes, null for a carrier.
 * common: { freq (Hz), once, pause (s), amplitude, sample_rate (0: chosen to fit), offset (Hz), file, remove_dc, scale }.
 * Throws an error that names the field.
 */
export function plan(kind, values, common) {
  const v = {};
  for (const [name, label, type, , min, max, unit] of fieldsOf(kind, values.modulation)) {
    if (type !== N) { v[name] = String(values[name] ?? '').trim(); if (!v[name]) throw new Error(`${label} is empty.`); continue; }
    const x = parseFloat(values[name]); if (!(x >= min && x <= max)) throw new Error(`${label}: ${min} to ${max}.`); v[name] = clean(x * unit);
  }
  let freq = common.freq, offset = common.offset || 0, make = kind;
  if (kind === 'chirp') {
    if (!(v.start < v.stop)) throw new Error('Start must be below stop.'); if (v.stop - v.start > WIDEST) throw new Error(`A sweep can be ${WIDEST / 1e6} MHz wide at most.`);
    freq = Math.round((v.start + v.stop) / 2); v.width = clean(v.stop - v.start); offset = 0; delete v.start; delete v.stop; if (v.width < 100) throw new Error('Start and stop are too close together.');
  }
  if (!(freq >= 1e6 && freq <= 6e9)) throw new Error('Frequency: 1 to 6000 MHz.');
  if (kind === 'tone') return { freq, params: null };
  const how = { once: !!common.once, ...(!common.once && common.pause > 0 && { pause: common.pause }) };
  if (kind === 'file') { if (!common.file) throw new Error('Choose a recording.'); return { freq, params: { file: common.file, ...v, remove_dc: !!common.remove_dc, ...(common.scale && { amplitude: common.amplitude }), ...how } }; }
  if (kind === 'digital') v.modulation = 'gfsk';
  if (kind === 'custom') { if (['noise', 'fm', 'am'].includes(v.modulation)) { make = v.modulation; delete v.modulation; } else make = 'digital'; }
  const [wide, least] = needs(make, v), rate = common.sample_rate || RATES.find(r => r * USABLE >= wide + 2 * Math.abs(offset) && r >= least);
  if (!rate || wide > rate * USABLE || least > rate) throw new Error(`That is too wide for ${rate ? fmtHz(rate) : '20 MHz'} of sample rate.`);
  if (Math.abs(offset) > 0.4 * rate) throw new Error(`At this sample rate the offset can be ${0.4 * rate / 1e3} kHz at most.`);
  return { freq, params: { signal: { kind: make, ...v, sample_rate: rate, ...(offset && { offset }) }, amplitude: common.amplitude, ...how } };
}
const mhz = f => `${+(f / 1e6).toFixed(6)} MHz`, secs = s => s >= 1 ? `${+s.toFixed(1)} s` : `${+(s * 1000).toFixed(1)} ms`;
/** Where it is on the air: the exact edges of a sweep, or what the bridge measured. null while that is not known. */
export function span({ freq, params }, ready) {
  const s = params?.signal; if (!params) return [freq, freq];
  if (s?.kind === 'chirp') return [freq - s.width / 2, freq + s.width / 2]; return ready ? [freq + ready.from, freq + ready.to] : null;
}
/** The numbers for the Output card: [name, value, is it a warning?]. */
export function numbers(p, ready, level) {
  const at = span(p, ready), s = p.params?.signal, out = [];
  out.push(at && at[0] !== at[1] ? ['Range', `${(at[0] / 1e6).toFixed(3)} to ${(at[1] / 1e6).toFixed(3)} MHz`] : ['Frequency', mhz(p.freq)]);
  if (ready) out.push(['Occupied', s?.kind === 'chirp' ? fmtHz(s.width) : `${ready.occupied < 8 * ready.sample_rate / 1024 ? 'up to ' : ''}${fmtHz(ready.occupied)}`]);
  if (s?.kind === 'chirp' && !p.params.once) out.push(['Rate', `${+(1 / (s.period + (p.params.pause || 0))).toPrecision(3)} sweeps/s`]);
  else if (ready && (ready.once || ready.pause)) out.push(['Length', `${secs(ready.seconds)}${ready.pause ? `, then ${secs(ready.pause)} pause` : ''}`]);
  out.push(['Gain', `VGA ${level.txvga} dB, amplifier ${level.amp ? 'on' : 'off'}`], ['Peak', `${ready ? ready.peak : level.amplitude} of 127`]);
  if (ready?.clipped > 0.001) out.push(['Clipped', `${(100 * ready.clipped).toFixed(1)}% of the samples`, true]);
  return out;
}
/** What a receiver shows, if all is well. */
export function onReceiver({ freq, params }) {
  const s = params?.signal, f = mhz(freq + (s?.offset || 0));
  if (!params) return `One line at ${f}. Its offset is the difference between the two clocks, its level shows the loss in between.`;
  if (params.file) return `What was recorded, centred on ${f}.`;
  if (s.kind === 'chirp') { const wide = [2, 4, 8, 10, 12.5, 16, 20].find(r => r * 1e6 >= 1.2 * s.width) || 20; return `IQ at ${f}, ${wide} MHz or more, with Max hold. A flat top from edge to edge is a flat response; slopes and notches belong to what is in between. The thin line in the middle is the HackRF's own carrier.`; }
  if (s.kind === 'two_tone') return `Two lines, ${fmtHz(s.spacing)} apart. Third-order products show ${fmtHz(s.spacing)} outside the pair.`;
  if (s.kind === 'fm') return `Listen at ${f}, ${s.deviation > 25e3 ? 'FM radio' : 'Narrow FM'}: a ${s.tone} Hz tone.`;
  if (s.kind === 'am') return `Listen at ${f}, AM: a ${s.tone} Hz tone. In the spectrum, a carrier with a line ${fmtHz(s.tone)} to each side, ${Math.round(-ratioDb(s.depth / 2))} dB lower.`;
  if (s.kind === 'morse') return `A keyed carrier at ${f}. To hear it, listen with Upper sideband 700 Hz below.`;
  if (s.kind === 'noise') return `A flat level, ${fmtHz(s.width)} wide.`;
  const eye = { fsk: 'frequency', gfsk: 'frequency', msk: 'frequency', ook: 'strength' }[s.modulation], rate = `${+(s.symbol_rate / 1e3).toFixed(3)} kBd`;
  return eye ? `The Eye view at ${f}, by ${eye}: an open eye at ${rate}. Compare the bits with the pattern.` : `${rate} at ${f}. This page has no demodulator for it.`;
}
/** The names under which the bridge logs what was sent. */
export const sentName = s => ({ tone: 'Carrier', recording: 'Recording', chirp: 'Sweep', two_tone: 'Two tones', noise: 'Noise', fm: 'FM', am: 'AM', morse: 'Morse' }[s.kind] || MODS.find(([k]) => k === s.modulation)?.[1].replace(/ \(.*/, '') || s.kind);

/** The most that a HackRF One sends there, in dBm, from its documentation; and what its input stands. */
export const mostOut = f => f <= 2740e6 ? 15 : f <= 4000e6 ? 5 : 0;
export const INPUT_RATING = -5;

/** '902-928, 433.05-434.79' ↔ [[lo, hi], …] in Hz. */
export const rangesText = list => list.map(([a, b]) => `${+(a / 1e6).toFixed(6)}-${+(b / 1e6).toFixed(6)}`).join(', ');
/** Why the limits don't allow this, or ''. The bridge checks again; this is to say it sooner. */
export function forbidden(l, lo, hi) {
  if (!l) return ''; const p = (l.protected || []).find(([a, b]) => lo < b && hi > a); if (p) return `${rangesText([p])} MHz is protected: ${p[2]}.`;
  for (const [set, whose] of [[l.bridge, 'bridge/.env allows'], [l, 'The limits allow']]) if (set?.ranges?.length && !set.ranges.some(([a, b]) => a <= lo && hi <= b)) return `${whose} ${rangesText(set.ranges)} MHz.`; return '';
}
/** The same for the level and the time. */
export function tooMuch(l, { txvga, amp, seconds }) {
  if (!l) return ''; const both = [l.bridge, l].filter(Boolean), vga = Math.min(...both.map(x => x.max_txvga)), most = Math.min(...both.map(x => x.max_seconds));
  return txvga > vga ? `The limits allow ${vga} dB of TX VGA.` : amp && both.some(x => !x.amp) ? 'The limits rule out the RF amplifier.' : seconds > most ? `The limits allow ${most} s.` : '';
}
