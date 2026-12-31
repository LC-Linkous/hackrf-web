// packets.js — the panel at the bottom: one kind of packetdb.js, as bursts, packets or senders.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHzTo } from '../sa.js';
import { compileFilter } from './packetfilter.js';
import { settings } from './settings.js';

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

/**
 * A field of a CSV file, with all that was received: nothing is cut or cleaned. One that a spreadsheet would run as
 * a formula gets an apostrophe in front, and so does one that has such an apostrophe already: reading takes one off.
 * safe false: without that. A file of packets then has the column `as_received`, so that reading takes nothing off.
 */
export const cell = (x, safe = true) => { x = String(x ?? ''); if (safe && /^([=+@]|-(?![\d.])|'+[=+\-@])/.test(x)) x = "'" + x; return /[",\r\n]/.test(x) ? `"${x.replaceAll('"', '""')}"` : x; };
export function toCsv(list, bursts, safe = true) {
  const rows = [...list].reverse(), utc = p => new Date(p.t * 1000).toISOString();
  const lines = bursts ? ['time_utc,freq_hz,width_hz,seconds,level_dbfs,above_noise_db,steady', ...rows.map(b => [utc(b), Math.round(b.freq), Math.round(b.width), b.seconds.toFixed(6), b.level.toFixed(1), b.above.toFixed(1), b.steady].join())]
    : ['time_utc,seen,type,from,name,says,freq_hz,level_dbfs,raw_hex' + (safe ? '' : ',as_received'), ...rows.map(p => [utc(p), p.seen ?? '', p.type, p.who, p.name, p.info, Math.round(p.freq), p.level.toFixed(1), p.raw, ...(safe ? [] : ['yes'])].map(x => cell(x, safe)).join())];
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
 * table; scroller: what scrolls; note: a line of text. db: from createDb, which holds the packets.
 * nameOf(Hz) says who usually sends there.
 * onPick(Hz) after a click on a burst. onMenu(event, packet, field) after a right click.
 */
export function createPackets({ table, scroller, note }, db, nameOf, onPick, onMenu) {
  let kind = 'bursts', view = 'packets', filter = compileFilter(''), kept = [], limit = SHOW, still = null, shown = [], drawn = '';
  const store = () => db.of(kind);
  /** Everything of this kind that fits the filter, newest first. */
  const pick = () => { kept = db.all.filter(p => p.kind === kind && filter.test(p)).reverse(); };
  const body = table.tBodies[0], viewNow = () => kind === 'bursts' ? 'bursts' : view;
  const at = e => { const tr = e.target.closest('tr'); return [tr && shown[tr.sectionRowIndex], e.target.closest('td')?.cellIndex]; };
  body.addEventListener('click', e => { const [p] = at(e); if (p?.width) onPick(p.freq); });
  body.addEventListener('contextmenu', e => { const [p, c] = at(e); if (p && FIELDS[viewNow()][c]) onMenu?.(e, p, FIELDS[viewNow()][c]); });
  scroller.addEventListener('scroll', () => {
    if (scroller.scrollTop < 4) { if (still || limit !== SHOW) { still = null; limit = SHOW; render(); } }
    else if (still && limit < still.length && scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 200) { limit += SHOW; fill(still); }
  });
  /** What the list shows now, newest first. */
  function rows() { const v = viewNow(); return v === 'senders' || v === 'unique' ? [...store()[v].values()].filter(filter.test).reverse() : kept; }
  /** Bursts lost lately, not since the beginning: one hiccup is nothing to act on. */
  function slow(s) { const now = Date.now(); while (s.lost.length > 1 && now - s.lost[1][0] > 5000) s.lost.shift(); return s.lost.length > 1 && s.lost.at(-1)[1] - s.lost[0][1] > 20; }
  function say(list) {
    const s = store(), n = x => x.toLocaleString('en-US'), v = viewNow();
    const more = (slow(s) ? ' This computer is losing some: choose a lower sample rate.' : '') + (db.dropped && v !== 'senders' && v !== 'unique' ? ` The page keeps the newest ${n(db.keep)}, of all kinds.` : '')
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
    if (scroller.hidden) { say(kept); return; }              // nobody sees it: show() or refresh() draws it
    const list = rows(); say(list);
    if (scroller.scrollTop >= 4 && viewNow() === drawn) { still ??= list.slice(); return; }       // someone is reading further down: hold still
    still = null; fill(list);
  }
  const top = () => { still = null; limit = SHOW; scroller.scrollTop = 0; render(); };
  const again = () => { pick(); top(); };
  db.onClear = again;
  return {
    /** The last n packets of db are new, and of this kind. */
    added(k, n) {
      if (k !== kind) return;
      const news = []; for (let i = db.all.length - 1; i >= Math.max(0, db.all.length - n); i--) if (filter.test(db.all[i])) news.push(db.all[i]);
      kept = news.concat(kept); const oldest = db.all[0]?.n ?? Infinity; while (kept.length && kept.at(-1).n < oldest) kept.pop();
      render();
    },
    show(k) { kind = k; again(); },
    /** 'packets', 'unique' or 'senders' */
    set view(v) { view = v; top(); }, get view() { return viewNow(); },
    /** → what is wrong with it, or ''. */
    setFilter(text) { const f = compileFilter(text); if (!f.error) { filter = { ...f, text: text.trim() }; again(); } return f.error; },
    /** The fields packets of this kind have, for suggestions. */
    fields() { const names = new Set(kind === 'bursts' ? ['freq', 'width', 'length', 'level', 'above'] : ['who', 'name', 'type', 'says', 'seen', 'level', 'freq']); for (const p of db.all.filter(p => p.kind === kind).slice(-200)) for (const f of Object.keys(p.facts || {})) names.add(f.replaceAll(' ', '_')); return [...names]; },
    /** The panel was opened. */
    refresh: () => render(),
    clear() { db.clear(kind); },
    /** An address got another name. */
    renamed() { drawn = ''; again(); },
    get count() { return store().total; }, get kind() { return kind; },
    csv: () => new Blob([toCsv(rows(), kind === 'bursts', settings.csvSafe)], { type: 'text/csv' }),
    pcap: () => new Blob([toPcap(kept, kind)], { type: 'application/vnd.tcpdump.pcap' }),
  };
}
