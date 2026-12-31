// hackrf.js — the HackRF API as the page sees it. Method names follow hackrfpy
// where the meaning is the same (preflight, detect, sweep, open_receiver →
// startIq, transmit_cw → txTone); everything goes through one link (bridge
// or demo) and nothing here knows about hackrf-tools.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS, snapGain } from './models.js';

// hackrf_sweep's levels are on a scale of their own: comparable with each other,
// not with IQ mode's dBFS.
const UNIT_LABEL = { 'dB(hackrf_sweep)': 'dB' };

const READ = 4 * 1024 * 1024;      // the most the bridge sends at once

export class HackRF {
  constructor(link) {
    this.link = link;
    this.hello = link.hello || null; this.txOn = false;
    this.state = 'idle'; this.mode = null; this.settings = {};
    this.preflightReport = null;
  }
  /** Can this bridge transmit at all? txOn: may this page do it now? */
  get canTx() { return !!this.hello?.tx_unlock; }
  /** What this bridge can do. One from before `features` could sweep, receive and record. */
  has(what) { return (this.hello?.features || ['sweep', 'iq', 'record']).includes(what); }
  get boards() { return this.preflightReport?.boards || []; }
  /** The board in use: the one that was chosen, or else the first. */
  get board() { const want = this.preflightReport?.bridge?.selected; return this.boards.find(b => b.serial === want) || this.boards[0]; }
  get label() { const b = this.board; return b ? `${b.name || 'HackRF'} · fw ${b.firmware || b.firmware_version || '?'} · ${(b.serial || '').slice(-8)}` : (this.preflightReport ? 'no board' : 'HackRF'); }

  /** Adopt whatever the bridge is doing; run preflight only when it is idle (preflight needs the device). */
  async identify() {
    this.hello = this.link.hello; this.txOn = !!this.hello?.allow_tx;
    const st = await this.link.call('session.status');
    this.state = st.state; this.mode = st.mode; this.settings = st.settings || {};
    let problem = null; this.preflightReport = null;
    // A preflight that can't run is worth showing, not a reason to give up on the bridge.
    if (st.state === 'idle') try { this.preflightReport = await this.link.call('device.preflight'); } catch (e) { if (e.message === 'bridge disconnected') throw e; problem = e.message; }
    return { status: st, preflight: this.preflightReport, problem };
  }
  async preflight() { return (this.preflightReport = await this.link.call('device.preflight')); }
  detect() { return this.link.call('device.detect'); }
  select(serial) { return this.link.call('device.select', { serial }); }
  status() { return this.link.call('session.status'); }

  /** hackrf_sweep: f_min/f_max in Hz; bin_width Hz or null for the tool's default. */
  startSweep({ f_min, f_max, bin_width = null, lna = 32, vga = 28, amp = false, antenna_power = false, ppm = 0 }) {
    f_min = Math.max(LIMITS.freqMin, Math.min(LIMITS.freqMax, f_min)); f_max = Math.max(LIMITS.freqMin, Math.min(LIMITS.freqMax, f_max));
    return this.link.call('session.start', { mode: 'sweep', f_min, f_max, bin_width, lna: snapGain('lna', lna), vga: snapGain('vga', vga), amp: !!amp, ...(antenna_power && { antenna_power }), ...(ppm && { ppm }) });
  }
  /** hackrf_transfer -r -: centre/sample_rate in Hz; the bridge does the FFT. */
  startIq({ center, sample_rate, fft_size = 2048, avg = 4, detector = 'average', overlap = 0, lna = 32, vga = 28, amp = false, antenna_power = false, dc = false, window = 'hann', baseband_bw = null, ppm = 0, auto_gain = false, file = null, from = 0 }) {
    center = Math.max(LIMITS.freqMin, Math.min(LIMITS.freqMax, center)); sample_rate = Math.max(LIMITS.srMin, Math.min(LIMITS.srMax, sample_rate));
    return this.link.call('session.start', { mode: 'iq', center, sample_rate, fft_size, avg, lna: snapGain('lna', lna), vga: snapGain('vga', vga), amp: !!amp, dc: !!dc, ...(antenna_power && !file && { antenna_power }), ...(window !== 'hann' && { window }), ...(detector !== 'average' && { detector }), ...(overlap && { overlap }), ...(baseband_bw && { baseband_bw }), ...(ppm && { ppm }), ...(auto_gain && { auto_gain }), ...(file && { file, from }) });
  }
  /** Frames of one channel, for this page: { freq, width, kind, symbol_rate }. */
  zoom(p) { return this.link.call('zoom.start', p, { quiet: true }); }
  zoomStop() { return this.link.call('zoom.stop', {}, { quiet: true }); }
  setDc(on) { return this.link.call('iq.dc', { on }); }
  stop() { return this.link.call('session.stop'); }
  /** Ask for the latest IQ block; it arrives as an 'iq' frame on link.onFrame. */
  snapshot(count = 16384, quiet = false) { return this.link.call('iq.snapshot', { count }, { quiet }); }
  listen(p) { return this.link.call('audio.start', p); }
  scan(p) { return this.link.call('audio.scan', p); }
  scanNext() { return this.link.call('audio.next'); }
  monitor(p) { return this.link.call('monitor.start', p); }
  monitorStop() { return this.link.call('monitor.stop'); }
  listenStop() { return this.link.call('audio.stop'); }
  saveAudio(p) { return this.link.call('audio.save', p); }
  recordStart(p) { return this.link.call('record.start', p); }
  /** What a recording was made with: { details }. */
  recordDetails(name) { return this.link.call('record.details', { name }); }
  /** How far from freq the signal is that should be there: { offset, ppm }. kind: 'fm' or 'carrier'. */
  offset(freq, kind) { return this.link.call('iq.offset', { freq, kind }); }
  recordStop() { return this.link.call('record.stop'); }
  recordings() { return this.link.call('record.list', {}, { quiet: true }); }
  /** A small waterfall of a whole recording: { rows, bins, seconds, center, sample_rate, every, payload }, a byte for each level. */
  recordOverview(name) { return this.piece('record.overview', { name, offset: 0 }); }
  /** Bring in a file of another program: { name, center, sample_rate, format } → { name }. */
  recordImport(p) { return this.link.call('record.import', p); }
  /** The labels on parts of a recording: { labels: [{ id, from, seconds, f_min, f_max, label, comment }] }. */
  recordLabels(name) { return this.link.call('record.labels', { name }, { quiet: true }); }
  /** Add one { from, seconds, label, … } or take one away { remove: id, label }. → all of them. */
  recordLabel(name, p) { return this.link.call('record.label', { name, ...p }); }
  /** Record only while something is sent: { freq, width, above, before, after, max_seconds, count, within }. */
  triggerStart(p) { return this.link.call('trigger.start', p); }
  triggerStop() { return this.link.call('trigger.stop'); }
  triggerStatus() { return this.link.call('trigger.status', {}, { quiet: true }); }
  /** What the monitor wrote to files: { folder, logs }. */
  logs() { return this.link.call('log.list', {}, { quiet: true }); }
  async logRead(name, offset, length) {
    const parts = [];
    for (let at = offset; at < offset + length;) { const f = await this.piece('log.read', { name, offset: at, length: Math.min(READ, offset + length - at) }); parts.push(f.payload); at += f.bytes; }
    return new Blob(parts).arrayBuffer();
  }
  /** One frame with a part of a file. */
  async piece(method, params) {
    await this.link.call(method, params, { quiet: true });
    const f = this.link.file; this.link.file = null;
    if (!f || f.offset !== params.offset || !f.bytes) throw new Error('the file changed while it was being read');
    return f;
  }
  recordMeta() { return this.link.call('record.meta'); }
  /** The samples of the last finished recording, in Blobs: the browser can keep those on disk. */
  async recordData(bytes, onProgress) {
    const parts = [];
    for (let at = 0; at < bytes;) {
      const f = await this.piece('record.read', { offset: at, length: Math.min(READ, bytes - at) });
      parts.push(new Blob([f.payload])); at += f.bytes; onProgress?.(at / bytes);
    }
    return parts;
  }
  async txEnable(enabled) { this.txOn = (await this.link.call('tx.enable', { enabled })).enabled; }
  /** transmit_cw. The bridge enforces the lock, confirm and the duration cap; the page asks the user first. */
  txTone({ freq, sample_rate = 2e6, txvga = 0, amp = false, amplitude = 64, duration, ppm = 0, details }) { return this.link.call('tx.tone', { freq, sample_rate, txvga: Math.max(0, Math.min(LIMITS.txvgaMax, txvga)), amp: !!amp, amplitude, duration, ...(ppm && { ppm }), ...(details && { details }), confirm: true }); }
  /** Make what is to be sent, and say what it is. Nothing goes on air. p: { signal | file, … } as in PROTOCOL.md. */
  txPrepare(p) { return this.link.call('tx.prepare', p); }
  /** What the decoders recognise in a recording that was prepared. */
  txIdentify(id) { return this.link.call('tx.identify', { id }, { quiet: true }); }
  /** Several signals in a row: { items: [{ prepare, freq, seconds, txvga, amp }], times, gap }. Then txSend({ id }). */
  txSequence(p) { return this.link.call('tx.sequence', p); }
  /** Send what txPrepare made: { id, freq, duration, txvga, amp, ppm }. */
  txSend(p) { return this.link.call('tx.send', { ...p, confirm: true }); }
  /** p: new limits, or nothing to ask for those that count. */
  txLimits(p = {}) { return this.link.call('tx.limits', p); }
  txLog() { return this.link.call('tx.log'); }
  /** Recordings on a schedule, or one setting in steps: { kind: 'record' | 'steps', iq, … } as in PROTOCOL.md. */
  runStart({ iq, ...p }) { return this.link.call('run.start', { ...p, iq: { ...iq, lna: snapGain('lna', iq.lna), vga: snapGain('vga', iq.vga) } }); }
  runStop() { return this.link.call('run.stop'); }
  txStop() { return this.link.call('tx.stop'); }
  raw(method, params) { return this.link.call(method, params); }
}

/**
 * Turn a spectrum frame into the sweep shape the plots use. start and stop are the
 * outer edges of the first and last bins, so bin i is centred half a bin further in.
 */
export function frameToSweep(fr) {
  const pts = fr.points, f = new Float64Array(pts), bw = (fr.stop - fr.start) / pts;
  for (let i = 0; i < pts; i++) f[i] = fr.start + bw * (i + 0.5);
  return { start: fr.start, stop: fr.stop, pts, f, dbm: fr.level, t: fr.t * 1000, seq: fr.seq, mode: fr.mode, unit: UNIT_LABEL[fr.unit] || fr.unit || fr.level_unit || 'dB', binWidth: bw, enbw: fr.rbw ? fr.rbw / bw : 1, dcRemoved: !!fr.dc_removed, settings: fr.settings, dropped: fr.dropped || 0, ms: 0, method: fr.mode };
}
