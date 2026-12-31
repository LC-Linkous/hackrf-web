// about.js — the About page: what this is, how to set it up, how to use it, and
// where the documentation is. Opened from the top bar, or #about in the address.
// SPDX-License-Identifier: GPL-2.0-only
import { createPage } from './pages.js';
import { h } from './dom.js';

const REPO = 'https://github.com/LC-Linkous/hackrf-web';

const code = s => h('code', {}, s), a = (href, text) => h('a', { href }, text), b = s => h('b', {}, s);
const pre = (...lines) => h('pre.code', {}, lines.join('\n'));
const soft = (...c) => h('p.soft', {}, ...c), li = (...c) => h('li', {}, ...c);

/** The Pages workflow renders these documents beside the page. Any other copy has only the page itself. */
export const docUrl = (name, host = location.hostname) => !host.endsWith('.github.io') ? `${REPO}/blob/main/${name === 'using' ? 'docs/' : ''}${name.toUpperCase()}.md` : `${name}/`;

/** onToggle(open): show or hide the rest. onDemo(): "Try without hardware". */
export function initAbout(root, link, { version, onToggle, onDemo }) {
  render(root, version);
  const page = createPage({ root, link, label: 'About', hash: '#about', onToggle });
  root.querySelector('#aboutDemo').addEventListener('click', () => { page.show(false); onDemo(); });
  return page;
}

function render(root, version) {
  const step = (title, ...c) => h('li', {}, h('b.t', {}, title), ...c);
  const row = (what, ...c) => h('div', {}, what, h('span', {}, ...c));
  const doc = (name, title, text) => h('a.doc', { href: name.startsWith('http') ? name : docUrl(name) }, b(title), h('span', {}, text));
  root.replaceChildren(h('div.grid2', {},
    h('div', {},
      h('h2', {}, 'About hackrf-web'),
      h('p.lede', {}, 'A bench page for the HackRF One: live spectrum and waterfall up to 6 GHz, IQ views, recording, and test signals to send, which stay locked until you enable them. The page runs in your browser. A small Python program, the bridge, runs on your computer and talks to the board. Your samples stay on your computer.'),

      h('h3', { id: 'about-setup' }, 'Quick start'),
      soft('hackrf-web runs on your own computer, the one your HackRF is plugged into. Set it up once. After that there are two ways to start it: with the page from your computer too, or with the page from GitHub. No HackRF at hand? ', b('Try without hardware'), ' needs no setup.'),
      h('h4', {}, 'Set it up, once'),
      h('ol.steps', {},
        step('Install uv', soft(a('https://docs.astral.sh/uv/', 'uv'), ' looks after Python and the libraries. Open a new terminal afterwards, so that it is found.'),
          pre('winget install --id=astral-sh.uv -e                  # Windows', 'curl -LsSf https://astral.sh/uv/install.sh | sh      # Linux, macOS')),
        step('Install the HackRF tools', soft('hackrf-web reaches the board through them and does not include them.'),
          pre('sudo apt install hackrf        # Debian, Ubuntu', 'brew install hackrf            # macOS'),
          soft('On Windows, download ', b('hackrf-tools-windows'), ' from a recent run under ', a('https://github.com/greatscottgadgets/hackrf/actions/workflows/build.yml?query=branch%3Amain+is%3Asuccess', 'Actions in the HackRF repository'), ' and unzip it to a folder that stays. You have to be logged in to GitHub to see it.')),
        step('Get hackrf-web', pre('git clone ' + REPO, 'cd hackrf-web/bridge', 'uv sync')),
        step('Say where the tools are, if they are not on the PATH', soft('This is the usual case on Windows. In the same folder, copy ', code('.env.example'), ' to ', code('.env'), ' and put this line in it, with your folder:'), pre('HACKRF_WEB_TOOLS_DIR=C:\\hackrf-tools-windows')),
        step('Plug in the board and check', pre('uv run hackrf-web --doctor'), soft('It should list your board, find no problems, and show the tools in the folder you expect. If not, the ', a(docUrl('readme'), 'README'), ' has each step in detail and a list of what can go wrong.'))),
      h('h4', { id: 'about-start' }, 'Start it: two options'),
      soft('Both run the bridge on your computer, use your own board and keep your samples there. They differ in where the page comes from.'),
      h('div.options', {},
        h('section.card', {},
          h('b.t', {}, 'Option 1: all of it on your computer'),
          pre('cd hackrf-web/bridge', 'uv run hackrf-web'),
          h('ul', {}, li('Opens ', code('http://127.0.0.1:8765/')), li('Works without internet'), li('The page always fits your bridge'), li('The one to choose if you are not sure'))),
        h('section.card', {},
          h('b.t', {}, 'Option 2: the page from GitHub'),
          pre('cd hackrf-web/bridge', 'uv run hackrf-web --hosted'),
          h('ul', {}, li('Opens ', code('lc-linkous.github.io/hackrf-web')), li('Needs internet, and Chrome, Edge or Firefox'), li('If the browser asks about devices on your network, choose ', b('Allow'), ': that is the bridge'), li('Always the newest page, so your bridge may need an update')))),
      soft('Either way the page opens already connected, with a green dot at the top. Leave the terminal open while you use it; Ctrl+C there stops the bridge. Next time, this is the only step.'),
      soft('To update: ', code('git pull'), ', then ', code('uv sync'), ' in ', code('hackrf-web/bridge'), '.'),

      h('h3', { id: 'about-use' }, 'Using the page'),
      h('ol.steps', {},
        step('Set the gains', soft('On the left, in the cards that are always in view. 32 and 28 dB are a good start. Leave the RF amplifier and the antenna power off unless you know what is on the antenna port. In IQ mode the page says whether the level is right, and ', b('Auto gain'), ' looks for good settings by itself. It never touches the amplifier or the power.')),
        step('Pick a job under the plot', soft(b('Scan'), ' shows any span from 1 MHz to 6 GHz. ', b('IQ'), ' stays on one centre frequency, up to 20 MHz wide, and gives you every sample. ', b('Listen'), ' plays a channel, or scans a range for one. ', b('Monitor'), ' lists every burst in the span, or decodes Bluetooth, Wi-Fi beacons, LoRa, Zigbee, key fobs, pagers, satellite pictures, aircraft, ships, weather balloons, weather alerts and amateur radio.')),
        step('Press the button on the card', soft('Or Enter in any field. If you change something while it runs, ', b('Apply changes'), ' appears: the HackRF tools have to restart, which takes about a second.')),
        step('Look closer', soft('Click a plot to place a marker, or right-click it to listen there. The names along the top say who usually uses a frequency; point at the plot to read more, and choose your region under Settings. ', b('Windows'), ' shows one plot, spectrum over waterfall, two or four. ', b('Look at this channel closely'), ' in the right-click menu shows one signal with a spectrum of its own; ', b('Eye'), ' lays its bits over each other, ', b('Modulation'), ' shows the points of PSK and QAM and how far off they are (EVM), ', b('Adjacent'), ' how much lands in the channels beside it, and ', b('Sound'), ' is what you hear, as a wave. Drag the line between two plots to give one more room, or the bar under them to make all taller.')),
        step('Hunt for signals', soft(b('Signals'), ' at the bottom lists all that stands out, with buttons to listen or decode. ', b('Take a baseline'), ' remembers what is usual; compare with it later, and what is new is marked. ', b('Save'), ' keeps one under ', b('Stations'), ', to go back to.')),
        step('Listen', soft('FM radio in stereo, narrow FM (weather radio, handhelds), AM (aircraft) and single sideband (amateur voice below 30 MHz). ', b('Start scanning'), ' stops at each channel where something is sent; ', b('Next'), ' moves on, ', b('Stay here'), ' keeps it. ', b('Save as WAV'), ' keeps the last seconds you heard.')),
        step('Sort what the Monitor finds', soft('Type into ', b('Filter'), ': plain words search everything, and ', code('channel == 6 && level > -50'), ' compares. Or right-click a value in the list. The ', b('Packets'), ' tab beside ', b('Plots'), ' has more: boxes to tick, a timeline, and everything about one sender. Everything is also written to a file on your computer; its name is above the list.')),
        step('Record', soft(b('Record'), ' and ', b('Download'), ' are in the top bar. Everything you recorded is listed under ', b('Recording'), ', the last tab on the card: press ', b('Play'), ' to look at it, listen to it or decode it again, without the board. IQ mode gives raw samples as a ', code('.sigmf'), ' file; a scan gives the frames as a ', code('.csv'), '. ', b('Wait for a signal'), ' records by itself, only while something is sent.'))),

      h('h3', { id: 'about-again' }, 'Play a recording back over the air'),
      h('section.card', {},
        h('b.t', {}, 'A signal you can show again and again'),
        soft('Record something once, for example your own handheld or a weather sensor. Then send it into a cable or a dummy load whenever you need it: the same signal each time, for a class, a workshop or a receiver you are building. Press ', b('Transmit this'), ' beside a recording.'),
        h('ul', {},
          li(b('Choose the part. '), 'A small waterfall shows the whole file. Drag a box over what you want.'),
          li(b('Name the parts. '), b('Labels'), ', beside a recording, puts names on them, so that next time you choose one from a list.'),
          li(b('Send one channel. '), 'Everything beside it is filtered out, so that other people\'s signals stay out of your demonstration.'),
          li(b('Move it to another frequency. '), 'The recording says where it was; you say where it goes, for example to where your receiver listens.'),
          li(b('Set its peak, fade the ends, and loop it with a pause. '), 'A weak recording fills the range, nothing clicks, and there is time to talk in between.'),
          li(b('See what is in it. '), 'The decoders of the Monitor go through it and list what they recognise. It is information for you, and there can be more in it than they know.'),
          li(b('Make it harder. '), 'Add noise, a frequency error, fading or an interfering carrier, and watch when the receiver gives up.')),
        soft('Things to show: how far noise can rise before a packet is lost; what a filter does to a signal; FM and AM with the same sound; why a receiver needs a squelch. ', b('Sequence'), ' puts several of them in a row and can sign off with your call in Morse.'),
        soft('A recording holds whatever was on the air. What you may record, and what you may send where, depends on your country and your licence. Between two boards, a cable with an attenuator keeps it on the bench.')),

      h('h3', { id: 'about-repeat' }, 'Do it again later'),
      soft('The ', b('Runs'), ' tab repeats things. ', b('Timed recordings'), ' makes the same recording several times, for example ten seconds each minute, in numbered files. ', b('One setting in steps'), ' changes the frequency, a gain, the sample rate or the filter step by step, and gives you a table and a plot of the signal, the noise and how far apart they are. The bridge does it by itself, so you can close the page. ', b('Compare two files'), ' draws two traces over each other and lists the settings that differ.'),
      soft('Under ', b('Settings'), ', ', b('Experiment'), ', write down what you are doing and what is connected. That, and every setting, goes into each recording, WAV, log, CSV and picture you make. ', b('Settings from a file…'), ' shows what any of them was made with, what is different now, and sets it all the same again.'),
      soft(b('Accuracy'), ' has two corrections for your board: its clock, measured on a signal whose frequency you know, and levels in dBm, from a carrier whose strength you know.'),

      h('h3', { id: 'about-python' }, 'Take it to Python'),
      soft('The ', b('Python'), ' button on the card turns what the tab is set to into a short script. It uses the libraries this page is built on, ', a('https://github.com/LC-Linkous/hackRF_python', 'hackrfpy'), ' for the board and ', a('https://github.com/LC-Linkous/sdr_dsp_python', 'sdr_dsp'), ' for the signals, so you can go on from there: change two things at once, run it every night, or add your own analysis. The ', b('Runs'), ' and ', b('Transmit'), ' tabs have such a button, too.'),
      h('div.rows', {},
        row(b('Scan'), 'Writes every pass to a CSV file and prints the strongest signal'),
        row(b('IQ'), 'Records SigMF, then lists the noise floor and what stands out'),
        row(b('Listen'), 'Records the channel and turns it into a WAV file, step by step'),
        row(b('Runs'), 'Records on the same schedule, or measures the same steps into a CSV file'),
        row(b('Transmit'), 'Sends the signal or recording after you typed yes. It keeps clear of the protected frequencies, but not of the limits you set here'),
        row(b('Monitor'), 'Prints bursts or decoded packets as JSON, one per line, with this project\'s own decoders')),
      soft('Press Disconnect or end the bridge first, because only one program can use the board. Then:'),
      pre('uv run hackrf-scan.py'),
      soft('That is all: the script says at its top what it needs, and uv fetches it into a place of its own. If the HackRF tools are not on the PATH, say where they are first:'),
      pre('$env:HACKRFPY_TOOLS_DIR = "C:\\hackrf-tools-windows"     # Windows PowerShell', 'export HACKRFPY_TOOLS_DIR=~/hackrf-tools               # Linux, macOS'),
      soft('Frequencies, gains and times are at the top of the script, in capitals. Your notes and the clock correction are in it, too. For flowgraphs and very special work there is ', a('https://www.gnuradio.org/', 'GNU Radio'), ', which opens the same recordings.'),

      h('h3', { id: 'about-console' }, 'The console'),
      soft('At the bottom, beside Markers and Packets. It shows every call the page makes to the bridge, the replies, and what the bridge reports. It starts minimized, and a red number on it means that something went wrong since you last looked.'),
      soft('You can also call the bridge yourself. Type a method and, if it needs them, its settings as JSON:'),
      h('div.rows', {},
        row(code('session.status'), 'What is running, with which settings, and how the signal looks'),
        row(code('device.info'), 'The full output of hackrf_info'),
        row(code('device.detect'), 'Which boards are plugged in. Stop any session first'),
        row(code('record.status'), 'The recording in progress'),
        row(code('session.start {"mode":"sweep","f_min":430000000,"f_max":440000000}'), 'The same as Start, with frequencies in Hz')),
      h('p.soft', { style: 'margin-top:10px' }, b('Download'), ' in the console saves the whole log as text, which is useful in a bug report. ', a(docUrl('protocol'), 'The bridge protocol'), ' lists every method.'),

      h('h3', {}, 'Host the page yourself'),
      soft('A third way, for a class or a lab: put the ', code('web'), ' folder on a server of your own, and name its address when you start the bridge.'),
      h('div.rows', {},
        row(code('uv run hackrf-web --page https://you.github.io/hackrf-web/'), 'Your own fork on GitHub Pages'),
        row(code('uv run hackrf-web --page https://192.168.1.50/'), 'Another computer on your network. It has to be https: Chrome and Edge don\'t let a plain http page from there reach the bridge'),
        row(code('uv run hackrf-web --page http://localhost:8000/'), 'Another web server on this computer, such as ', code('python -m http.server 8000'), ' in the ', code('web'), ' folder')),
      soft('The bridge itself always runs on the computer with the HackRF, and only a browser on that computer can connect to it.')),

    h('aside', {},
      h('h3', {}, 'No HackRF?'),
      soft('Replay frames from a real recording of the FM band.'),
      h('button.btn.primary', { id: 'aboutDemo', type: 'button' }, 'Try without hardware'),
      soft('With the bridge installed there is more: ', code('uv run hackrf-web --fake'), ' simulates a board, and ', code('uv run hackrf-web --replay FILE.iq'), ' plays a recording of yours.'),
      h('h3', {}, 'Documentation'),
      doc('readme', 'README', 'Installing, connecting, and what to do if it fails'),
      doc('using', 'Using hackrf-web', 'Every tab, filters, logs, and what the levels mean'),
      doc('protocol', 'Bridge protocol', 'For the console, or your own client'),
      doc('changelog', 'Changelog', 'What changed, version by version'),
      doc('contributing', 'Contributing', 'Reports from real boards help most'),
      doc(REPO, 'Source on GitHub', 'Code and issues'),
      h('h3', {}, 'Good to know'),
      h('ul', {},
        li('Levels are relative, unless you set them in dBm under Settings, Accuracy. Scan and IQ use different scales, so don\'t compare one with the other.'),
        li('The spike in the centre of IQ mode comes from the HackRF. It is not a signal.'),
        li('Above 10 Msps many computers lose samples. A recording\'s sidecar says how often.'),
        li('Only one program at a time can use the board.'),
        li('Transmitting is your responsibility: check the antenna port and the rules where you are. It stops when its page closes. Start the bridge with ', code('--no-tx'), ' to rule it out.')),
      h('h3', {}, 'Something wrong?'),
      soft(b('Bridge and diagnostics'), ' under Settings has a report to download. Attach it to ', a(REPO + '/issues', 'an issue'), ', after a look through it: it holds your board\'s serial number.'),
      h('p.hint', {}, 'Version ' + version))));
}
