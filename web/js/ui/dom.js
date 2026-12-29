// dom.js — making elements.
// SPDX-License-Identifier: GPL-2.0-only

/**
 * h('p.soft', { title: '…', on: { click } }, 'text', element, …). Properties of the element are set as
 * such, anything else as an attribute. Text is always text, never HTML. null among the children is nothing.
 */
export function h(what, props = {}, ...kids) {
  const [tag, ...classes] = what.split('.'), el = document.createElement(tag); if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(props)) { if (k === 'on') for (const [name, run] of Object.entries(v)) el.addEventListener(name, run); else if (k in el && k !== 'list') el[k] = v; else el.setAttribute(k, v); }
  el.append(...kids.flat().filter(x => x != null)); return el;
}
