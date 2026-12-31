// transmit.js — the Transmit tab: what is on the antenna port, the signal, what goes out, and sending it.
// SPDX-License-Identifier: GPL-2.0-only
import { frameToSweep } from '../device/hackrf.js';
import { bandsIn } from '../plot/bands.js';
import { renderIqTime } from '../plot/iq.js';
import { renderSpectrum } from '../plot/spectrum.js';
import { h } from '../ui/dom.js';
import { settings } from '../ui/settings.js';
import { INPUT_RATING, SIGNALS, WIDEST, fieldsOf, forbidden, mostOut, numbers, onReceiver, plan, rangesText, sentName, span, tooMuch } from '../ui/txform.js';
import { createStrip } from '../ui/txstrip.js';
import { showScript, withDetails } from './experiment.js';
import { listen } from './listening.js';
import { startMonitor } from './monitoring.js';
import { con } from './parts.js';
import { running, stop as stopRun } from './runs.js';
import { cancelled, run, setForm } from './session.js';
import { $, OLD_BRIDGE, replaying, state } from './state.js';
import { openLimits } from './txlimits.js';
import { fault, refreshSessionUi } from './view.js';

let kind = 'tone', ready = null, readyFor = '', making = '', timer = null, limits = null, busy = false, strip = null;
let air = null, clock = null, own = true;      // while something is on air: { until, total }; did this page send it?
let usualFreq = '';
let before = null;                     // what was received before Stop receiving: { form, listening, monitor }
const say = t => { $('txStatus').textContent = t; }, can = () => !!state.rf?.has('tx_send'), onAir = () => state.session.state === 'tx';
const level = () => ({ txvga: +$('txvga').value, amp: $('txAmp').checked, amplitude: +$('txAmpl').value });

// ---------------------------------------------------------------- what the fields say
const typed = () => Object.fromEntries([...$('txFields').querySelectorAll('[data-tx]')].map(el => [el.dataset.tx, el.value]));
const once = () => kind !== 'tone' && $('txOnce').checked;
const wanted = () => plan(kind, typed(), { freq: Math.round(parseFloat($('txFreq').value) * 1e6), once: once(), pause: parseFloat($('txPause').value) || 0, amplitude: +$('txAmpl').value, sample_rate: +$('txRate').value, offset: Math.round((parseFloat($('txOffset').value) || 0) * 1e3), file: $('txFile').value, remove_dc: $('txDc').checked, scale: $('txScale').checked });
const seconds = () => once() ? ready?.seconds || 0 : parseFloat($('txDur').value);
/** The plan, what is wrong with it, and what was prepared for it if that is still it. */
function look() {
  let p = null, wrong = ''; try { p = wanted(); } catch (e) { wrong = e.message; }
  const it = p?.params && ready && readyFor === JSON.stringify(p.params) ? ready : null;
  if (p && !once() && !(seconds() > 0)) wrong = 'Duration: more than 0 s.';
  if (p && !wrong) {
    // The board leaks a carrier where it is tuned to, so that counts, too, as in the bridge
    const at = span(p, it), reach = it?.reach || [Math.min(0, (at?.[0] ?? p.freq) - p.freq), Math.max(0, (at?.[1] ?? p.freq) - p.freq)];
    const most = state.hello?.tx_max_seconds; wrong = limits?.problem || forbidden(limits, p.freq + reach[0], p.freq + reach[1]) || tooMuch(limits, { ...level(), seconds: seconds() }) || (seconds() > most ? `This bridge allows ${most} s.` : '');
    return { p, it, at, wrong, limit: !!wrong };
  }
  return { p, it, at: p && span(p, it), wrong, limit: false };
}

// ---------------------------------------------------------------- showing it
/** Everything on this tab and in the top bar that depends on the board, the bridge or the fields. */
export function refreshTransmit() {
  const rf = state.rf, on = !!rf, receiving = state.session.state !== 'idle' && !onAir(), txCan = on && rf.canTx, txOk = on && rf.txOn, tone = kind === 'tone', file = kind === 'file';
  $('txEnable').disabled = !txCan; $('txEnable').checked = txOk; $('transmitTab').classList.toggle('on', onAir()); $('txBadge').hidden = !onAir();
  $('txState').className = 'badge' + (onAir() ? ' onair' : txOk ? ' warn' : ''); $('txState').textContent = onAir() ? 'on air' : txOk ? 'enabled' : on && !txCan ? 'not available' : 'off';
  $('txWhy').textContent = !on ? 'Needs a connection to a bridge.' : txCan ? '' : state.demo ? 'The demo cannot transmit.' : state.hello?.tx_unlock === undefined ? OLD_BRIDGE : 'This bridge was started with --no-tx, or runs on macOS.';
  // receiving
  $('txRx').hidden = !on || onAir() || !(receiving || running() || before); $('txRxText').replaceChildren(...(receiving || running() ? ['Receiving: ', h('b', {}, heard())] : ['Receiving: off']));
  $('txRxBtn').textContent = running() ? 'Stop the run' : receiving ? 'Stop receiving' : `Resume ${before ? nameOf(before) : ''}`; $('txRxBtn').classList.toggle('primary', receiving || running()); $('txRxBtn').disabled = !!state.busy;
  $('txRxNote').textContent = receiving && state.iqRec ? 'That ends the recording, too.' : '';
  // the signal
  for (const b of $('txKinds').children) { b.setAttribute('aria-pressed', String(b.dataset.kind === kind)); b.disabled = onAir() || (on && !can() && b.dataset.kind !== 'tone'); }
  $('txForm').classList.toggle('off', onAir()); for (const el of $('txForm').querySelectorAll('input, select, summary')) el.disabled = onAir(); $('txStrip').classList.toggle('off', onAir());
  for (const [id, show] of [['txFreqField', kind !== 'chirp'], ['txStrip', kind === 'chirp'], ['txFileField', file], ['txDcField', file], ['txScaleField', file], ['txOnceField', !tone], ['txMore', !tone], ['txRateField', !file], ['txOffsetField', !file && kind !== 'chirp'], ['txPauseField', !once()], ['txDurField', !once()], ['txAmplField', !file || $('txScale').checked]]) $(id).hidden = !show;
  drawPort(); drawOutput();
}
const nameOf = b => b.monitor ? 'monitoring' : b.listening ? 'listening' : b.form === 'sweep' ? 'scan' : 'IQ';
function heard() { const s = state.session.settings, m = f => +(f / 1e6).toFixed(3); return running() ? 'a run' : state.session.state === 'sweep' ? `Scan, ${m(s.f_min)} to ${m(s.f_max)} MHz` : replaying() ? 'a recording is playing' : `IQ, ${m(s.center)} MHz`; }
/** What the setup on the antenna port means in dBm. */
function drawPort() {
  const port = $('txPort').querySelector(':checked').value, cable = port === 'cable'; let f = 0; try { f = wanted().freq; } catch {}
  const most = mostOut(f), loss = Math.max(0, parseFloat($('txAtten').value) || 0), there = most - loss, bad = cable && there > INPUT_RATING, dbm = v => `${v} dBm`.replace('-', '−');
  $('txAttenField').hidden = !cable; $('txPower').replaceChildren(...[['Output, at most', dbm(most)], ...(cable ? [['At the receiver', dbm(there), bad], ['HackRF input rating', dbm(INPUT_RATING)]] : [])].flatMap(([a, b, w]) => [h('dt', {}, a), h('dd', { className: w ? 'warn' : '' }, b)]));
  $('txPortNote').className = 'hint' + (bad ? ' err' : ''); $('txPortNote').textContent = port === 'load' ? `50 Ω, rated for ${dbm(most)} or more. A receiver close by usually picks up the leakage.` : cable ? (bad ? `Above the rating, which can damage the input. ${most - INPUT_RATING} dB or more keeps any setting within it.` : `${most - INPUT_RATING} dB or more keeps any setting within the rating.`) : 'HackRF One has not been tested for compliance with transmission rules. Operating it legally on an antenna is up to the operator.';
}
function drawOutput() {
  const { p, it, at, wrong, limit } = look(), rf = state.rf, unmade = !!p?.params && !it, receiving = state.session.state !== 'idle' && !onAir();
  if (onAir() && !own) return drawOther(state.session.settings);
  const rows = p ? numbers(p, it, level()) : []; if (at) { const inside = bandsIn(state.bands, settings.region, at[0], at[1]), whole = inside.filter(b => b.lo <= at[0] && b.hi >= at[1]), names = [...new Set((whole.length ? whole : inside).map(b => b.name))]; rows.splice(1, 0, ['Band', names.length > 3 ? `${names.slice(0, 3).join(', ')} …` : names.join(', ') || 'none listed']); }
  if (p && limits) rows.push(['Limits', limit ? 'outside' : 'within', limit]); $('txNumbers').replaceChildren(...rows.flatMap(([a, b, bad]) => [h('dt', {}, a), h('dd', { className: bad ? 'warn' : '' }, b)]));
  $('txNo').textContent = wrong; $('txNo').hidden = !wrong; $('txSeen').hidden = !p; if (p) $('txSeenText').textContent = onReceiver(p);
  $('txGo').hidden = onAir(); $('txAir').hidden = !onAir(); $('txOut').classList.toggle('live', onAir());
  $('txBtn').disabled = !rf?.txOn || receiving || running() || !!wrong || !p || unmade || busy || onAir(); $('txBtn').textContent = busy ? 'Starting…' : once() ? 'Transmit once' : `Transmit ${seconds() > 0 ? `${seconds()} s` : ''}`;
  $('txNeeds').textContent = !rf || !rf.canTx ? '' : rf.txOn && !receiving && !running() ? (unmade && !wrong && !$('txStatus').textContent ? 'Preparing…' : '') : rf.txOn ? 'Available when receiving is off.' : receiving || running() ? 'Available when transmit is enabled and receiving is off.' : 'Available when transmit is enabled.';
  $('limNow').replaceChildren(...(limits ? limitRows() : [['', state.rf ? '' : 'Shown when a bridge is connected.']]).flatMap(([a, b]) => [h('dt', {}, a), h('dd', {}, b)])); $('limEdit').disabled = !limits || onAir();
  strip.draw(); draw(it, p); want(p, wrong && !limit);
}
/** Another page is sending: what the bridge says about it, not what the fields here say. */
function drawOther(s) {
  const m = f => (f / 1e6).toFixed(3), rows = [['Signal', sentName(s.signal)], ['Frequency', s.signal.kind === 'chirp' ? `${m(s.freq - s.signal.width / 2)} to ${m(s.freq + s.signal.width / 2)} MHz` : `${m(s.freq)} MHz`], ['Gain', `VGA ${s.txvga} dB, amplifier ${s.amp ? 'on' : 'off'}`]];
  $('txNumbers').replaceChildren(...rows.flatMap(([a, b]) => [h('dt', {}, a), h('dd', {}, b)])); $('txGo').hidden = $('txSeen').hidden = $('txNo').hidden = true; $('txAir').hidden = false; $('txOut').classList.add('live'); $('limEdit').disabled = true; say('Started from another page.'); strip.draw(); draw(null, null);
}
function limitRows() {
  const both = [limits.bridge, limits], own = limits.ranges.length ? limits.ranges : limits.bridge.ranges;
  return [['Bands', own.length ? `${rangesText(own).replaceAll('-', ' to ')} MHz` : 'all but protected'], ['TX VGA', `up to ${Math.min(...both.map(x => x.max_txvga))} dB`], ['Amplifier', both.every(x => x.amp) ? 'allowed' : 'off'], ['Duration', `up to ${Math.min(...both.map(x => x.max_seconds), state.hello?.tx_max_seconds ?? 600)} s`]];
}
/** The spectrum and the first samples, as the bridge made them. */
function draw(it, p) {
  $('txWave').hidden = !it;
  for (const id of ['txSpectrum', 'txTime']) {
    const c = $(id); c.parentElement.hidden = !it; const W = c.clientWidth, H = c.clientHeight, dpr = window.devicePixelRatio || 1; if (!it || !W) continue;
    if (c.width !== Math.round(W * dpr)) c.width = Math.round(W * dpr); if (c.height !== Math.round(H * dpr)) c.height = Math.round(H * dpr); const ctx = c.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    if (id === 'txTime') renderIqTime(ctx, W, H, { count: it.iq.length / 2, sample_rate: it.sample_rate, iq: it.iq }, 2048);
    else { const n = it.spectrum.length, sw = frameToSweep({ points: n, start: p.freq - it.sample_rate / 2, stop: p.freq + it.sample_rate / 2, level: Float32Array.from(it.spectrum), t: 0, seq: 0, mode: 'iq', unit: 'dBFS' }); renderSpectrum(ctx, W, H, sw, { max: null, min: null, avg: null }, null, [], null, [-100, 0], 'dBFS', { lo: p.freq + it.from, hi: p.freq + it.to }); }
  }
}

// ---------------------------------------------------------------- making it
/** Have the bridge make what the fields say, once nobody has typed for a moment. Nothing goes on air. */
function want(p, wrong) {
  const key = p?.params && !wrong ? JSON.stringify(p.params) : ''; if (!key || key === readyFor || key === making || onAir() || $('transmit').hidden || !can() || !state.rf.canTx) return;
  clearTimeout(timer); timer = setTimeout(() => prepare(p).catch(e => { if (!busy) say(e.message); }), 400);
}
async function prepare(p) {
  const key = JSON.stringify(p.params), rf = state.rf;
  making = key; if (!busy) say(kind === 'file' ? 'Reading the recording…' : '');
  try {
    const made = await rf.txPrepare(p.params); if (state.rf !== rf || making !== key) return;
    ready = made; readyFor = key; if (!busy) say(''); if (made.center && !$('txFreq').dataset.typed) $('txFreq').value = +(made.center / 1e6).toFixed(6);
  } catch (e) { if (making === key) { ready = null; readyFor = key; } throw e; } finally { if (making === key) making = ''; refreshTransmit(); }
}

// ---------------------------------------------------------------- choosing
function choose(to) {
  // A recording brings its own frequency. It takes that away again, unless somebody typed another
  if (to === 'file' && kind !== 'file') usualFreq = $('txFreq').value; else if (kind === 'file' && to !== 'file' && !$('txFreq').dataset.typed) $('txFreq').value = usualFreq;
  kind = to; const s = SIGNALS[kind]; $('txName').textContent = s.name; $('txUse').textContent = s.use;
  $('txFields').replaceChildren(...s.fields.map(([name, label, type, value, min, max]) => {
    const id = `tx-${name}`, el = type === 'select' ? h('select', { id }, ...min.map(([v, t]) => new Option(t, v, v === value, v === value))) : h('input', { id, type, ...(type === 'number' ? { min, max, step: 'any' } : { maxLength: 2100, spellcheck: false }), value }); el.dataset.tx = name;
    return h('div.field', {}, h('label', { htmlFor: id }, label), el);
  }));
  changed();
}
function changed() {
  say(''); if (!ready) readyFor = '';             // it could not be made: try again
  const use = fieldsOf(kind, typed().modulation).map(f => f[0]); for (const el of $('txFields').querySelectorAll('[data-tx]')) el.closest('.field').hidden = !use.includes(el.dataset.tx); refreshTransmit();
}
/** The recordings that could be sent: from record.list. */
export function fillTxFiles(list) { const el = $('txFile'), was = el.value; el.replaceChildren(new Option(list.length ? 'choose one' : 'none in the folder', ''), ...list.filter(r => !r.problem).map(r => new Option(`${r.title || r.name} · ${+(r.center / 1e6).toFixed(3)} MHz · ${r.seconds} s`, r.name))); el.value = [...el.options].some(o => o.value === was) ? was : ''; }
/** The bridge is there, or gone. */
export async function loadTransmit() {
  ready = limits = before = null; readyFor = making = ''; clearTimeout(timer); $('txLogList').replaceChildren(); $('txLogPath').textContent = ''; refreshTransmit();
  if (!can()) return; const rf = state.rf;
  try { const l = await rf.txLimits(), log = await rf.txLog(); if (state.rf !== rf) return; limitsChanged(l); showSent(log); } catch (e) { con.err(e.message); }
}
export function limitsChanged(d) { limits = d; refreshTransmit(); }

// ---------------------------------------------------------------- the receiver
async function receiver() {
  const rf = state.rf; if (!rf || state.busy) return; if (running()) return stopRun();
  if (state.session.state !== 'idle') {
    const played = replaying(), was = { form: state.session.state, listening: state.listening && !state.scan, monitor: state.monitor.on && !state.round };
    try { await rf.stop(); before = played ? null : was; } catch (e) { fault(e.message); } refreshSessionUi(); return;
  }
  const b = before; before = null; if (!b) return; setForm(b.form); await run();
  if (state.rf === rf && state.session.state === 'iq') { if (b.listening) await listen(); if (b.monitor) await startMonitor(true); }
}

// ---------------------------------------------------------------- sending
async function enableTx() {
  const rf = state.rf, on = $('txEnable').checked; if (!rf) return;
  try { await rf.txEnable(on); } catch (e) { fault(e.message); }
  refreshSessionUi();
}
async function transmit() {
  // Only what the Output card shows, down to the frequency: it has been made, and nothing was typed since
  const rf = state.rf, { p, it, wrong } = look(); if (!rf?.txOn || busy || onAir() || !p || wrong || (p.params && !it)) return;
  busy = true; clearTimeout(timer); say(''); refreshTransmit();
  try {
    const { txvga, amp, amplitude } = level(), common = withDetails({ freq: p.freq, txvga, amp, ppm: settings.ppm });
    if (it) await rf.txSend({ ...common, id: it.id, ...(!once() && { duration: seconds() }) }); else await rf.txTone({ ...common, duration: seconds(), amplitude });
    state.mine = state.session.state !== 'idle';
  } catch (e) { say(cancelled(e) ? 'Stopped.' : e.message); } finally { busy = false; refreshTransmit(); }
}
const stopTx = () => state.rf?.txStop().catch(e => fault(e.message));
/** The session began or ended to be a transmission. */
export function txBegan(s) { own = busy; const total = s.duration || 0; air = { until: performance.now() + total * 1000, total }; clearInterval(clock); clock = setInterval(tick, 100); tick(); say(''); if (!$('transmit').hidden) requestAnimationFrame(() => $('txAir').scrollIntoView({ block: 'nearest' })); }
export function txEnded(reason) { clearInterval(clock); air = null; say(reason && reason !== 'stopped' ? `It failed: ${reason}` : ''); }
/** The bridge's own count, once a second. */
export function txLeft({ seconds_left }) { if (air) { air.until = performance.now() + seconds_left * 1000; tick(); } }
function tick() { const left = Math.max(0, (air.until - performance.now()) / 1000); $('txLeft').textContent = `${left.toFixed(1)} of ${air.total.toFixed(1)} s left`; $('txBar').value = air.total ? 1 - left / air.total : 0; }
/** tx_log: what was sent since the bridge started. */
export function showSent({ path, sent }) {
  $('txLogPath').textContent = sent.length ? path : 'Each transmission is written to transmit-log.csv in the recordings folder.';
  const m = f => +(f / 1e6).toFixed(4), where = x => x.signal.kind === 'chirp' ? `${m(x.freq - x.signal.width / 2)} to ${m(x.freq + x.signal.width / 2)} MHz` : `${m(x.freq)} MHz`;
  $('txLogList').replaceChildren(...sent.slice(0, 8).map(x => h('li', {}, h('span', {}, new Date(x.t * 1000).toLocaleTimeString([], { hour12: false })), h('span', {}, `${sentName(x.signal)}, ${where(x)}, VGA ${x.txvga} dB${x.amp ? ' and amplifier' : ''}, ${x.seconds} s${x.ended === 'done' ? '' : `, ${x.ended}`}`))));
}
function script() {
  try { const p = wanted(); showScript({ kind: 'transmit', what: kind === 'tone' ? 'tone' : p.params.file ? 'file' : p.params.signal.kind, ...(p.params || { amplitude: level().amplitude }), name: SIGNALS[kind].name, freq: p.freq, duration: parseFloat($('txDur').value) || 5, txvga: level().txvga, amp: level().amp, ppm: settings.ppm }); } catch (e) { say(e.message); }
}

const PORT = 'hackrf-web.txPort';
export function wire() {
  $('txKinds').replaceChildren(...Object.entries(SIGNALS).map(([k, s]) => h('button', { type: 'button', className: `kind ${k}`, on: { click: () => choose(k) } }, SHAPES[k] ? shape(SHAPES[k]) : null, s.name))); [...$('txKinds').children].forEach((b, i) => { b.dataset.kind = Object.keys(SIGNALS)[i]; });
  $('txRate').replaceChildren(new Option('to fit', '0'), ...[2, 4, 8, 10, 20].map(r => new Option(`${r} MHz`, r * 1e6)));
  strip = createStrip($('txStrip'), { widest: WIDEST, get: () => { const v = typed(), a = parseFloat(v.start) * 1e6, b = parseFloat(v.stop) * 1e6; return a >= 1e6 && a < b && b <= 6e9 ? [a, b] : null; },
    set: (a, b) => { for (const [name, f] of [['start', a], ['stop', b]]) $('txFields').querySelector(`[data-tx=${name}]`).value = +(f / 1e6).toFixed(6); changed(); },
    around: (lo, hi) => ({ bands: bandsIn(state.bands, settings.region, lo, hi).sort((a, b) => (b.hi - b.lo) - (a.hi - a.lo)).filter((b, i, all) => all.slice(0, i).every(o => b.lo >= o.hi || b.hi <= o.lo)).map(b => [b.lo, b.hi, b.name]), never: (limits?.protected || []).filter(([a, b]) => a < hi && b > lo) }) });
  try { const s = JSON.parse(localStorage.getItem(PORT) || '{}'), at = $('txPort').querySelector(`[value="${['load', 'cable', 'antenna'].includes(s.port) ? s.port : 'load'}"]`); at.checked = true; if (s.atten >= 0 && s.atten <= 120) $('txAtten').value = s.atten; } catch {}
  $('txPortForm').addEventListener('input', () => { try { localStorage.setItem(PORT, JSON.stringify({ port: $('txPort').querySelector(':checked').value, atten: parseFloat($('txAtten').value) })); } catch {} drawPort(); }); $('txPortForm').addEventListener('submit', e => e.preventDefault());
  $('txForm').addEventListener('input', e => { if (e.target.id === 'txFreq') $('txFreq').dataset.typed = '1'; if (e.target.id === 'txFile') delete $('txFreq').dataset.typed; if (e.target.id === 'txvga') $('txvgaOut').textContent = $('txvga').value; if (e.target.id === 'txAmpl') $('txAmplOut').textContent = $('txAmpl').value; changed(); });
  $('txForm').addEventListener('submit', e => e.preventDefault());             // Enter in a field never transmits
  $('txEnable').addEventListener('change', enableTx); $('txRxBtn').addEventListener('click', receiver); $('txBtn').addEventListener('click', transmit); $('txStop').addEventListener('click', stopTx); $('txBadge').addEventListener('click', stopTx);
  $('txPy').addEventListener('click', script); $('limEdit').addEventListener('click', () => openLimits(limits, limitsChanged));
  new ResizeObserver(() => { if (!$('transmit').hidden) refreshTransmit(); }).observe($('txOut')); $('txWave').addEventListener('toggle', refreshTransmit); choose('tone');
}
/** What each looks like in a spectrum, or on and off for Morse, 84 by 30. */
const SHAPES = { tone: 'M2 27H40V5H44V27H82', fm: 'M2 27H27L32 12L36 18L42 8L48 18L52 12L57 27H82', am: 'M2 27H29V16H32V27H40V5H44V27H52V16H55V27H82', digital: 'M2 27H20C27 27 28 9 33 9C38 9 38 15 42 15C46 15 46 9 51 9C56 9 57 27 64 27H82', chirp: 'M2 27H16V9H68V27H82', two_tone: 'M2 27H32V7H35V27H49V7H52V27H82', morse: 'M2 18H13V7H30V18H37V7H43V18H50V7H67V18H82' };
function shape(d) { const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path'); s.setAttribute('viewBox', '0 0 84 30'); s.setAttribute('aria-hidden', 'true'); p.setAttribute('d', d); s.append(p); return s; }
