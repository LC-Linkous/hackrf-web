// main.js — puts the page together. The parts are in app/, what they are made of in ui/, plot/ and device/.
// SPDX-License-Identifier: GPL-2.0-only
import './app/parts.js';      // first: see there
import { connect, readHash } from './app/connection.js';
import { renderMarkers } from './app/markers.js';
import { tick, wirePanes } from './app/plots.js';
import { refreshRec } from './app/recordings.js';
import { useConfig } from './app/setups.js';
import { $, APP_VERSION } from './app/state.js';
import { openHash, setEnabled, showTheme } from './app/view.js';
import { isLoopback } from './device/bridge-link.js';
import * as configs from './ui/configs.js';
import { settings } from './ui/settings.js';
import * as session from './app/session.js';
import * as cards from './app/cards.js';
import * as view from './app/view.js';
import * as hunting from './app/hunting.js';
import * as listening from './app/listening.js';
import * as monitoring from './app/monitoring.js';
import * as turns from './app/turns.js';
import * as plots from './app/plots.js';
import * as closer from './app/closer.js';
import * as markers from './app/markers.js';
import * as transmit from './app/transmit.js';
import * as txlimits from './app/txlimits.js';
import * as txsequence from './app/txsequence.js';
import * as labels from './app/labels.js';
import * as runs from './app/runs.js';
import * as recordings from './app/recordings.js';
import * as connection from './app/connection.js';
import * as setups from './app/setups.js';
import * as experiment from './app/experiment.js';

// in this order: the fields get their choices before anything reads them
for (const part of [session, cards, view, hunting, listening, monitoring, turns, plots, closer, markers, transmit, txlimits, txsequence, labels, runs, recordings, connection, setups, experiment]) part.wire();

$('appVersion').textContent = 'v' + APP_VERSION;
$('bridgeAddr').value = isLoopback(location.host) ? location.host : settings.bridgeAddr;      // a bridge serves its own page
if (settings.remember && configs.last.get()) try { useConfig(configs.parse(JSON.stringify(configs.last.get()))); } catch {}
wirePanes();
renderMarkers();
showTheme();
refreshRec();
setEnabled(false);
tick();
const known = readHash(true); openHash(); if (known) connect(false);
