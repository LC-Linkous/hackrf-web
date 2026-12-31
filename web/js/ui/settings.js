// settings.js — persisted user settings (localStorage) and the Settings panel.
// SPDX-License-Identifier: GPL-2.0-only
import { forgetColors } from '../plot/common.js';
import { PALETTES, DEFAULT_PALETTE, cssGradient } from '../plot/palettes.js';
import { isLoopback } from '../device/bridge-link.js';

const KEY = 'hackrf-web.settings';
const DEFAULTS = {
  look: null,                    // 'light' or 'dark'; null follows the computer
  traces: 'instrument', palette: DEFAULT_PALETTE,
  refDbm: 0, floorDbm: -100,     // level axis
  avgCount: 8,
  autoSnapshot: true,            // ask for an IQ snapshot every second while an IQ session runs
  snapshotCount: 16384,
  bands: true, region: /^(America|US|Pacific\/Honolulu)/.test(Intl.DateTimeFormat().resolvedOptions().timeZone || '') ? 'us' : 'eu',
  experiment: {},                // notes and hardware, see details.js
  details: true, detailsSerial: true,       // files say how they were made; with the board's serial number
  ppm: 0,                        // how many millionths the board's clock is too fast
  cal: null, dbm: false,         // what a known signal said about levels, and whether to use it
  keepSound: 60,                 // seconds of sound that Save as WAV can go back
  stereo: true,                  // FM radio with left and right
  volume: 80, squelch: -100,     // squelch: -100 is off
  removeDc: false,               // hide the DC spike
  waterfallSecs: 60,             // how far back the waterfall goes
  zoomIq: true,                  // the constellation fills its window
  keepPackets: 50000,            // decoded packets and bursts held by this page
  packetLog: true,               // the bridge writes them to a file
  csvSafe: true,                 // CSV files keep a spreadsheet from running a name as a formula
  remember: false,               // start with the fields as they were last time
  rawFrames: false,              // log every frame header in the console
  bridgeAddr: '127.0.0.1:8765',  // remembered bridge address (the token stays in the tab)
};

export const TOPS = [20, 10, 0, -10, -20, -30, -40, -50, -60], FLOORS = [-30, -40, -50, -60, -70, -80, -90, -100, -110, -120, -140];
export const WATERFALLS = [[15, '15 s'], [30, '30 s'], [60, '1 min'], [300, '5 min'], [900, '15 min'], [3600, '1 hour']];
export const SOUNDS = [[30, '30 seconds'], [60, '1 minute'], [120, '2 minutes'], [300, '5 minutes'], [600, '10 minutes (60 MB)'], [1800, '30 minutes (180 MB)']];
export const settings = { ...DEFAULTS };
try { Object.assign(settings, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
// What is stored may be from an older version, or damaged: anything the form could not have produced is dropped.
const OK = {
  look: v => [null, 'dark', 'light'].includes(v), traces: v => ['instrument', 'blueamber'].includes(v),
  palette: v => Object.hasOwn(PALETTES, v),
  refDbm: v => TOPS.includes(v), floorDbm: v => FLOORS.includes(v),
  waterfallSecs: v => WATERFALLS.some(([n]) => n === v), keepPackets: v => [20000, 50000, 100000, 200000].includes(v),
  experiment: v => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string' && x.length <= 4000),
  details: v => typeof v === 'boolean', detailsSerial: v => typeof v === 'boolean', dbm: v => typeof v === 'boolean', ppm: v => Number.isFinite(v) && Math.abs(v) <= 100,
  cal: v => v === null || (typeof v === 'object' && ['k', 'freq', 'dbm', 't'].every(k => Number.isFinite(v[k]))),
  keepSound: v => SOUNDS.some(([n]) => n === v), zoomIq: v => typeof v === 'boolean', packetLog: v => typeof v === 'boolean', csvSafe: v => typeof v === 'boolean', remember: v => typeof v === 'boolean',
  avgCount: v => Number.isInteger(v) && v >= 2 && v <= 64, snapshotCount: v => [4096, 16384, 65536].includes(v),
  bands: v => typeof v === 'boolean', stereo: v => typeof v === 'boolean', region: v => ['us', 'eu'].includes(v), removeDc: v => typeof v === 'boolean',
  volume: v => Number.isInteger(v) && v >= 0 && v <= 100, squelch: v => Number.isInteger(v) && v >= -100 && v <= 0,
  autoSnapshot: v => typeof v === 'boolean', rawFrames: v => typeof v === 'boolean', bridgeAddr: v => typeof v === 'string' && isLoopback(v),
};
for (const k of Object.keys(settings)) if (!OK[k]?.(settings[k])) { if (k in DEFAULTS) settings[k] = DEFAULTS[k]; else delete settings[k]; }

// These belong to this computer and its board, not to a setup
export const OWN = ['bridgeAddr', 'ppm', 'cal', 'dbm', 'experiment'];
/** Take over settings from elsewhere, as far as they make sense. */
export function adopt(from) { for (const k of Object.keys(DEFAULTS)) if (!OWN.includes(k) && k in from && OK[k]?.(from[k])) settings[k] = from[k]; save(); }
export function resetSettings() { Object.assign(settings, DEFAULTS, Object.fromEntries(OWN.map(k => [k, settings[k]]))); save(); }
export function save() { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {} }
const light = globalThis.matchMedia?.('(prefers-color-scheme: light)');
const computer = () => light?.matches ? 'light' : 'dark';
export const theme = () => settings.look || computer();
/** Switch between light and dark. Back at what the computer uses, follow the computer again. */
export function flipTheme() { const to = theme() === 'dark' ? 'light' : 'dark'; settings.look = to === computer() ? null : to; save(); }
export const onComputerTheme = fn => light?.addEventListener('change', fn);
export function applyTheme() { const r = document.documentElement; r.setAttribute('data-theme', theme()); r.setAttribute('data-traces', settings.traces); forgetColors(); }
export const levelRange = () => [Math.min(settings.floorDbm, settings.refDbm - 10), settings.refDbm];

const NUMBERS = ['refDbm', 'floorDbm', 'snapshotCount', 'waterfallSecs', 'keepPackets', 'keepSound'], CHECKS = ['autoSnapshot', 'rawFrames', 'zoomIq', 'packetLog', 'csvSafe', 'remember', 'bands', 'details', 'detailsSerial', 'dbm'];
export const fillOptions = (sel, list) => sel.replaceChildren(...list.map(v => { const [value, text] = Array.isArray(v) ? v : [v, `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)} dB`]; return new Option(text, value); }));
/** onChange(name) after a change. → refresh(), for when the settings changed elsewhere. */
export function initSettingsPanel(form, onChange) {
  const by = n => form.querySelector(`[name=${n}]`);
  by('palette').innerHTML = Object.entries(PALETTES).map(([k, p]) => `<option value="${k}">${p.name}</option>`).join('');
  fillOptions(by('refDbm'), TOPS); fillOptions(by('floorDbm'), FLOORS); fillOptions(by('waterfallSecs'), WATERFALLS); fillOptions(by('keepSound'), SOUNDS);
  const swatch = form.querySelector('.palette-swatch');
  const refresh = () => {
    form.querySelector(`[name=traces][value=${settings.traces}]`).checked = true; form.querySelector(`[name=look][value="${settings.look || ''}"]`).checked = true;
    swatch.style.background = cssGradient(settings.palette);
    for (const k of [...NUMBERS, 'palette', 'region', 'avgCount']) by(k).value = String(settings[k]);
    for (const k of CHECKS) by(k).checked = settings[k];
  };
  refresh();
  form.addEventListener('change', e => {
    const el = e.target, n = el.name; if (!n) return;
    if (n === 'look') settings.look = el.value || null;
    else if (el.type === 'checkbox') settings[n] = el.checked;
    else if (NUMBERS.includes(n)) settings[n] = parseInt(el.value, 10);
    else if (n === 'avgCount') settings[n] = Math.min(64, Math.max(2, parseInt(el.value, 10) || 8));
    else settings[n] = el.value;
    save(); applyTheme(); swatch.style.background = cssGradient(settings.palette); onChange(n);
  });
  form.addEventListener('submit', e => e.preventDefault());
  return refresh;
}
