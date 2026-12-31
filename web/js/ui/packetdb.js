// packetdb.js — every packet and burst this page holds, once, and the questions that the Packets
// tab and the panel at the bottom ask about them. No screen in here.
// SPDX-License-Identifier: GPL-2.0-only
import { compileFilter, clauses, fieldOf, sameField } from './packetfilter.js';
import { sameKey, tally, fmtLength, cell } from './packets.js';

export const PROTOCOLS = { ble: 'BLE', wifi: 'Wi-Fi', zigbee: 'Zigbee', lora: 'LoRa', fobs: 'Fobs', adsb: 'ADS-B', acars: 'ACARS', ais: 'AIS', same: 'SAME', sonde: 'RS41', aprs: 'APRS', meteor: 'Meteor', pager: 'Pager', bursts: 'Burst' };
const PLACE = 25e3, DISTINCT = 60, SENDERS = 100000;
/** A burst says where, not who: bursts at the same place count as one sender. */
export function fromBurst(b) { const f = Math.round(b.freq / PLACE) * PLACE; return { ...b, type: b.steady ? 'steady' : 'burst', who: `${+(f / 1e6).toFixed(3)} MHz`, name: '', info: `${b.steady ? 'more than ' : ''}${fmtLength(b.seconds)}, ${Math.round(b.width / 1e3)} kHz wide`, facts: {}, raw: '' }; }

/**
 * nameOf(kind, address): your name for it. live: these come from the bridge, so count what is the same
 * and who sent it as they come in, also for packets that are no longer held.
 */
export function createDb(nameOf = () => undefined, live = false) {
  let keep = 50000, next = 0; const kinds = new Map();
  const empty = (last = 0) => ({ total: 0, last, bad: 0, lost: [], log: null, unique: new Map(), senders: new Map() });
  const db = {
    /** Your name for one address, on all its packets. */
    label(kind, who, label) { const put = p => { if (p?.kind === kind && p.who === who) { p.label = label; p._text = undefined; } }, s = db.of(kind); db.all.forEach(put); s.unique.forEach(put); put(s.senders.get(who)); db.version++; },
    /** What the bridge says about one kind, and its packets by content and by sender. */
    of(kind) { let s = kinds.get(kind); if (!s) kinds.set(kind, s = empty()); return s; },
    all: [],                          // oldest first
    total: 0, dropped: 0, version: 0,
    /** What the facts of these packets are called: { count, values: Set of at most 60, many, numbers }. */
    facts: new Map(),
    senders: new Map(),               // `kind who` → when first heard. Kept when its packets are gone
    counts: new Map(),
    get keep() { return keep; }, set keep(n) { keep = n; trim(); },
    onClear() {},
    /** Forget all, or one kind. */
    clear(kind) {
      const gone = k => !kind || k.startsWith(`${kind} `); for (const m of [db.senders, db.counts]) for (const k of m.keys()) if (gone(k)) m.delete(k);
      const all = db.all; db.all = kind ? all.filter(p => p.kind !== kind) : []; db.total -= kind ? all.length - db.all.length : db.total; if (!db.all.length) db.total = db.dropped = 0;
      db.facts.clear(); for (const p of db.all) learn(p); for (const [k, s] of kinds) if (!kind || k === kind) kinds.set(k, empty(s.last)); db.version++; db.onClear();
    },
    /** news: the event they came in, with the bridge's own counts. */
    add(kind, fresh, news) {
      if (news) { const s = db.of(kind); if (news.total < s.last) { s.last = 0; s.lost = []; } s.total += news.total - s.last; s.last = news.total; s.bad = news.bad || 0; s.log = news.log || null; s.lost.push([Date.now(), news.lost]); }        // fewer than before: the monitor was started again
      for (const given of fresh) {
        const p = kind === 'bursts' ? fromBurst(given) : given;
        p.kind = kind; p.protocol = PROTOCOLS[kind] || kind; p.n = next++; p.facts ||= {}; p.label = nameOf(kind, p.who) || p.label;
        const who = `${kind} ${p.who}`; p.new = p.who && !db.senders.has(who) ? 'yes' : 'no';
        if (p.new === 'yes') { db.senders.set(who, p.t); if (db.senders.size > SENDERS) db.senders.delete(db.senders.keys().next().value); }
        if (p.seen == null) { const key = kind === 'bursts' ? who : `${kind} ${sameKey(p, kind)}`, n = (db.counts.get(key) || 0) + 1; if (db.counts.size < SENDERS || db.counts.has(key)) db.counts.set(key, n); p.seen = n; }
        learn(p); db.all.push(p);
        if (live && kind !== 'bursts') { const s = db.of(kind); tally(s.unique, sameKey(p, kind), p); if (p.who) tally(s.senders, p.who, p, true); }
      }
      db.total += fresh.length; db.version++; trim();
    },
  };
  function learn(p) {
    for (const [k, v] of Object.entries(p.facts)) {
      let f = db.facts.get(k); if (!f) db.facts.set(k, f = { count: 0, values: new Set(), many: false, numbers: 0 });
      f.count++; if (!Number.isNaN(numberIn(v))) f.numbers++;
      if (!f.many) { f.values.add(String(v)); if (f.values.size > DISTINCT) { f.many = true; f.values.clear(); } }
    }
  }
  // a few percent at a time: cutting the front off an array is not free
  function trim() { if (db.all.length > keep * 1.05 || (db.all.length > keep && keep < 1000)) { const cut = db.all.length - keep; db.all = db.all.slice(cut); db.dropped += cut; db.version++; } }
  return db;
}
/** The number a value starts with: "24.4 °C" → 24.4. An address or a time is none. */
export function numberIn(v) { return typeof v === 'number' ? v : typeof v === 'string' && /^[-+]?\d*\.?\d+(?![\w:.,])/.test(v) ? parseFloat(v) : NaN; }

/** The facts worth a list of tick boxes: they have a few values, and more than one of them. */
export function facetsOf(db, filter = '', most = 8) {
  const asked = clauses(filter).filter(c => c.values).map(c => c.field);
  return [...db.facts].filter(([k, f]) => asked.some(a => sameField(a, k)) || (!f.many && f.values.size > 1)).sort((a, b) => b[1].count - a[1].count).slice(0, most).map(([k]) => k);
}

/**
 * One pass over the packets. range: [from, to] in seconds, or null.
 * → { rows, counts: Map(field → Map(value → how many)), bins: { from, to, all, fits } }
 * A field's counts leave out what the filter says about that same field, so that the
 * values that are not ticked show how many they would add.
 */
export function query(list, filter, { range = null, fields = [], bins = 0 } = {}) {
  const parts = clauses(filter).map(c => ({ ...c, test: compileFilter(c.src).test })), rows = [];
  const counts = new Map(fields.map(f => [f, new Map()])), mine = fields.map(f => parts.map(c => !!c.values && sameField(c.field, f)));
  let from = Infinity, to = -Infinity; if (bins) for (const p of list) { if (p.t < from) from = p.t; if (p.t > to) to = p.t; }
  if (!(to > from)) to = from + 1;
  const all = new Uint32Array(bins), fits = new Uint32Array(bins);
  for (const p of list) {
    let failed = 0, which = -1;
    for (let i = 0; i < parts.length; i++) if (!parts[i].test(p)) { failed++; which = failed === 1 ? i : which; if (failed > 2) break; }
    if (bins) { const b = Math.min(bins - 1, Math.floor((p.t - from) / (to - from) * bins)); all[b]++; if (!failed) fits[b]++; }
    if (range && (p.t < range[0] || p.t > range[1])) continue;
    if (!failed) rows.push(p);
    if (failed <= 2) fields.forEach((f, k) => {
      if (failed && !(mine[k][which] && (failed === 1 || parts.every((c, i) => mine[k][i] || c.test(p))))) return;
      const v = fieldOf(p, f); if (v == null || v === '') return;
      const m = counts.get(f), key = String(v); m.set(key, (m.get(key) || 0) + 1);
    });
  }
  return { rows, counts, bins: { from, to, all, fits } };
}

/** The same packets as one row for each sender ('senders') or each different packet ('unique'). */
export function group(rows, by) {
  const out = new Map();
  for (const p of rows) {
    const key = by === 'senders' ? `${p.kind} ${p.who}` : p.kind === 'bursts' ? `bursts ${p.who}` : `${p.kind} ${sameKey(p, p.kind)}`, g = out.get(key);
    if (!g) out.set(key, { ...p, key, last: p, first: p.t, seen: 1, best: p.level, facts: by === 'senders' ? { ...p.facts } : p.facts });
    else { g.seen++; g.t = p.t; g.last = p; g.level = p.level; g.freq = p.freq; if (p.level > g.best) g.best = p.level; if (p.name) g.name = p.name; if (by === 'senders') { Object.assign(g.facts, p.facts); g.type = p.type; } }
  }
  const list = [...out.values()];
  if (by === 'senders') for (const g of list) g.info = g.kind === 'bursts' ? g.last.info : Object.entries(g.facts).map(([k, v]) => `${k} ${v}`).join(', ');
  return list;
}

const KEYS = { time: p => p.t, date: p => p.t, first: p => p.first ?? p.t, best: p => p.best ?? p.level, says: p => p.info };
/** What a column shows, as it is: a number, a text or undefined. */
export const valueOf = (p, column) => (KEYS[column] || (x => fieldOf(x, column)))(p);
/** Sorted by a column, numbers as numbers. Packets that don't have it come last either way. */
export function sortBy(rows, column, down) {
  if (column === 'time' && !rows[0]?.key) return down ? rows.slice().reverse() : rows.slice();
  const keyed = rows.map(p => { const v = valueOf(p, column), n = numberIn(v); return { p, v: v == null || v === '' ? null : Number.isNaN(n) ? String(v).toLowerCase() : n }; }), way = down ? -1 : 1;
  const plain = new Intl.Collator('en', { numeric: true });
  return keyed.sort((a, b) => a.v === null || b.v === null ? (a.v === null) - (b.v === null) : (typeof a.v === typeof b.v ? (typeof a.v === 'number' ? a.v - b.v : plain.compare(a.v, b.v)) : typeof a.v === 'number' ? -1 : 1) * way || b.p.n - a.p.n).map(k => k.p);
}

/** One sender over time: how many, when, how often, and the values that can be drawn. */
export function history(list, p) {
  const mine = list.filter(x => x.kind === p.kind && x.who === p.who), gaps = [];
  for (let i = Math.max(1, mine.length - 200); i < mine.length; i++) gaps.push(mine[i].t - mine[i - 1].t);
  gaps.sort((a, b) => a - b); const series = new Map();
  for (const x of mine) for (const [k, v] of Object.entries(x.facts)) { const n = numberIn(v); if (!Number.isNaN(n)) { if (!series.has(k)) series.set(k, []); series.get(k).push([x.t, n]); } }
  for (const [k, s] of series) if (s.every(([, v]) => v === s[0][1])) series.delete(k);          // a line that never moves says nothing
  return { count: mine.length, first: mine[0]?.t, last: mine.at(-1)?.t, every: gaps.length ? gaps[gaps.length >> 1] : null, series: new Map([['level', mine.map(x => [x.t, x.level])], ...series]), kinds: new Set(mine.map(x => x.type)).size };
}

/** Bytes as in a hex editor: [[offset, hex, text], …]. */
export function hexLines(raw, wide = 16) {
  const bytes = raw.match(/../g) || [], out = [];
  for (let i = 0; i < bytes.length; i += wide) { const part = bytes.slice(i, i + wide); out.push([i.toString(16).padStart(4, '0'), part.join(' '), part.map(h => { const c = parseInt(h, 16); return c >= 32 && c < 127 ? String.fromCharCode(c) : '·'; }).join('')]); }
  return out;
}
/** Rows as CSV: the fields every packet has, then every fact in a column of its own. safe: see cell(). */
export function exportCsv(rows, safe = true) {
  const facts = [...new Set(rows.flatMap(p => Object.keys(p.facts)))], label = rows.some(p => p.label), bursts = rows.some(p => p.width != null);
  const head = ['time_utc', 'protocol', 'seen', 'type', 'from', 'name', ...(label ? ['label'] : []), 'says', 'freq_hz', 'level_dbfs', ...(bursts ? ['width_hz', 'seconds', 'above_noise_db'] : []), ...facts.map(f => f.replaceAll(' ', '_')), 'raw_hex', ...(safe ? [] : ['as_received'])];
  return [head.map(x => cell(x, safe)).join(), ...rows.map(p => [new Date(p.t * 1000).toISOString(), p.protocol, p.seen, p.type, p.who, p.name, ...(label ? [p.label] : []), p.info, Math.round(p.freq), p.level.toFixed(1), ...(bursts ? p.width == null ? ['', '', ''] : [Math.round(p.width), p.seconds.toFixed(6), p.above.toFixed(1)] : []), ...facts.map(f => p.facts[f]), p.raw, ...(safe ? [] : ['yes'])].map(x => cell(x, safe)).join())].join('\n') + '\n';
}
export const plain = p => ({ time: new Date(p.t * 1000).toISOString(), protocol: p.protocol, seen: p.seen, type: p.type, from: p.who, name: p.name, ...(p.label && { label: p.label }), says: p.info, freq_hz: Math.round(p.freq), level_dbfs: +p.level.toFixed(1), ...(p.seconds != null && { seconds: p.seconds, width_hz: Math.round(p.width), above_noise_db: +p.above.toFixed(1) }), facts: p.facts, raw: p.raw });
