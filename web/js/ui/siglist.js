// siglist.js — the Signals tab at the bottom: what stands out, and what to do with it.
// SPDX-License-Identifier: GPL-2.0-only
import { fmtHzTo } from '../sa.js';
import { isNew } from './signals.js';

const COLUMNS = [['Frequency', 'f'], ['Width', 'width'], ['Level', 'level'], ['Best', 'best'], ['On', 'on'], ['Last heard', 'last'], ['Probably', 'band'], ['Baseline', 'over'], ['', '']];
const DOWN = new Set(['level', 'best', 'on', 'last', 'over']);
const ago = s => s < 2 ? 'now' : s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${(s / 3600).toFixed(1)} h ago`;
const share = s => s.hits / s.looks;

/**
 * els: { table, note, only, hide }. savedAt(signal) → the saved station there, if there is one. signals: from createSignals. bandOf(Hz) → who usually sends there.
 * actions(signal) → [{ text, title, disabled, run(event) }], the buttons of a row. onPoint(signal or null).
 */
export function createSigList({ table, note, only, hide }, signals, { bandOf, savedAt, actions, onPoint, comparing }) {
  let sort = ['f', false], shown = [], drawnAt = 0, now = 0;
  const body = table.tBodies[0], key = { on: share, band: s => whose(s).toLowerCase(), over: s => s.over ?? -Infinity };
  const whose = s => { const st = savedAt(s); return st ? `★ ${st.name || (st.skip ? 'passed by' : 'saved')}` : bandOf(s.f); };
  function rows() {
    const [by, down] = sort, get = key[by] || (s => s[by]), list = signals.list.filter(s => (!only.checked || isNew(s)) && !(hide.checked && savedAt(s)));
    return list.sort((a, b) => { const x = get(a), y = get(b); return (x < y ? -1 : x > y ? 1 : a.id - b.id) * (down ? -1 : 1); });
  }
  function head() {
    table.tHead.rows[0].replaceChildren(...COLUMNS.map(([text, by]) => {
      const th = document.createElement('th'); if (!by) return th; const b = document.createElement('button'); b.type = 'button'; b.textContent = text + (sort[0] === by ? (sort[1] ? ' ▾' : ' ▴') : '');
      th.setAttribute('aria-sort', sort[0] === by ? (sort[1] ? 'descending' : 'ascending') : 'none');
      b.addEventListener('click', () => { sort = [by, sort[0] === by ? !sort[1] : DOWN.has(by)]; head(); draw(true); }); th.append(b); return th;
    }));
  }
  function draw(force) {
    if (!force && performance.now() - drawnAt < 500) return; drawnAt = performance.now(); shown = rows();
    while (body.rows.length > shown.length) body.deleteRow(-1);
    while (body.rows.length < shown.length) { const tr = body.insertRow(); for (let i = 0; i < COLUMNS.length; i++) tr.insertCell(); tr.cells[8].className = 'tools'; }
    shown.forEach((s, i) => {
      const tr = body.rows[i], fresh = isNew(s); tr.classList.toggle('new', fresh); tr.classList.toggle('gone', now - s.last > 10);
      [fmtHzTo(s.f, Math.min(s.bin, 1e5) / 2), fmtHzTo(s.width, s.bin), `${s.level.toFixed(0)} ${s.unit}`, s.best.toFixed(0), `${Math.round(100 * share(s))}%`, ago(now - s.last), whose(s), s.over == null ? '' : fresh ? `new, +${s.over.toFixed(0)} dB` : 'as usual']
        .forEach((t, c) => { if (tr.cells[c].textContent !== t) tr.cells[c].textContent = t; });
      const acts = actions(s), cell = tr.cells[8];
      if (cell.childElementCount !== acts.length) cell.replaceChildren(...acts.map((_, k) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn small'; b.addEventListener('click', e => { const mine = shown[tr.sectionRowIndex]; if (mine) actions(mine)[k]?.run(e); }); return b; }));
      acts.forEach((a, k) => { const b = cell.children[k]; if (b.textContent !== a.text) b.textContent = a.text; b.title = a.title || ''; b.disabled = !!a.disabled; });
    });
    const all = signals.list.length, fresh = signals.list.filter(isNew).length;
    table.hidden = !shown.length;
    note.textContent = !all ? 'Nothing stands out yet. Start a scan or IQ: whatever rises above the noise is listed here and stays, also when it goes away.'
      : `${all} signal${all === 1 ? '' : 's'}.${comparing() ? ` ${fresh || 'None'} not in the baseline.` : only.checked ? ' Choose a baseline on the Scan or IQ tab to see what is new.' : ''} A strong one can show up in more than one place.`;
  }
  let pointed = null; const point = s => { if (s !== pointed) onPoint(pointed = s); };
  body.addEventListener('pointerover', e => { const tr = e.target.closest('tr'); point(tr ? shown[tr.sectionRowIndex] : null); }); body.addEventListener('pointerleave', () => point(null));
  for (const box of [only, hide]) box.addEventListener('change', () => draw(true)); head();
  return { draw, at(t) { now = t; }, rows };
}
