// sidebar.js — the cards beside the plots. Each can be minimized to its title, which still says
// the most important thing; the whole column can be hidden or made wider. All of it is remembered.
// SPDX-License-Identifier: GPL-2.0-only

const CARDS = 'hackrf-web.cards', HIDDEN = 'hackrf-web.sidebarHidden', WIDTH = 'hackrf-web.sidebarW2', USUAL = 280;
const get = key => { try { return localStorage.getItem(key); } catch { return null; } };
const put = (key, v) => { try { if (v == null) localStorage.removeItem(key); else localStorage.setItem(key, v); } catch {} };

/** app: the grid that holds it; button: shows and hides it. */
export function initSidebar({ root, handle, app, button }) {
  const cards = [...root.querySelectorAll('[data-card]')], small = new Set((get(CARDS) || '').split(',').filter(Boolean));
  const draw = c => { const on = !small.has(c.dataset.card); c.classList.toggle('open', on); c.querySelector('h2 button').setAttribute('aria-expanded', String(on)); };
  for (const c of cards) {
    draw(c);
    c.querySelector('h2 button').addEventListener('click', () => { const k = c.dataset.card; if (!small.delete(k)) small.add(k); put(CARDS, [...small].join() || null); draw(c); });
  }

  let hidden = get(HIDDEN) === '1';
  function show(on) {
    hidden = !on; root.hidden = handle.hidden = hidden; app.classList.toggle('wide', hidden); put(HIDDEN, hidden ? '1' : null);
    button.setAttribute('aria-expanded', String(on)); button.title = on ? 'Hide frequency, gain and level' : 'Show frequency, gain and level'; button.setAttribute('aria-label', button.title);
  }
  button.addEventListener('click', () => show(hidden)); show(!hidden);

  const setW = w => document.documentElement.style.setProperty('--sidebar-w', Math.max(240, Math.min(560, w)) + 'px');
  const saved = parseInt(get(WIDTH) || '', 10); if (saved) setW(saved);
  let from = null, w0 = 0;
  handle.addEventListener('pointerdown', e => { from = e.clientX; w0 = root.getBoundingClientRect().width; handle.setPointerCapture(e.pointerId); handle.classList.add('active'); });
  handle.addEventListener('pointermove', e => { if (from != null) setW(w0 + e.clientX - from); });
  handle.addEventListener('pointerup', () => { from = null; handle.classList.remove('active'); put(WIDTH, String(Math.round(root.getBoundingClientRect().width))); });
  handle.addEventListener('dblclick', () => { setW(USUAL); put(WIDTH, null); });
}
