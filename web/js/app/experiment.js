// experiment.js — repeatable work: notes, details in every file, reading them back, the board's
// clock, the level scale, and the current job as a Python script.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS } from '../device/models.js';
import { fmtHzExact, nearestIndex } from '../sa.js';
import * as configs from '../ui/configs.js';
import { EXPERIMENT, FORMAT, cleanExperiment, differences, inCsv, inPng, readDetails } from '../ui/details.js';
import { h } from '../ui/dom.js';
import { download } from '../ui/export.js';
import { calibrate } from '../ui/level.js';
import { script } from '../ui/pyscript.js';
import { save as saveSettings, settings } from '../ui/settings.js';
import { fillKeep, listenParams } from './listening.js';
import { decoderName, monitorParams } from './monitoring.js';
import { con } from './parts.js';
import { formKey, paramsOf, run, setForm } from './session.js';
import { useFields } from './setups.js';
import { $, APP_VERSION, OLD_BRIDGE, chart, replaying, state } from './state.js';
import { fault, refreshSessionUi } from './view.js';

// ---- writing them
const LIKE = ['region', 'removeDc', 'avgCount', 'refDbm', 'floorDbm', 'waterfallSecs'];
/** What the files made now should say about how, or null if that is switched off. */
export function detailsNow() {
  if (!settings.details) return null;
  const rf = state.rf, b = rf?.board, s = state.session, say = state.health;
  return { format: FORMAT, version: 1, written: new Date().toISOString(), app: APP_VERSION, experiment: cleanExperiment(settings.experiment),
    board: b && !state.demo ? { name: b.name || 'HackRF', ...(settings.detailsSerial && { serial: b.serial }), firmware: b.firmware || b.firmware_version } : state.demo ? { name: 'demo' } : null,
    setup: configs.make(Object.fromEntries(LIKE.map(k => [k, settings[k]])), configs.readFields($), {}, APP_VERSION),
    clock_ppm: settings.ppm, ...(settings.dbm && settings.cal && { level: settings.cal }),
    used: { session: s.state === 'idle' ? null : s.settings, signal: say && { verdict: say.verdict, adc_counts: say.adc_counts, peak_dbfs: say.peak_dbfs, clip_fraction: say.clip_fraction, arriving: say.arriving }, versions: { 'hackrf-web': state.hello?.version, hackrfpy: state.preflight?.version, tools: state.preflight?.tool_version } } };
}
/** For calls that make a file. An old bridge would not know what to do with it. */
export const withDetails = p => { const d = state.rf?.has('details') && detailsNow(); return d ? { ...p, details: d } : p; };
/** Download a CSV or a picture with the details in it. */
export async function save(name, blob) { const d = detailsNow(); download(name, /\.csv$/.test(name) ? inCsv(blob, d) : /\.png$/.test(name) ? await inPng(blob, d) : blob); }

// ---- reading them
const own = id => ($(id).labels?.[0]?.textContent || id).replace(/\s*(\d+\s*dB|off|-?\d+ dBFS)?\s*$/, '').trim();
const shown = (id, v) => { const el = $(id); return typeof v === 'boolean' ? (v ? 'on' : 'off') : [...(el.options || [])].find(o => o.value === String(v))?.text ?? v; };
/** With the name of its group: several have a From, a To or a Frequency. */
const label = id => { const group = $(id).closest('.part')?.querySelector('.name')?.textContent; return group ? `${group}: ${own(id)}` : own(id); };
const named = fields => Object.fromEntries(Object.entries(fields).filter(([id]) => configs.FIELDS.includes(id)).map(([id, v]) => [label(id), shown(id, v)]));
const words = e => Object.fromEntries(Object.entries(cleanExperiment(e)).map(([k, v]) => [EXPERIMENT[k], v]));
/** What a file says about how it was made, by the names on the screen. The fields of the Runs tab only count for a run. */
export function facts(d) {
  const fields = Object.fromEntries(Object.entries(d.setup?.fields || {}).filter(([k]) => d.run || !/^(run|step)[A-Z]/.test(k))), amp = d.used?.session?.amp, power = d.used?.session?.antenna_power;
  return { ...words(d.experiment), ...named(fields), ...(d.clock_ppm != null && { 'Clock correction (ppm)': d.clock_ppm }), ...(amp != null && { 'RF amplifier': amp ? 'on' : 'off' }), ...(power != null && { 'Antenna power': power ? 'on' : 'off' }), ...(d.board?.name && { Board: `${d.board.name}${d.board.serial ? ` ${String(d.board.serial).slice(-8)}` : ''}` }) };
}
/** Say what a file was made with, and what is different now. */
export function showDetails(d, name) {
  const s = d.used.session || {}, amp = s.amp != null && s.amp !== $('amp').checked, power = s.mode && !!s.antenna_power !== $('antPower').checked, there = facts({ ...d, used: null, board: null }), here = facts({ experiment: settings.experiment, setup: { fields: configs.readFields($) }, clock_ppm: settings.ppm, run: d.run });
  const diff = differences(there, here).filter(([k]) => k in there), when = new Date(d.written || NaN), known = !Number.isNaN(+when);
  $('detailsTitle').textContent = d.experiment.name || name; $('detailsWhen').textContent = [name, known && when.toLocaleString(), d.board?.name && `${d.board.name}${d.board.serial ? ` · ${String(d.board.serial).slice(-8)}` : ''}`, d.used.signal?.arriving != null && d.used.signal.arriving < 0.95 && 'samples were lost'].filter(Boolean).join(' · ');
  $('detailsNotes').textContent = d.experiment.notes || ''; $('detailsNotes').hidden = !d.experiment.notes;
  $('detailsSame').textContent = diff.length ? '' : 'Everything is set the same now.';
  $('detailsTable').hidden = !diff.length; $('detailsTable').tBodies[0].replaceChildren(...diff.map(([k, a, b]) => h('tr', {}, h('td', {}, k), h('td', {}, a || '—'), h('td', {}, b || '—'))));
  $('detailsAmp').hidden = !amp && !power; $('detailsAmp').textContent = `It was made with ${[amp && `the RF amplifier ${s.amp ? 'on' : 'off'}`, power && `antenna power ${s.antenna_power ? 'on' : 'off'}`].filter(Boolean).join(' and ')}. Switch that yourself, if it is safe for what is connected.`;
  $('detailsUse').hidden = !d.setup; $('detailsUse').onclick = () => {
    const odd = useFields(configs.parse(JSON.stringify(d.setup))); $('details').close(); if (d.used.session?.mode) setForm(d.used.session.mode === 'sweep' ? 'sweep' : 'iq');
    con.dim(`using the settings of ${name}${odd.length ? `; left out, because they don't fit here: ${odd.join(', ')}` : ''}`); };
  $('details').showModal();
}
export async function detailsOf(name) {
  try { const d = (await state.rf.recordDetails(name)).details; if (!d?.format) throw new Error('This recording does not say how it was made.'); showDetails({ ...d, experiment: d.experiment || {}, used: d.used || {} }, name); } catch (e) { fault(e.message); }
}

// ---- the board's clock
const clockSay = t => { $('clockText').textContent = t; };
let measured = null;
function setPpm(v) { settings.ppm = Math.round(Math.min(100, Math.max(-100, Number.isFinite(v) ? v : 0)) * 100) / 100; saveSettings(); $('ppm').value = settings.ppm; refreshSessionUi(); }
/** Is IQ mode where a signal at f can be measured: in the span, and not under the DC spike? */
const beside = f => { const s = state.session, off = Math.abs(f - s.settings.center); return s.state === 'iq' && !replaying() && off >= 0.16e6 && off <= 0.38 * s.settings.sample_rate; };
async function measureClock() {
  const rf = state.rf, f = parseFloat($('clockFreq').value) * 1e6; if (!rf || state.busy) return;
  measured = null; $('clockUse').hidden = true;
  if (!rf.has('ppm')) { clockSay(state.demo ? 'The demo has no board to measure.' : OLD_BRIDGE); return; }
  if (!(f >= LIMITS.freqMin && f <= LIMITS.freqMax)) { clockSay('Type the frequency where the signal really is.'); return; }
  $('clockBtn').disabled = true;
  try {
    if (!beside(f)) {
      if (state.iqRec) throw new Error('Stop the recording first: this has to tune there.');
      clockSay('Tuning there…'); $('center').value = +((f > 2e6 ? f - 0.5e6 : f + 0.5e6) / 1e6).toFixed(4); $('presetSel').value = ''; setForm('iq'); await run(true); if (!beside(f)) throw new Error('IQ mode did not start there.');
    }
    clockSay('Listening for two seconds…'); const d = await rf.offset(f, $('clockKind').value);
    measured = d.ppm; clockSay(`It shows up ${Math.abs(Math.round(d.offset))} Hz too ${d.offset < 0 ? 'low' : 'high'}. This board's clock is ${Math.abs(d.ppm)} ppm too ${d.ppm < 0 ? 'slow' : 'fast'}.`); $('clockUse').hidden = d.ppm === settings.ppm;
  } catch (e) { clockSay(e.message); } finally { $('clockBtn').disabled = false; }
}

// ---- the level scale
function drawCal() {
  const c = settings.cal; $('dbmBox').disabled = !c; $('calText').textContent = c ? `Set on ${new Date(c.t).toLocaleDateString()}: ${c.dbm} dBm at ${fmtHzExact(c.freq)}. Other gains are worked out from it. Expect a few dB of error, and more the further away you tune.` : 'Not set. Levels are in dBFS.';
  $('calDrop').hidden = !c;
}
function setCal() {
  const sw = state.sweep, dbm = parseFloat($('calDbm').value), f = state.markers[0];
  const why = !Number.isFinite(dbm) || Math.abs(dbm) > 150 ? 'Type how strong the signal is, in dBm.' : f == null || !sw ? 'Put marker 1 on the signal first, in IQ mode.' : ''; if (why) { $('calText').textContent = why; return; }
  const c = calibrate(sw, nearestIndex(sw.f, f), dbm, Date.now()); if (!c) { $('calText').textContent = 'This works in IQ mode, with a board.'; return; }
  settings.cal = c; settings.dbm = true; saveSettings(); $('dbmBox').checked = true; drawCal(); chart.dirty = true;
}

// ---- as a Python script
/** What the open tab would do, for ui/pyscript.js. Throws an error if the fields make no sense. */
function job() {
  const tab = state.tab === 'rec' ? state.form : state.tab;
  if (tab === 'sweep') return { kind: 'scan', ...paramsOf('sweep'), ppm: settings.ppm };
  const iq = { ...paramsOf('iq'), ppm: settings.ppm, seconds: +$('recMax').value || 10 };
  if (tab === 'listen') { const p = listenParams(), off = Math.abs(p.freq - iq.center), bad = off < 0.1e6 || off > 0.4 * iq.sample_rate; return { ...iq, ...p, kind: 'listen', center: bad ? p.freq - 0.15 * iq.sample_rate : iq.center }; }
  if (tab === 'monitor') { const p = monitorParams(); return { ...iq, ...p, kind: 'monitor', f_min: p.f_min ?? null, f_max: p.f_max ?? null, freq: p.freq ?? null, label: decoderName(p.decode).replace(/ \(.*/, '') }; }
  return { ...iq, kind: 'iq' };
}
export function showScript(what) {
  let s; try { s = script(what || job(), { made: `${APP_VERSION} on ${new Date().toLocaleDateString('en-CA')}`, experiment: Object.entries(words(settings.experiment)) }); } catch (e) { fault(e.message); return; }
  $('scriptText').textContent = s.text; $('scriptName').textContent = s.name; $('scriptCopy').textContent = 'Copy';
  $('scriptSave').onclick = () => download(s.name, new Blob([s.text], { type: 'text/x-python' })); $('script').showModal();
}

/** Put what is stored into the fields of the two cards. */
export function fillExperiment() { for (const el of document.querySelectorAll('[data-exp]')) el.value = settings.experiment?.[el.dataset.exp] || ''; $('ppm').value = settings.ppm; drawCal(); }
export function wire() {
  fillExperiment(); fillKeep();
  for (const el of document.querySelectorAll('[data-exp]')) el.addEventListener('input', () => { settings.experiment = cleanExperiment({ ...settings.experiment, [el.dataset.exp]: el.value }); saveSettings(); });
  for (const id of ['detailsOpen', 'detailsOpen2']) $(id).addEventListener('click', () => $('detailsFile').click());
  $('detailsFile').addEventListener('change', async () => { const f = $('detailsFile').files[0]; $('detailsFile').value = ''; if (f) try { showDetails(await readDetails(f), f.name); } catch (e) { fault(`${f.name}: ${e.message}`); } });
  $('ppm').addEventListener('change', () => { setPpm(parseFloat($('ppm').value)); clockSay(''); }); $('clockBtn').addEventListener('click', measureClock);
  $('clockUse').addEventListener('click', () => { setPpm(measured); $('clockUse').hidden = true; clockSay('Saved. It counts from the next start.'); if (state.session.state === 'iq' && state.applied !== formKey() && !state.iqRec) run(true); });
  $('calBtn').addEventListener('click', setCal); $('calDrop').addEventListener('click', () => { settings.cal = null; settings.dbm = false; saveSettings(); $('dbmBox').checked = false; drawCal(); });
  $('pyBtn').addEventListener('click', () => showScript()); $('scriptCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('scriptText').textContent); $('scriptCopy').textContent = 'Copied'; } catch { $('scriptCopy').textContent = 'Select the text to copy it'; } });
  for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
}
