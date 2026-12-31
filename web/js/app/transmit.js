// transmit.js — the Transmit tab: what is on the antenna port, the signal, what goes out, and sending it.
// SPDX-License-Identifier: GPL-2.0-only
import { frameToSweep } from '../device/hackrf.js';
import { bandsIn } from '../plot/bands.js';
import { renderIqTime } from '../plot/iq.js';
import { buildPixels, DEFAULT_PALETTE, PALETTES } from '../plot/palettes.js';
import { renderSpectrum } from '../plot/spectrum.js';
import { h } from '../ui/dom.js';
import { settings } from '../ui/settings.js';
import { GROUPS, INPUT_RATING, PART, SIGNALS, WIDEST, contents, fieldsOf, forbidden, impairOf, mostOut, numbers, onReceiver, plan, rangesText, sentName, span, tooMuch } from '../ui/txform.js';
import { boxOf, createFall } from '../ui/txfall.js';
import { createStrip } from '../ui/txstrip.js';
import { showScript, withDetails } from './experiment.js';
import { listen } from './listening.js';
import { startMonitor } from './monitoring.js';
import { con } from './parts.js';
import { running, stop as stopRun } from './runs.js';
import { cancelled, run, setForm } from './session.js';
import { $, OLD_BRIDGE, replaying, state } from './state.js';
import { openLimits } from './txlimits.js';
import { refreshSequence, sequenceAt } from './txsequence.js';
import { fault, refreshSessionUi } from './view.js';

const aloud = t => { $('saidAloud').textContent = t; };
let kind = 'tone', ready = null, readyFor = '', making = '', turn = 0, timer = null, limits = null, busy = false, strip = null;
let air = null, clock = null, own = true;      // while something is on air: { until, total }; did this page send it?
let touched = 0, looks = 0, parts = [], fall = null, inside = null;        // the small waterfall; what was recognised: { id, … } once it is known
let usualFreq = '';
let before = null;                     // what was received before Stop receiving: { form, listening, monitor }
const say = t => { $('txStatus').textContent = t; }, can = () => !!state.rf?.has('tx_send'), onAir = () => state.session.state === 'tx';
const level = () => ({ txvga: +$('txvga').value, amp: $('txAmp').checked, amplitude: +$('txAmpl').value });

// ---------------------------------------------------------------- what the fields say
const typed = () => Object.fromEntries([...$('txFields').querySelectorAll('[data-tx]')].map(el => [el.dataset.tx, el.value]));
const once = () => kind !== 'tone' && $('txOnce').checked;
const FRESH = ['stereo', 'aprs', 'lora', 'ble', 'sound'];         // an older bridge doesn't know these
const cut = () => { if (kind !== 'file' || !$('txCut').checked) return null; const o = fall.seen, at = parseFloat($('txCh').value) * 1e6, width = parseFloat($('txChW').value) * 1e3; if (!o || !(at > 0 && width > 0)) throw new Error('Channel: its frequency and its width.'); return { offset: Math.round(at - o.center), width }; };
const harm = () => kind === 'tone' ? null : impairOf(Object.fromEntries([...$('txHarm').querySelectorAll('[data-imp]')].map(el => [el.dataset.imp, el.value])));
const wanted = () => plan(kind, typed(), { channel: cut(), impair: harm(), sound: $('txSound').value, fade: parseFloat($('txFade').value) || 0, freq: Math.round(parseFloat($('txFreq').value) * 1e6), once: once(), pause: parseFloat($('txPause').value) || 0, amplitude: +$('txAmpl').value, sample_rate: +$('txRate').value, offset: Math.round((parseFloat($('txOffset').value) || 0) * 1e3), file: $('txFile').value, remove_dc: $('txDc').checked, scale: $('txScale').checked });
const seconds = () => once() ? ready?.seconds || 0 : parseFloat($('txDur').value);
/** The plan, what is wrong with it, and what was prepared for it if that is still it. */
function look() {
  let p = null, wrong = ''; try { p = wanted(); } catch (e) { wrong = e.message; }
  const it = p?.params && ready && readyFor === JSON.stringify(p.params) ? ready : null;
  if (p && !once() && !(seconds() > 0)) wrong = 'Duration: more than 0 s.';
  if (p && !wrong) {
    // The board leaks a carrier where it is tuned to, so that counts, too, as in the bridge
    const at = span(p, it), reach = it?.reach || [Math.min(0, (at?.[0] ?? p.freq) - p.freq), Math.max(0, (at?.[1] ?? p.freq) - p.freq)];
    const most = state.hello?.tx_max_seconds; wrong = limits?.problem || forbidden(limits, p.freq + reach[0], p.freq + reach[1], it?.faint?.map(f => p.freq + f)) || tooMuch(limits, { ...level(), seconds: seconds() }) || (seconds() > most ? `This bridge allows ${most} s.` : '');
    return { p, it, at, wrong, limit: !!wrong };
  }
  return { p, it, at: p && span(p, it), wrong, limit: false };
}

// ---------------------------------------------------------------- showing it
/** Everything on this tab and in the top bar that depends on the board, the bridge or the fields. */
export function refreshTransmit() {
  const rf = state.rf, on = !!rf, receiving = state.session.state !== 'idle' && !onAir(), txCan = on && rf.canTx, txOk = on && rf.txOn, tone = kind === 'tone', file = kind === 'file';
  $('txEnable').disabled = !txCan; $('txEnable').checked = txOk; $('transmitTab').classList.toggle('on', onAir()); $('rfOut').classList.toggle('live', onAir()); $('txBadge').hidden = !onAir();
  $('txState').className = 'badge' + (onAir() ? ' onair' : txOk ? ' warn' : ''); $('txState').textContent = onAir() ? 'on air' : txOk ? 'enabled' : on && !txCan ? 'not available' : 'off';
  $('txWhy').textContent = !on ? 'Needs a connection to a bridge.' : txCan ? '' : state.demo ? 'The demo cannot transmit.' : state.hello?.tx_unlock === undefined ? OLD_BRIDGE : 'This bridge was started with --no-tx, or runs on macOS.';
  // receiving
  $('txRx').hidden = !on || onAir() || !(receiving || running() || before); $('txRxText').replaceChildren(...(receiving || running() ? ['Receiving: ', h('b', {}, heard())] : ['Receiving: off']));
  $('txRxBtn').textContent = running() ? 'Stop the run' : receiving ? 'Stop receiving' : `Resume ${before ? nameOf(before) : ''}`; $('txRxBtn').classList.toggle('primary', receiving || running()); $('txRxBtn').disabled = !!state.busy;
  $('txRxNote').textContent = receiving && state.iqRec ? 'That ends the recording, too.' : '';
  // the signal
  for (const b of $('txKinds').querySelectorAll('.kind')) { b.setAttribute('aria-pressed', String(b.dataset.kind === kind)); b.disabled = onAir() || (on && !can() && b.dataset.kind !== 'tone') || (on && FRESH.includes(b.dataset.kind) && !state.rf.has('tx_sound')); }
  $('txForm').classList.toggle('off', onAir()); for (const el of $('txForm').querySelectorAll('input, select, summary')) el.disabled = onAir(); $('txStrip').classList.toggle('off', onAir());
  for (const [id, show] of [['txFreqField', kind !== 'chirp' && kind !== 'ble'], ['txSoundField', kind === 'sound'], ['txCutRow', file && !!fall?.seen], ['txChField', $('txCut').checked], ['txChWField', $('txCut').checked], ['txFadeField', file || kind === 'sound'], ['txHarm', !tone && (!on || state.rf.has('tx_impair'))], ['txStrip', kind === 'chirp'], ['txFileField', file], ['txDcField', file], ['txScaleField', file], ['txOnceField', !tone], ['txMore', !tone], ['txRateField', !file && !FRESH.includes(kind)], ['txOffsetField', file ? $('txCut').checked : kind !== 'chirp' && kind !== 'sound'], ['txPauseField', !once()], ['txDurField', !once()], ['txAmplField', !file || $('txScale').checked]]) $(id).hidden = !show;
  if (!file) { $('txFall').hidden = $('txFallNote').hidden = $('txLabelField').hidden = true; } else if (fall?.seen) { $('txFall').hidden = $('txFallNote').hidden = false; $('txLabelField').hidden = !parts.length; fall.draw(); }
  const n = [...$('txHarm').querySelectorAll('[data-imp]')].filter(el => el.value.trim() && el.dataset.imp !== 'interferer_offset').length; $('txHarmNow').textContent = n ? `(${n} on)` : '';
  drawPort(); drawOutput(); refreshSequence();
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
  if (onAir() && (!own || state.session.settings.place)) return drawOther(state.session.settings);
  const rows = p ? numbers(p, it, level()) : []; if (at) { const inside = bandsIn(state.bands, settings.region, at[0], at[1]), whole = inside.filter(b => b.lo <= at[0] && b.hi >= at[1]), names = [...new Set((whole.length ? whole : inside).map(b => b.name))]; rows.splice(1, 0, ['Band', names.length > 3 ? `${names.slice(0, 3).join(', ')} …` : names.join(', ') || 'none listed']); }
  if (p && limits) rows.push(['Limits', limit ? 'outside' : 'within', limit]); $('txNumbers').replaceChildren(...rows.flatMap(([a, b, bad]) => [h('dt', {}, a), h('dd', { className: bad ? 'warn' : '' }, b)]));
  $('txNo').textContent = wrong; $('txNo').hidden = !wrong; $('txSeen').hidden = !p; if (p) $('txSeenText').textContent = onReceiver(p);
  $('txGo').hidden = onAir(); $('txAir').hidden = !onAir(); $('txOut').classList.toggle('live', onAir());
  $('txBtn').disabled = !rf?.txOn || receiving || running() || !!wrong || !p || unmade || busy || onAir(); $('txBtn').textContent = busy ? 'Starting…' : once() ? 'Transmit once' : `Transmit ${seconds() > 0 ? `${seconds()} s` : ''}`;
  $('txNeeds').textContent = !rf || !rf.canTx ? '' : rf.txOn && !receiving && !running() ? (unmade && !wrong && !$('txStatus').textContent ? 'Preparing…' : '') : rf.txOn ? 'Available when receiving is off.' : receiving || running() ? 'Available when transmit is enabled and receiving is off.' : 'Available when transmit is enabled.';
  $('limNow').replaceChildren(...(limits ? limitRows() : [['', state.rf ? '' : 'Shown when a bridge is connected.']]).flatMap(([a, b]) => [h('dt', {}, a), h('dd', {}, b)])); $('limEdit').disabled = !limits || onAir();
  const known = it && inside?.id === it.id ? inside : null; $('txIn').hidden = !p?.params?.file || !it || !state.rf?.has('tx_identify'); if (!$('txIn').hidden) { const c = known?.found ? contents(known) : { lines: [], note: known?.failed || 'Looking for signals it knows…' }; $('txInList').replaceChildren(...c.lines.map(t => h('li', {}, t))); $('txInNote').textContent = c.note; }
  strip.draw(); draw(it, p); want(p, wrong && !limit);
}
/** Another page is sending, or a sequence: what the bridge says about it, not what the fields here say. */
function drawOther(s) {
  const m = f => (f / 1e6).toFixed(3), rows = [['Signal', sentName(s.signal)], ['Frequency', s.signal.kind === 'chirp' ? `${m(s.freq - s.signal.width / 2)} to ${m(s.freq + s.signal.width / 2)} MHz` : `${m(s.freq)} MHz`], ['Gain', `VGA ${s.txvga} dB, amplifier ${s.amp ? 'on' : 'off'}`]];
  $('txNumbers').replaceChildren(...rows.flatMap(([a, b]) => [h('dt', {}, a), h('dd', {}, b)])); $('txGo').hidden = $('txSeen').hidden = $('txIn').hidden = $('txNo').hidden = true; $('txAir').hidden = false; $('txOut').classList.add('live'); $('limEdit').disabled = true; say(own ? '' : 'Started from another page.'); strip.draw(); draw(null, null);
}
function limitRows() {
  const both = [limits.bridge, limits], own = limits.ranges.length ? limits.ranges : limits.bridge.ranges;
  return [['Bands', own.length ? `${rangesText(own).replaceAll('-', ' to ')} MHz` : 'all except protected'], ['TX VGA', `up to ${Math.min(...both.map(x => x.max_txvga))} dB`], ['Amplifier', both.every(x => x.amp) ? 'allowed' : 'off'], ['Duration', `up to ${Math.min(...both.map(x => x.max_seconds), state.hello?.tx_max_seconds ?? 600)} s`]];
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
  const mine = ++turn; making = key; if (!busy) say(kind === 'file' ? 'Reading the recording…' : '');
  try {
    const made = await rf.txPrepare(p.params); if (state.rf !== rf || turn !== mine) return;
    ready = made; readyFor = key; if (p.params.file && rf.has('tx_identify')) lookInside(rf, made.id); if (!busy) say(''); if (made.center && !$('txFreq').dataset.typed) $('txFreq').value = +(made.center / 1e6).toFixed(6);
  } catch (e) { if (turn !== mine) return; ready = null; readyFor = key; throw e; } finally { if (turn === mine) making = ''; refreshTransmit(); }
}

/** What is in the recording, as far as the decoders can tell. For the person who decides; nothing depends on it. */
async function lookInside(rf, id) {
  let got; try { got = await rf.txIdentify(id); } catch (e) { got = { failed: e.message }; } if (state.rf === rf && ready?.id === id) { inside = { ...got, id }; refreshTransmit(); }
}
/** The small waterfall of the chosen recording. */
async function showFall() {
  const mine = ++looks;
  const rf = state.rf, name = $('txFile').value; fall.show(null); $('txFallNote').hidden = true; $('txCut').checked = false; parts = []; $('txLabelField').hidden = true; if (!name || !rf?.has('overview')) { refreshTransmit(); return true; }
  const old = () => state.rf !== rf || mine !== looks || $('txFile').value !== name;
  try {
    const o = await rf.recordOverview(name); if (old()) return false; fall.show(o); setField('from', 0); setField('seconds', +Math.min(o.seconds, limits?.max_seconds ?? 30, state.hello?.tx_max_seconds ?? 30, 600).toFixed(2));
    $('txCh').value = +(o.center / 1e6).toFixed(6); $('txFallNote').textContent = `Drag over the part to send.${o.every ? '' : ' The picture is made from samples of the file, so a very short burst may not show.'}`;
    if (rf.has('labels')) { const { labels } = await rf.recordLabels(name); if (old()) return false; parts = labels; fall.mark(labels.map(a => boxOf(a, o))); $('txLabelField').hidden = !labels.length; $('txLabel').replaceChildren(new Option('choose one', ''), ...labels.map((a, i) => new Option(`${a.label} · ${+a.from.toFixed(3)} s, ${+a.seconds.toFixed(3)} s long`, i))); }
  } catch (e) { if (old()) return false; say(e.message); } changed(); return true;
}
/** The part with that label: its time, and its channel if it has one. */
function toLabel() {
  const a = parts[$('txLabel').value], o = fall.seen; if (!a || !o) return; $('txCut').checked = a.f_min != null && (a.f_max - a.f_min) < 0.88 * o.sample_rate; boxTo(boxOf(a, o));
}
const setField = (name, value) => { const el = $('txFields').querySelector(`[data-tx=${name}]`); if (el) el.value = value; };
/** The box over it, from the fields. */
function boxed() {
  const o = fall.seen, v = typed(); if (!o || kind !== 'file') return null; const from = parseFloat(v.from) || 0, long = parseFloat(v.seconds) || 0, l = Math.min(1, from / o.seconds), r = Math.min(1, (from + long) / o.seconds), tall = !$('txCut').checked; if (tall) return { box: { l, r, t: 0, b: 1 }, tall };
  const mid = 0.5 - (parseFloat($('txCh').value) * 1e6 - o.center) / o.sample_rate, half = parseFloat($('txChW').value) * 1e3 / o.sample_rate / 2; return Number.isFinite(mid + half) ? { box: { l, r, t: Math.max(0, mid - half), b: Math.min(1, mid + half) }, tall } : { box: { l, r, t: 0, b: 1 }, tall };
}
function boxTo({ l, r, t, b }) {
  const o = fall.seen, most = 0.89 * o.sample_rate; setField('from', +(l * o.seconds).toFixed(3)); setField('seconds', Math.max(0.01, +((r - l) * o.seconds).toFixed(3)));
  if ($('txCut').checked) { $('txCh').value = +((o.center + (0.5 - (t + b) / 2) * o.sample_rate) / 1e6).toFixed(5); $('txChW').value = +(Math.min(most, Math.max(1e3, (b - t) * o.sample_rate)) / 1e3).toFixed(1); } changed();
}
/** From the list of recordings: this one, on the Transmit tab. */
export function transmitThis(name) { $('transmitTab').click(); choose('file'); $('txFile').value = name; delete $('txFreq').dataset.typed; showFall(); }
/** The fields as they are now, to come back to; and back to them. */
const KEEP = ['txFreq', 'txDur', 'txvga', 'txAmpl', 'txRate', 'txOffset', 'txPause', 'txFade', 'txFile', 'txSound', 'txCh', 'txChW', 'txAmp', 'txOnce', 'txDc', 'txScale', 'txCut'], harmful = () => [...$('txHarm').querySelectorAll('[data-imp]')], valueOf = el => el.type === 'checkbox' ? el.checked : el.value;
export const formNow = () => ({ kind, typed: typed(), ids: Object.fromEntries([...KEEP.map(id => $(id)), ...harmful()].map(el => [el.id, valueOf(el)])) });
export async function formBack(f) {
  const mine = ++touched;
  const fill = () => { for (const [id, v] of Object.entries(f.ids)) { const el = $(id); if (el.type === 'checkbox') el.checked = v; else el.value = v; } for (const [name, v] of Object.entries(f.typed)) setField(name, v); $('txvgaOut').textContent = $('txvga').value; $('txAmplOut').textContent = $('txAmpl').value; $('txFreq').dataset.typed = '1'; };
  const shown = fall.seen?.name; touched = mine; choose(f.kind, false); fill();
  // The waterfall takes a while. Only what it sets by itself comes back after it, and only if nobody has touched anything since
  if (f.kind === 'file' && shown !== f.ids.txFile) { if (!await showFall() || touched !== mine) return; setField('from', f.typed.from); setField('seconds', f.typed.seconds); for (const id of ['txCh', 'txChW']) $(id).value = f.ids[id]; $('txCut').checked = f.ids.txCut; } changed();
}
/** Is the signal made, so that what is added is what was looked at? */
export const canAdd = () => { const { p, it, wrong } = look(); return !!p && !wrong && !onAir() && (!p.params || !!it); };
/** What the Sequence adds: the signal as it is set now. Throws what is wrong with it. */
export function forSequence() {
  const { p, it, wrong } = look(); if (wrong) throw new Error(wrong); if (p.params && !it) throw new Error('It is still being prepared.'); const prepare = p.params || { signal: { kind: 'carrier' }, amplitude: level().amplitude }, { txvga, amp } = level();
  return { form: formNow(), prepare, freq: p.freq, txvga, amp, seconds: once() ? null : seconds(), long: once() ? ready?.seconds || 0 : seconds() };
}
/** Send a sequence that the bridge has made. The same button to stop, the same card that says so. */
export async function sendPlan(id) {
  const rf = state.rf; busy = true; say(''); refreshTransmit(); try { await rf.txSend(withDetails({ id, ppm: settings.ppm })); state.mine = state.session.state !== 'idle'; } finally { busy = false; refreshTransmit(); }
}
export const canSend = () => { const receiving = state.session.state !== 'idle' && !onAir(); return !!state.rf?.txOn && !receiving && !running() && !busy && !onAir() && !!state.rf.has('tx_sequence'); };

// ---------------------------------------------------------------- choosing
function choose(to, load = true) {
  if (load) touched++;
  // A recording brings its own frequency. It takes that away again, unless somebody typed another
  if (to === 'file' && kind !== 'file') usualFreq = $('txFreq').value; else if (kind === 'file' && to !== 'file' && !$('txFreq').dataset.typed) $('txFreq').value = usualFreq;
  kind = to; const s = SIGNALS[kind]; $('txName').textContent = s.name; $('txUse').textContent = s.use; $('txSourceName').textContent = kind === 'sound' ? 'Sound file' : 'Recording'; $('txSource').hidden = kind !== 'file' && kind !== 'sound'; $('txParts').hidden = !s.fields.length; $(kind === 'file' || kind === 'sound' ? 'txSource' : 'txWhere').after($('txParts')); $('txPartsName').textContent = PART[kind] || 'What it says';
  $('txFields').replaceChildren(...s.fields.map(([name, label, type, value, min, max]) => {
    const id = `tx-${name}`, el = type === 'select' ? h('select', { id }, ...choices(min, value)) : h('input', { id, type, ...(type === 'number' ? { min, max, step: 'any' } : { maxLength: 2100, spellcheck: false }), value }); el.dataset.tx = name;
    return h('div.field', {}, h('label', { htmlFor: id }, label), el);
  }));
  if (load && kind === 'file' && fall && !fall.seen && $('txFile').value) showFall(); else changed();
}
const option = ([v, t], value) => new Option(t, v, v === value, v === value);
function choices(list, value) { const groups = [...new Set(list.map(c => c[2]))]; return groups[0] ? groups.map(label => h('optgroup', { label }, ...list.filter(c => c[2] === label).map(c => option(c, value)))) : list.map(c => option(c, value)); }
function changed() {
  say(''); if (!ready) readyFor = '';             // it could not be made: try again
  const use = fieldsOf(kind, typed().modulation, typed().mode).map(f => f[0]); for (const el of $('txFields').querySelectorAll('[data-tx]')) el.closest('.field').hidden = !use.includes(el.dataset.tx); refreshTransmit();
}
/** The recordings that could be sent: from record.list. */
export function fillTxFiles(list, others = []) { const wavs = others.filter(o => o.format === 'wav'), snd = $('txSound'), had = snd.value; snd.replaceChildren(new Option(wavs.length ? 'choose one' : 'no WAV files in the folder', ''), ...wavs.map(o => new Option(o.name, o.name))); snd.value = wavs.some(o => o.name === had) ? had : ''; const el = $('txFile'), was = el.value; el.replaceChildren(new Option(list.length ? 'choose one' : 'none in the folder', ''), ...list.filter(r => !r.problem).map(r => new Option(`${r.title || r.name} · ${+(r.center / 1e6).toFixed(3)} MHz · ${r.seconds} s`, r.name))); el.value = [...el.options].some(o => o.value === was) ? was : ''; if (kind === 'file' && fall && (was && !el.value || el.value && !fall.seen && !onAir())) showFall(); }
/** The bridge is there, or gone. */
export async function loadTransmit() {
  ready = limits = before = inside = null; fall.show(null); readyFor = making = ''; turn++; clearTimeout(timer); $('txLogList').replaceChildren(); $('txLogPath').textContent = ''; refreshTransmit();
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
  // Only what the Check and send card shows, down to the frequency: it has been made, and nothing was typed since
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
export function txBegan(s, first = true) { if (first) own = busy; sequenceAt(own ? s.place || null : null); const total = s.duration || 0; air = { until: performance.now() + total * 1000, total }; clearInterval(clock); clock = setInterval(tick, 100); tick(); say(''); if (first) aloud(`On air at ${+(s.freq / 1e6).toFixed(4)} MHz.`); if (!$('transmit').hidden) requestAnimationFrame(() => { $('txAir').scrollIntoView({ block: 'nearest' }); if (first && own && (!document.activeElement || document.activeElement === document.body || $('txOut').contains(document.activeElement) || document.activeElement.id === 'seqGo')) $('txStop').focus({ preventScroll: true }); }); }
export function txEnded(reason) { const there = document.activeElement === $('txStop'); clearInterval(clock); air = null; sequenceAt(null); aloud('Off the air.'); if (there) requestAnimationFrame(() => (list => list.find(b => !b.disabled) || $('txEnable'))([$('txBtn'), $('seqGo')]).focus({ preventScroll: true })); say(reason && reason !== 'stopped' ? `It failed: ${reason}` : ''); }
/** The bridge's own count, once a second. */
export function txLeft({ seconds_left }) { if (air) { air.until = performance.now() + seconds_left * 1000; tick(); } }
function tick() { const left = Math.max(0, (air.until - performance.now()) / 1000); $('txLeft').textContent = `${left.toFixed(1)} of ${air.total.toFixed(1)} s left${state.session.settings.place ? `, ${state.session.settings.place.join(' of ')}` : ''}`; $('txBar').value = air.total ? 1 - left / air.total : 0; }
/** tx_log: what was sent since the bridge started. */
export function showSent({ path, sent }) {
  $('txLogPath').textContent = sent.length ? path : 'Each transmission is written to transmit-log.csv in the recordings folder.';
  const m = f => +(f / 1e6).toFixed(4), where = x => x.signal.kind === 'chirp' ? `${m(x.freq - x.signal.width / 2)} to ${m(x.freq + x.signal.width / 2)} MHz` : `${m(x.freq)} MHz`;
  $('txLogList').replaceChildren(...sent.slice(0, 8).map(x => h('li', {}, h('span', {}, new Date(x.t * 1000).toLocaleTimeString([], { hour12: false })), h('span', {}, `${sentName(x.signal)}, ${where(x)}, VGA ${x.txvga} dB${x.amp ? ' and amplifier' : ''}, ${x.seconds} s${x.ended === 'done' ? '' : `, ${x.ended}`}`))));
}
function script() {
  try { const p = wanted(); showScript({ kind: 'transmit', what: kind === 'tone' ? 'tone' : 'made', params: p.params, amplitude: level().amplitude, name: SIGNALS[kind].name, freq: p.freq, duration: parseFloat($('txDur').value) || 5, txvga: level().txvga, amp: level().amp, ppm: settings.ppm }); } catch (e) { say(e.message); }
}

const PORT = 'hackrf-web.txPort';
export function wire() {
  $('txKinds').replaceChildren(...GROUPS.map(([title, kinds]) => h('div', { role: 'group', ariaLabel: title }, h('h4', {}, title), h('div.tiles', {}, ...kinds.map(k => { const b = h('button', { type: 'button', className: `kind ${k}`, on: { click: () => choose(k) } }, shape(SHAPES[k]), SIGNALS[k].tile || SIGNALS[k].name); b.dataset.kind = k; return b; })))));
  $('txRate').replaceChildren(new Option('to fit', '0'), ...[2, 4, 8, 10, 20].map(r => new Option(`${r} MHz`, r * 1e6)));
  strip = createStrip($('txStrip'), { widest: WIDEST, get: () => { const v = typed(), a = parseFloat(v.start) * 1e6, b = parseFloat(v.stop) * 1e6; return a >= 1e6 && a < b && b <= 6e9 ? [a, b] : null; },
    set: (a, b) => { for (const [name, f] of [['start', a], ['stop', b]]) $('txFields').querySelector(`[data-tx=${name}]`).value = +(f / 1e6).toFixed(6); changed(); },
    around: (lo, hi) => ({ bands: bandsIn(state.bands, settings.region, lo, hi).sort((a, b) => (b.hi - b.lo) - (a.hi - a.lo)).filter((b, i, all) => all.slice(0, i).every(o => b.lo >= o.hi || b.hi <= o.lo)).map(b => [b.lo, b.hi, b.name]), never: (limits?.protected || []).filter(([a, b]) => a < hi && b > lo) }) });
  try { const s = JSON.parse(localStorage.getItem(PORT) || '{}'), at = $('txPort').querySelector(`[value="${['load', 'cable', 'antenna'].includes(s.port) ? s.port : 'load'}"]`); at.checked = true; if (s.atten >= 0 && s.atten <= 120) $('txAtten').value = s.atten; } catch {}
  $('txPortForm').addEventListener('input', () => { try { localStorage.setItem(PORT, JSON.stringify({ port: $('txPort').querySelector(':checked').value, atten: parseFloat($('txAtten').value) })); } catch {} drawPort(); }); $('txPortForm').addEventListener('submit', e => e.preventDefault());
  $('txForm').addEventListener('input', e => { touched++; if (e.target.id === 'txFreq') $('txFreq').dataset.typed = '1'; if (e.target.id === 'txFile') { delete $('txFreq').dataset.typed; showFall(); } if (e.target.id === 'txvga') $('txvgaOut').textContent = $('txvga').value; if (e.target.id === 'txAmpl') $('txAmplOut').textContent = $('txAmpl').value; changed(); });
  $('txForm').addEventListener('submit', e => e.preventDefault());             // Enter in a field never transmits
  $('txEnable').addEventListener('change', enableTx); $('txRxBtn').addEventListener('click', receiver); $('txBtn').addEventListener('click', transmit); $('txStop').addEventListener('click', stopTx); $('txBadge').addEventListener('click', stopTx);
  $('txPy').addEventListener('click', script); $('limEdit').addEventListener('click', () => openLimits(limits, limitsChanged));
  $('txLabel').addEventListener('change', e => { e.stopPropagation(); toLabel(); }); $('txLabel').addEventListener('input', e => e.stopPropagation());
  fall = createFall($('txFall'), { get: () => onAir() ? null : boxed(), set: boxTo, pixels: () => buildPixels(PALETTES[settings.palette] ? settings.palette : DEFAULT_PALETTE) });
  new ResizeObserver(() => { if (!$('transmit').hidden) refreshTransmit(); }).observe($('txOut')); $('txWave').addEventListener('toggle', refreshTransmit); choose('tone');
}
/** What each looks like in a spectrum, or on and off for Morse, 84 by 30. */
const SHAPES = { tone: 'M2 27H40V5H44V27H82', fm: 'M2 27H27L32 12L36 18L42 8L48 18L52 12L57 27H82', am: 'M2 27H29V16H32V27H40V5H44V27H52V16H55V27H82', digital: 'M2 27H20C27 27 28 9 33 9C38 9 38 15 42 15C46 15 46 9 51 9C56 9 57 27 64 27H82', chirp: 'M2 27H16V9H68V27H82', two_tone: 'M2 27H32V7H35V27H49V7H52V27H82', morse: 'M2 18H13V7H30V18H37V7H43V18H50V7H67V18H82', stereo: 'M2 27H22L28 11H37L42 5L47 11H56L62 27H64V20H67V27H82', aprs: 'M2 27H8V8H28V27H44V8H64V27H82', ble: 'M2 27H14V8H20V27H38V8H44V27H62V8H68V27H82', lora: 'M4 27L22 5V27L40 5V27L58 5V27L76 5V27', sound: 'M2 16H12L16 10L21 23L27 4L33 27L39 7L45 24L51 10L57 21L63 13L68 16H82', file: 'M8 7H26M34 7H52M60 7H78M8 16H78M8 25H40M50 25H78', custom: 'M12 6H72M12 15H72M12 24H72M28 2V10M54 11V19M38 20V28' };
function shape(d) { const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path'); s.setAttribute('viewBox', '0 0 84 30'); s.setAttribute('aria-hidden', 'true'); p.setAttribute('d', d); s.append(p); return s; }
