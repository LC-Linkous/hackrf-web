// panes.js — the plot area as 1, 2 or 4 windows, each showing its own view, or 'sw':
// spectrum above waterfall.
// Each pane owns a canvas and a tooltip; main.js decides what to draw in it.
// SPDX-License-Identifier: GPL-2.0-only

const KEY = 'hackrf-web.panes';

const height = h => Number.isFinite(h) && h >= 160 && h <= 3000 ? Math.round(h) : 0;
/** Something whose height a person can choose. get() and set(h) keep it; 0 or undefined is what the window has to spare. */
export function stretchable(el, get, set) {
  const size = h => { h = height(h); el.classList.toggle('sized', !!h); el.style.height = h ? h + 'px' : ''; return h; }, now = () => el.getBoundingClientRect().height;
  const by = handle => {
    let from = null, last = 0; const here = () => el.offsetParent !== null;             // one handle can serve several: the one on screen
    handle.addEventListener('pointerdown', e => { if (!here()) return; from = { y: e.clientY, h: now() }; last = 0; handle.setPointerCapture(e.pointerId); handle.classList.add('active'); });
    handle.addEventListener('pointermove', e => { if (from) last = size(Math.max(160, Math.min(3000, from.h + e.clientY - from.y))); });
    for (const over of ['pointerup', 'pointercancel']) handle.addEventListener(over, () => { if (from && last) set(last); from = null; handle.classList.remove('active'); });
    handle.addEventListener('dblclick', () => { if (here()) set(size(0)); });
    handle.addEventListener('keydown', e => { const step = { ArrowDown: 40, ArrowUp: -40 }[e.key]; if (!step || !here()) return; e.preventDefault(); set(size(Math.max(160, now() + step))); });
  };
  return { by, fit: () => size(get()) };
}

/**
 * views: { key: label } — what a pane can show.
 * onChange() — called after any layout or view change.
 * Returns { panes, setLayout(n), layout }.
 */
export function createPanes(container, handle, viewSlot, views, onChange) {
  // 1 window keeps its tabs in viewSlot, beside the other plot buttons, to leave the plot more room.
  const LAYOUTS = [1, 'sw', 2, 4], PAIR = ['spectrum', 'waterfall'];
  const st = { layout: 1, views: ['spectrum', 'waterfall', 'iqtime', 'constellation'], heights: {}, panes: [] };
  try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); if (s && LAYOUTS.includes(s.layout) && Array.isArray(s.views)) { st.layout = s.layout; st.views = st.views.map((d, i) => Object.hasOwn(views, s.views[i]) ? s.views[i] : d); for (const n of LAYOUTS) if (height(s.heights?.[n])) st.heights[n] = height(s.heights[n]); } } catch {}
  const state = () => ({ layout: st.layout, views: [...st.views], heights: { ...st.heights } });
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state())); } catch {} };

  /** How tall the plots are, in this layout. Nothing chosen: what the window has to spare. */
  const stretch = stretchable(container, () => st.heights[st.layout], h => { if (h) st.heights[st.layout] = h; else delete st.heights[st.layout]; save(); });
  stretch.by(handle);

  function build(initial) {
    container.replaceChildren(); viewSlot.replaceChildren(); container.dataset.layout = st.layout; st.panes = []; stretch.fit();
    const pair = st.layout === 'sw';
    for (let i = 0; i < (pair ? 2 : st.layout); i++) {
      const viewOf = () => pair ? PAIR[i] : st.views[i];
      const el = document.createElement('section'); el.className = 'pane'; el.dataset.pane = i;
      const head = document.createElement('div'); head.className = 'pane-head';
      const tabs = document.createElement('div'); tabs.className = 'views';
      for (const [k, label] of Object.entries(views)) { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn small'; b.dataset.view = k; b.textContent = label; b.setAttribute('aria-pressed', String(st.views[i] === k)); b.addEventListener('click', () => { st.views[i] = k; b.parentElement.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.view === k))); body.dataset.view = k; save(); onChange(); }); tabs.appendChild(b); }
      if (st.layout === 1) viewSlot.append(...tabs.children); else head.appendChild(tabs);
      const body = document.createElement('div'); body.className = 'chart-wrap'; body.dataset.view = viewOf();
      const canvas = document.createElement('canvas'); canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', 'Plot');
      const tip = document.createElement('div'), cross = document.createElement('div'); tip.className = 'tip'; cross.className = 'cross'; cross.hidden = true;
      body.append(canvas, cross, tip); if (!pair && st.layout !== 1) el.append(head);
      el.append(body); container.appendChild(el);
      st.panes.push({ i, el, canvas, tip, cross, get view() { return viewOf(); } });
    }
    if (!initial) onChange();
  }
  /** Put a view into the last window; if there is only one, beside it. */
  function show(view) { if (st.layout === 1 || st.layout === 'sw') { st.layout = 2; st.views[1] = view; } else st.views[st.layout - 1] = view; save(); build(); }
  function setLayout(n) { if (!LAYOUTS.includes(n)) return; st.layout = n; save(); build(); }
  build(true);
  return { get panes() { return st.panes; }, get layout() { return st.layout; }, setLayout, show, state,
    /** From a saved setup. What it doesn't have, or has wrong, stays as it is. */
    restore(s) { if (Array.isArray(s.views)) st.views = st.views.map((d, i) => Object.hasOwn(views, s.views[i]) ? s.views[i] : d); st.heights = {}; for (const n of LAYOUTS) if (height(s.heights?.[n])) st.heights[n] = height(s.heights[n]); if (LAYOUTS.includes(s.layout)) st.layout = s.layout; save(); build(); } };
}
