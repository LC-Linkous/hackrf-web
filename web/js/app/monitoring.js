// monitoring.js — the Monitor tab and its list at the bottom.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS } from '../device/models.js';
import { download, stamp } from '../ui/export.js';
import { showMenu } from '../ui/menu.js';
import { MONITORS, channelsOf, mustMove, usualFreq } from '../ui/monitors.js';
import { also, only } from '../ui/packetfilter.js';
import { settings } from '../ui/settings.js';
import { save, withDetails } from './experiment.js';
import { bursts, con, dock, explorer, picture, refreshDock } from './parts.js';
import { formKey, run, setSelect, setTab, updateRbw } from './session.js';
import { $, replaying, state } from './state.js';
import { drawRound, stopRound } from './turns.js';
import { fault, refreshSessionUi } from './view.js';

export const decoderName = kind => { const t = $('decodeSel').querySelector(`[value=${kind}]`).textContent; return t[0].toUpperCase() + t.slice(1); };
/** Decode one kind at one place: d as from decodersAt(). */
export async function decodeHere({ kind, channel, freq }) {
  stopRound(); $('roundSel').value = ''; drawRound(); setTab('monitor'); $('decodeSel').value = kind; fillChannels(); $('monChannel').value = channel; setMonitorFreq(freq); const c = channelsOf(kind, settings.region)[channel]; if (c?.[2]) $('loraWidth').value = c[2];
  const on = state.monitor.on; await moveMonitor(); if (!on) await startMonitor();
}
export function fillChannels() { const kind = $('decodeSel').value, chans = channelsOf(kind, settings.region); $('monChannel').replaceChildren(...chans.map(([name], i) => new Option(name, i)), ...(MONITORS[kind].free && chans.length ? [new Option('another frequency', '')] : [])); }
/** Another thing to look for: go to where it is, and show its list. */
export async function chooseDecode() {
  stopRound();
  const kind = $('decodeSel').value, chans = channelsOf(kind, settings.region);
  fillChannels();
  setMonitorFreq(usualFreq(kind, settings.region)); if (chans[0]?.[2]) $('loraWidth').value = chans[0][2];
  bursts.show(kind); showPacketTools(); refreshDock(); await moveMonitor();
}
export function setMonitorFreq(f) { if (f) $('monFreq').value = +(f / 1e6).toFixed(5); }
export const monitorFreq = () => { const f = Math.round(parseFloat($('monFreq').value) * 1e6); if (!(f >= LIMITS.freqMin && f <= LIMITS.freqMax)) throw new Error('Monitor: type a frequency from 1 MHz to 6 GHz.'); return f; };
/** Tune beside the frequency to decode, unless it is in the span already or a recording plays. */
export async function moveMonitor() {
  const m = MONITORS[$('decodeSel').value];
  try {
    if (m.rate && !replaying()) {
      const f = monitorFreq(), c = parseFloat($('center').value) * 1e6, rate = +$('sampleRate').value;
      if (mustMove($('decodeSel').value, f, c, rate)) { $('center').value = +((f + m.aside) / 1e6).toFixed(5); setSelect('sampleRate', m.rate); $('presetSel').value = ''; updateRbw(); }
    }
    refreshSessionUi(); if (state.monitor.on) await startMonitor();
  } catch (e) { fault(e.message); }
}
export function showPacketTools() { const k = bursts.kind; $('packetTools').hidden = k === 'bursts'; $('packetsPcap').hidden = !['ble', 'wifi'].includes(k); $('pictureTab').hidden = !MONITORS[k].picture && !picture.lines; if ($('pictureTab').hidden && dock.open === 'picture') dock.show('bursts'); }
export function monitorParams() { const above = +$('above').value, gap_ms = +$('gapMs').value; if (!(above >= 6 && above <= 60)) throw new Error('Monitor: 6 to 60 dB above the noise.'); if (!(gap_ms >= 0.5 && gap_ms <= 500)) throw new Error('Monitor: join pauses of 0.5 to 500 ms.'); const decode = $('decodeSel').value; return { decode, above, gap_ms, log: settings.packetLog, spreadsheet_safe: settings.csvSafe, ...(state.round && state.rf?.has('resume') && { resume: true }), ...(decode === 'bursts' && monitorRange()), ...(MONITORS[decode].rate && { freq: monitorFreq() }), ...(MONITORS[decode].width && { width: +$('loraWidth').value }), ...(MONITORS[decode].text && { text: $('pagerText').checked }) }; }
/** Where to look for bursts: {} for the whole span. */
function monitorRange() {
  const [lo, hi] = ['monMin', 'monMax'].map(id => $(id).value.trim() === '' ? null : Math.round(parseFloat($(id).value) * 1e6));
  for (const f of [lo, hi]) if (f != null && !(f >= LIMITS.freqMin && f <= LIMITS.freqMax)) throw new Error('Monitor: From and To must be 1 MHz to 6 GHz.');
  if (lo != null && hi != null && lo >= hi) throw new Error('Monitor: From must be below To.');
  return { ...(lo != null && { f_min: lo }), ...(hi != null && { f_max: hi }) };
}
/** Bring the range into the span, with the lowest sample rate that holds it. */
function coverRange() {
  const { f_min, f_max } = monitorRange(); if (replaying() || f_min == null || f_max == null) return;
  const c = parseFloat($('center').value) * 1e6, rate = +$('sampleRate').value;
  if (Math.abs(f_min - c) <= 0.45 * rate && Math.abs(f_max - c) <= 0.45 * rate) return;
  const wide = f_max - f_min, fits = LIMITS.sampleRates.find(r => r >= 8e6 && r * 0.9 >= wide);
  if (!fits) throw new Error('Monitor: the HackRF receives 20 MHz at a time, 18 of them well. Choose a range of 18 MHz or less, or use Scan for more.');
  $('center').value = +((f_min + f_max) / 2e6).toFixed(5); setSelect('sampleRate', Math.max(fits, rate * 0.9 >= wide ? rate : 0)); $('presetSel').value = ''; updateRbw();
}
/** quiet: leave the panel at the bottom as it is. */
export async function startMonitor(quiet = false) {
  const rf = state.rf; if (!rf || state.busy) return;
  try {
    if ($('decodeSel').value === 'bursts') coverRange();
    const p = monitorParams();
    if (state.session.state !== 'iq' || (state.applied !== formKey() && !state.iqRec)) await run(true, false, null, false);
    if (state.session.state !== 'iq') return;
    state.monitor = await rf.monitor(p.log ? withDetails(p) : p); bursts.show(p.decode); showPacketTools(); refreshDock(); if (quiet) ; else if (MONITORS[p.decode].picture) dock.show('picture'); else if (explorer.visible) state.shrunk = true; else dock.show('bursts');
  } catch (e) { fault(e.message); }
  refreshSessionUi();
}
/** What a right click on a value offers: filter on it, as in Wireshark. use(filter) takes the new one. */
export function menuFor(p, field, now, use) {
  const short = v => { v = String(v); return v.length > 40 ? v.slice(0, 40) + '…' : v; };
  const choices = field === 'facts' ? Object.entries(p.facts || {}) : field === 'freq' ? [['freq', +(p.freq / 1e6).toFixed(3)]] : field === 'width' ? [['width', Math.round(p.width / 1e3)]] : ['level', 'above', 'best', 'time', 'first', 'seconds'].includes(field) ? [] : field === 'name' && p.label ? [[field, p.label]] : p[field] ? [[field, p[field]]] : p.facts?.[field] != null ? [[field, p.facts[field]]] : [];
  const limit = field === 'best' ? 'level' : field, at = Math.floor(p[limit]), steps = ['level', 'above'].includes(limit) ? [`${limit} >= ${at}`, `${limit} < ${at}`] : [];
  const items = [...steps.map(f => ({ text: `Only ${f}`, run: () => use(also(now, f)) })), ...choices.slice(0, 12).flatMap(([k, v]) => [{ text: `Only ${k}: ${short(v)}`, run: () => use(also(now, only(k, v))) }, ...(choices.length > 1 ? [] : [{ text: `Hide ${k}: ${short(v)}`, run: () => use(also(now, only(k, v, true))) }])])];
  if (choices.length === 1) items.push({ text: 'Copy', run: () => navigator.clipboard?.writeText(String(choices[0][1])).catch(() => {}) });
  if (now.trim()) items.push({ text: 'Remove the filter', run: () => use('') });
  return items;
}
export function packetMenu(e, p, field) { const items = menuFor(p, field, $('packetFilter').value, f => { $('packetFilter').value = f; filterPackets(); }); if (items.length) { e.preventDefault(); showMenu(e.clientX, e.clientY, items); } }
export async function stopMonitor() { try { await state.rf?.monitorStop(); } catch (e) { con.err(e.message); } }
export function filterPackets() { const box = $('packetFilter'), wrong = bursts.setFilter(box.value); box.classList.toggle('bad', !!wrong); box.classList.toggle('good', !wrong && !!box.value.trim()); $('filterNote').textContent = wrong; $('filterNote').hidden = !wrong; }
function suggestFilters() { $('filterHelp').replaceChildren(...bursts.fields().map(f => new Option('', `${f} ${['level', 'seen', 'freq', 'width', 'length', 'above'].includes(f) ? '>' : ['name', 'says'].includes(f) ? 'contains' : '=='} `))); }

export function wire() {
  $('monChannel').addEventListener('change', stopRound);
  $('monFreq').addEventListener('change', stopRound);
  ['above', 'gapMs', 'monMin', 'monMax'].forEach(id => $(id).addEventListener('change', () => { if (state.monitor.on) startMonitor(); }));
  $('burstsClear').addEventListener('click', () => { bursts.clear(); explorer.later(); refreshDock(); });
  $('burstsCsv').addEventListener('click', () => save(`hackrf-${bursts.kind}-${stamp()}.csv`, bursts.csv()));
  $('packetsPcap').addEventListener('click', () => download(`hackrf-${bursts.kind}-${stamp()}.pcap`, bursts.pcap()));
  $('packetFilter').addEventListener('input', filterPackets);
  $('packetFilter').addEventListener('focus', suggestFilters);
  $('packetView').addEventListener('change', () => { bursts.view = $('packetView').value; suggestFilters(); });
  $('decodeSel').addEventListener('change', chooseDecode);
  $('monFreq').addEventListener('change', moveMonitor);
  $('pagerText').addEventListener('change', moveMonitor);
  $('pictureSave').addEventListener('click', async () => save(`meteor-${stamp()}.png`, await picture.png()));
  $('loraWidth').addEventListener('change', moveMonitor);
  $('monChannel').addEventListener('change', () => { const c = channelsOf($('decodeSel').value, settings.region)[$('monChannel').value]; if ($('monChannel').value !== '' && c) { setMonitorFreq(c[1]); if (c[2]) $('loraWidth').value = c[2]; } moveMonitor(); });
  bursts.show('bursts');
}
