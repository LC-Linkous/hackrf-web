// setups.js — settings, and setups to save and share.
// SPDX-License-Identifier: GPL-2.0-only
import { LIMITS } from '../device/models.js';
import { buildLut, buildPixels } from '../plot/palettes.js';
import * as configs from '../ui/configs.js';
import { download, stamp } from '../ui/export.js';
import { MONITORS } from '../ui/monitors.js';
import { initSections } from '../ui/sections.js';
import { cleanList, own as ownRound } from '../ui/rounds.js';
import { FLOORS, TOPS, WATERFALLS, adopt, fillOptions, initSettingsPanel, resetSettings, save as saveSettings, settings } from '../ui/settings.js';
import { showGains } from './cards.js';
import { fillKeep, fillRanges, fillSound, fillStations, retune, tuningStep } from './listening.js';
import { chooseDecode, fillChannels, filterPackets, showPacketTools, startMonitor } from './monitoring.js';
import { bursts, db, explorer, panes, refreshDock, stations } from './parts.js';
import { buildLegend } from './plots.js';
import { refreshVary } from './runs.js';
import { setSelect, updateRbw } from './session.js';
import { $, APP_VERSION, chart, replaying, state } from './state.js';
import { drawRound, fillRounds, stopRound } from './turns.js';
import { refreshSessionUi, showTheme } from './view.js';

function settingChanged(key) {
  if (key === 'palette') { state.lut = buildLut(settings.palette); state.pixels = buildPixels(settings.palette); }
  if (key === 'look') showTheme();
  if (key === 'autoSnapshot') refreshSessionUi();
  if (key === 'region') { fillRanges(); retune(); if (MONITORS[$('decodeSel').value].rate) chooseDecode(); }
  if (key === 'keepPackets') { db.keep = settings.keepPackets; explorer.later(); }
  if (key === 'dbm') chart.dirty = true;
  if (key === 'keepSound') { fillKeep(); retune(); }
  if (key === 'packetLog' && state.monitor.on) startMonitor();
  if (key === 'remember' && !settings.remember) configs.last.drop();
  $('bandsBtn').setAttribute('aria-pressed', String(settings.bands)); $('topSel').value = settings.refDbm; $('floorSel').value = settings.floorDbm; $('wfSel').value = settings.waterfallSecs;
  buildLegend(); chart.dirty = true; explorer.redraw();
}
const refreshPrefs = initSettingsPanel($('settingsForm'), settingChanged);
const configNow = () => configs.make(settings, configs.readFields($), { ...panes.state(), packets: explorer.state(), stations: stations.list, round: { which: $('roundSel').value, own: ownRound.get() } }, APP_VERSION);
/** The fields of the tabs and the settings that change a result. → the ones that don't fit here. */
export function useFields(c) {
  adopt(c.settings); refreshPrefs(); fillKeep(); state.lut = buildLut(settings.palette); state.pixels = buildPixels(settings.palette); fillRanges();
  const odd = []; let looked = false;
  for (const id of configs.FIELDS) {
    if (!Object.hasOwn(c.fields, id) || (replaying() && ['center', 'sampleRate'].includes(id))) continue;
    if (id === 'sampleRate' && c.fields[id] >= LIMITS.srMin && c.fields[id] <= LIMITS.srMax) setSelect(id, c.fields[id]);
    if (!configs.putField($(id), c.fields[id])) odd.push(id);
    if (id === 'stepVary') refreshVary();
    if (id === 'decodeSel') { looked = true; fillChannels(); }
  }
  $('presetSel').value = ''; $('rangeSel').value = ''; tuningStep(); $('volume').dispatchEvent(new Event('input')); settings.squelch = +$('squelch').value; saveSettings();
  bursts.view = $('packetView').value; if (looked) { bursts.show($('decodeSel').value); showPacketTools(); filterPackets(); }
  settingChanged(''); updateRbw(); showGains(); refreshSessionUi(); refreshDock(); return odd;
}
/** Everything a setup says, as far as it makes sense here. What runs goes on; Apply changes appears. */
export function useConfig(c) {
  const odd = useFields(c);
  panes.restore(c.windows); explorer.restore(c.windows.packets);
  stopRound(); stations.merge(c.windows.stations); if (Array.isArray(c.windows.round?.own)) ownRound.put(cleanList(c.windows.round.own)); fillRounds(); $('roundSel').value = c.windows.round?.which ?? ''; if ($('roundSel').selectedIndex < 0) $('roundSel').value = ''; drawRound(); fillStations(); refreshDock();
  showTheme(); settingChanged('keepPackets'); settingChanged(''); updateRbw(); refreshSessionUi(); refreshDock(); if (state.monitor.on) startMonitor(); else retune();
  return odd;
}
export function listConfigs() {
  const names = Object.keys(configs.kept.all()).sort((a, b) => a.localeCompare(b));
  $('cfgList').replaceChildren(...names.map(name => {
    const li = document.createElement('li'), b = document.createElement('b'), button = (text, run) => { const x = document.createElement('button'); x.type = 'button'; x.className = 'btn small'; x.textContent = text; x.addEventListener('click', run); return x; };
    b.textContent = b.title = name;
    const get = () => configs.parse(JSON.stringify(configs.kept.all()[name] ?? null));
    li.append(b, button('Use', () => { try { useConfig(get()); $('cfgNote').textContent = `Using “${name}”.`; } catch (e) { $('cfgNote').textContent = e.message; } }), button('Export', () => exportConfig(configs.kept.all()[name], name)), button('Delete', () => { if (confirm(`Delete the setup “${name}”?`)) { configs.kept.drop(name); listConfigs(); } }));
    return li;
  }));
}
function exportConfig(c, name = '') { download(`hackrf-web-${name ? name.replace(/[^\w.-]+/g, '-') : 'config'}-${stamp()}.json`, new Blob([JSON.stringify(c, null, 2)], { type: 'application/json' })); }

export function wire() {
  initSections($('setNav'), $('prefs'));
  fillOptions($('topSel'), TOPS);
  fillOptions($('floorSel'), FLOORS);
  fillOptions($('wfSel'), WATERFALLS);
  for (const [id, key] of [['topSel', 'refDbm'], ['floorSel', 'floorDbm'], ['wfSel', 'waterfallSecs']]) $(id).addEventListener('change', () => { settings[key] = +$(id).value; saveSettings(); refreshPrefs(); settingChanged(key); });
  db.keep = settings.keepPackets;
  settingChanged('');
  $('cfgSave').addEventListener('click', () => {
    const name = $('cfgName').value.trim(); if (!name) { $('cfgNote').textContent = 'Give it a name first.'; $('cfgName').focus(); return; }
    if (Object.hasOwn(configs.kept.all(), name) && !confirm(`Replace the setup “${name}”?`)) return;
    $('cfgNote').textContent = configs.kept.put(name, configNow()) ? `Saved “${name}”.` : 'This browser has no room for another one. Delete one, or export it.'; $('cfgName').value = ''; listConfigs();
  });
  $('cfgName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('cfgSave').click(); } });
  $('cfgExport').addEventListener('click', () => exportConfig(configNow()));
  $('cfgImport').addEventListener('click', () => $('cfgFile').click());
  $('cfgFile').addEventListener('change', async () => {
    const f = $('cfgFile').files[0]; $('cfgFile').value = ''; if (!f) return;
    try { if (f.size > 1e6) throw new Error('That file is too large for a configuration.'); const odd = useConfig(configs.parse(await f.text())); $('cfgNote').textContent = `Using ${f.name}.${odd.length ? ` Left out, because it does not fit here: ${odd.join(', ')}.` : ''} Save it under a name to keep it.`; }
    catch (e) { $('cfgNote').textContent = e.message; }
  });
  $('cfgReset').addEventListener('click', () => { if (!confirm('Put every setting back to what it was at first? Saved setups stay.')) return; resetSettings(); refreshPrefs(); state.lut = buildLut(settings.palette); state.pixels = buildPixels(settings.palette); fillRanges(); settingChanged('keepPackets'); fillSound(); panes.restore({ layout: 1, heights: {} }); showTheme(); settingChanged(''); refreshSessionUi(); $('cfgNote').textContent = 'Back to the defaults.'; });
  addEventListener('pagehide', () => { if (settings.remember) configs.last.put(configNow()); });
}
