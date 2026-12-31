// txstrip.js — the range of a sweep as a block to drag, with the bands around it.
// SPDX-License-Identifier: GPL-2.0-only
import { clamp, niceStep } from '../sa.js';
import { h } from './dom.js';

const LO = 1e6, HI = 6e9;
/** get() → [start, stop] in Hz or null; set(start, stop) while dragging; around(lo, hi) → { bands: [[lo, hi, name]], never: [[lo, hi]] }. */
export function createStrip(root, { get, set, around, widest }) {
  let view = null, drag = null;
  const block = h('div.block', {}, h('i.end', { on: { pointerdown: e => begin(e, 'start') } }), h('i.end', { on: { pointerdown: e => begin(e, 'stop') } })), names = h('div.names'), ticks = h('div.ticks');
  block.addEventListener('pointerdown', e => begin(e, 'both')); root.replaceChildren(names, h('div.track', {}, block), ticks);
  const place = (el, a, b) => { const [lo, hi] = view, x = clamp((a - lo) / (hi - lo), 0, 1), y = clamp((b - lo) / (hi - lo), 0, 1); el.style.left = `${100 * x}%`; el.style.width = `${100 * (y - x)}%`; return el; };
  function begin(e, part) {
    const at = get(); if (!at || root.classList.contains('off')) return; e.preventDefault(); e.stopPropagation(); drag = { part, x: e.clientX, at }; block.setPointerCapture(e.pointerId); block.classList.add('active');
  }
  block.addEventListener('pointermove', e => {
    if (!drag) return; const [lo, hi] = view, step = niceStep(hi - lo, 100), by = (e.clientX - drag.x) / root.clientWidth * (hi - lo), snap = f => Math.round(f / step) * step; let [a, b] = drag.at;
    if (drag.part === 'start') a = clamp(snap(a + by), Math.max(LO, lo, b - widest), b - step); else if (drag.part === 'stop') b = clamp(snap(b + by), a + step, Math.min(HI, hi, a + widest)); else { const wide = b - a; a = clamp(snap(a + by), Math.max(LO, lo), Math.min(HI, hi) - wide); b = a + wide; }
    set(a, b); draw();
  });
  for (const over of ['pointerup', 'pointercancel']) block.addEventListener(over, () => { drag = null; block.classList.remove('active'); draw(); });
  function draw() {
    const at = get(); block.hidden = !at; if (!at) return; const [a, b] = at;
    if (!drag) { const half = Math.max(1.25 * (b - a), 1e3), mid = (a + b) / 2; view = [Math.max(LO, mid - half), Math.min(HI, mid + half)]; }      // it stays put under the pointer
    place(block, a, b); const { bands, never } = around(...view), step = niceStep(view[1] - view[0], 5), digits = Math.max(0, Math.ceil(6 - String(Math.round(step)).length + 1));
    names.replaceChildren(...bands.map(([lo, hi, name]) => place(h('span', { title: name }, name), lo, hi)), ...never.map(([lo, hi, name]) => place(h('span.never', { title: name }, 'protected'), lo, hi)));
    const out = []; for (let f = Math.ceil(view[0] / step) * step; f <= view[1]; f += step) { const x = (f - view[0]) / (view[1] - view[0]); if (x > 0.03 && x < 0.97) out.push(h('span', { style: `left: ${100 * x}%` }, (f / 1e6).toFixed(Math.min(6, digits)).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''))); } ticks.replaceChildren(...out);
  }
  return { draw };
}
