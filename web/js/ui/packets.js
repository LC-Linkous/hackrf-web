// packets.js — the monitor's lists: bursts, or decoded packets and who sent them.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHzTo } from '../sa.js';

const KEEP = 20000, SHOW = 300, GROUP = 25e3;     // Hz: bursts nearer than this count as the same place

export const fmtLength = s => s >= 1 ? `${s.toFixed(1)} s` : s >= 0.01 ? `${(s * 1e3).toFixed(0)} ms` : `${(s * 1e3).toFixed(1)} ms`;
const time = t => { const d = new Date(t * 1000), p = (n, w = 2) => String(n).padStart(w, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`; };
const says = facts => Object.entries(facts).map(([k, v]) => `${k} ${v}`).join(', ');

/** The places with the most bursts: [{ freq, count }], busiest first. */
export function busiest(list, most = 4) {
  const by = new Map();
  for (const b of list) { const k = Math.round(b.freq / GROUP), g = by.get(k) || { sum: 0, count: 0 }; g.sum += b.freq; g.count++; by.set(k, g); }
  return [...by.values()].map(g => ({ freq: g.sum / g.count, count: g.count })).sort((a, b) => b.count - a.count).slice(0, most);
}
/** Everything known of each sender, the last heard first. list: newest first. */
export function senders(list) {
  const by = new Map();
  for (const p of list) {
    if (!p.who) continue;
    const s = by.get(p.who);
    if (!s) by.set(p.who, { who: p.who, name: p.name, count: 1, t: p.t, level: p.level, freq: p.freq, facts: { ...p.facts } });
    else { s.count++; s.name ||= p.name; for (const [k, v] of Object.entries(p.facts)) if (!(k in s.facts)) s.facts[k] = v; }
  }
  return [...by.values()];
}
/** Does a packet have this text in its address, name, type, contents or bytes? */
export const matches = (p, text) => !text || [p.who, p.name, p.type, p.info, p.raw].some(x => x?.toLowerCase().includes(text.toLowerCase()));

const quote = x => /[",\n]/.test(x) ? `"${String(x).replaceAll('"', '""')}"` : x;
export function toCsv(list, bursts) {
  const rows = [...list].reverse(), utc = p => new Date(p.t * 1000).toISOString();
  const lines = bursts ? ['time_utc,freq_hz,width_hz,seconds,level_dbfs,above_noise_db,steady', ...rows.map(b => [utc(b), Math.round(b.freq), Math.round(b.width), b.seconds.toFixed(6), b.level.toFixed(1), b.above.toFixed(1), b.steady].join())]
    : ['time_utc,type,from,name,says,freq_hz,level_dbfs,raw_hex', ...rows.map(p => [utc(p), p.type, p.who, p.name, p.info, Math.round(p.freq), p.level.toFixed(1), p.raw].map(quote).join())];
  return lines.join('\n') + '\n';
}
/** Packets as a capture file for Wireshark. BLE is link type 256, with a 10-byte header before each; Wi-Fi is 105, without. */
export function toPcap(list, kind = 'ble') {
  const ble = kind === 'ble', extra = ble ? 10 : 0;
  const packets = [...list].reverse().map(p => ({ p, bytes: Uint8Array.from(p.raw.match(/../g), h => parseInt(h, 16)) }));
  const out = new DataView(new ArrayBuffer(24 + packets.reduce((n, { bytes }) => n + 16 + extra + bytes.length, 0))); let at = 24;
  out.setUint32(0, 0xa1b2c3d4, true); out.setUint16(4, 2, true); out.setUint16(6, 4, true); out.setUint32(16, 65535, true); out.setUint32(20, ble ? 256 : 105, true);
  for (const { p, bytes } of packets) {
    const us = Math.round(p.t * 1e6), size = extra + bytes.length;
    out.setUint32(at, Math.floor(us / 1e6), true); out.setUint32(at + 4, us % 1e6, true); out.setUint32(at + 8, size, true); out.setUint32(at + 12, size, true); at += 16;
    if (ble) {
      out.setUint8(at, Math.round((p.freq - 2402e6) / 2e6));         // counted from 2402 MHz, not the BLE channel number
      out.setUint32(at + 4, 0x8e89bed6, true);
      out.setUint16(at + 8, 0x0001 | 0x0010 | 0x0400 | 0x0800, true);  // whitening undone, that address is right, checksum checked and good
    }
    new Uint8Array(out.buffer).set(bytes, at + extra); at += size;
  }
  return out.buffer;
}

const HEADS = {
  bursts: ['Time', 'Frequency', 'Width', 'Length', 'Level dBFS', 'Above noise dB', 'Usually there'],
  packets: ['Time', 'Type', 'From', 'Name', 'Says', 'Level dBFS'],
  senders: ['From', 'Name', 'Packets', 'Last heard', 'Level dBFS', 'What is known'],
};
/** table; scroller: what scrolls; note: a line of text. nameOf(Hz) says who usually sends there. onPick(Hz) after a click on a burst. */
export function createPackets({ table, scroller, note }, nameOf, onPick) {
  const stores = {}, empty = () => ({ list: [], total: 0, bad: 0, lost: 0 });
  let kind = 'bursts', bySender = false, filter = '', shown = [], drawn = '';
  const store = () => stores[kind] ??= empty(), found = () => kind === 'bursts' ? store().list : store().list.filter(p => matches(p, filter));
  const body = table.tBodies[0];
  body.addEventListener('click', e => { const tr = e.target.closest('tr'), p = tr && shown[tr.sectionRowIndex]; if (p?.width) onPick(p.freq); });
  scroller.addEventListener('scroll', () => { if (scroller.scrollTop < 4) render(); });
  function render() {
    const s = store(), view = kind === 'bursts' ? 'bursts' : bySender ? 'senders' : 'packets', list = found(), who = view === 'bursts' ? [] : senders(list);
    const slow = s.lost > 20 ? ' This computer is too slow for all of them: choose a lower sample rate.' : '';
    note.textContent = !s.total ? (kind === 'bursts' ? 'Start the Monitor to list every burst in the span.' : 'Nothing decoded yet.') : view === 'bursts' ? `${s.total} bursts. Most at ${busiest(list).map(g => `${fmtHzTo(g.freq, 1e4)} (${g.count})`).join(', ')}.${slow}`
      : `${s.total} packet${s.total === 1 ? '' : 's'}, ${s.bad} more with a wrong checksum.${filter ? ` ${list.length} match the filter.` : ''} ${who.length} sender${who.length === 1 ? '' : 's'}.${slow}`;
    if (scroller.scrollTop >= 4 && view === drawn) return;          // someone is reading further down: hold still
    if (view !== drawn) { drawn = view; body.replaceChildren(); table.tHead.rows[0].replaceChildren(...HEADS[view].map(t => { const th = document.createElement('th'); th.textContent = t; return th; })); table.className = `markers bursts ${view}`; }
    shown = (view === 'senders' ? who : list).slice(0, SHOW);
    while (body.rows.length > shown.length) body.deleteRow(-1);
    while (body.rows.length < shown.length) { const tr = body.insertRow(); for (let i = 0; i < HEADS[view].length; i++) tr.insertCell(); }
    shown.forEach((p, i) => (view === 'bursts' ? [time(p.t), fmtHzTo(p.freq, 1e3), fmtHzTo(p.width, 1e3), p.steady ? 'steady' : fmtLength(p.seconds), p.level.toFixed(0), p.above.toFixed(0), nameOf(p.freq)]
      : view === 'packets' ? [time(p.t), p.type, p.who, p.name, p.info, p.level.toFixed(0)]
      : [p.who, p.name, String(p.count), time(p.t), p.level.toFixed(0), says(p.facts)])
      .forEach((t, c) => { const cell = body.rows[i].cells[c]; if (cell.textContent !== t) cell.textContent = t; }));
  }
  return {
    add(d) { const k = d.decode || 'bursts', s = stores[k] ??= empty(); s.list = [...(d.bursts || d.packets)].reverse().concat(s.list).slice(0, KEEP); s.total = d.total; s.bad = d.bad || 0; s.lost = d.lost; if (k === kind) render(); },
    show(k) { kind = k; scroller.scrollTop = 0; render(); },
    set bySender(on) { bySender = on; scroller.scrollTop = 0; render(); },
    set filter(text) { filter = text.trim(); scroller.scrollTop = 0; render(); },
    clear() { stores[kind] = empty(); scroller.scrollTop = 0; render(); },
    get count() { return store().list.length; }, get kind() { return kind; },
    csv: () => new Blob([toCsv(found(), kind === 'bursts')], { type: 'text/csv' }),
    pcap: () => new Blob([toPcap(found(), kind)], { type: 'application/vnd.tcpdump.pcap' }),
  };
}
