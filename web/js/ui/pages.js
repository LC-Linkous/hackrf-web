// pages.js — a page that takes the place of the plots, opened and closed from the top bar.
// SPDX-License-Identifier: GPL-2.0-only

/** root: its section; link: the button; label: the button's text; hash: its part of the address. */
export function createPage({ root, link, label, hash, onToggle }) {
  let open = false;
  function show(on, part) {
    if (on !== open) {
      open = on; root.hidden = !on; link.setAttribute('aria-expanded', String(on)); link.textContent = on ? 'Back to the plots' : label;
      // The address holds the bridge's token when the bridge opened the page: leave that alone.
      if (!/bridge=|token=/.test(location.hash)) history.replaceState(null, '', on ? hash : location.pathname + location.search);
      onToggle(on);
    }
    if (on) { root.scrollTop = 0; if (part) root.querySelector('#' + part)?.scrollIntoView({ block: 'start' }); }
  }
  link.addEventListener('click', () => show(!open));
  return { show, get open() { return open; } };
}
