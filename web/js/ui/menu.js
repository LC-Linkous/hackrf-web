// menu.js — the small menu under a right click on a plot.
// SPDX-License-Identifier: GPL-2.0-only

let open = null;
let opener = null;
function close() { if (open?.contains(document.activeElement)) opener?.focus?.({ preventScroll: true }); open?.remove(); open = null; }

/** items: [{ text, disabled?, run }]. x, y: where the pointer is, in the window. */
export function showMenu(x, y, items) {
  close(); opener = document.activeElement;
  const el = open = document.createElement('div'); el.className = 'menu'; el.setAttribute('role', 'menu');
  for (const { text, disabled, run } of items) {
    const b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', 'menuitem'); b.textContent = text; b.disabled = !!disabled;
    b.addEventListener('click', () => { close(); run(); }); el.append(b);
  }
  document.body.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + 'px'; el.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + 'px';
  el.querySelector('button:not(:disabled)')?.focus();
  el.addEventListener('keydown', e => {
    const all = [...el.querySelectorAll('button:not(:disabled)')], i = all.indexOf(document.activeElement), step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step && all.length) { e.preventDefault(); all[(i + step + all.length) % all.length].focus(); }
  });
}
if (globalThis.document) {
  document.addEventListener('pointerdown', e => { if (open && !open.contains(e.target)) close(); }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  addEventListener('blur', close); addEventListener('resize', close);
}
