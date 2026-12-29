// stationlist.js — the Stations tab at the bottom.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHzExact } from '../sa.js';

const HEADS = ['Name', 'Frequency', 'Kind', 'Squelch', 'When scanning', ''], KINDS = { wfm: 'FM radio', nfm: 'Narrow FM', am: 'AM' };
function h(tag, props, ...kids) { const el = Object.assign(document.createElement(tag), props); el.append(...kids); return el; }

/** listen(station); canListen() ; onChange() after anything was changed here. */
export function createStationList({ table, note }, stations, { listen, canListen, onChange }) {
  table.tHead.rows[0].replaceChildren(...HEADS.map(t => h('th', { textContent: t })));
  function draw(playing = null) {
    const list = stations.list, body = table.tBodies[0]; table.hidden = !list.length;
    note.textContent = list.length ? `${list.length} saved, in this browser and in your setups. To scan only these, choose “saved stations” on the Listen tab.` : 'None yet. Press Save beside a signal, or “Save this one” on the Listen tab.';
    if (body.contains(document.activeElement) && document.activeElement.matches('input, select')) return;            // someone is typing
    body.replaceChildren(...list.map(s => {
      const pick = (value, options, label, set) => h('select', { ariaLabel: `${label} of ${s.name || fmtHzExact(s.freq)}`, onchange: e => { set(e.target.value); e.target.blur(); onChange(); draw(playing); } }, ...options.map(([v, t]) => new Option(t, v, false, v === value)));
      return h('tr', { className: s === playing ? 'on' : s.skip ? 'gone' : '' },
        h('td', {}, h('input', { type: 'text', value: s.name, maxLength: 60, placeholder: s.skip ? 'passed by' : 'no name', ariaLabel: `Name of ${fmtHzExact(s.freq)}`, onchange: e => { stations.change(s, { name: e.target.value }); onChange(); }, onkeydown: e => { if (e.key === 'Enter') e.target.blur(); } })),
        h('td', { textContent: fmtHzExact(s.freq) }), h('td', {}, pick(s.mode, Object.entries(KINDS), 'Kind', mode => stations.change(s, { mode }))),
        h('td', { textContent: s.squelch == null ? 'off' : `${s.squelch} dBFS` }), h('td', {}, pick(s.skip ? 'skip' : 'stop', [['stop', 'stop here'], ['skip', 'pass by']], 'What a scan does', v => stations.change(s, { skip: v === 'skip' }))),
        h('td', { className: 'tools' }, h('button', { type: 'button', className: 'btn small', textContent: 'Listen', disabled: !canListen(), onclick: () => listen(s) }), h('button', { type: 'button', className: 'btn small', textContent: '✕', title: 'Delete', ariaLabel: `Delete ${s.name || fmtHzExact(s.freq)}`, onclick: () => { stations.drop(s); onChange(); draw(playing); } })));
    }));
  }
  /** Put the cursor in its name. */
  function nameIt(s) { draw(); const i = stations.list.indexOf(s), el = table.tBodies[0].rows[i]?.querySelector('input'); el?.scrollIntoView({ block: 'nearest' }); el?.focus(); el?.select(); }
  return { draw, nameIt };
}
