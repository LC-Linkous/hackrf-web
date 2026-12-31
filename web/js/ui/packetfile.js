// packetfile.js — packets from a file: the bridge's logs, or what this page exported.
// SPDX-License-Identifier: GPL-2.0-only
import { PROTOCOLS } from './packetdb.js';

const CHUNK = 4 * 1024 * 1024, MOST = 160 * 1024 * 1024;

/** The rows of a CSV text. Quoted fields may hold commas, quotes and line ends. */
export function csvRows(text) {
  const rows = []; let row = [], i = 0; const n = text.length;
  while (i < n) {
    let v = '';
    if (text[i] === '"') { for (i++; ;) { const q = text.indexOf('"', i); if (q < 0) return rows; v += text.slice(i, q); if (text[q + 1] !== '"') { i = q + 1; break; } v += '"'; i = q + 2; } }
    else { let e = i; while (e < n && text[e] !== ',' && text[e] !== '\n') e++; v = text.slice(i, e); if (v.endsWith('\r')) v = v.slice(0, -1); i = e; }
    row.push(v); if (text[i] === '\r') i++;
    if (text[i] === ',') { i++; if (i === n) row.push(''); } else { rows.push(row); row = []; i++; }
  }
  return rows;
}
/** Where the first whole row starts in a text that was cut somewhere: a line with a time, outside of quotes. */
export function firstRow(text) {
  let quotes = 0, from = 0; for (let q = text.indexOf('"'); q >= 0; q = text.indexOf('"', q + 1)) quotes++;
  for (const m of text.matchAll(/\n(?=\d{4}-\d\d-\d\dT)/g)) { for (let q = text.indexOf('"', from); q >= 0 && q < m.index; q = text.indexOf('"', q + 1)) quotes--; from = m.index; if (quotes % 2 === 0) return m.index + 1; }
  return text.length;
}

const loose = x => String(x).toLowerCase().replace(/[^a-z0-9]/g, ''), KIND = new Map(Object.entries(PROTOCOLS).flatMap(([k, v]) => [[k, k], [loose(v), k]]));
/** What a file has, by its name: monitor-ble-2026-….csv → 'ble'. */
export const kindOf = name => name.toLowerCase().split(/[-_. ]/).map(x => KIND.get(x)).find(Boolean) || 'other';
const KNOWN = new Set(['time_utc', 'time', 'protocol', 'seen', 'type', 'from', 'name', 'says', 'freq_hz', 'level_dbfs', 'raw_hex', 'raw', 'facts', 'width_hz', 'seconds', 'above_noise_db', 'steady', 'label', 'as_received']);
const unguarded = x => /^'+[=+\-@]/.test(x) ? x.slice(1) : x;           // the guard against spreadsheets' formulas
/** One record of a file → [kind, packet], or null if it is none. exact: it has no such guard. */
export function toPacket(r, usual, exact = r.as_received === 'yes') {
  const bare = exact ? x => x : unguarded, text = k => bare(String(r[k] ?? '')), number = k => r[k] == null || r[k] === '' ? NaN : +r[k];
  const kind = r.protocol ? KIND.get(loose(r.protocol)) || text('protocol').slice(0, 30) : r.width_hz != null && r.type == null ? 'bursts' : usual, t = Date.parse(r.time_utc ?? r.time) / 1000, freq = number('freq_hz'), level = number('level_dbfs');
  if (![t, freq, level].every(Number.isFinite)) return null;
  if (kind === 'bursts') { const b = { t, freq, level, width: number('width_hz'), seconds: number('seconds'), above: number('above_noise_db'), steady: /^true$/i.test(r.steady) || r.type === 'steady' }; if (!Number.isFinite(b.above)) b.above = 0; return Number.isFinite(b.width) && Number.isFinite(b.seconds) ? [kind, b] : null; }
  const facts = {}, take = (k, v) => { if (k !== '__proto__' && (typeof v === 'number' || (typeof v === 'string' && v !== '') || typeof v === 'boolean')) facts[k] = typeof v === 'boolean' ? String(v) : v; };
  let given = r.facts; if (typeof given === 'string' && given) try { given = JSON.parse(given); } catch { given = null; }
  if (given && typeof given === 'object') for (const [k, v] of Object.entries(given)) take(k, v);
  for (const [k, v] of Object.entries(r)) if (!KNOWN.has(k)) take(k.replaceAll('_', ' '), typeof v === 'string' ? bare(v) : v);
  const raw = text('raw_hex') || text('raw'), seen = number('seen');
  return [kind, { t, type: text('type'), who: text('from'), name: text('name'), info: text('says'), facts, freq, level, raw: /^([0-9a-f]{2})*$/i.test(raw) ? raw : '', ...(seen >= 1 && { seen: Math.floor(seen) }), ...(r.label && { label: text('label').slice(0, 40) }) }];
}

/**
 * The newest packets of a file. source: { name, bytes, read(offset, length) → Promise<ArrayBuffer> }.
 * A log can be larger than a page can hold, so it is read from its end until there are `keep`.
 * → { packets: [[kind, packet], …] oldest first, whole: is that all of it?, odd: rows that made no sense, bare: without details }
 */
export async function readPackets(source, keep, onProgress = () => {}) {
  const usual = kindOf(source.name), parts = []; let start = source.bytes, lines = 0; const json = /\.json$/i.test(source.name);
  if (json && source.bytes > MOST) throw new Error('that file is too large to open here');
  while (start > 0 && (json || (lines <= keep && source.bytes - start < MOST))) {
    const from = Math.max(0, start - CHUNK), part = new Uint8Array(await source.read(from, start - from)); if (part.length !== start - from) throw new Error('the file changed while it was being read');
    parts.unshift(part); start = from; for (let i = part.indexOf(10); i >= 0; i = part.indexOf(10, i + 1)) lines++;
    onProgress(source.bytes ? 1 - start / source.bytes : 1);
  }
  // An export ends with how it was made (details.js): that line is JSON, not a row
  const text = (await new Blob(parts).text()).replace(/\n# hackrf-web details: [^\n]*\n?$/, '\n'); let records, odd = 0;
  if (json) { let list; try { list = JSON.parse(text); } catch { throw new Error('that is not a list of packets'); } if (!Array.isArray(list)) throw new Error('that is not a list of packets'); records = list.filter(x => x && typeof x === 'object'); }
  else {
    let head = start ? new TextDecoder().decode(await source.read(0, Math.min(4096, source.bytes))) : text; head = csvRows(head.slice(0, head.indexOf('\n') + 1 || undefined).replace(/^\uFEFF/, ''))[0] || [];
    if (!head.includes('time_utc') || !head.includes('freq_hz') || !head.includes('level_dbfs')) throw new Error('that is not a list of packets: a log of the Monitor or an export from this page has the columns time_utc, freq_hz and level_dbfs');
    const rows = csvRows(start ? text.slice(firstRow(text)) : text.slice(text.indexOf('\n') + 1 || text.length)); records = [];
    for (const r of rows) if (r.length === head.length) records.push(Object.fromEntries(head.map((k, i) => [k, r[i]]))); else if (r.length > 1 && !r[0].startsWith('#')) odd++;
  }
  const packets = []; for (const r of records) { const p = toPacket(r, usual, json || undefined); if (p) packets.push(p); else odd++; }
  packets.sort((a, b) => a[1].t - b[1].t); const all = packets.length; if (all > keep) packets.splice(0, all - keep);
  return { packets, whole: !start && all <= keep, odd, bare: packets.length > 0 && packets.every(([k, p]) => k !== 'bursts' && !Object.keys(p.facts).length) };
}
