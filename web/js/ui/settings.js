// settings.js — persisted user settings (localStorage) and the Settings panel.
// SPDX-License-Identifier: GPL-2.0-only
import { PALETTES, DEFAULT_PALETTE, cssGradient } from '../plot/palettes.js';
import { isLoopback } from '../device/bridge-link.js';

const KEY = 'hackrf-web.settings';
const DEFAULTS = {
  look: null,                    // 'light' or 'dark'; null follows the computer
  traces: 'instrument', palette: DEFAULT_PALETTE,
  refDbm: 0, floorDbm: -100,     // level axis
  maxMarkers: 6, avgCount: 8,
  autoSnapshot: true,            // ask for an IQ snapshot every second while an IQ session runs
  snapshotCount: 16384,
  bands: true, region: /^(America|US|Pacific\/Honolulu)/.test(Intl.DateTimeFormat().resolvedOptions().timeZone || '') ? 'us' : 'eu',
  volume: 80, squelch: -100,     // squelch: -100 is off
  removeDc: false,               // hide the DC spike
  rawFrames: false,              // log every frame header in the console
  bridgeAddr: '127.0.0.1:8765',  // remembered bridge address (token is never stored)
};

export const settings = { ...DEFAULTS };
try { Object.assign(settings, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
// What is stored may be from an older version, or damaged: anything the form could not have produced is dropped.
const OK = {
  look: v => [null, 'dark', 'light'].includes(v), traces: v => ['instrument', 'blueamber'].includes(v),
  palette: v => Object.hasOwn(PALETTES, v),
  refDbm: v => [10, 0, -10, -20, -30].includes(v), floorDbm: v => [-60, -80, -100, -120].includes(v),
  avgCount: v => Number.isInteger(v) && v >= 2 && v <= 64, snapshotCount: v => [4096, 16384, 65536].includes(v),
  bands: v => typeof v === 'boolean', region: v => ['us', 'eu'].includes(v), removeDc: v => typeof v === 'boolean',
  volume: v => Number.isInteger(v) && v >= 0 && v <= 100, squelch: v => Number.isInteger(v) && v >= -100 && v <= 0,
  autoSnapshot: v => typeof v === 'boolean', rawFrames: v => typeof v === 'boolean', bridgeAddr: v => typeof v === 'string' && isLoopback(v),
};
for (const k of Object.keys(settings)) if (!OK[k]?.(settings[k])) { if (k in DEFAULTS) settings[k] = DEFAULTS[k]; else delete settings[k]; }

export function save() { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {} }
const light = globalThis.matchMedia?.('(prefers-color-scheme: light)');
const computer = () => light?.matches ? 'light' : 'dark';
export const theme = () => settings.look || computer();
/** Switch between light and dark. Back at what the computer uses, follow the computer again. */
export function flipTheme() { const to = theme() === 'dark' ? 'light' : 'dark'; settings.look = to === computer() ? null : to; save(); }
export const onComputerTheme = fn => light?.addEventListener('change', fn);
export function applyTheme() { const r = document.documentElement; r.setAttribute('data-theme', theme()); r.setAttribute('data-traces', settings.traces); }
export const levelRange = () => [Math.min(settings.floorDbm, settings.refDbm - 10), settings.refDbm];

export function initSettingsPanel(form, onChange) {
  const sel = form.querySelector('[name=palette]');
  sel.innerHTML = Object.entries(PALETTES).map(([k, p]) => `<option value="${k}">${p.name}</option>`).join('');
  const swatch = form.querySelector('.palette-swatch');
  const refresh = () => {
    form.querySelector(`[name=traces][value=${settings.traces}]`).checked = true;
    sel.value = settings.palette; swatch.style.background = cssGradient(settings.palette);
    form.querySelector('[name=refDbm]').value = String(settings.refDbm);
    form.querySelector('[name=floorDbm]').value = String(settings.floorDbm);
    form.querySelector('[name=region]').value = settings.region;
    form.querySelector('[name=avgCount]').value = settings.avgCount;
    form.querySelector('[name=snapshotCount]').value = String(settings.snapshotCount);
    for (const k of ['autoSnapshot', 'rawFrames']) form.querySelector(`[name=${k}]`).checked = settings[k];
  };
  refresh();
  form.addEventListener('change', e => {
    const el = e.target, n = el.name; if (!n) return;
    if (el.type === 'checkbox') settings[n] = el.checked;
    else if (['refDbm', 'floorDbm', 'snapshotCount'].includes(n)) settings[n] = parseInt(el.value, 10);
    else if (n === 'avgCount') settings[n] = Math.min(64, Math.max(2, parseInt(el.value, 10) || 8));
    else settings[n] = el.value;
    save(); applyTheme(); swatch.style.background = cssGradient(settings.palette); onChange(n);
  });
  form.addEventListener('submit', e => e.preventDefault());
}
