// txfall.js — a small waterfall of a whole recording, with a box to drag over the part to send.
// SPDX-License-Identifier: GPL-2.0-only
import { clamp } from '../sa.js';
import { h } from './dom.js';

const NEAR = 8;                         // pixels from an edge that still take hold of it
/**
 * The new box after dragging `what` ('new', 'move', or some of l r t b) from a to c. All from 0 to 1, y downwards.
 * tall: the box keeps the whole height, because all of the span is sent.
 */
export function drag(box, what, a, c, tall, least = 0.004) {
  let { l, r, t, b } = box; const dx = c.x - a.x, dy = c.y - a.y;
  if (what === 'new') { l = Math.min(a.x, c.x); r = Math.max(a.x, c.x); t = Math.min(a.y, c.y); b = Math.max(a.y, c.y); }
  else if (what === 'move') { const w = r - l, k = b - t; l = clamp(l + dx, 0, 1 - w); r = l + w; t = clamp(t + dy, 0, 1 - k); b = t + k; }
  else { if (what.includes('l')) l = clamp(l + dx, 0, r - least); if (what.includes('r')) r = clamp(r + dx, l + least, 1); if (what.includes('t')) t = clamp(t + dy, 0, b - least); if (what.includes('b')) b = clamp(b + dy, t + least, 1); }
  if (r - l < least) r = Math.min(1, l + least); if (b - t < least) b = Math.min(1, t + least); return tall ? { l, r, t: 0, b: 1 } : { l, r, t, b };
}
/** A label of the recording as a box over it: { l, r, t, b, name }. */
export function boxOf(a, o) { const y = f => clamp(0.5 - (f - o.center) / o.sample_rate, 0, 1), x = s => clamp(s / o.seconds, 0, 1); return { l: x(a.from), r: x(a.from + a.seconds), t: a.f_max == null ? 0 : y(a.f_max), b: a.f_min == null ? 1 : y(a.f_min), name: a.label }; }
/** get(): { box, tall } or null; set(box) when it was dragged. Time runs to the right, frequency upwards. */
export function createFall(root, { get, set, pixels }) {
  const pic = h('canvas', { role: 'img' }), frame = h('div.frame'), marks = h('div.marks'), low = h('span'), high = h('span'), end = h('span'); let seen = null, active = null;
  root.replaceChildren(pic, marks, frame, h('div.sides', {}, high, low), h('div.under', {}, h('span', {}, '0 s'), end));
  const place = e => { const r = pic.getBoundingClientRect(); return { x: clamp((e.clientX - r.left) / r.width, 0, 1), y: clamp((e.clientY - r.top) / r.height, 0, 1) }; };
  const hold = (p, { box, tall }) => {
    const r = pic.getBoundingClientRect(), on = (v, w, size) => Math.abs(v - w) * size <= NEAR, inX = p.x >= box.l - NEAR / r.width && p.x <= box.r + NEAR / r.width, inY = p.y >= box.t - NEAR / r.height && p.y <= box.b + NEAR / r.height;
    const what = !inX || !inY ? '' : (on(p.x, box.l, r.width) ? 'l' : on(p.x, box.r, r.width) ? 'r' : '') + (tall ? '' : on(p.y, box.t, r.height) ? 't' : on(p.y, box.b, r.height) ? 'b' : '');
    const whole = box.r - box.l > 0.995 && box.b - box.t > 0.995; return what && !whole ? what : inX && inY && !whole ? 'move' : 'new';
  };
  const CURSOR = { new: 'crosshair', move: 'grab', l: 'ew-resize', r: 'ew-resize', t: 'ns-resize', b: 'ns-resize', lt: 'nwse-resize', rb: 'nwse-resize', rt: 'nesw-resize', lb: 'nesw-resize' };
  pic.addEventListener('pointerdown', e => { const g = get(); if (!g || e.button) return; e.preventDefault(); pic.setPointerCapture(e.pointerId); const a = place(e); active = { a, what: hold(a, g), box: g.box, tall: g.tall }; });
  pic.addEventListener('pointermove', e => { const g = get(); if (!g) return; const p = place(e); if (!active) { pic.style.cursor = CURSOR[hold(p, g)]; return; } if (Math.abs(p.x - active.a.x) + Math.abs(p.y - active.a.y) > 0.004) set(drag(active.box, active.what, active.a, p, active.tall)); });
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) pic.addEventListener(t, () => { active = null; });
  return {
    /** The labels, as boxes from boxOf(). */
    mark(list) { marks.replaceChildren(...list.map(m => { const el = h('div.mark', { title: m.name }, h('span', {}, m.name)); Object.assign(el.style, { left: `${100 * m.l}%`, width: `${100 * (m.r - m.l)}%`, top: `${100 * m.t}%`, height: `${100 * (m.b - m.t)}%` }); return el; })); },
    /** What recordOverview gave, or null for none. */
    show(o) {
      seen = o; root.hidden = !o; if (!o) return; const { rows, bins } = o, v = new Uint8Array(o.payload), img = new ImageData(rows, bins), out = new Uint32Array(img.data.buffer), all = Uint8Array.from(v).sort(), lo = all[Math.floor(all.length * 0.3)] - 6, hi = Math.max(lo + 60, all.at(-1)), map = pixels();
      for (let i = 0; i < rows; i++) for (let k = 0; k < bins; k++) out[(bins - 1 - k) * rows + i] = map[clamp(Math.round((v[i * bins + k] - lo) * 255 / (hi - lo)), 0, 255)];
      pic.width = rows; pic.height = bins; pic.getContext('2d').putImageData(img, 0, 0); pic.setAttribute('aria-label', 'Waterfall of the recording: time to the right, frequency upwards');
      const m = f => `${(f / 1e6).toFixed(3)} MHz`; low.textContent = m(o.center - o.sample_rate / 2); high.textContent = m(o.center + o.sample_rate / 2); end.textContent = `${+o.seconds.toFixed(1)} s`; this.draw();
    },
    draw() { const g = seen && get(); frame.hidden = !g; if (!g) return; const { l, r, t, b } = g.box; const tall = pic.clientHeight; Object.assign(frame.style, { left: `${100 * l}%`, width: `${100 * (r - l)}%`, top: `${t * tall}px`, height: `${(b - t) * tall}px` }); },
    get seen() { return seen; },
  };
}
