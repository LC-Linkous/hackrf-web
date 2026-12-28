// export.js — CSV, PNG, device screenshot.
// SPDX-License-Identifier: GPL-2.0-only

export function download(name, blob) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
export const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

/** Two columns, like tsapython's save_scan_csv.py; the unit is in the header. */
export function csvBlob(sw) {
  const rows = [`Frequency_Hz,Level_${(sw.unit || 'dB').replace(/[^A-Za-z]/g, '')}`];
  for (let i = 0; i < sw.pts; i++) rows.push(`${Math.round(sw.f[i])},${sw.dbm[i].toFixed(3)}`);
  return new Blob([rows.join('\n') + '\n'], { type: 'text/csv' });
}

/** The canvas is transparent; put the page's background behind it, or dark-theme labels vanish on white. */
export function canvasPng(canvas, name) {
  const c = document.createElement('canvas'); c.width = canvas.width; c.height = canvas.height;
  const ctx = c.getContext('2d'); ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--screen').trim() || '#111';
  ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(canvas, 0, 0);
  c.toBlob(b => download(name, b), 'image/png');
}

export function rgbaToPngDownload({ width, height, rgba }, name) {
  const c = document.createElement('canvas'); c.width = width; c.height = height;
  const ctx = c.getContext('2d'); const img = ctx.createImageData(width, height); img.data.set(rgba); ctx.putImageData(img, 0, 0);
  canvasPng(c, name);
}
