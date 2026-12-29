// sections.js — the list of sections beside a long page: goes to one, and shows which is in view.
// SPDX-License-Identifier: GPL-2.0-only

/** nav: buttons with data-to, the id of a section. page: what scrolls, if the window does not. */
export function initSections(nav, page) {
  const all = [...nav.querySelectorAll('[data-to]')].map(button => ({ button, section: document.getElementById(button.dataset.to) })); let quiet = 0;
  const mark = one => { nav.scrollLeft = one.button.offsetLeft - nav.offsetLeft - 40; for (const x of all) if (x === one) x.button.setAttribute('aria-current', 'true'); else x.button.removeAttribute('aria-current'); };
  const look = () => {
    if (page.hidden || performance.now() < quiet) return;
    // The last one that begins in the upper third; at the very end, the last of all
    const r = page.getBoundingClientRect(), top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom), end = all.at(-1).section.getBoundingClientRect().bottom <= bottom + 4 && all[0].section.getBoundingClientRect().top < top;
    mark(end ? all.at(-1) : all.findLast(x => x.section.getBoundingClientRect().top <= top + (bottom - top) / 3) || all[0]);
  };
  for (const x of all) x.button.addEventListener('click', () => { quiet = performance.now() + 200; mark(x); x.section.scrollIntoView({ block: 'start' }); });
  page.addEventListener('scroll', look, { passive: true }); addEventListener('scroll', look, { passive: true }); mark(all[0]);
}
