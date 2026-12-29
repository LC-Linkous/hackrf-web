// explorer.js — the Packets tab: narrow down what was heard, sort it, follow one sender.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHzTo } from '../sa.js';
import { cssVar } from '../plot/common.js';
import { showMenu } from './menu.js';
import { compileFilter, clauses, sameField, withValues, withLimit } from './packetfilter.js';
import { createDb, query, group, sortBy, history, facetsOf, valueOf, numberIn, hexLines, exportCsv, plain, PROTOCOLS } from './packetdb.js';
import { readPackets, kindOf } from './packetfile.js';
import { COLORS } from './labels.js';

const ROW = 26, KEY = 'hackrf-web.explorer', BINS = 160, EVERY = 400;     // pixels; ms between updates
const NAMES = { time: 'Time', date: 'Date', first: 'First heard', protocol: 'Protocol', seen: 'Seen', type: 'Type', who: 'From', name: 'Name', info: 'Says', level: 'Level dBFS', best: 'Best dBFS', freq: 'Frequency', raw: 'Bytes', width: 'Width', seconds: 'Length', above: 'Above noise' };
const WIDE = { time: 118, first: 118, protocol: 80, seen: 66, type: 100, who: 158, name: 130, info: 420, level: 96, best: 96, freq: 120, raw: 260 }, OTHER = 120;
const START = { packets: ['time', 'protocol', 'seen', 'type', 'who', 'name', 'info', 'level'], unique: ['time', 'protocol', 'seen', 'type', 'who', 'name', 'info', 'level'], senders: ['who', 'name', 'protocol', 'seen', 'first', 'time', 'level', 'best', 'info'] };
const VIEWS = Object.keys(START), OWN = ['time', 'date', 'first', 'protocol', 'seen', 'type', 'who', 'name', 'info', 'level', 'best', 'freq', 'width', 'seconds', 'above', 'raw'];

const two = (n, w = 2) => String(n).padStart(w, '0');
export const clock = (t, ms = true) => { const d = new Date(t * 1000); return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}${ms ? '.' + two(d.getMilliseconds(), 3) : ''}`; };
export const span = s => s < 0.001 ? '0 s' : s < 1 ? `${Math.round(s * 1000)} ms` : s < 100 ? `${+s.toFixed(1)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${+(s / 3600).toFixed(1)} h`;
/** With the day, if it is not today. */
const when = (t, ms = true) => { const d = new Date(t * 1000); return d.toDateString() === new Date().toDateString() ? clock(t, ms) : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${clock(t, ms)}`; };
const size = n => n < 1e6 ? `${Math.ceil(n / 1e3)} kB` : `${(n / 1e6).toFixed(1)} MB`;
/** A value as the table shows it. */
export function show(p, column) {
  const v = valueOf(p, column); if (v == null) return '';
  return column === 'time' || column === 'first' ? clock(v) : column === 'date' ? new Date(v * 1000).toLocaleDateString() : column === 'freq' ? fmtHzTo(v, 1e3) : column === 'width' ? fmtHzTo(v, 1e3) : column === 'seconds' ? span(v) : column === 'seen' ? (p.key ? String(v) : `${v}×`) : typeof v === 'number' ? (['level', 'best', 'above'].includes(column) ? v.toFixed(0) : String(+v.toFixed(4))) : String(v);
}
function h(tag, props = {}, ...kids) { const el = document.createElement(tag); for (const [k, v] of Object.entries(props)) if (k === 'on') for (const [e, f] of Object.entries(v)) el.addEventListener(e, f); else if (k in el && k !== 'list') el[k] = v; else el.setAttribute(k, v); el.append(...kids.filter(x => x != null)); return el; }

/**
 * root: the #explorer section. db: from createDb. download(name, blob). stamp(): for file names.
 * menuFor(packet, field, filter, use) → items for a right click. toPcap(list, kind).
 * filters, names: from labels.js; onName(kind, who, name) after one was given.
 * logs: { list() → Promise<[{ name, decode, t, bytes, writing }]>, read(name, offset, length) }.
 */
export function createExplorer(root, live, { download, stamp, menuFor, toPcap, filters, names, onName, logs }) {
  let db = live, opened = null;            // the packets shown: the live ones, or those of a file
  const $ = q => root.querySelector(q), els = Object.fromEntries(['filter', 'wrong', 'help', 'view', 'isNew', 'again', 'columns', 'pause', 'source', 'file', 'back', 'saved', 'savedList', 'export', 'clear', 'narrow', 'facets', 'time', 'chip', 'note', 'scroll', 'head', 'body', 'detail', 'empty'].map(k => [k, $(`[data-x=${k}]`)]));
  const st = { view: 'packets', columns: structuredClone(START), widths: {}, facets: true }, sort = { packets: ['time', true], unique: ['time', true], senders: ['time', true] };
  try { const s = JSON.parse(localStorage.getItem(KEY) || '{}'); if (VIEWS.includes(s.view)) st.view = s.view; if (typeof s.facets === 'boolean') st.facets = s.facets; for (const v of VIEWS) if (Array.isArray(s.columns?.[v]) && s.columns[v].length && s.columns[v].every(c => typeof c === 'string')) st.columns[v] = s.columns[v].slice(0, 30); for (const [k, w] of Object.entries(s.widths || {})) if (w >= 40 && w <= 1500) st.widths[k] = w; } catch {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch {} };
  let filter = '', range = null, visible = false, rows = [], chosen = null, frozen = null, frozenAt = 0, version = -1, timer = 0, bins = null, series = 'level', more = new Set(), pool = [], cost = 0;
  const list = () => frozen || db.all, columns = () => st.columns[st.view];

  // ---------------------------------------------------------------- update
  /** Something new: soon, but not more often than this computer copes with. */
  function later() { if (visible && db === live && !timer) timer = setTimeout(() => { timer = 0; if (visible) update(); }, Math.max(EVERY, cost * 4)); }
  function update() {
    const t0 = performance.now(), fields = ['protocol', 'type', 'who', ...facetsOf(db, filter)], top = els.scroll.scrollTop, before = rows.length, first = rows[0];
    const q = query(list(), filter, { range, fields, bins: BINS }); bins = q.bins; version = db.version;
    const [by, down] = sort[st.view]; rows = sortBy(st.view === 'packets' ? q.rows : group(q.rows, st.view), by, down);
    // new ones came in above: keep what is being read where it is
    if (top > ROW && by === 'time' && down && st.view === 'packets' && first && rows.length) { const moved = rows.indexOf(first); if (moved > 0) els.scroll.scrollTop = top + moved * ROW; }
    drawFacets(fields, q.counts); drawTime(); drawRows(); drawDetail(); say(q.rows.length, before); cost = performance.now() - t0;
  }
  function say(fits) {
    const n = x => x.toLocaleString('en-US'), held = list().length, waiting = frozen ? db.total - frozenAt : 0;
    els.note.textContent = `${filter || range ? `${n(fits)} of ` : ''}${n(held)} packet${held === 1 ? '' : 's'}${st.view === 'packets' ? '' : ` in ${n(rows.length)} row${rows.length === 1 ? '' : 's'}`}${db.dropped && !frozen ? ` · ${n(db.dropped)} older ones are only in the log file` : ''}${waiting ? ` · ${n(waiting)} new while paused` : ''}${opened ? ` · ${opened.note}` : ''}`;
    els.empty.hidden = rows.length > 0; els.empty.textContent = !db.total ? opened ? 'This file has no packets.' : 'Nothing heard yet. Choose what to look for on the Monitor tab of the card below, and start it.' : 'No packet fits.';
    els.export.disabled = !rows.length;
  }

  // ---------------------------------------------------------------- the filter
  function setFilter(text, typed) {
    if (!typed) els.filter.value = text;
    const { error } = compileFilter(text); els.wrong.textContent = error; els.wrong.hidden = !error; els.filter.classList.toggle('bad', !!error); els.filter.classList.toggle('good', !error && !!text.trim());
    if (error) return;
    filter = text.trim(); const has = (f, v) => clauses(filter).some(c => c.values && sameField(c.field, f) && !c.not && c.values.includes(v));
    els.isNew.setAttribute('aria-pressed', String(has('new', 'yes'))); els.again.setAttribute('aria-pressed', String(clauses(filter).some(c => c.field === 'seen' && c.op === '>')));
    els.scroll.scrollTop = 0; update(); drawSaved();
  }
  els.filter.addEventListener('input', () => setFilter(els.filter.value, true));
  els.filter.addEventListener('focus', () => els.help.replaceChildren(...[...OWN.filter(c => !['time', 'first', 'best'].includes(c)), ...db.facts.keys()].map(f => h('option', { value: `${f.replaceAll(' ', '_')} ${['level', 'seen', 'freq', 'width', 'seconds', 'above'].includes(f) ? '>' : ['name', 'info'].includes(f) ? 'contains' : '=='} ` }))));
  els.isNew.addEventListener('click', () => setFilter(withValues(filter, 'new', els.isNew.getAttribute('aria-pressed') === 'true' ? [] : ['yes'])));
  els.again.addEventListener('click', () => setFilter(withLimit(filter, 'seen', '>', els.again.getAttribute('aria-pressed') === 'true' ? null : 1)));

  // ---------------------------------------------------------------- narrow down
  const ticked = (field, not = false) => clauses(filter).filter(c => c.values && c.not === not && sameField(c.field, field)).flatMap(c => c.values);
  function drawFacets(fields, counts) {
    els.facets.hidden = !st.facets; els.narrow.setAttribute('aria-pressed', String(st.facets)); if (!st.facets) return;
    if (els.facets.contains(document.activeElement) && document.activeElement.matches('input[type=range]')) return;     // being dragged
    const at = els.facets.scrollTop, focus = document.activeElement?.dataset?.f, low = clauses(filter).find(c => c.op === '>=' && c.field?.toLowerCase() === 'level')?.number ?? -100;
    const out = h('output', {}, low <= -100 ? 'any' : `${low} dBFS and up`);
    const parts = [h('div', { className: 'facet' }, h('div', { className: 'facet-name' }, 'Level', out), h('input', { type: 'range', min: -100, max: 0, step: 5, value: Math.max(-100, low), 'aria-label': 'Lowest level', on: { input: e => { out.textContent = +e.target.value <= -100 ? 'any' : `${e.target.value} dBFS and up`; }, change: e => { const v = +e.target.value; e.target.blur(); setFilter(withLimit(filter, 'level', '>=', v <= -100 ? null : v)); } } }))];
    for (const f of fields) {
      const yes = ticked(f), no = ticked(f, true), lower = new Set(yes.map(v => v.toLowerCase())), hid = new Set(no.map(v => v.toLowerCase())), c = counts.get(f);
      const all = [...c].sort((a, b) => b[1] - a[1]); for (const v of [...yes, ...no]) if (!all.some(([x]) => x.toLowerCase() === v.toLowerCase())) all.push([v, 0]);
      if (!all.length || (all.length < 2 && !yes.length && !no.length)) continue;
      const most = more.has(f) ? 60 : 6, shown = all.filter(([v], i) => i < most || lower.has(v.toLowerCase()) || hid.has(v.toLowerCase()));
      parts.push(h('div', { className: 'facet' }, h('div', { className: 'facet-name' }, NAMES[f] || f[0].toUpperCase() + f.slice(1), yes.length || no.length ? h('button', { type: 'button', className: 'mini', title: 'Any of them again', on: { click: () => setFilter(withValues(withValues(filter, f, []), f, [], true)) } }, 'any') : null),
        ...shown.map(([v, n]) => {
          const on = lower.has(v.toLowerCase()), off = hid.has(v.toLowerCase()), id = `${f}|${v}`;
          return h('div', { className: `facet-row${off ? ' off' : ''}` }, h('label', { title: v }, h('input', { type: 'checkbox', checked: on, 'data-f': id, on: { change: () => setFilter(withValues(off ? withValues(filter, f, no.filter(x => x.toLowerCase() !== v.toLowerCase()), true) : filter, f, on ? yes.filter(x => x.toLowerCase() !== v.toLowerCase()) : [...yes, v])) } }), h('span', {}, (f === 'who' && names.of(v)) || v), h('span', { className: 'n' }, n.toLocaleString('en-US'))),
            h('button', { type: 'button', className: 'mini', title: off ? 'Show again' : 'Hide', 'aria-label': `${off ? 'Show' : 'Hide'} ${v}`, 'data-f': `hide|${id}`, on: { click: () => setFilter(withValues(on ? withValues(filter, f, yes.filter(x => x.toLowerCase() !== v.toLowerCase())) : filter, f, off ? no.filter(x => x.toLowerCase() !== v.toLowerCase()) : [...no, v], true)) } }, off ? 'show' : 'hide'));
        }),
        all.length > 6 ? h('button', { type: 'button', className: 'mini', on: { click: () => { more.has(f) ? more.delete(f) : more.add(f); update(); } } }, more.has(f) ? 'fewer' : `${all.length - 6} more`) : null));
    }
    els.facets.replaceChildren(...parts); els.facets.scrollTop = at; if (focus) els.facets.querySelector(`[data-f="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  }
  els.narrow.addEventListener('click', () => { st.facets = !st.facets; save(); update(); });

  // ---------------------------------------------------------------- time
  let drag = null;
  function sized(canvas) { const r = window.devicePixelRatio || 1, W = canvas.clientWidth, H = canvas.clientHeight; if (canvas.width !== Math.round(W * r) || canvas.height !== Math.round(H * r)) { canvas.width = Math.round(W * r); canvas.height = Math.round(H * r); } const c = canvas.getContext('2d'); c.setTransform(r, 0, 0, r, 0, 0); c.clearRect(0, 0, W, H); c.font = '11px ' + cssVar('--font'); return [c, W, H]; }
  function drawTime() {
    const [c, W, H] = sized(els.time); if (!bins || !W || !Number.isFinite(bins.from)) return; const high = H - 15, top = Math.max(1, ...bins.all), w = W / BINS, y = n => n ? Math.max(2, Math.sqrt(n / top) * high) : 0;      // the root: a few packets show beside thousands
    c.fillStyle = cssVar('--edge'); bins.all.forEach((n, i) => c.fillRect(i * w, high - y(n), Math.max(1, w - 1), y(n)));
    c.fillStyle = cssVar('--accent'); bins.fits.forEach((n, i) => c.fillRect(i * w, high - y(n), Math.max(1, w - 1), y(n)));
    const x = t => (t - bins.from) / (bins.to - bins.from) * W, s = drag ? [Math.min(...drag), Math.max(...drag)] : range?.map(x);
    if (s) { c.fillStyle = cssVar('--accent'); c.globalAlpha = 0.18; c.fillRect(s[0], 0, Math.max(1, s[1] - s[0]), high); c.globalAlpha = 1; c.fillRect(s[0], 0, 1, high); c.fillRect(s[1], 0, 1, high); }
    c.fillStyle = cssVar('--ink-2'); c.textBaseline = 'bottom'; if (list().length) for (const [at, how] of [[0, 'left'], [0.5, 'center'], [1, 'right']]) { c.textAlign = how; c.fillText(when(bins.from + at * (bins.to - bins.from), false), at * W, H); }
    els.chip.hidden = !range; if (range) els.chip.textContent = `${when(range[0], false)} to ${when(range[1], false)} ✕`;
  }
  const xAt = e => { const r = els.time.getBoundingClientRect(); return Math.max(0, Math.min(r.width, e.clientX - r.left)); };
  els.time.addEventListener('pointerdown', e => { if (!bins || !list().length) return; drag = [xAt(e), xAt(e)]; els.time.setPointerCapture(e.pointerId); });
  els.time.addEventListener('pointermove', e => { if (drag) { drag[1] = xAt(e); drawTime(); } });
  els.time.addEventListener('pointerup', () => { if (!drag) return; const W = els.time.clientWidth, [a, b] = drag.sort((x, y) => x - y).map(x => bins.from + x / W * (bins.to - bins.from)), tiny = drag[1] - drag[0] < 4; drag = null; range = tiny ? null : [a, b]; update(); });
  els.time.addEventListener('pointercancel', () => { drag = null; });
  els.chip.addEventListener('click', () => { range = null; update(); });

  // ---------------------------------------------------------------- the table
  function drawHead() {
    const [by, down] = sort[st.view], cols = columns();
    els.head.style.gridTemplateColumns = widths(); els.head.replaceChildren(...cols.map(c => {
      const b = h('button', { type: 'button', title: 'Sort by this', on: { click: () => { sort[st.view] = [c, by === c ? !down : ['time', 'date', 'first', 'seen', 'level', 'best', 'above'].includes(c)]; els.scroll.scrollTop = 0; drawHead(); update(); } } }, `${c === 'time' && st.view !== 'packets' ? 'Last heard' : NAMES[c] || c}${by === c ? (down ? ' ▾' : ' ▴') : ''}`);
      const grip = h('span', { className: 'grip', title: 'Drag to change the width. Double-click for the usual one.' }); let from = null;
      grip.addEventListener('pointerdown', e => { e.preventDefault(); from = [e.clientX, st.widths[c] || WIDE[c] || OTHER]; grip.setPointerCapture(e.pointerId); });
      grip.addEventListener('pointermove', e => { if (!from) return; st.widths[c] = Math.max(40, Math.min(1500, Math.round(from[1] + e.clientX - from[0]))); els.head.style.gridTemplateColumns = widths(); drawRows(true); });
      grip.addEventListener('pointerup', () => { from = null; save(); }); grip.addEventListener('dblclick', () => { delete st.widths[c]; save(); drawHead(); drawRows(true); });
      return h('div', { role: 'columnheader', 'aria-sort': by === c ? (down ? 'descending' : 'ascending') : 'none' }, b, grip);
    }));
    for (const row of pool) row.remove(); pool = [];
  }
  /** The last column takes what is left. */
  const widths = () => columns().map((c, i, all) => { const w = st.widths[c] || WIDE[c] || OTHER; return c === 'info' && !st.widths[c] ? `minmax(${w}px, 1fr)` : i === all.length - 1 && !all.includes('info') ? `minmax(${w}px, 1fr)` : `${w}px`; }).join(' ');
  const same = p => chosen && (st.view === 'packets' ? p === chosen : p.key === chosen.key);
  function drawRows(resized) {
    const high = els.scroll.clientHeight, from = Math.max(0, Math.floor(els.scroll.scrollTop / ROW) - 4), many = Math.min(rows.length - from, Math.ceil(high / ROW) + 8), cols = columns(), grid = widths();
    els.body.style.height = `${rows.length * ROW}px`;
    while (pool.length < many) { const r = h('div', { className: 'xrow', role: 'row' }, ...cols.map(c => h('div', { className: ['level', 'best', 'seen', 'freq', 'width', 'seconds', 'above'].includes(c) ? 'num' : '', role: 'cell' }))); r.style.gridTemplateColumns = grid; els.body.append(r); pool.push(r); }
    while (pool.length > Math.max(0, many)) pool.pop().remove();
    pool.forEach((r, i) => {
      const p = rows[from + i]; r.dataset.i = from + i; r.style.top = `${(from + i) * ROW}px`; if (resized) r.style.gridTemplateColumns = grid; r.classList.toggle('chosen', !!same(p)); paint(r, p);
      cols.forEach((c, k) => { const t = show(p, c), cellEl = r.children[k]; if (cellEl.textContent !== t) { cellEl.textContent = t; cellEl.title = t.length > 14 ? t : ''; } });
    });
  }
  function paint(r, p) { const f = filters.rule(p), c = f?.color || ''; if (r.dataset.mark !== c) r.dataset.mark = c; r.title = f ? f.name : ''; }
  els.scroll.addEventListener('scroll', () => drawRows());
  const rowAt = e => { const r = e.target.closest('.xrow'); return [r && rows[+r.dataset.i], columns()[[...(r?.children || [])].indexOf(e.target.closest('.xrow > div'))]]; };
  els.body.addEventListener('click', e => { const [p] = rowAt(e); if (p) choose(p); });
  els.body.addEventListener('contextmenu', e => { const [p, c] = rowAt(e); if (p) menu(e, p, c === 'info' ? 'facts' : c); });
  function menu(e, p, field) { const items = menuFor(p, field, filter, setFilter); if (p.who && ['who', 'name'].includes(field)) items.push({ text: p.label ? 'Change your name for it…' : 'Name it…', run: () => { choose(p); els.detail.querySelector('.own')?.focus(); } }); if (items.length) { e.preventDefault(); showMenu(e.clientX, e.clientY, items); } }
  els.scroll.addEventListener('keydown', e => {
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 15, PageUp: -15 }[e.key]; if (e.key === 'Escape' && chosen) { choose(null); return; } if (!step || !rows.length) return;
    e.preventDefault(); const i = Math.max(0, Math.min(rows.length - 1, rows.findIndex(same) + step)); choose(rows[i]);
    const y = i * ROW, s = els.scroll; if (y < s.scrollTop) s.scrollTop = y; else if (y + ROW * 2 > s.scrollTop + s.clientHeight) s.scrollTop = y + ROW * 2 - s.clientHeight;
  });
  function choose(p) { chosen = p; series = 'level'; drawRows(); drawDetail(); }

  // ---------------------------------------------------------------- one packet, and who sent it
  function drawDetail() {
    els.detail.hidden = !chosen; if (!chosen) return;
    if (chosen.key) chosen = rows.find(same) || chosen;                     // a group: its latest
    const p = chosen.last || chosen, past = history(list(), p), open = els.detail.contains(document.activeElement) && document.activeElement.matches('select, input'); if (open) return;
    if (!past.series.has(series)) series = 'level';
    const burst = p.kind === 'bursts', at = els.detail.scrollTop, line = h('canvas', { className: 'past', role: 'img', 'aria-label': `${series} over time` });
    const alone = ticked('who').length === 1 && ticked('who')[0].toLowerCase() === p.who.toLowerCase();
    const act = (text, run, title = '') => h('button', { type: 'button', className: 'btn small', title, on: { click: run } }, text);
    const row = (k, v, field) => h('div', { className: 'kvrow' }, h('span', {}, k), field ? h('button', { type: 'button', title: 'Filter on this', on: { click: e => menu(e, p, field), contextmenu: e => menu(e, p, field) } }, v) : h('b', {}, v));
    const fact = ([k, v]) => h('div', { className: 'kvrow' }, h('span', {}, k), h('button', { type: 'button', title: 'Filter on this', on: { click: e => menu(e, { ...p, facts: { [k]: v } }, 'facts'), contextmenu: e => menu(e, { ...p, facts: { [k]: v } }, 'facts') } }, String(v)));
    els.detail.replaceChildren(
      h('div', { className: 'detail-head' }, h('b', {}, p.label || p.name || p.type), h('button', { type: 'button', className: 'mini', 'aria-label': 'Close', on: { click: () => choose(null) } }, '✕')),
      p.who ? h('div', { className: 'soft' }, `${p.label && p.name ? `${p.name} · ` : ''}${p.who} · ${p.protocol}`) : h('div', { className: 'soft' }, p.protocol),
      ...filters.list.filter(f => f.color && f.test(p)).slice(0, 1).map(f => h('div', { className: 'rule', 'data-mark': f.color }, f.name)),
      p.who ? h('input', { type: 'text', className: 'own', maxLength: 40, value: p.label || '', placeholder: burst ? 'Name this place' : 'Name it, e.g. my phone', 'aria-label': 'Your name for this sender', title: 'Kept in this browser only. Phones change their Bluetooth address every few minutes, and a name stays with the address.', on: { change: e => name(p.kind, p.who, e.target.value), keydown: e => { if (e.key === 'Enter') e.target.blur(); } } }) : null,
      ...(p.who ? [h('div', { className: 'tools' }, act(alone ? 'Show everyone' : 'Follow', () => setFilter(withValues(filter, 'who', alone ? [] : [p.who])), 'Only this sender'), act('Hide', () => { const no = ticked('who', true); choose(null); setFilter(withValues(filter, 'who', [...no, p.who], true)); }, 'Everyone but this sender'), act('Copy', () => navigator.clipboard?.writeText(JSON.stringify(plain(p), null, 2)).catch(() => {}), 'This packet, as JSON')),
        h('h4', {}, burst ? 'This place' : 'This sender'), row('Packets', past.count.toLocaleString('en-US')), row('First heard', past.first ? when(past.first) : '—'), row('Last heard', past.last ? when(past.last) : '—'), past.every != null ? row('Usually every', span(past.every)) : null,
        h('div', { className: 'kvrow' }, h('span', {}, 'Over time'), h('select', { 'aria-label': 'What to draw', on: { change: e => { series = e.target.value; e.target.blur(); drawDetail(); } } }, ...[...past.series.keys()].map(k => h('option', { value: k, selected: k === series }, k)))), line] : []),
      h('h4', {}, chosen.key ? 'The latest packet' : 'This packet'), row('Time', `${new Date(p.t * 1000).toLocaleDateString()} ${clock(p.t)}`), row('Type', p.type, 'type'), row('Seen', `${p.seen} time${p.seen === 1 ? '' : 's'} by then`), row('Level', `${p.level.toFixed(1)} dBFS`, 'level'), row('Frequency', fmtHzTo(p.freq, 1e3), 'freq'),
      ...(burst ? [row('Length', span(p.seconds)), row('Width', fmtHzTo(p.width, 1e3), 'width'), row('Above noise', `${p.above.toFixed(0)} dB`, 'above')] : Object.entries(p.facts).map(fact)),
      ...(p.raw ? [h('h4', {}, `${p.raw.length / 2} bytes`), h('pre', { className: 'hex' }, hexLines(p.raw, 8).map(l => `${l[0]}  ${l[1].padEnd(23)}  ${l[2]}`).join('\n'))] : []));
    els.detail.scrollTop = at; if (p.who) plot(line, past.series.get(series) || []);
  }
  function name(kind, who, text) {
    const kept = names.set(kind, who, text), label = names.get(kind, who); onName(kind, who, label); if (db !== live) db.label(kind, who, label); if (chosen?.key && chosen.who === who && chosen.kind === kind) chosen = { ...chosen, label, last: { ...chosen.last, label } };
    update(); drawSaved(); if (!kept) { els.wrong.textContent = 'This browser did not keep the name: its storage is full or switched off.'; els.wrong.hidden = false; }
  }

  // ---------------------------------------------------------------- saved filters, colours, names
  function drawSaved(note = '') {
    els.savedList.hidden = els.saved.getAttribute('aria-expanded') !== 'true'; if (els.savedList.hidden) return;
    const typing = els.savedList.querySelector('.new-name'), was = typing?.value || '', focused = !!typing && document.activeElement === typing, given = names.all(), again = m => { drawSaved(m); drawRows(); drawDetail(); };
    const color = (value, change, label) => h('select', { 'aria-label': label, 'data-mark': value, on: { change } }, ...Object.entries(COLORS).map(([k, t]) => h('option', { value: k, selected: k === value }, t)));
    const add = () => { const why = filters.put(input.value, filter, pick.value); if (!why) { input.value = ''; again(`Saved.`); } else drawSaved(why); };
    const input = h('input', { type: 'text', className: 'new-name', maxLength: 60, placeholder: 'Name for the filter above', 'aria-label': 'Name for the filter above', value: was, on: { keydown: e => { if (e.key === 'Enter') add(); } } }), pick = color('', e => { e.target.dataset.mark = e.target.value; }, 'Colour');
    els.savedList.replaceChildren(
      h('div', { className: 'saved-part' }, h('h4', {}, 'Saved filters'),
        ...filters.list.map((f, i) => h('div', { className: 'saved-row' }, h('button', { type: 'button', className: 'use', title: f.filter, 'aria-pressed': String(f.filter === filter), on: { click: () => setFilter(f.filter === filter ? '' : f.filter) } }, h('b', {}, f.name), h('span', {}, f.filter)), color(f.color, e => { filters.put(f.name, f.filter, e.target.value); again(); }, `Colour for ${f.name}`),
          h('button', { type: 'button', className: 'mini', disabled: !i, title: 'Further up: the first that fits gives the colour', 'aria-label': `Move ${f.name} up`, on: { click: () => { filters.up(f.name); again(); } } }, '↑'), h('button', { type: 'button', className: 'mini', title: 'Delete', 'aria-label': `Delete ${f.name}`, on: { click: () => { filters.drop(f.name); again(); } } }, '✕'))),
        h('div', { className: 'saved-row' }, input, pick, h('button', { type: 'button', className: 'btn small', on: { click: add } }, 'Save')),
        h('p', { className: 'hint', role: 'status' }, note || 'With a colour, a filter marks the packets that fit, also while another filter is on.')),
      h('div', { className: 'saved-part' }, h('h4', {}, 'Names you gave'),
        ...given.map(([k, w, n]) => h('div', { className: 'saved-row' }, h('button', { type: 'button', className: 'use', title: 'Only this one', on: { click: () => setFilter(withValues('', 'who', [w])) } }, h('b', {}, n), h('span', {}, `${w} · ${PROTOCOLS[k] || k}`)), h('button', { type: 'button', className: 'mini', title: 'Forget this name', 'aria-label': `Forget ${n}`, on: { click: () => name(k, w, '') } }, '✕'))),
        given.length ? null : h('p', { className: 'hint' }, 'None. Click a packet, and type a name for who sent it.')));
    if (focused) els.savedList.querySelector('.new-name').focus();
  }
  els.saved.addEventListener('click', () => { els.saved.setAttribute('aria-expanded', String(els.saved.getAttribute('aria-expanded') !== 'true')); drawSaved(); if (visible) drawRows(true); });

  // ---------------------------------------------------------------- live, or a file
  function use(next, what) {
    db = next; opened = what; frozen = null; range = null; chosen = null; rows = []; els.pause.setAttribute('aria-pressed', 'false'); els.pause.textContent = 'Pause'; els.pause.hidden = els.clear.hidden = !!what; els.back.hidden = !what;
    els.source.textContent = `${what ? what.title : 'Live'} ▾`; els.source.classList.toggle('on', !!what); els.scroll.scrollTop = 0; drawHead(); update();
  }
  let reading = 0;
  /** source: { name, bytes, read(offset, length) }. */
  async function open(source, title) {
    const mine = ++reading; els.source.textContent = 'Reading… ▾';
    try {
      const got = await readPackets(source, live.keep, part => { if (mine === reading) els.source.textContent = `Reading… ${Math.round(part * 100)} % ▾`; }); if (mine !== reading) return;
      const next = createDb(names.get); next.keep = live.keep; let run = [], kind = null; const flush = () => { if (run.length) next.add(kind, run); run = []; };
      for (const [k, p] of got.packets) { if (k !== kind) { flush(); kind = k; } run.push(p); } flush();
      use(next, { title, name: source.name, note: [source.name, got.whole ? '' : `only the newest ${next.total.toLocaleString('en-US')} of a larger file`, got.odd ? `${got.odd.toLocaleString('en-US')} rows made no sense` : '', got.bare ? 'from an earlier version: the details are only under Says' : ''].filter(Boolean).join(' · ') });
    } catch (e) { if (mine !== reading) return; els.source.textContent = `${opened ? opened.title : 'Live'} ▾`; els.wrong.textContent = `Can't open ${source.name}: ${e.message}.`; els.wrong.hidden = false; }
  }
  const back = () => { reading++; use(live, null); };
  els.back.addEventListener('click', back);
  els.source.addEventListener('click', async () => {
    const r = els.source.getBoundingClientRect(); let list = [], why = ''; try { list = await logs.list(); } catch (e) { why = e.message; }
    showMenu(r.left, r.bottom + 4, [{ text: `${opened ? '\u2003' : '✓'} Live: what is heard now`, run: back }, { text: '\u2003 Open a file…', run: () => els.file.click() },
      ...(list.length ? list.slice(0, 40).map(l => { const m = /-(\d{4})-(\d\d)-(\d\d)-(\d\d)-(\d\d)-(\d\d)/.exec(l.name), t = m ? new Date(...m.slice(1).map((x, i) => +x - (i === 1))) / 1000 : l.t, title = `${PROTOCOLS[l.decode] || l.decode}, ${when(t, false).slice(0, -3)}`; return { text: `${opened?.name === l.name ? '✓' : '\u2003'} ${title} · ${size(l.bytes)}${l.writing ? ' · being written' : ''}`, run: () => open({ name: l.name, bytes: l.bytes, read: (o, n) => logs.read(l.name, o, n) }, title) }; }) : [{ text: `\u2003 ${why || 'No log files in the recordings folder yet'}`, disabled: true, run() {} }])]);
  });
  els.file.addEventListener('change', () => { const f = els.file.files[0]; els.file.value = ''; if (f) open({ name: f.name, bytes: f.size, read: (o, n) => f.slice(o, o + n).arrayBuffer() }, `${PROTOCOLS[kindOf(f.name)] || 'File'}: ${f.name.length > 28 ? f.name.slice(0, 28) + '…' : f.name}`); });
  function plot(canvas, points) {
    const [c, W, H] = sized(canvas); if (!points.length || !W) return; let [lo, hi] = [Infinity, -Infinity]; for (const [, v] of points) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi - lo < 1e-9) { lo -= 1; hi += 1; } const t0 = points[0][0], t1 = Math.max(points.at(-1)[0], t0 + 1), L = 34, x = t => L + (t - t0) / (t1 - t0) * (W - L - 6), y = v => 8 + (1 - (v - lo) / (hi - lo)) * (H - 28);
    c.fillStyle = cssVar('--ink-2'); c.textAlign = 'right'; c.textBaseline = 'middle'; const n = v => String(+v.toFixed(hi - lo < 3 ? 1 : 0)); c.fillText(n(hi), L - 5, y(hi)); c.fillText(n(lo), L - 5, y(lo)); c.textBaseline = 'bottom'; c.textAlign = 'left'; c.fillText(clock(t0, false), L, H); c.textAlign = 'right'; c.fillText(clock(t1, false), W, H);
    c.strokeStyle = cssVar('--grid'); c.beginPath(); c.moveTo(L, y(hi)); c.lineTo(W, y(hi)); c.moveTo(L, y(lo)); c.lineTo(W, y(lo)); c.stroke(); c.fillStyle = cssVar('--trace'); const step = Math.max(1, Math.floor(points.length / 3000)); for (let i = 0; i < points.length; i += step) c.fillRect(x(points[i][0]) - 1.2, y(points[i][1]) - 1.2, 2.4, 2.4);
  }

  // ---------------------------------------------------------------- buttons
  els.view.value = st.view; els.view.addEventListener('change', () => { st.view = els.view.value; save(); chosen = null; els.scroll.scrollTop = 0; drawHead(); update(); });
  els.columns.addEventListener('click', () => {
    const r = els.columns.getBoundingClientRect(), cols = columns(), all = [...new Set([...cols, ...OWN.filter(c => st.view === 'packets' ? !['first', 'best'].includes(c) : true), ...db.facts.keys()])].slice(0, 60);
    const again = () => { save(); drawHead(); update(); els.columns.click(); };
    showMenu(r.left, r.bottom + 4, [...all.map(c => ({ text: `${cols.includes(c) ? '✓' : '\u2003'} ${NAMES[c] || c}`, disabled: cols.length === 1 && cols[0] === c, run: () => { if (cols.includes(c)) cols.splice(cols.indexOf(c), 1); else cols.splice(Math.max(0, cols.includes('info') ? cols.indexOf('info') : cols.length), 0, c); again(); } })), { text: 'Back to the usual ones', run: () => { st.columns[st.view] = [...START[st.view]]; save(); drawHead(); update(); } }]);
  });
  els.pause.addEventListener('click', () => { frozen = frozen ? null : db.all.slice(); frozenAt = db.total; els.pause.setAttribute('aria-pressed', String(!!frozen)); els.pause.textContent = frozen ? 'Go on' : 'Pause'; update(); });
  els.export.addEventListener('click', () => {
    const r = els.export.getBoundingClientRect(), kinds = new Set(rows.map(p => p.kind)), [kind] = kinds, file = (ext, data, type) => download(`hackrf-packets-${stamp()}.${ext}`, new Blob([data], { type }));
    showMenu(r.left, r.bottom + 4, [{ text: `These ${rows.length.toLocaleString('en-US')} rows as CSV`, run: () => file('csv', exportCsv(rows), 'text/csv') }, { text: 'As JSON', run: () => file('json', JSON.stringify(rows.map(plain), null, 1), 'application/json') },
      { text: 'As PCAP, for Wireshark', disabled: kinds.size !== 1 || !['ble', 'wifi'].includes(kind), run: () => file('pcap', toPcap([...rows].map(p => p.last || p).filter(p => p.raw).sort((a, b) => b.t - a.t), kind), 'application/vnd.tcpdump.pcap') }]);
  });
  els.clear.addEventListener('click', () => { if (db.total && !confirm('Forget the packets on this tab? Log files stay.')) return; db.clear(); frozen = null; range = null; chosen = null; els.pause.setAttribute('aria-pressed', 'false'); els.pause.textContent = 'Pause'; update(); });
  new ResizeObserver(() => { if (visible) { drawRows(true); drawTime(); } }).observe(els.scroll);
  drawHead();
  return {
    later, set visible(on) { visible = on; root.hidden = !on; if (on) update(); }, get visible() { return visible; },
    redraw() { if (visible) { drawTime(); drawRows(); drawDetail(); } }, setFilter, get filter() { return filter; },
    open, back, get opened() { return opened; },
    state: () => ({ view: st.view, columns: structuredClone(st.columns), filter, saved: filters.plain() }),
    restore(s) { if (s?.saved) { filters.merge(s.saved); drawSaved(); } if (VIEWS.includes(s?.view)) els.view.value = st.view = s.view; for (const v of VIEWS) if (Array.isArray(s?.columns?.[v]) && s.columns[v].length && s.columns[v].every(c => typeof c === 'string')) st.columns[v] = s.columns[v].slice(0, 30); save(); drawHead(); if (typeof s?.filter === 'string') { if (visible) setFilter(s.filter); else { els.filter.value = s.filter; if (!compileFilter(s.filter).error) filter = s.filter.trim(); } } },
  };
}
