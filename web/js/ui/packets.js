// packets.js — the monitor's lists: bursts, or decoded packets and who sent them.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHzTo } from '../sa.js';
import { compileFilter } from './packetfilter.js';

const MOST_KINDS = 20000, SHOW = 300, GROUP = 25e3;     // Hz: bursts nearer than this count as the same place

export const fmtLength = s => s >= 1 ? `${s.toFixed(1)} s` : s >= 0.01 ? `${(s * 1e3).toFixed(0)} ms` : `${(s * 1e3).toFixed(1)} ms`;
const two = (n, wide = 2) => String(n).padStart(wide, '0');
/** The time of day, for t in seconds. */
export const clock = (t, ms = true) => { const d = new Date(t * 1000); return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}${ms ? '.' + two(d.getMilliseconds(), 3) : ''}`; };
const says = facts => Object.entries(facts).map(([k, v]) => `${k} ${v}`).join(', ');

/** The places with the most bursts: [{ freq, count }], busiest first. */
export function busiest(list, most = 4) {
  const by = new Map();
  for (const b of list) { const k = Math.round(b.freq / GROUP), g = by.get(k) || { sum: 0, count: 0 }; g.sum += b.freq; g.count++; by.set(k, g); }
  return [...by.values()].map(g => ({ freq: g.sum / g.count, count: g.count })).sort((a, b) => b.count - a.count).slice(0, most);
}
/**
 * One more packet of its kind, or of its sender, in a map with the last heard at the end.
 * facts: add up what is known, for senders. The map holds the 20,000 heard last.
 */
export function tally(map, key, p, facts) {
  const was = map.get(key); map.delete(key);
  map.set(key, { ...p, name: p.name || was?.name || '', facts: facts ? { ...was?.facts, ...p.facts } : p.facts, seen: (was?.seen || 0) + 1, _text: undefined });
  if (map.size > MOST_KINDS) map.delete(map.keys().next().value);
}
/** What makes two packets the same: the bytes, or the words where each copy has the time in it. As in the bridge's packetlog.py. */
export const sameKey = (p, kind) => p.raw && kind !== 'wifi' ? `${p.who} ${p.raw}` : `${p.who} ${p.type}|${p.name}|${p.info}`;

/** A field of a CSV file. A name from the air must not become a formula in a spreadsheet. */
export const cell = x => { x = String(x ?? ''); if (/^[=+@]/.test(x) || /^-(?![\d.])/.test(x)) x = "'" + x; return /[",\n]/.test(x) ? `"${x.replaceAll('"', '""')}"` : x; };
export function toCsv(list, bursts) {
  const rows = [...list].reverse(), utc = p => new Date(p.t * 1000).toISOString();
  const lines = bursts ? ['time_utc,freq_hz,width_hz,seconds,level_dbfs,above_noise_db,steady', ...rows.map(b => [utc(b), Math.round(b.freq), Math.round(b.width), b.seconds.toFixed(6), b.level.toFixed(1), b.above.toFixed(1), b.steady].join())]
    : ['time_utc,seen,type,from,name,says,freq_hz,level_dbfs,raw_hex', ...rows.map(p => [utc(p), p.seen ?? '', p.type, p.who, p.name, p.info, Math.round(p.freq), p.level.toFixed(1), p.raw].map(cell).join())];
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
  packets: ['Time', 'Seen', 'Type', 'From', 'Name', 'Says', 'Level dBFS'],
  unique: ['Last heard', 'Seen', 'Type', 'From', 'Name', 'Says', 'Level dBFS'],
  senders: ['From', 'Name', 'Packets', 'Last heard', 'Level dBFS', 'What is known'],
};
// which field each column shows, for filters; '' for none
const FIELDS = { bursts: ['', 'freq', 'width', '', 'level', 'above', ''], packets: ['', 'seen', 'type', 'who', 'name', 'facts', 'level'], unique: ['', 'seen', 'type', 'who', 'name', 'facts', 'level'], senders: ['who', 'name', 'seen', '', 'level', 'facts'] };
/**
 * table; scroller: what scrolls; note: a line of text. nameOf(Hz) says who usually sends there.
 * onPick(Hz) after a click on a burst. onMenu(event, packet, field) after a right click.
 */
export function createPackets({ table, scroller, note }, nameOf, onPick, onMenu) {
  const stores = {}, empty = () => ({ list: [], kept: [], total: 0, last: 0, bad: 0, lost: [], log: null, dropped: 0, senders: new Map(), unique: new Map() });
  let kind = 'bursts', view = 'packets', filter = compileFilter(''), keep = 50000, limit = SHOW, still = null, shown = [], drawn = '';
  const store = () => stores[kind] ??= empty();
  const body = table.tBodies[0], viewNow = () => kind === 'bursts' ? 'bursts' : view;
  const at = e => { const tr = e.target.closest('tr'); return [tr && shown[tr.sectionRowIndex], e.target.closest('td')?.cellIndex]; };
  body.addEventListener('click', e => { const [p] = at(e); if (p?.width) onPick(p.freq); });
  body.addEventListener('contextmenu', e => { const [p, c] = at(e); if (p && FIELDS[viewNow()][c]) onMenu?.(e, p, FIELDS[viewNow()][c]); });
  scroller.addEventListener('scroll', () => {
    if (scroller.scrollTop < 4) { if (still || limit !== SHOW) { still = null; limit = SHOW; render(); } }
    else if (still && limit < still.length && scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 200) { limit += SHOW; fill(still); }
  });
  /** What the list shows now, newest first. */
  function rows() {
    const s = store(), v = viewNow();
    if (v === 'senders' || v === 'unique') return [...s[v].values()].filter(filter.test).reverse();
    return s.kept;
  }
  /** Bursts lost lately, not since the beginning: one hiccup is nothing to act on. */
  function slow(s) { const now = Date.now(); while (s.lost.length > 1 && now - s.lost[1][0] > 5000) s.lost.shift(); return s.lost.length > 1 && s.lost.at(-1)[1] - s.lost[0][1] > 20; }
  function say(list) {
    const s = store(), n = x => x.toLocaleString('en-US'), v = viewNow();
    const more = (slow(s) ? ' This computer is losing some: choose a lower sample rate.' : '') + (s.dropped && v !== 'senders' && v !== 'unique' ? ` The page keeps the newest ${n(keep)}.` : '')
      + (s.log ? s.log.problem ? ` The log file ended: ${s.log.problem}.` : ` Log: ${s.log.path}` : '');
    note.textContent = !s.total ? (kind === 'bursts' ? 'No bursts yet. The Monitor lists every one in the span.' : 'Nothing decoded yet.') + more
      : kind === 'bursts' ? `${n(s.total)} burst${s.total === 1 ? '' : 's'}. Most at ${busiest(list.slice(0, 20000)).map(g => `${fmtHzTo(g.freq, 1e4)} (${g.count})`).join(', ')}.${more}`
      : `${n(s.total)} packet${s.total === 1 ? '' : 's'}${s.bad ? `, ${n(s.bad)} more with a wrong checksum` : ''}. ${n(s.senders.size)} sender${s.senders.size === 1 ? '' : 's'}.${filter.text ? ` ${n(list.length)} ${v === 'senders' ? 'senders ' : ''}match the filter.` : ''}${more}`;
  }
  function fill(list) {
    const v = viewNow();
    if (v !== drawn) { drawn = v; body.replaceChildren(); table.tHead.rows[0].replaceChildren(...HEADS[v].map(t => { const th = document.createElement('th'); th.textContent = t; return th; })); table.className = `markers bursts ${v}`; }
    shown = list.slice(0, limit);
    while (body.rows.length > shown.length) body.deleteRow(-1);
    while (body.rows.length < shown.length) { const tr = body.insertRow(); for (let i = 0; i < HEADS[v].length; i++) tr.insertCell(); }
    shown.forEach((p, i) => (v === 'bursts' ? [clock(p.t), fmtHzTo(p.freq, 1e3), fmtHzTo(p.width, 1e3), p.steady ? 'steady' : fmtLength(p.seconds), p.level.toFixed(0), p.above.toFixed(0), nameOf(p.freq)]
      : v === 'senders' ? [p.who || '—', p.label || p.name, String(p.seen), clock(p.t), p.level.toFixed(0), says(p.facts)]
      : [clock(p.t), `${p.seen}×`, p.type, p.who, p.label || p.name, p.info, p.level.toFixed(0)])
      .forEach((t, c) => { const cell = body.rows[i].cells[c]; if (cell.textContent !== t) cell.textContent = t; }));
  }
  function render() {
    if (scroller.hidden) { say(store().kept); return; }              // nobody sees it: show() or refresh() draws it
    const list = rows(); say(list);
    if (scroller.scrollTop >= 4 && viewNow() === drawn) { still ??= list.slice(); return; }       // someone is reading further down: hold still
    still = null; fill(list);
  }
  const top = () => { still = null; limit = SHOW; scroller.scrollTop = 0; render(); };
  const trim = s => { if (s.list.length > keep) { s.dropped += s.list.length - keep; s.list.length = keep; const old = s.list.at(-1); while (s.kept.length && s.kept.at(-1).t < old.t) s.kept.pop(); } };
  return {
    add(d) {
      const k = d.decode || 'bursts', s = stores[k] ??= empty(), fresh = d.bursts || d.packets;
      if (k !== 'bursts') for (const p of fresh) { const key = sameKey(p, k); tally(s.unique, key, p); p.seen ??= s.unique.get(key).seen; if (p.who) tally(s.senders, p.who, p, true); }
      const news = [...fresh].reverse(); s.list = news.concat(s.list); s.kept = k === kind || !filter.text ? news.filter(filter.test).concat(s.kept) : [];
      trim(s);
      if (d.total < s.last) { s.last = 0; s.lost = []; }              // the monitor was started again
      s.total += d.total - s.last; s.last = d.total; s.bad = d.bad || 0; s.log = d.log || null; s.lost.push([Date.now(), d.lost]);
      if (k === kind) render();
    },
    show(k) { kind = k; const s = store(); s.kept = s.list.filter(filter.test); top(); },
    /** 'packets', 'unique' or 'senders' */
    set view(v) { view = v; top(); }, get view() { return viewNow(); },
    set keep(n) { keep = n; for (const s of Object.values(stores)) trim(s); },
    /** → what is wrong with it, or ''. */
    setFilter(text) { const f = compileFilter(text); if (!f.error) { filter = { ...f, text: text.trim() }; const s = store(); s.kept = s.list.filter(filter.test); top(); } return f.error; },
    /** The fields packets of this kind have, for suggestions. */
    fields() { const names = new Set(kind === 'bursts' ? ['freq', 'width', 'length', 'level', 'above'] : ['who', 'name', 'type', 'says', 'seen', 'level', 'freq']); for (const p of store().list.slice(0, 200)) for (const f of Object.keys(p.facts || {})) names.add(f.replaceAll(' ', '_')); return [...names]; },
    /** The panel was opened. */
    refresh: () => render(),
    clear() { stores[kind] = { ...empty(), last: store().last }; top(); },
    /** Your name for an address, wherever it is in the lists. */
    label(k, who, label) { const s = stores[k]; if (!s) return; const put = p => { if (p?.who === who) { p.label = label; p._text = undefined; } }; s.list.forEach(put); for (const p of s.unique.values()) put(p); put(s.senders.get(who)); drawn = ''; if (k === kind) top(); },
    get count() { return store().total; }, get kind() { return kind; },
    csv: () => new Blob([toCsv(rows(), kind === 'bursts')], { type: 'text/csv' }),
    pcap: () => new Blob([toPcap(store().kept, kind)], { type: 'application/vnd.tcpdump.pcap' }),
  };
}
