// transmit.js — the Transmit tab: choose a signal, look at it, send it, and what limits that.
// SPDX-License-Identifier: GPL-2.0-only
import { frameToSweep } from '../device/hackrf.js';
import { LIMITS } from '../device/models.js';
import { renderIqTime } from '../plot/iq.js';
import { renderSpectrum } from '../plot/spectrum.js';
import { fmtHz, fmtHzExact } from '../sa.js';
import { h } from '../ui/dom.js';
import { settings } from '../ui/settings.js';
import { SIGNALS, describe, forbidden, parseRanges, rangesText, toParams } from '../ui/txform.js';
import { showScript, withDetails } from './experiment.js';
import { con } from './parts.js';
import { cancelled } from './session.js';
import { $, OLD_BRIDGE, state } from './state.js';
import { fault, refreshSessionUi } from './view.js';

let ready = null, readyFor = '', limits = null, busy = false;       // what is prepared, and from which fields
const say = t => { $('txStatus').textContent = t; };
const kind = () => $('txKind').value, can = () => !!state.rf?.has('tx_send');

/** What this tab and the top bar say about transmitting. */
export function refreshTransmit() {
  const on = !!state.rf, run = state.session.state !== 'idle', onAir = state.session.state === 'tx', txOk = on && state.rf.txOn, txCan = on && state.rf.canTx; $('txEnable').disabled = !txCan;
  $('txEnable').checked = txOk; $('txBtn').disabled = !txOk || (run && !onAir) || busy;
  $('txBtn').textContent = onAir ? 'Stop transmitting' : 'Transmit…'; $('txBtn').classList.toggle('running', onAir);
  $('transmitTab').classList.toggle('on', onAir);
  $('txBadge').hidden = !onAir; $('txState').className = 'badge' + (onAir ? ' onair' : txOk ? ' warn' : ''); $('txState').textContent = onAir ? 'on air' : txOk ? 'enabled' : on && !txCan ? 'not available' : 'locked';
  $('txWhy').textContent = !on ? 'Connect to a bridge first.' : txCan ? (run && !onAir ? 'Stop the scan or IQ first.' : '') : state.demo ? 'The demo cannot transmit.' : state.hello?.tx_unlock === undefined ? OLD_BRIDGE : 'This bridge was started with --no-tx, or runs on macOS.';
  for (const o of $('txKind').options) o.disabled = on && o.value !== 'tone' && !can();
  const tone = kind() === 'tone', file = kind() === 'file'; $('txLook').disabled = !can() || tone || busy || onAir;
  for (const [id, show] of [['txFileField', file], ['txDcField', file], ['txScaleField', file], ['txRateField', !tone && !file], ['txOffsetField', !tone && !file], ['txTimes', !tone], ['txPreview', !tone]]) $(id).hidden = !show;
  $('txDurField').hidden = !tone && $('txOnce').checked; $('txPauseField').hidden = $('txOnce').checked; $('txAmplField').hidden = file && !$('txScale').checked;
  $('limSave').disabled = !can() || onAir;
}
/** The bridge is there, or gone. */
export async function loadTransmit() {
  ready = null; draw(); limits = null; drawLimits(); $('txLogList').replaceChildren(); $('txLogPath').textContent = '';
  if (!can()) return; const rf = state.rf;
  try { limits = await rf.txLimits(); const log = await rf.txLog(); if (state.rf !== rf) return; drawLimits(); showSent(log); } catch (e) { con.err(e.message); }
}
/** The recordings that could be sent: from record.list. */
export function fillTxFiles(list) { const el = $('txFile'), was = el.value; el.replaceChildren(new Option(list.length ? 'choose one' : 'none in the folder', ''), ...list.filter(r => !r.problem).map(r => new Option(`${r.title || r.name} · ${+(r.center / 1e6).toFixed(3)} MHz · ${r.seconds} s`, r.name))); el.value = [...el.options].some(o => o.value === was) ? was : ''; }

// ---------------------------------------------------------------- choosing
function drawFields() {
  const s = SIGNALS[kind()]; $('txHint').textContent = s.hint;
  $('txFields').replaceChildren(...s.fields.map(([name, label, type, value, min, max, step]) => {
    const id = `tx-${name}`, el = type === 'select' ? h('select', { id }, ...step.map(([v, t]) => new Option(t, v, v === value, v === value))) : h('input', { id, type, ...(type === 'number' ? { min, max, step } : { maxLength: 2100, spellcheck: false }), value }); el.dataset.tx = name;
    return h('div.field', {}, h('label', { htmlFor: id }, label), el);
  }));
  changed();
}
const params = () => toParams(kind(), Object.fromEntries([...$('txFields').querySelectorAll('[data-tx]')].map(el => [el.dataset.tx, el.value])), { once: $('txOnce').checked, pause: parseFloat($('txPause').value) || 0, file: $('txFile').value, remove_dc: $('txDc').checked, scale: $('txScale').checked, amplitude: +$('txAmpl').value, sample_rate: +$('txRate').value, offset: Math.round((parseFloat($('txOffset').value) || 0) * 1e3) });
const frequency = () => { const f = parseFloat($('txFreq').value) * 1e6; if (!(f >= LIMITS.freqMin && f <= LIMITS.freqMax)) throw new Error(`Set a frequency from ${fmtHzExact(LIMITS.freqMin)} to ${fmtHzExact(LIMITS.freqMax)}.`); return Math.round(f); };
/** A field was changed: what was prepared may not be it any more. */
function changed() {
  const part = n => $('txFields').querySelector(`[data-tx=${n}]`); if (kind() === 'digital') part('deviation').closest('.field').hidden = !['fsk', 'gfsk'].includes(part('modulation').value);
  let now = ''; try { now = JSON.stringify(params()); } catch {} if (ready && now !== readyFor) { ready = null; } draw(); refreshTransmit();
}

// ---------------------------------------------------------------- looking
async function prepare() {
  const p = params(), key = JSON.stringify(p); if (ready && key === readyFor) return ready;
  busy = true; say(kind() === 'file' ? 'Reading the recording…' : 'Making it…'); refreshTransmit();
  try { ready = await state.rf.txPrepare(p); readyFor = key; if (ready.center && !$('txFreq').dataset.typed) $('txFreq').value = +(ready.center / 1e6).toFixed(6); say(''); draw(); return ready; } finally { busy = false; refreshTransmit(); }
}
function draw() {
  let f = 0; try { f = frequency(); } catch {} $('txAbout').textContent = ready ? describe(ready, f) : 'Press Preview to see what would be sent. Nothing goes on air.';
  const why = ready && f ? forbidden(limits, f + ready.reach[0], f + ready.reach[1]) : ''; $('txNo').textContent = why; $('txNo').hidden = !why;
  for (const id of ['txSpectrum', 'txTime']) {
    const c = $(id), W = c.clientWidth, H = c.clientHeight, dpr = window.devicePixelRatio || 1; c.parentElement.hidden = !ready; if (!ready || !c.clientWidth) continue;
    c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); const ctx = c.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (id === 'txTime') renderIqTime(ctx, W, H, { count: ready.iq.length / 2, sample_rate: ready.sample_rate, iq: ready.iq }, 2048);
    else { const n = ready.spectrum.length, mid = f || 0, sw = frameToSweep({ points: n, start: mid - ready.sample_rate / 2, stop: mid + ready.sample_rate / 2, level: Float32Array.from(ready.spectrum), t: 0, seq: 0, mode: 'iq', unit: 'dBFS' }); renderSpectrum(ctx, W, H, sw, { max: null, min: null, avg: null }, null, [], null, [-100, 0], 'dBFS', { lo: mid + ready.from, hi: mid + ready.to }); }
  }
}

// ---------------------------------------------------------------- sending
async function enableTx() {
  const rf = state.rf, on = $('txEnable').checked; if (!rf) return;
  try { await rf.txEnable(on); } catch (e) { fault(e.message); }
  refreshSessionUi();
}
async function transmit() {
  const rf = state.rf; if (!rf || !rf.txOn || busy) return;
  if (state.session.state === 'tx') { try { await rf.txStop(); } catch (e) { con.err(e.message); say(e.message); } return; }
  const most = Math.min(state.hello?.tx_max_seconds || 30, limits?.max_seconds || 600), tone = kind() === 'tone', once = !tone && $('txOnce').checked, txvga = +$('txvga').value, amp = $('txAmp').checked;
  try {
    frequency(); const duration = parseFloat($('txDur').value); if (!once && !(duration > 0 && duration <= most)) throw new Error(`Set a duration of at most ${most} s.`);
    const it = tone ? null : await prepare(), now = frequency(), why = forbidden(limits, now + (it?.reach[0] || 0), now + (it?.reach[1] || 0)); if (why) throw new Error(why);
    const how = once ? `once, ${+it.seconds.toFixed(2)} s` : `for at most ${duration} s`, strong = `TX VGA ${txvga} dB, ${tone ? `DAC amplitude ${$('txAmpl').value}/127` : `highest value ${it.peak}/127`}, amplifier ${amp ? 'ON (+14 dB)' : 'off'}`;
    if (!confirm(`Transmit ${SIGNALS[kind()].name.toLowerCase()}?\n\n${fmtHzExact(now)}${it ? `, ${fmtHz(it.occupied)} wide` : ''}, ${how}\n${strong}\n\nMake sure the antenna port is connected to a dummy load or an antenna you are allowed to use on this frequency. The page cannot check either.`)) return;
    say('starting…'); const common = withDetails({ freq: now, txvga, amp, ppm: settings.ppm });
    if (tone) await rf.txTone({ ...common, duration, amplitude: +$('txAmpl').value }); else await rf.txSend({ ...common, id: it.id, ...(!once && { duration }) });
    state.mine = state.session.state !== 'idle';
  } catch (e) { if (cancelled(e)) say('transmit ended'); else say(e.message); }
}
/** tx_log: what was sent since the bridge started. */
export function showSent({ path, sent }) {
  $('txLogPath').textContent = sent.length ? `All of it is in ${path}` : 'Nothing yet. Each transmission is written to transmit-log.csv in the recordings folder.';
  $('txLogList').replaceChildren(...sent.slice(0, 8).map(x => h('li', {}, h('div', {}, h('b', {}, `${fmtHzExact(x.freq)} · ${SIGNALS[x.signal.kind === 'recording' ? 'file' : x.signal.kind]?.name || x.signal.kind}`), h('span', {}, `${new Date(x.t * 1000).toLocaleTimeString()} · ${x.seconds} s · ${x.txvga} dB${x.amp ? ' + amplifier' : ''} · ${x.ended}`)))));
}

// ---------------------------------------------------------------- limits
export function limitsChanged(d) { limits = d; drawLimits(); draw(); }
function drawLimits() {
  const l = limits, b = l?.bridge; $('limRanges').value = l ? rangesText(l.ranges) : ''; $('limGain').value = l?.max_txvga ?? 47; $('limAmp').checked = l?.amp ?? true; $('limSecs').value = l?.max_seconds ?? 30;
  $('limNote').textContent = !l ? 'Shown when a bridge is connected.' : l.problem || [b.ranges.length && `only ${rangesText(b.ranges)} MHz`, b.max_txvga < 47 && `at most ${b.max_txvga} dB`, !b.amp && 'no amplifier', `at most ${b.max_seconds} s`].filter(Boolean).join(', ').replace(/^/, 'bridge/.env allows ') + '. No page can go beyond that.';
  $('limNever').textContent = l?.protected?.length ? `Never: ${l.protected.map(p => `${rangesText([p])} (${p[2]})`).join('; ')}.` : l ? 'The protected frequencies are open: HACKRF_WEB_TX_ANYWHERE is set.' : '';
}
async function saveLimits() {
  try {
    const p = { ranges: parseRanges($('limRanges').value), max_txvga: Math.round(+$('limGain').value), amp: $('limAmp').checked, max_seconds: +$('limSecs').value };
    limitsChanged(await state.rf.txLimits(p)); $('limSaid').textContent = 'Saved. The bridge keeps them, for every page.';
  } catch (e) { $('limSaid').textContent = e.message; }
}

export function wire() {
  $('txKind').replaceChildren(...Object.entries(SIGNALS).map(([k, s]) => new Option(s.name, k))); $('txRate').replaceChildren(...[2, 4, 8, 10, 20].map(r => new Option(`${r} MHz`, r * 1e6))); drawFields(); drawLimits();
  $('txKind').addEventListener('change', drawFields); $('txForm').addEventListener('input', e => { if (e.target.id === 'txFreq') $('txFreq').dataset.typed = '1'; if (e.target.id === 'txFile') delete $('txFreq').dataset.typed; if (e.target.id !== 'txKind') changed(); }); $('txForm').addEventListener('submit', e => { e.preventDefault(); if (!$('txLook').disabled) $('txLook').click(); });
  $('txLook').addEventListener('click', () => prepare().catch(e => say(e.message))); $('txPy').addEventListener('click', () => { try { const tone = kind() === 'tone'; showScript({ kind: 'transmit', what: tone ? 'tone' : kind(), ...(tone ? { amplitude: +$('txAmpl').value } : params()), name: SIGNALS[kind()].name, freq: frequency(), duration: parseFloat($('txDur').value) || 5, txvga: +$('txvga').value, amp: $('txAmp').checked, ppm: settings.ppm }); } catch (e) { say(e.message); } });
  $('txvga').addEventListener('input', () => $('txvgaOut').textContent = $('txvga').value);
  $('txAmpl').addEventListener('input', () => $('txAmplOut').textContent = $('txAmpl').value);
  $('txBadge').addEventListener('click', () => state.rf?.txStop().catch(e => fault(e.message)));
  $('txEnable').addEventListener('change', enableTx);
  $('txBtn').addEventListener('click', transmit); $('limSave').addEventListener('click', saveLimits);
  new ResizeObserver(draw).observe($('txPreview'));
}
