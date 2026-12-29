// state.js — the page's state, and the few things every part needs.
// SPDX-License-Identifier: GPL-2.0-only
import { buildLut, buildPixels } from '../plot/palettes.js';
import { settings } from '../ui/settings.js';

export const APP_VERSION = '0.3.0.dev0';      // the same as bridge/pyproject.toml
export const $ = id => document.getElementById(id);
export const state = {
  rf: null, demo: false, connecting: null,
  connected: null,       // [text, class] of the status bar while nothing is wrong
  iqRec: null,           // the bridge's record.status while it is recording
  saved: null,           // what Download gives: { kind: 'iq' | 'frames', text, done }
  fetching: '',          // progress of a download
  mine: false,           // the running session was started from this tab
  tab: 'sweep',          // the card's tab: 'sweep', 'iq', 'listen', 'monitor' or 'rec'
  form: 'sweep',         // the mode that tab needs, running or not
  applied: null,         // formKey() when the running session started
  welcome: true,         // the get-started screen instead of the plots
  view: 'plots',         // the main tab: 'plots', 'packets', 'transmit' or 'settings'
  shrunk: false,         // the list at the bottom was closed to make room
  conErrors: 0,
  health: null,          // the bridge's last word on the signal level
  gainTry: null,         // while it looks for a good gain
  gainNote: '',          // what that came to
  audio: { on: false },  // the bridge's audio.status
  lossWin: [], loss: 0,  // blocks of sound that were lost lately
  hearing: null,         // the last piece of sound, if this page is the one listening
  listening: false,      // this page asked for the sound
  lastIq: null,          // settings, health and auto gain of the last IQ session, for the report
  live: null,            // the fields before a recording took them over
  playedFrom: 0,         // performance.now() when it began to play
  seeking: false,
  scan: null,            // scanning for something to hear: { windows, i, hopping }
  monitor: { on: false },
  base: null, taking: null, baseNote: '',      // the baseline in use, the one being taken, and why there is none
  run: null,             // the bridge's run.status: recordings on a schedule, or a setting in steps
  round: null,           // taking turns: { turns, i, until, moving }
  pointed: null,         // the signal under the pointer in the list
  canListen: false,
  heard: false,          // there is sound to save
  settingDc: false,      // a DC switch is on its way to the bridge
  bands: [],
  sweep: null, held: null, history: [], markers: [],
  layers: { max: null, min: null, avg: null }, maxOn: false, minOn: false, avgOn: false, avgN: 0,
  session: { state: 'idle', mode: null, settings: {} }, busy: false,
  snap: null, snapTimer: null, lastHeaders: [], preflight: null, hello: null,
  fpsWin: [],
  lut: buildLut(settings.palette), pixels: buildPixels(settings.palette),
};
export const chart = {
  hover: null, geoms: [], waiting: false,
  /** Set it when a plot has to be drawn again. However often that is, it happens once before the screen is updated. */
  set dirty(on) { if (on && !this.waiting) { this.waiting = true; requestAnimationFrame(() => this.draw()); } },
  draw() {},             // plots.js puts it here
};
/** Text that is told many times a second and changes seldom. */
export const say = (id, text) => { const el = $(id); text = String(text); if (el.textContent !== text) el.textContent = text; };
export const OLD_BRIDGE = 'This bridge is older than the page: git pull, then uv sync in bridge/.';
/** The recording that is being played in place of the board, if one is: { name, seconds, … }. */
export const replaying = () => state.hello?.replay || (state.session.state === 'iq' && state.session.settings.replay) || null;
