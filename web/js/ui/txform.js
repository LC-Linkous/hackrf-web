// txform.js — what can be sent: the fields of each signal, what it is good for, and what the numbers mean.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHz, ratioDb } from '../sa.js';

const N = 'number', LEVEL = 'By level', FREQ = 'By frequency', PHASE = 'By phase', BOTH = 'By level and phase', OTHER = 'Other shapes';
/** The bridge's name, what it is called, its group in the list. */
const MODS = [['ook', 'OOK (on and off)', LEVEL], ['ask4', '4-ASK', LEVEL], ['fsk', '2-FSK', FREQ], ['fsk4', '4-FSK', FREQ], ['gfsk', 'GFSK', FREQ], ['msk', 'MSK', FREQ], ['gmsk', 'GMSK (BT 0.3)', FREQ],
  ['bpsk', 'BPSK', PHASE], ['dbpsk', 'DBPSK', PHASE], ['qpsk', 'QPSK', PHASE], ['dqpsk', 'DQPSK', PHASE], ['pi4dqpsk', 'π/4-DQPSK', PHASE], ['oqpsk', 'OQPSK', PHASE], ['psk8', '8-PSK', PHASE], ['qam16', '16-QAM', BOTH], ['qam64', '64-QAM', BOTH], ['qam256', '256-QAM', BOTH]];
const SHIFTED = ['fsk', 'fsk4', 'gfsk'], SHAPED = MODS.filter(m => m[2] === PHASE || m[2] === BOTH).map(m => m[0]);
const SYMBOLS = ['symbol_rate', 'Symbol rate (kBd)', N, 10, 0.1, 5000, 1e3], DEVIATION = ['deviation', 'Deviation (kHz)', N, 5, 0.01, 7000, 1e3], PATTERN = ['pattern', 'Pattern', 'text', 'prbs9'];
const TONE = ['tone', 'Tone (Hz)', N, 1000, 10, 100000, 1], DEPTH = ['depth', 'Depth (0 to 1)', N, 0.5, 0.01, 1, 1], WIDTH = ['width', 'Width (kHz)', N, 100, 1, 16000, 1e3];
const EVERY = s => ['every', 'Repeats every (s)', N, s, 0.1, 10, 1], APART = ['spacing', 'Apart (kHz)', N, 10, 0.01, 16000, 1e3], CARRIERS = ['carriers', 'Carriers', N, 12, 2, 200, 1];
const BLE = { 37: 2402e6, 38: 2426e6, 39: 2480e6 };
/** These come from the bridge with a sample rate of their own. */
const SPEAKS = ['stereo', 'aprs', 'lora', 'ble'];
/** Fields: [name of the parameter, label, type, value, min, max, factor to Hz or seconds], or for a select its choices after the value. */
export const SIGNALS = {
  tone: { name: 'Carrier', use: 'An unmodulated carrier. Shows frequency offset, level and the loss of a cable or attenuator.', fields: [] },
  fm: { name: 'Narrow FM', use: 'FM with a steady tone, for a receiver\'s audio, squelch and deviation. Handhelds use 2.5 or 5 kHz of deviation, broadcast FM 75 kHz.', fields: [TONE, ['deviation', 'Deviation (kHz)', N, 2.5, 0.01, 7000, 1e3]] },
  am: { name: 'AM', use: 'AM with a steady tone, for a receiver\'s audio and gain control.', fields: [TONE, DEPTH] },
  digital: { name: 'GFSK, PRBS9', use: 'A known bit sequence, for bit error rates. PRBS9 and PRBS15 are the usual test patterns; bits like 1011 or bytes like 0xA53C work, too.', fields: [SYMBOLS, DEVIATION, PATTERN] },
  chirp: { name: 'Sweep', use: 'A carrier that moves linearly from start to stop and repeats. Shows the frequency response of a filter, cable, amplifier or antenna between transmitter and receiver.', fields: [['start', 'Start (MHz)', N, 430, 1, 6000, 1e6], ['stop', 'Stop (MHz)', N, 440, 1, 6000, 1e6], ['period', 'Sweep time (ms)', N, 10, 0.1, 2000, 1e-3]] },
  two_tone: { name: 'Two tones', use: 'Two carriers of equal level. An amplifier that is not linear adds more lines beside them.', fields: [['spacing', 'Apart (kHz)', N, 10, 0.01, 16000, 1e3]] },
  morse: { name: 'Morse', use: 'A keyed carrier with soft edges, for station identification and CW receivers.', fields: [['text', 'Text', 'text', 'TEST'], ['wpm', 'Words a minute', N, 15, 5, 40, 1]] },
  stereo: { name: 'FM station', use: 'Broadcast FM in stereo: a tone on the left, another on the right, a station name and a text (RDS). For FM radios, stereo decoders and car radios on the bench.', fields: [['name', 'Station name', 'text', 'TEST'], ['text', 'Text', 'text', 'hackrf-web test signal'], ['left', 'Left (Hz)', N, 1000, 30, 15000, 1], ['right', 'Right (Hz)', N, 400, 30, 15000, 1]] },
  aprs: { name: 'APRS packet', tile: 'APRS', use: 'A status text in an amateur radio packet (AX.25, 1200 baud). It asks no repeater to pass it on. On the amateur bands it takes a licence, and your own call sign.', fields: [['call', 'Call sign', 'text', 'N0CALL'], ['text', 'Text', 'text', 'Test'], EVERY(2)] },
  lora: { name: 'LoRa packet', tile: 'LoRa', use: 'Plain text in a LoRa packet of no network, for receivers and for trying out range and spreading factors.', fields: [['text', 'Text', 'text', 'Hello from hackrf-web'], ['sf', 'Spreading factor', N, 9, 7, 12, 1], ['width', 'Bandwidth', 'select', '125', [['125', '125 kHz'], ['250', '250 kHz'], ['500', '500 kHz']]], EVERY(2)] },
  ble: { name: 'Bluetooth name', tile: 'Bluetooth', use: 'A Bluetooth Low Energy advertisement with a name in it. Phones and scanners nearby list it; nothing can connect to it.', fields: [['text', 'Name', 'text', 'hackrf-web'], ['channel', 'Channel', 'select', '37', [['37', '37 (2402 MHz)'], ['38', '38 (2426 MHz)'], ['39', '39 (2480 MHz)']]], EVERY(0.2)] },
  sound: { name: 'Sound', use: 'A WAV file from the recordings folder as a voice channel carries it: narrow FM, broadcast FM, AM or single sideband. Many receivers open their squelch only for a CTCSS tone.', fields: [['mode', 'Mode', 'select', 'nfm', [['nfm', 'Narrow FM'], ['fm', 'FM radio'], ['am', 'AM'], ['usb', 'Upper sideband'], ['lsb', 'Lower sideband']]], ['ctcss', 'CTCSS (Hz), or empty', N, '', 60, 260, 1, true], ['from', 'From (s)', N, 0, 0, 100000, 1], ['seconds', 'Length (s)', N, 10, 0.1, 60, 1]] },
  file: { name: 'Recording', use: 'A file from the recordings folder, or a part of it. It carries everything that was in the span, including other people\'s transmissions.', fields: [['from', 'From (s)', N, 0, 0, 100000, 1], ['seconds', 'Length (s)', N, 5, 0.01, 600, 1]] },
  custom: { name: 'Custom', use: 'Any modulation the bridge can make, with all its parameters.', fields: [['modulation', 'Type', 'select', 'qpsk', [...MODS, ['ofdm', 'OFDM', OTHER], ['noise', 'Noise', OTHER], ['comb', 'Comb of carriers', OTHER], ['pulse', 'Pulses', OTHER], ['fm', 'FM with a tone', OTHER], ['am', 'AM with a tone', OTHER]]], SYMBOLS, DEVIATION, ['rolloff', 'Roll-off (0.05 to 1)', N, 0.35, 0.05, 1, 1], PATTERN,
    WIDTH, ['notch', 'Notch (kHz)', N, 0, 0, 12000, 1e3], CARRIERS, APART, ['sub', 'On each carrier', 'select', 'qpsk', [['qpsk', 'QPSK'], ['qam16', '16-QAM'], ['qam64', '64-QAM']]], ['length', 'Pulse length (µs)', N, 100, 1, 500000, 1e-6], ['period', 'Every (ms)', N, 10, 0.01, 2000, 1e-3], TONE, DEPTH] },
};
/** Which fields count with what is chosen. */
export function fieldsOf(kind, modulation, mode = 'nfm') {
  const all = SIGNALS[kind].fields; if (kind === 'sound') return all.filter(([name]) => name !== 'ctcss' || mode === 'nfm'); if (kind !== 'custom') return all;
  const use = { noise: ['width', 'notch'], comb: ['carriers', 'spacing'], pulse: ['length', 'period'], ofdm: ['width', 'carriers', 'sub'] }[modulation] || (modulation === 'fm' ? ['tone', 'deviation'] : modulation === 'am' ? ['tone', 'depth'] : ['symbol_rate', 'pattern', ...(SHIFTED.includes(modulation) ? ['deviation'] : []), ...(SHAPED.includes(modulation) ? ['rolloff'] : [])]);
  return all.filter(([name]) => name === 'modulation' || use.includes(name));
}
const RATES = [2e6, 4e6, 8e6, 10e6, 20e6], USABLE = 0.8;           // the part of the sample rate that a signal may fill
export const WIDEST = USABLE * RATES.at(-1);
const clean = v => Number(v.toPrecision(12));
/** Roughly how wide it is, to choose a sample rate; and the lowest rate that its symbols need. */
function needs(kind, v) {
  if (['chirp', 'noise', 'ofdm'].includes(kind)) return [v.width, 0]; if (kind === 'comb') return [v.spacing * (v.carriers - 1), 0]; if (kind === 'pulse') return [Math.min(4 / v.length, WIDEST), 0]; if (kind === 'two_tone') return [v.spacing, 0];
  if (kind === 'fm') return [2 * (v.deviation + v.tone), v.deviation / 0.35]; if (kind === 'digital') return [2 * (v.deviation || 0) + 2 * v.symbol_rate, 4 * v.symbol_rate];
  return [2 * (v.tone || 0), 0];
}
/** A HackRF takes any rate: one with a whole, even number of samples for each symbol, or the symbol rate would be another. */
const whole = (rate, symbols) => { if (!rate) return rate; const r = Math.round(2 * Math.ceil(rate / symbols / 2 - 1e-9) * symbols); return r <= 20e6 ? r : rate; };
/**
 * What the fields ask for: { freq, params }. params is what tx.prepare takes, null for a carrier.
 * common: { freq (Hz), once, pause (s), amplitude, sample_rate (0: chosen to fit), offset (Hz), file, remove_dc, scale, sound, fade (s),
 * channel: { offset, width } in Hz, to send only that of a recording, impair: { snr, cfo, … } to add bad conditions }.
 * Throws an error that names the field.
 */
export function plan(kind, values, common) {
  const v = {};
  for (const [name, label, type, , min, max, unit, mayBeEmpty] of fieldsOf(kind, values.modulation, values.mode)) {
    if (type !== N) { v[name] = String(values[name] ?? '').trim(); if (!v[name]) throw new Error(`${label} is empty.`); continue; }
    if (mayBeEmpty && !String(values[name] ?? '').trim()) continue; const x = parseFloat(values[name]); if (!(x >= min && x <= max)) throw new Error(`${label}: ${min} to ${max}.`); v[name] = clean(x * unit);
  }
  if (kind === 'ble') common = { ...common, freq: BLE[v.channel] };
  let freq = common.freq, offset = common.offset || 0, make = kind;
  if (kind === 'chirp') {
    if (!(v.start < v.stop)) throw new Error('Start must be below stop.'); if (v.stop - v.start > WIDEST) throw new Error(`A sweep can be ${WIDEST / 1e6} MHz wide at most.`);
    freq = Math.round((v.start + v.stop) / 2); v.width = clean(v.stop - v.start); offset = 0; delete v.start; delete v.stop; if (v.width < 100) throw new Error('Start and stop are too close together.');
  }
  if (!(freq >= 1e6 && freq <= 6e9)) throw new Error('Frequency: 1 to 6000 MHz.');
  if (kind === 'tone') return { freq, params: null };
  const how = { once: !!common.once, ...(!common.once && common.pause > 0 && { pause: common.pause }), ...(common.impair && Object.keys(common.impair).length && { impair: common.impair }) }, fade = common.fade > 0 && { fade: common.fade };
  if (kind === 'file') { if (!common.file) throw new Error('Choose a recording.'); return { freq, params: { file: common.file, ...v, remove_dc: !!common.remove_dc, ...(common.channel && { channel: { ...common.channel, to: offset } }), ...(common.scale && { amplitude: common.amplitude }), ...fade, ...how } }; }
  if (kind === 'sound') { if (!common.sound) throw new Error('Choose a WAV file. Put it into the recordings folder first.'); return { freq, params: { sound: common.sound, ...v, amplitude: common.amplitude, ...fade, ...how } }; }
  if (SPEAKS.includes(kind)) {
    if (kind === 'lora') v.width = +v.width * 1e3; if (kind === 'ble') v.channel = +v.channel; if (kind === 'aprs') v.call = v.call.toUpperCase();
    if (Math.abs(offset) > 700e3) throw new Error('The offset can be 700 kHz at most.'); return { freq, params: { signal: { kind, ...v, ...(offset && { offset }) }, amplitude: common.amplitude, ...how } };
  }
  if (kind === 'digital') v.modulation = 'gfsk';
  if (kind === 'custom') { if (MODS.some(m => m[0] === v.modulation)) make = 'digital'; else { make = v.modulation; delete v.modulation; if (make === 'ofdm') { v.modulation = v.sub; delete v.sub; } if (!v.notch) delete v.notch; } }
  const [wide, least] = needs(make, v), fit = common.sample_rate ? 0 : RATES.find(r => r * USABLE >= wide + 2 * Math.abs(offset) && r >= least), rate = common.sample_rate || (make === 'digital' ? whole(fit, v.symbol_rate) : fit);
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
/** How the tiles are sorted. */
export const GROUPS = [['Test signals', ['tone', 'fm', 'am', 'digital', 'chirp', 'two_tone']], ['Content', ['morse', 'stereo', 'aprs', 'lora', 'ble', 'sound']], ['Your own', ['file', 'custom']]];
/** What to call the fields of a kind. */
export const PART = { digital: 'Modulation', custom: 'Modulation', chirp: 'Sweep', file: 'Which part', sound: 'How it is sent', two_tone: 'Tones', fm: 'Modulation', am: 'Modulation' };
/** A signal in a sequence, for its row: { name, more, at (MHz), level }. */
export function describe({ prepare: q, freq, txvga, amp }) {
  const s = q.signal, m = f => `${+(f / 1e6).toFixed(5)}`, i = q.impair, more = []; let name;
  if (q.file) { name = 'Recording'; more.push(q.file); if (q.channel) more.push(`one channel, ${fmtHz(q.channel.width)}`); } else if (q.sound) { name = 'Sound'; more.push(q.sound); }
  else { name = sentName(s); if (s.symbol_rate) more.push(`${+(s.symbol_rate / 1e3).toFixed(3)} kBd`); if (s.kind === 'chirp') more.push(`${+(s.period * 1e3).toPrecision(4)} ms`); if (s.tone) more.push(`${s.tone} Hz tone`); if (s.text) more.push(`“${s.text}”`); if (s.spacing) more.push(`${fmtHz(s.spacing)} apart`); }
  if (i) more.push(i.snr != null ? `S/N ${i.snr} dB` : 'bad conditions'); return { name, more: more.join(', '), at: s?.kind === 'chirp' ? `${m(freq - s.width / 2)} to ${m(freq + s.width / 2)}` : m(freq + (s?.offset || q.channel?.to || 0)), level: `VGA ${txvga}${amp ? ' + amplifier' : ''}${q.amplitude == null ? '' : `, DAC ${q.amplitude}`}` };
}
/** The numbers for the Check and send card: [name, value, is it a warning?]. */
export function numbers(p, ready, level) {
  const at = span(p, ready), s = p.params?.signal, out = [];
  out.push(at && at[0] !== at[1] ? ['Range', `${(at[0] / 1e6).toFixed(3)} to ${(at[1] / 1e6).toFixed(3)} MHz`] : ['Frequency', mhz(p.freq)]);
  if (ready) out.push(['Occupied', s?.kind === 'chirp' ? fmtHz(s.width) : `${ready.occupied < 8 * ready.sample_rate / 1024 ? 'up to ' : ''}${fmtHz(ready.occupied)}`]);
  if (s?.kind === 'chirp' && !p.params.once) out.push(['Rate', `${+(1 / (s.period + (p.params.pause || 0))).toPrecision(3)} sweeps/s`]);
  else if (ready && (ready.once || ready.pause)) out.push(['Length', `${secs(ready.seconds)}${ready.pause ? `, then ${secs(ready.pause)} pause` : ''}`]);
  out.push(['Gain', `VGA ${level.txvga} dB, amplifier ${level.amp ? 'on' : 'off'}`], ['Peak', `${ready ? ready.peak : level.amplitude} of 127`]);
  const got = ready?.made?.symbol_rate, asked = s?.symbol_rate; if (got && asked && Math.abs(got / asked - 1) > 1e-3) out.push(['Symbol rate', `${+(got / 1e3).toFixed(3)} kBd: ${+(asked / 1e3).toFixed(3)} does not fit the sample rate`, true]);
  if (ready?.crest > 0) out.push(['Crest factor', `${ready.crest} dB`]);
  if (ready?.clipped > 0.001) out.push(['Clipped', `${(100 * ready.clipped).toFixed(1)}% of the samples`, true]);
  return out;
}
/** What a receiver shows, if all is well. */
export function onReceiver({ freq, params }) {
  const s = params?.signal, f = mhz(freq + (s?.offset || 0));
  if (!params) return `One line at ${f}. Its offset is the difference between the two clocks, its level shows the loss in between.`;
  if (params.file) return params.channel ? `That channel of the recording, at ${mhz(freq + params.channel.to)}, and nothing of what was beside it.` : `What was recorded, centred on ${f}.`;
  if (params.sound) return `Listen at ${f}, ${{ nfm: 'Narrow FM', fm: 'FM radio', am: 'AM', usb: 'Upper sideband', lsb: 'Lower sideband' }[params.mode]}.`;
  if (s.kind === 'stereo') return `Listen at ${f}, FM radio, in stereo: ${s.left} Hz on the left, ${s.right} Hz on the right, and the name ${s.name}.`;
  if (s.kind === 'aprs') return `Monitor, Amateur radio (APRS), at ${f}: a status from ${s.call}.`; if (s.kind === 'lora') return `Monitor, LoRa, at ${f} with ${s.width / 1e3} kHz: “${s.text}”, SF${s.sf}.`;
  if (s.kind === 'ble') return `Monitor, Bluetooth, channel ${s.channel}: “${s.text}”.`; if (s.kind === 'carrier') return `One line at ${f}.`;
  if (s.kind === 'comb') return `${s.carriers} lines of equal level, ${fmtHz(s.spacing)} apart, around ${f}.`; if (s.kind === 'ofdm') return `A flat block, ${fmtHz(s.width)} wide, from ${s.carriers} carriers. This page has no demodulator for it.`;
  if (s.kind === 'pulse') return `Pulses at ${f}, ${+(1 / s.period).toPrecision(3)} a second. Monitor, All bursts, times them.`;
  if (s.kind === 'chirp') { const wide = [2, 4, 8, 10, 12.5, 16, 20].find(r => r * 1e6 >= 1.2 * s.width) || 20; return `IQ at ${f}, ${wide} MHz or more, with Max hold. A flat top from edge to edge is a flat response; slopes and notches belong to what is in between. The thin line in the middle is the HackRF's own carrier.`; }
  if (s.kind === 'two_tone') return `Two lines, ${fmtHz(s.spacing)} apart. Third-order products show ${fmtHz(s.spacing)} outside the pair.`;
  if (s.kind === 'fm') return `Listen at ${f}, ${s.deviation > 25e3 ? 'FM radio' : 'Narrow FM'}: a ${s.tone} Hz tone.`;
  if (s.kind === 'am') return `Listen at ${f}, AM: a ${s.tone} Hz tone. In the spectrum, a carrier with a line ${fmtHz(s.tone)} to each side, ${Math.round(-ratioDb(s.depth / 2))} dB lower.`;
  if (s.kind === 'morse') return `A keyed carrier at ${f}. To hear it, listen with Upper sideband 700 Hz below.`;
  if (s.kind === 'noise') return `A flat level, ${fmtHz(s.width)} wide${s.notch ? `, with nothing in the middle ${fmtHz(s.notch)}. What a receiver sees in that gap comes from whatever is not linear, and a little from the 8 bits of the board` : ''}.`;
  const eye = { fsk: 'frequency', gfsk: 'frequency', msk: 'frequency', gmsk: 'frequency', fsk4: 'frequency', ook: 'strength', ask4: 'strength' }[s.modulation], rate = `${+(s.symbol_rate / 1e3).toFixed(3)} kBd`;
  return eye ? `The Eye view at ${f}, by ${eye}: an open eye at ${rate}. Compare the bits with the pattern.` : s.modulation === 'oqpsk' ? `${rate} at ${f}. This page has no demodulator for it.` : `The Modulation view at ${f}, as ${{ dbpsk: 'BPSK', dqpsk: 'QPSK' }[s.modulation] || MODS.find(([k]) => k === s.modulation)[1]}, roll-off ${s.rolloff ?? 0.35}, ${rate}: the points and their error (EVM).`;
}
/** The names under which the bridge logs what was sent. */
export const sentName = s => ({ tone: 'Carrier', recording: 'Recording', chirp: 'Sweep', two_tone: 'Two tones', noise: 'Noise', fm: 'FM', am: 'AM', morse: 'Morse', carrier: 'Carrier', comb: 'Comb', pulse: 'Pulses', ofdm: 'OFDM', stereo: 'FM station', aprs: 'APRS packet', lora: 'LoRa packet', ble: 'Bluetooth name', sound: 'Sound' }[s.kind] || MODS.find(([k]) => k === s.modulation)?.[1].replace(/ \(.*/, '') || s.kind);

/**
 * What to add on purpose, from what is typed: { snr (dB), cfo (Hz), fading (Hz), interferer (dB), interferer_offset (kHz) }, empty for none.
 * → the bridge's `impair`. Throws an error that names the field.
 */
export function impairOf(typed) {
  const out = {}; for (const [name, label, min, max, unit] of [['snr', 'Signal to noise', -30, 60, 1], ['cfo', 'Frequency error', -200000, 200000, 1], ['fading', 'Fading', 0.1, 500, 1], ['interferer', 'Interfering carrier', -60, 20, 1], ['interferer_offset', 'Its distance', -8000, 8000, 1e3]]) {
    if (!String(typed[name] ?? '').trim()) continue; const x = parseFloat(typed[name]); if (!(x >= min && x <= max)) throw new Error(`${label}: ${min} to ${max}.`); out[name] = clean(x * unit);
  }
  if (!('interferer' in out)) delete out.interferer_offset; return out;
}
const DECODERS = { ble: 'Bluetooth', adsb: 'aircraft (ADS-B)', ais: 'ships (AIS)', acars: 'aircraft text (ACARS)', aprs: 'APRS', same: 'weather alerts', sonde: 'weather balloons', lora: 'LoRa', zigbee: 'Zigbee', wifi: 'Wi-Fi', fobs: 'key fobs and sensors', pager: 'pagers' };
/** What tx.identify found, to read: { lines: [text], note }. It informs; it never decides whether something may be sent. */
export function contents({ found, total, looked, skipped, seconds }) {
  const by = new Map(); for (const f of found) { const text = [`${DECODERS[f.decode] || f.decode}: ${f.type}`, f.name || f.who, f.info].filter(Boolean).join(', '); by.set(text, (by.get(text) || 0) + 1); }
  const lines = [...by].slice(0, 6).map(([t, n]) => n > 1 ? `${t} (${n} times)` : t), names = looked.map(n => DECODERS[n] || n).join(', ');
  const why = skipped?.length ? ` Not looked for: ${skipped.map(s => `${DECODERS[s.decode] || s.decode} (${s.why})`).join('; ')}.` : '';
  return { lines, note: !looked.length ? `This page has no decoder for that frequency, so it can't tell what is in it.${why}` : `${lines.length ? `${total} in all. ` : 'Nothing recognised. '}Looked for ${names} in ${secs(seconds)}. There can be more in it than that.${why}` };
}
/** From, to and by, as a list of values; at most `most` of them. */
export function stepsOf(from, to, by, most = 100) {
  if (![from, to, by].every(Number.isFinite) || !(by > 0)) throw new Error('Steps: from, to and by must be numbers, and by more than 0.');
  const n = Math.floor(Math.abs(to - from) / by + 1e-9) + 1; if (n > most) throw new Error(`That is ${n} steps; ${most} is the most.`); return Array.from({ length: n }, (_, i) => clean(from + Math.sign(to - from) * i * by));
}

/** The most that a HackRF One sends there, in dBm, from its documentation; and what its input stands. */
export const mostOut = f => f <= 2740e6 ? 15 : f <= 4000e6 ? 5 : 0;
export const INPUT_RATING = -5;

/** '902-928, 433.05-434.79' ↔ [[lo, hi], …] in Hz. */
export const rangesText = list => list.map(([a, b]) => `${+(a / 1e6).toFixed(6)}-${+(b / 1e6).toFixed(6)}`).join(', ');
/** Why the limits don't allow this, or ''. The bridge checks again; this is to say it sooner. */
export function forbidden(l, lo, hi, faint = null) {
  const low = Math.min(lo, faint?.[0] ?? lo), high = Math.max(hi, faint?.[1] ?? hi);
  if (!l) return ''; const p = (l.protected || []).find(([a, b]) => low < b && high > a); if (p) return `${rangesText([p])} MHz is protected: ${p[2]}.`;
  for (const [set, whose] of [[l.bridge, 'bridge/.env allows'], [l, 'The limits allow']]) if (set?.ranges?.length && !set.ranges.some(([a, b]) => a <= lo && hi <= b)) return `${whose} ${rangesText(set.ranges)} MHz.`; return '';
}
/** The same for the level and the time. */
export function tooMuch(l, { txvga, amp, seconds }) {
  if (!l) return ''; const both = [l.bridge, l].filter(Boolean), vga = Math.min(...both.map(x => x.max_txvga)), most = Math.min(...both.map(x => x.max_seconds));
  return txvga > vga ? `The limits allow ${vga} dB of TX VGA.` : amp && both.some(x => !x.amp) ? 'The limits rule out the RF amplifier.' : seconds > most ? `The limits allow ${most} s.` : '';
}
