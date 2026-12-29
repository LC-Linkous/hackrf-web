// dock.js — the panel under the plot: markers, signals, stations, packets and console as tabs, minimized to
// one row until someone opens it. What was open, and how tall, is remembered.
// SPDX-License-Identifier: GPL-2.0-only

const KEY = 'hackrf-web.dock', TABS = ['markers', 'signals', 'stations', 'bursts', 'picture', 'console'];

/** onChange(tab) — after a tab opens (its name) or everything closes (null). */
export function initDock(root, handle, onChange) {
  let open = null, height = 220;
  try { const s = JSON.parse(localStorage.getItem(KEY) || '{}'); if (TABS.includes(s.open)) open = s.open; if (s.height >= 120 && s.height <= 900) height = s.height; } catch {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ open, height })); } catch {} };
  const buttons = [...root.querySelectorAll('[data-dock]')], bodies = { markers: root.querySelector('#markersPanel'), signals: root.querySelector('#signalsPanel'), stations: root.querySelector('#stationsPanel'), bursts: root.querySelector('#burstsPanel'), picture: root.querySelector('#picturePanel'), console: root.querySelector('#console') };
  function show(tab) {
    open = tab; root.classList.toggle('open', !!tab); handle.hidden = !tab;
    for (const b of buttons) b.setAttribute('aria-expanded', String(b.dataset.dock === tab));
    for (const t of TABS) bodies[t].hidden = t !== tab;
    for (const g of root.querySelectorAll('[data-for]')) g.hidden = g.dataset.for !== (tab || 'markers');
    root.style.setProperty('--dock-h', height + 'px');
    save(); onChange?.(tab);
  }
  for (const b of buttons) b.addEventListener('click', () => show(open === b.dataset.dock ? null : b.dataset.dock));
  let y0 = null, h0 = 0;
  handle.addEventListener('pointerdown', e => { y0 = e.clientY; h0 = height; handle.setPointerCapture(e.pointerId); });
  handle.addEventListener('pointermove', e => { if (y0 == null) return; height = Math.round(Math.max(120, Math.min(window.innerHeight * 0.7, h0 + y0 - e.clientY))); root.style.setProperty('--dock-h', height + 'px'); });
  handle.addEventListener('pointerup', () => { y0 = null; save(); });
  show(open === 'picture' ? 'bursts' : open);                   // pictures are not kept
  return { show, get open() { return open; } };
}
