// theme-boot.js — set light or dark before the first paint, so the page doesn't flash.
// A plain script on purpose: modules run too late. settings.js takes over from here.
// SPDX-License-Identifier: GPL-2.0-only
(function () {
  var choice = null;
  try { choice = JSON.parse(localStorage.getItem('hackrf-web.settings') || '{}').look; } catch (e) { /* follow the computer */ }
  if (choice !== 'light' && choice !== 'dark') choice = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', choice);
})();
