// parts.js — the lists, panels and stores the page is made of, and what they call back.
// main.js loads this one first: everything it calls back is ready by then.
// SPDX-License-Identifier: GPL-2.0-only
import { bandsAt } from '../plot/bands.js';
import { initAbout } from '../ui/about.js';
import { createBaselines } from '../ui/baselines.js';
import { initConsole } from '../ui/console.js';
import { initDock } from '../ui/dock.js';
import { createExplorer } from '../ui/explorer.js';
import { stamp } from '../ui/export.js';
import { createFilters, createNames } from '../ui/labels.js';
import { createDb } from '../ui/packetdb.js';
import { createPackets, toPcap } from '../ui/packets.js';
import { createPanes } from '../ui/panes.js';
import { createPicture } from '../ui/picture.js';
import { createPlayer } from '../ui/player.js';
import { createRecorder } from '../ui/recorder.js';
import { applyTheme, settings } from '../ui/settings.js';
import { initSidebar } from '../ui/sidebar.js';
import { createSigList } from '../ui/siglist.js';
import { createSignals } from '../ui/signals.js';
import { createStationList } from '../ui/stationlist.js';
import { createStations } from '../ui/stations.js';
import { save } from './experiment.js';
import { connect, disconnect, sendManual } from './connection.js';
import { signalActions } from './hunting.js';
import { fillStations, playingStation, tuneStation } from './listening.js';
import { addMarker } from './markers.js';
import { menuFor, packetMenu } from './monitoring.js';
import { buildLegend, wirePanes } from './plots.js';
import { $, APP_VERSION, OLD_BRIDGE, chart, say, state } from './state.js';
import { refreshScreens, refreshSessionUi } from './view.js';

applyTheme();
initSidebar({ root: $('sidebar'), handle: $('sidebarHandle'), app: $('app'), button: $('sidebarBtn') });
export const con = initConsole({ log: $('log'), form: $('sendForm'), input: $('sendInput'), clearBtn: $('conClear'), copyBtn: $('conCopy'), dlBtn: $('conDl'), dlMode: $('conDlMode') }, sendManual,
  () => { if (dock.open !== 'console') { state.conErrors++; refreshDock(); } });
export const names = createNames(), db = createDb(names.get, true);
export const bursts = createPackets({ table: $('burstsTable'), scroller: $('burstsPanel'), note: $('burstsNote') }, db, f => bandsAt(state.bands, settings.region, f)[0]?.name || '', f => addMarker(f), packetMenu);
export const picture = createPicture({ canvas: $('pictureCanvas'), passSel: $('picturePass'), viewSel: $('pictureView'), turn: $('pictureTurn'), note: $('pictureNote'), save: $('pictureSave') });
export const explorer = createExplorer($('explorer'), db, { download: save, stamp, menuFor, toPcap, filters: createFilters(), names,
  onName(kind, who, name) { db.label(kind, who, name); bursts.renamed(); },
  logs: { async list() { if (!state.rf || state.demo) throw new Error('Log files are listed while the bridge is connected'); try { return (await state.rf.logs()).logs; } catch (e) { throw new Error(/unknown method/.test(e.message) ? OLD_BRIDGE : e.message); } }, read: (name, at, n) => { if (!state.rf) throw new Error('the bridge is not connected'); return state.rf.logRead(name, at, n); } } });
export const stations = createStations(), stationList = createStationList({ table: $('stationsTable'), note: $('stationsNote') }, stations, { listen: s => tuneStation(s), canListen: () => state.canListen, onChange: () => { fillStations(); refreshDock(); sigList.draw(true); } });
export const signals = createSignals(), baselines = createBaselines();
export const sigList = createSigList({ table: $('signalsTable'), note: $('signalsNote'), only: $('onlyNew'), hide: $('hideSaved') }, signals, { savedAt: s => stations.at(s.f, Math.max(4e3, Math.min(s.width, 2e5) / 2 + s.bin / 2)), bandOf: f => bandsAt(state.bands, settings.region, f)[0]?.name || '', actions: signalActions, onPoint: s => { state.pointed = s; chart.dirty = true; }, comparing: () => !!state.base });
export const dock = initDock($('dock'), $('dockHandle'), tab => { if (tab === 'console') { state.conErrors = 0; con.focus(); } if (tab === 'signals') sigList.draw(true); if (tab === 'bursts') bursts.refresh(); if (tab === 'stations') stationList.draw(playingStation()); refreshDock(); });
export function refreshDock() { $('conErrors').hidden = !state.conErrors; for (const [id, n] of [['conErrors', state.conErrors], ['markerCount', state.markers.length], ['burstCount', bursts.count], ['signalCount', signals.list.length], ['stationCount', stations.list.length], ['packetsCount', db.total]]) say(id, n ? n.toLocaleString('en-US') : ''); }
export const recorder = createRecorder(), player = createPlayer();
export const about = initAbout($('about'), $('aboutLink'), { version: APP_VERSION, onToggle: () => refreshScreens(), onDemo: async () => { if (state.demo) return; if (state.rf) await disconnect(); await connect(true); } });
const VIEWS = { spectrum: 'Spectrum', waterfall: 'Waterfall', iqtime: 'IQ time', constellation: 'Constellation', channel: 'Channel', eye: 'Eye', symbols: 'Modulation', adjacent: 'Adjacent', sound: 'Sound' };
export const panes = createPanes($('panes'), $('plotHandle'), $('viewSlot'), VIEWS, () => { wirePanes(); buildLegend(); refreshSessionUi(); chart.dirty = true; });
