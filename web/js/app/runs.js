// runs.js — the Runs tab: recordings on a schedule, one setting in steps, and comparing two files.
// SPDX-License-Identifier: GPL-2.0-only
import { renderLines } from '../plot/lines.js';
import { fmtHz, fmtHzExact, fmtHzTo } from '../sa.js';
import { differences, readDetails } from '../ui/details.js';
import { h } from '../ui/dom.js';
import { stamp } from '../ui/export.js';
import { settings } from '../ui/settings.js';
import { VARY, apart, changed, lasts, outcome, progress, readCurve, span, stepsCsv, toValues } from '../ui/runform.js';
import { detailsNow, facts, save, showScript, withDetails } from './experiment.js';
import { con, recorder } from './parts.js';
import { loadRecordings } from './recordings.js';
import { paramsOf } from './session.js';
import { $, OLD_BRIDGE, replaying, state } from './state.js';
import { fault, refreshSessionUi } from './view.js';

const num = id => parseFloat($(id).value), text = (id, t) => { if ($(id).textContent !== t) $(id).textContent = t; };
const within = (id, lo, hi, what) => { const v = num(id); if (!(v >= lo && v <= hi)) throw new Error(`${what} must be ${lo} to ${hi}.`); return v; };
const size = n => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;
export const running = () => !!state.run?.on;

// ---------------------------------------------------------------- what to do
const iqNow = () => ({ ...paramsOf('iq'), ppm: settings.ppm });
function recordJob() {
  const count = Math.round(within('runCount', 1, 1000, 'The number of recordings')), seconds = within('runSecs', 0.01, 3600, 'The length'), every = within('runEvery', 0, 86400, 'The time from start to start');
  if (every && every < seconds) throw new Error('A recording is longer than the time from start to start. 0 makes them one right after the other.');
  return { kind: 'record', iq: iqNow(), count, seconds, every, wait: within('runWait', 0, 86400, 'The wait'), settle: within('runSettle', 0, 60, 'The time to settle') };
}
function stepsJob() {
  const vary = $('stepVary').value, values = toValues(vary, num('stepFrom'), num('stepTo'), num('stepBy')), width = within('stepWidth', 1, 10000, 'The channel width (kHz)') * 1e3;
  return { kind: 'steps', iq: iqNow(), vary, values, freq: vary === 'freq' ? values[0] : within('stepFreq', 1, 6000, 'The signal\'s frequency (MHz)') * 1e6, width, seconds: within('stepSecs', 0.05, 60, 'The time for each'), settle: within('stepSettle', 0, 60, 'The time to settle'), wait: within('stepWait', 0, 86400, 'The wait') };
}
const JOBS = { run: recordJob, step: stepsJob };
/** Say under a form what pressing its button will do. */
function foretell() {
  for (const [k, job] of Object.entries(JOBS)) {
    let t; try { const p = job(), rate = p.iq.sample_rate; t = p.kind === 'record' ? `${fmtHzExact(p.iq.center)}, ${fmtHz(rate)} wide, LNA ${p.iq.lna}, VGA ${p.iq.vga}, amplifier ${p.iq.amp ? 'on' : 'off'}${p.iq.antenna_power ? ', antenna power on' : ''}: as on the IQ tab and the gain card. Takes about ${span(lasts(p))} and ${size(2 * rate * p.count * p.seconds)}.` : `${p.values.length} step${p.values.length === 1 ? '' : 's'}, about ${span(lasts(p))}. All else is as on the IQ tab and the gain card.`; } catch (e) { t = e.message; }
    text(`${k}About`, t);
  }
}
function varyChanged() {
  const v = VARY[$('stepVary').value], [a, b, by] = v.start; $('stepFrom').value = a; $('stepTo').value = b; if (by != null) $('stepBy').value = by; showVary(); foretell();
}
function showVary() { const k = $('stepVary').value, v = VARY[k]; $('stepFromUnit').textContent = $('stepToUnit').textContent = $('stepByUnit').textContent = `(${v.unit})`; $('stepByField').hidden = !!v.of; $('stepFreqField').hidden = k === 'freq'; }

async function start(k) {
  const rf = state.rf; if (!rf || state.busy) return;
  if (running()) return stop();
  try {
    const p = JOBS[k](); if (state.iqRec || recorder.on) throw new Error('Stop the recording first.'); if (state.session.state === 'tx') throw new Error('Stop transmitting first.');
    state.busy = 'starting'; refreshSessionUi(); if (state.session.state !== 'idle') await rf.stop();
    runChanged(await rf.runStart(withDetails(p)));
  } catch (e) { text(`${k}About`, e.message); if (state.rf === rf) fault(e.message); } finally { state.busy = false; refreshSessionUi(); }
}
export async function stop() { try { await state.rf?.runStop(); } catch (e) { fault(e.message); } }

// ---------------------------------------------------------------- how it goes
let ticking = null;
/** The event `run`, or what session.status says on connecting. */
export function runChanged(r) {
  const was = running(); state.run = r; clearInterval(ticking); ticking = null; if (r.on) ticking = setInterval(tell, 1000); tell(); drawRows();
  if (was && !r.on) { const said = outcome(r); if (['done', 'stopped'].includes(r.ended)) con.dim(`run: ${said}`); else fault(said); loadRecordings(); refreshSessionUi(); }
  if (!was && r.on) refreshSessionUi();
}
function tell() {
  const r = state.run; if (!r?.kind) { text('runState', state.demo ? 'Not in the demo.' : 'Nothing yet.'); $('runBar').hidden = true; return; }
  text('runState', r.on ? progress(r, Date.now() / 1000) : outcome(r)); $('runBar').hidden = !r.on; $('runBar').max = r.of; $('runBar').value = r.n;
}
export function refreshRuns() {
  const on = running(), can = !!state.rf?.has('runs') && !replaying(), busy = !!state.busy; $('runsTab').classList.toggle('on', on);
  for (const [id, kind] of [['runGo', 'record'], ['stepGo', 'steps']]) { const mine = on && state.run.kind === kind; $(id).disabled = !can || busy || (on && !mine) || state.session.state === 'tx'; $(id).textContent = mine ? 'Stop' : kind === 'record' ? 'Start recording' : 'Start stepping'; $(id).classList.toggle('running', mine); $(id).title = can ? '' : !state.rf ? 'Connect to a bridge first.' : state.demo ? 'Not in the demo.' : replaying() ? 'This needs a board.' : OLD_BRIDGE; }
  if (!$('runs').hidden) foretell(); tell(); $('nowB').disabled = !state.sweep;
}
function canvas(id) { const c = $(id), W = c.clientWidth, H = c.clientHeight, dpr = window.devicePixelRatio || 1; if (!W) return null; c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); const ctx = c.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); return [ctx, W, H]; }
const axis = vary => (x, by) => VARY[vary].unit === 'dB' ? `${+x.toFixed(1)} dB` : fmtHzTo(x, by);
function drawRows() {
  const r = state.run, rows = r?.rows || [], steps = r?.kind === 'steps' && rows.length > 0;
  $('runFiles').replaceChildren(...(r?.kind === 'record' ? rows : []).slice(-50).reverse().map(x => h('li', {}, h('div', {}, h('b', { title: x.name }, x.name), h('span', {}, [new Date(x.t * 1000).toLocaleTimeString(), `${x.seconds} s`, x.late > 0.1 && `${x.late.toFixed(1)} s late`, x.arriving != null && x.arriving < 0.95 && 'samples were lost'].filter(Boolean).join(' · '))))));
  for (const id of ['stepTable', 'stepLevels', 'stepSnr', 'stepTools']) (id.startsWith('stepL') || id === 'stepSnr' ? $(id).parentElement : $(id)).hidden = !steps; $('runPath').textContent = r?.path && steps ? `Written to ${r.path}` : ''; if (!steps) return;
  const v = VARY[r.vary], cell = t => h('td', {}, t); $('stepHead').textContent = v.name;
  $('stepTable').tBodies[0].replaceChildren(...rows.map(x => h('tr', {}, cell(v.show(x.value)), cell(x.level?.toFixed(1) ?? '—'), cell(x.noise?.toFixed(1) ?? '—'), cell(x.snr?.toFixed(1) ?? '—'), h('td', x.clipped >= 0.001 ? { className: 'bad', title: `${(100 * x.clipped).toFixed(1)}% of the samples clipped` } : {}, x.clipped >= 0.001 ? 'clipped' : `${Math.round(100 * Math.min(1, x.peak / 127))}%`))));
  const X = rows.map(q => q.value), one = canvas('stepLevels'), two = canvas('stepSnr'); if (!one || !two) return;
  renderLines(...one, { lines: [{ name: 'signal', x: X, y: rows.map(q => q.level), color: '--trace', dots: true }, { name: 'noise', x: X, y: rows.map(q => q.noise), color: '--avg', dots: true }], xText: axis(r.vary), yTitle: 'dBFS' });
  renderLines(...two, { lines: [{ name: 'above the noise', x: X, y: rows.map(q => q.snr), color: '--trace', dots: true }], xText: axis(r.vary), yTitle: 'dB above the noise' });
}

// ---------------------------------------------------------------- comparing
const pair = { a: null, b: null };      // { name, details, curve }
async function readFile(file) {
  if (file.size > 300e6 && /\.csv$/i.test(file.name)) throw new Error('That file is too large.');
  let details = null, why = ''; try { details = await readDetails(file); } catch (e) { why = e.message; }
  const curve = /\.csv$/i.test(file.name) ? readCurve(await file.text()) : null; if (!details && !curve) throw new Error(why); return { name: file.name, details, curve };
}
/** The trace that is on screen, as if it had been saved. */
function onScreen() { const s = state.sweep; return { name: `on screen, ${new Date(s.t).toLocaleTimeString()}`, details: detailsNow(), curve: { kind: 'trace', x: Array.from(s.f), y: Array.from(s.dbm), unit: (s.unit || 'dB').replace(/[^A-Za-z]/g, '') } }; }
function drawPair() {
  const { a, b } = pair; for (const k of ['a', 'b']) text(`${k}Name`, pair[k]?.name || 'none yet');
  const why = a && b ? !a.curve || !b.curve ? 'Lines are drawn for CSVs of a trace and of a run in steps.' : apart(a.curve, b.curve) : '', both = a?.curve && b?.curve && !why;
  $('pairPlot').parentElement.hidden = !both; let said = a && b ? why : 'Choose two files.';
  if (both) {
    const X = a.curve.kind === 'steps' ? axis(a.curve.vary) : fmtHzTo, at = canvas('pairPlot'); if (at) renderLines(...at, { lines: [{ name: 'A', x: a.curve.x, y: a.curve.y, color: '--trace' }, { name: 'B', x: b.curve.x, y: b.curve.y, color: '--minhold' }], xText: X, yTitle: a.curve.unit });
    const c = changed(a.curve, b.curve), dbs = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)} dB`; if (c) said = `B against A: ${dbs(c.mid)} at a typical point, and ${dbs(c.most)} at ${a.curve.kind === 'steps' ? VARY[a.curve.vary].show(c.at) : fmtHzExact(Math.round(c.at / 1e3) * 1e3)}, where they differ most.`;
    const notes = [['A', a], ['B', b]].filter(([, q]) => q.curve.note).map(([k, q]) => `${k} is ${q.curve.note}.`); if (notes.length) said += ` ${notes.join(' ')}`;
  }
  text('pairSaid', said);
  const known = a?.details && b?.details, diff = known ? differences(facts(a.details), facts(b.details)) : []; $('pairTable').hidden = !diff.length;
  $('pairTable').tBodies[0].replaceChildren(...diff.map(([k, p, q]) => h('tr', {}, h('td', {}, k), h('td', {}, p || '—'), h('td', {}, q || '—'))));
  text('pairSame', !a || !b ? '' : known ? diff.length ? '' : 'All settings are the same.' : `${!a.details ? 'A' : 'B'} does not say how it was made, so the settings can't be compared.`);
}

/** After the theme or the size changed, or the tab was opened. */
export function redrawRuns() { if ($('runs').hidden) return; foretell(); drawRows(); drawPair(); }
export function wire() {
  $('stepVary').replaceChildren(...Object.entries(VARY).map(([k, v]) => new Option(v.name, k))); $('stepVary').value = 'vga'; varyChanged(); $('stepVary').addEventListener('change', varyChanged);
  for (const [id, k] of [['runForm', 'run'], ['stepForm', 'step']]) { $(id).addEventListener('input', foretell); $(id).addEventListener('submit', e => { e.preventDefault(); if (!$(`${k}Go`).disabled) start(k); }); $(`${k}Py`).addEventListener('click', () => { try { const p = JOBS[k](); showScript({ ...p.iq, ...p, iq: undefined, kind: p.kind }); } catch (e) { text(`${k}About`, e.message); } }); }
  $('stepCsv').addEventListener('click', () => save(`steps-${state.run.vary}-${stamp()}.csv`, stepsCsv(state.run)));
  for (const k of ['a', 'b']) {
    $(`${k}Btn`).addEventListener('click', () => $(`${k}File`).click());
    $(`${k}File`).addEventListener('change', async () => { const f = $(`${k}File`).files[0]; $(`${k}File`).value = ''; if (!f) return; try { pair[k] = await readFile(f); drawPair(); } catch (e) { pair[k] = null; drawPair(); text('pairSaid', `${f.name}: ${e.message}`); } });
  }
  $('nowB').addEventListener('click', () => { if (state.sweep) { pair.b = onScreen(); drawPair(); } });
  const seen = new ResizeObserver(redrawRuns); for (const id of ['stepResult', 'pairCard']) seen.observe($(id)); tell(); drawRows(); drawPair();
}
export const refreshVary = showVary;
